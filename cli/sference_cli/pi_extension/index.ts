/**
 * sference provider for pi, installed and kept current by `sference launch pi`.
 *
 *   - Chat models on `/v1/responses` and decision models through pi's native
 *     System One classifier adapter, both discovered from `GET /v1/models`.
 *     The catalog persists to pi's models store for instant, offline-safe
 *     startup, is re-fetched once per process (then at most every 4h), and
 *     `/sference-refresh` forces a fetch.
 *   - SSO: `/login sference` runs the device flow `sference auth login` uses;
 *     pi stores and refreshes the grant. `SFERENCE_API_KEY` works too.
 *   - Chat model variants select Flex or Priority with tier-aware queue limits.
 *   - Cost: recomputed with sference's flex, priority and off-peak rates.
 *
 * Values already in a payload are never overwritten, so models.json
 * `modelOverrides` -> `samplingParams` still win.
 */

import { hostname } from "node:os";

import { type AnyModel, lazyStream } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ProviderConfig,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

import { loginWithDeviceFlow, refreshDeviceGrant } from "./lib/auth.ts";
import { fromCatalog, matchesPickerId, type OffPeak, pickerModels, seedModels, usableEntries } from "./lib/catalog.ts";
import {
	BASE_URL,
	CATALOG_TIMEOUT_S,
	CHAT_API,
	CLASSIFIER_API,
	PROVIDER_ID,
	REFRESH_INTERVAL_MS,
	queueWaitForTier,
} from "./lib/config.ts";
import { costFor, priceFactor, publishedTierRates, ratesFrom, type TierPricing } from "./lib/pricing.ts";
import { respectRetryAfter } from "./lib/retry-after.ts";

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

const FLEX_WAIT_STATUS_KEY = "sference-flex-wait";

/**
 * A leftover pre-npm local copy (or a manual git checkout) can coexist with
 * the installed npm package: pi identifies local extensions by path and npm
 * packages by name, so both load. They run as separate module roots but
 * share the JS realm, and registering the provider and commands twice would
 * duplicate them in the UI. The first module evaluation claims a global slot
 * keyed by its own source URL; a copy whose URL differs steps aside, while
 * /reload — which re-evaluates the same URL — keeps working.
 */
const LOAD_GUARD_SLOT = "__sferencePiExtensionUrl";
const realm = globalThis as typeof globalThis & { [LOAD_GUARD_SLOT]?: string };
const priorSferenceCopy = realm[LOAD_GUARD_SLOT];
realm[LOAD_GUARD_SLOT] = import.meta.url;

/** Cap on remembered response tiers; aborted/error streams leave stale entries behind. */
const MAX_TRACKED_RESPONSE_TIERS = 128;

/**
 * How long a failed /v1/models attempt holds off further non-forced fetches,
 * so a struggling API is not hammered by every refresh; /sference-refresh
 * (force) ignores it.
 */
const FETCH_FAILURE_BACKOFF_MS = 60_000;

// Pi exposes its built-in providers to extensions, but not the ./api/*
// subpaths. Borrow their adapters, not their credentials or endpoints.
async function loadAdapters() {
	try {
		const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
		const providers = builtinProviders();
		const typesafe = providers.find((provider) => provider.id === "typesafe");
		const classify = typesafe?.classify?.bind(typesafe);
		const openai = providers.find((provider) => provider.id === "openai");
		return { systemOne: classify ? { classify } : undefined, responses: openai?.streamSimple.bind(openai) };
	} catch {
		// Older pi: use its standard chat path and omit decision models.
		return {};
	}
}

export default async function sferenceProvider(pi: ExtensionAPI): Promise<void> {
	if (priorSferenceCopy !== undefined && priorSferenceCopy !== import.meta.url) {
		// Another copy of this extension is already registered (see
		// LOAD_GUARD_SLOT); this one is redundant.
		return;
	}
	const { systemOne, responses } = await loadAdapters();
	let tui: ExtensionContext["ui"] | undefined;

	// Session state. pi re-runs the factory on /reload, which resets it.
	// Served tier per response id. Streams interleave (background compaction,
	// codemode), so a single "last tier" would price one message with
	// another's; `lastServedTier` is only the fallback for a message that
	// carries no response id.
	const servedTierByResponseId = new Map<string, string>();
	let lastServedTier: string | undefined;
	let fetchedThisProcess = false;
	let lastFetchFailedAt: number | undefined;
	let warnedUnauthorized = false;
	let warnedFlexDowngrade = false;
	// Off-peak windows come from the live catalog only (pi's persisted models
	// keep pi's own fields). session_start fetches it in the background; until
	// that lands, cost stays at list price, the safe direction.
	const offPeakById = new Map<string, OffPeak>();
	const tierRatesById = new Map<string, TierPricing>();

	const keepUsable = (models: ProviderModelConfig[]) =>
		systemOne ? models : models.filter((model) => model.type !== "classifier");

	async function refreshCatalog(context: RefreshContext): Promise<ProviderModelConfig[]> {
		const stored = context.stored ? keepUsable(context.stored.models.map(restamp)) : undefined;
		if (!context.allowNetwork) return stored ?? seedModels();

		const checkedAt = context.stored?.checkedAt;
		const fresh = checkedAt !== undefined && Date.now() - checkedAt < REFRESH_INTERVAL_MS;
		if (!context.force && fresh && fetchedThisProcess && stored) return stored;
		// A recent attempt failed: serve the previous catalog (or the seed)
		// instead of re-fetching. Like pi's own catalog client, which moves its
		// freshness window on a transient failure, this paces the retries.
		if (
			!context.force &&
			lastFetchFailedAt !== undefined &&
			Date.now() - lastFetchFailedAt < FETCH_FAILURE_BACKOFF_MS
		) {
			return stored ?? seedModels();
		}

		// /v1/models is public, but an account can see models (custom
		// deployments) that anonymous callers do not.
		const token =
			context.credential?.type === "api_key"
				? context.credential.key
				: context.credential?.type === "oauth"
					? context.credential.access
					: undefined;
		try {
			// Bound the fetch on its own timer: a hung /v1/models must not
			// stall the refresh until pi aborts the shared signal.
			let response: Response;
			try {
				response = await fetch(`${BASE_URL}/models`, {
					signal: AbortSignal.any([context.signal, AbortSignal.timeout(CATALOG_TIMEOUT_S * 1000)]),
					headers: token ? { Authorization: `Bearer ${token}` } : undefined,
				});
			} catch (error) {
				// pi-initiated cancellation passes through untouched; only the
				// timeout leg of the combined signal gets a message naming it.
				// AbortSignal.timeout rejects with a TimeoutError DOMException.
				if (context.signal.aborted) throw error;
				throw error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
					? new Error(`sference: GET /v1/models timed out after ${CATALOG_TIMEOUT_S}s`)
					: error;
			}
			if (!response.ok) {
				// Throwing keeps the previous catalog; the backoff above paces the retry.
				throw new Error(`sference: GET /v1/models failed: ${response.status} ${response.statusText}`);
			}
			const entries = usableEntries((await response.json()) as { data?: unknown });
			offPeakById.clear();
			tierRatesById.clear();
			for (const entry of entries) {
				if (entry.pricing?.off_peak) offPeakById.set(entry.id, entry.pricing.off_peak);
				if (entry.pricing?.tiers) tierRatesById.set(entry.id, entry.pricing.tiers);
			}
			const models = keepUsable(entries.map((entry) => restamp(fromCatalog(entry))));
			fetchedThisProcess = true;
			lastFetchFailedAt = undefined;
			// restamp() stamps provider/api at runtime; the config type it returns
			// legitimately lacks them, so the store entry needs the model-side view.
			await context.publish({
				persist: { models: models as unknown as readonly AnyModel[], checkedAt: Date.now() },
			});
			return models;
		} catch (error) {
			// pi-initiated cancellation is not an API failure; don't back off on it.
			if (!context.signal.aborted) lastFetchFailedAt = Date.now();
			throw error;
		}
	}

	const send = responses && respectRetryAfter(responses, (until) => {
		const when = new Date(until).toLocaleString();
		tui?.notify(`sference: waiting until ${when} to retry. Interrupt to cancel.`, "info");
	});

	pi.registerProvider(PROVIDER_ID, {
		name: "sference",
		baseUrl: BASE_URL,
		apiKey: "$SFERENCE_API_KEY",
		api: CHAT_API,
		models: pickerModels(seedModels()),
		streamSimple: send && ((model, context, options) => {
			// For an unknown --model, Pi clones the first entry, including its
			// samplingParams. Never let a typo silently buy that model or tier.
			const apiId = model.samplingParams?.model;
			const tier = model.samplingParams?.service_tier;
			if (typeof apiId === "string" && !matchesPickerId(model.id, apiId, tier)) {
				return lazyStream(model, async () => {
					throw new Error(`Unknown sference model "${model.id}". Run /sference-refresh and choose a model with /model.`);
				});
			}
			return send(model, context, options);
		}),
		...(systemOne ? { classifiers: { [CLASSIFIER_API]: systemOne } } : {}),
		refreshModels: async (context) => pickerModels(await refreshCatalog(context)),
		oauth: {
			name: "sference",
			login: (callbacks) =>
				loginWithDeviceFlow(BASE_URL, callbacks, { deviceLabel: `pi on ${safeHostname()}` }),
			refreshToken: (credentials, signal) => refreshDeviceGrant(BASE_URL, credentials, signal),
			getApiKey: (credentials) => credentials.access,
		},
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!isSferenceModel(ctx)) return;
		const body = event.payload;
		// Responses bodies only. Decisions bodies (`state`/`questions`) reject
		// unknown fields with a 400.
		if (typeof body !== "object" || body === null || Array.isArray(body)) return;
		const payload = body as Record<string, unknown>;
		if (!("input" in payload) || "questions" in payload) return;

		// Background requests queue by design and reject max_queue_wait_s.
		if (payload.max_queue_wait_s !== undefined || payload.background === true) return;
		const wait = queueWaitForTier(payload.service_tier);
		if (wait !== undefined) return { ...payload, max_queue_wait_s: wait };
	});

	// response.created confirms the stream is open, not that generation has
	// started. Show elapsed wait, not a guessed queue position or ETA.
	// Share one footer and timer. Map order keeps the oldest pending request
	// visible until its own first output, even when streams finish out of order.
	const flexWaits = new Map<string, number>();
	let waitTimer: NodeJS.Timeout | undefined;

	function renderFlexWait(ctx: ExtensionContext) {
		const started = flexWaits.values().next().value;
		if (started === undefined) {
			clearInterval(waitTimer);
			waitTimer = undefined;
			ctx.ui.setStatus(FLEX_WAIT_STATUS_KEY, undefined);
			return;
		}
		const seconds = Math.floor((Date.now() - started) / 1000);
		const elapsed = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
		ctx.ui.setStatus(FLEX_WAIT_STATUS_KEY, `flex · waiting ${elapsed}`);
	}

	function startFlexWait(id: string, ctx: ExtensionContext) {
		if (ctx.mode !== "tui" || flexWaits.has(id)) return;
		flexWaits.set(id, Date.now());
		if (waitTimer) return;
		renderFlexWait(ctx);
		waitTimer = setInterval(() => renderFlexWait(ctx), 1000).unref();
	}

	function stopFlexWait(id: string | undefined, ctx: ExtensionContext) {
		if (id !== undefined && flexWaits.delete(id)) renderFlexWait(ctx);
	}

	pi.on("message_update", ({ message }, ctx) => {
		if (message.role === "assistant" && message.provider === PROVIDER_ID) stopFlexWait(message.responseId, ctx);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		tui = undefined;
		flexWaits.clear();
		if (waitTimer) renderFlexWait(ctx);
	});

	// The served tier is only in the Responses events, and it can differ from
	// the requested one (flex on an account without flex runs at default).
	// Track it per response id: streams interleave, and message_end correlates
	// its message by the same id pi records on the assistant message.
	pi.on("provider_stream_event", (event, ctx) => {
		if (event.provider !== PROVIDER_ID) return;
		const data = event.data as {
			type?: unknown;
			response?: { id?: unknown; service_tier?: unknown };
		} | undefined;
		if (typeof data?.type !== "string" || !data.type.startsWith("response.")) return;
		const id = data.response?.id;
		// Non-agent streams may end without a message_end or a final tier.
		if (
			typeof id === "string" &&
			["response.completed", "response.failed", "response.incomplete", "response.cancelled"].includes(data.type)
		) {
			stopFlexWait(id, ctx);
		}
		const tier = data.response?.service_tier;
		if (typeof tier !== "string") return;
		lastServedTier = tier;
		if (typeof id === "string") {
			if (servedTierByResponseId.size >= MAX_TRACKED_RESPONSE_TIERS) {
				servedTierByResponseId.clear();
			}
			servedTierByResponseId.set(id, tier);
			if (data.type === "response.created" && tier === "flex") startFlexWait(id, ctx);
		}
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.provider !== PROVIDER_ID) return;
		stopFlexWait(message.responseId, ctx);
		if (message.api !== CHAT_API || !message.usage) return;
		const model = ctx.modelRegistry.find(PROVIDER_ID, message.model);
		if (!model) return;
		const servedTier =
			message.responseId !== undefined
				? servedTierByResponseId.get(message.responseId)
				: lastServedTier;
		if (message.responseId !== undefined) {
			servedTierByResponseId.delete(message.responseId);
		}
		const apiId = model.samplingParams?.model;
		if (model.samplingParams?.service_tier === "flex" && servedTier === "default" && !warnedFlexDowngrade) {
			warnedFlexDowngrade = true;
			ctx.ui.notify(
				"sference served this Flex selection at the default tier. Check that Flex is enabled for your organization.",
				"warning",
			);
		}
		// The catalog is keyed by API id; a picker id may differ via samplingParams.model.
		const catalogId = typeof apiId === "string" ? apiId : message.model;
		const published = publishedTierRates(
			tierRatesById.get(catalogId),
			servedTier,
			offPeakById.get(catalogId),
			message.timestamp,
		);
		const cost = published
			? costFor(message.usage, { ...model.cost, ...ratesFrom(published) }, 1)
			: costFor(
					message.usage,
					model.cost,
					priceFactor({
						servedTier,
						offPeak: offPeakById.get(catalogId),
						requestedAt: message.timestamp,
					}),
				);
		if (Math.abs(cost.total - message.usage.cost.total) < 1e-12) return;
		return { message: { ...message, usage: { ...message.usage, cost } } };
	});

	pi.on("after_provider_response", (event, ctx) => {
		if (event.status !== 401 || !isSferenceModel(ctx) || warnedUnauthorized) return;
		warnedUnauthorized = true;
		ctx.ui.notify(
			"sference rejected the credential. Run /login sference to sign in, or set SFERENCE_API_KEY.",
			"error",
		);
	});

	pi.on("session_start", (_event, ctx) => {
		tui = ctx.mode === "tui" ? ctx.ui : undefined;
		// `sference launch pi` cannot print its "newer sference-cli available"
		// line itself: pi redraws the terminal on start and the line is lost.
		// The launcher passes it here instead. It is removed from the environment
		// once shown: pi runs this factory again on /reload and when it rebinds
		// extensions, and tools pi starts must not inherit it.
		const cliNotice = process.env.SFERENCE_CLI_UPDATE_NOTICE?.trim();
		delete process.env.SFERENCE_CLI_UPDATE_NOTICE;
		if (cliNotice) {
			// "warning" is pi's highlighted level; "info" renders as plain text
			// and is easy to miss among the startup lines.
			ctx.ui.notify(cliNotice.slice(0, 300), "warning");
		}
		// pi's own startup refresh does not always run before the first request
		// (not in print mode), so fetch once per process here too: the catalog
		// stays live and the off-peak windows are known.
		if (!fetchedThisProcess && !process.env.PI_OFFLINE) {
			void ctx.modelRegistry
				.refresh({ allowNetwork: true, providers: [PROVIDER_ID] })
				.catch(() => undefined);
		}
		if (isSferenceModel(ctx) && !ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID).configured) {
			// Extensions cannot start pi's /login themselves, so stage it: one
			// Enter signs in, and pi then owns (and refreshes) the grant. Only
			// in the TUI and only over an empty editor, so nothing typed is lost.
			if (ctx.mode === "tui" && ctx.ui.getEditorText() === "") {
				ctx.ui.setEditorText("/login sference");
				ctx.ui.notify("sference: not signed in. Press Enter to sign in with SSO.", "warning");
			} else {
				ctx.ui.notify(
					"sference: not signed in. Run /login sference (SSO), or set SFERENCE_API_KEY.",
					"warning",
				);
			}
		}
	});

	// pi's `update --models` only refreshes models.json providers, not extension ones.
	pi.registerCommand("sference-refresh", {
		description: "Re-fetch the sference model catalog from /v1/models",
		handler: async (_args, ctx) => {
			try {
				const result = await ctx.modelRegistry.refresh({
					allowNetwork: true,
					force: true,
					providers: [PROVIDER_ID],
				});
				const error = result.errors.get(PROVIDER_ID);
				if (result.aborted || error) {
					ctx.ui.notify(`sference catalog refresh failed: ${error?.message ?? "aborted"}`, "error");
					return;
				}
				const chat = ctx.modelRegistry
					.getModelsOfType("chat", PROVIDER_ID)
					.filter((m) => !m.samplingParams?.service_tier).length;
				const classifiers = ctx.modelRegistry.getModelsOfType("classifier", PROVIDER_ID).length;
				ctx.ui.notify(
					`sference catalog refreshed: ${chat} chat, ${classifiers} decision models`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(
					`sference catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			}
		},
	});
}

/**
 * The provider/api/baseUrl fields pi stores per model. Restored entries are
 * re-stamped too, so a changed SFERENCE_BASE_URL never serves a stale host.
 */
function restamp(model: ProviderModelConfig): ProviderModelConfig {
	// sference's image format is a fact of the API, not of the stored entry,
	// so restored classifiers get it even when an older extension stored
	// them without it (until the next /v1/models fetch replaces the list).
	const classifierCompat = {
		...(model as { compat?: object }).compat,
		imageInput: "images",
		sendImageOptInHeader: false,
	};
	if (model.type === "classifier") {
		return {
			...model,
			compat: classifierCompat,
			provider: PROVIDER_ID,
			api: CLASSIFIER_API,
			baseUrl: BASE_URL,
		} as unknown as ProviderModelConfig;
	}
	// Entries stored by an older extension lack the compat fromCatalog sets now.
	const compat = { ...(model as { compat?: object }).compat, supportsMaxOutputTokens: false };
	return { ...model, compat, provider: PROVIDER_ID, api: CHAT_API, baseUrl: BASE_URL } as unknown as ProviderModelConfig;
}

function isSferenceModel(ctx: ExtensionContext): boolean {
	return ctx.model?.provider === PROVIDER_ID;
}

function safeHostname(): string {
	try {
		return hostname() || "this device";
	} catch {
		return "this device";
	}
}
