/**
 * Sference provider for pi, installed and kept current by `sference launch pi`.
 *
 *   - Chat models on `/v1/responses` and decision models through pi's native
 *     System One classifier adapter, both discovered from `GET /v1/models`.
 *     The catalog persists to pi's models store for instant, offline-safe
 *     startup, is re-fetched once per process (then at most every 4h), and
 *     `/srefresh` forces a fetch.
 *   - SSO: `/login sference` runs the device flow `sference auth login` uses;
 *     pi stores and refreshes the grant. `SFERENCE_API_KEY` works too.
 *   - Request tuning: `max_queue_wait_s` on every chat request; `/sflex` or
 *     `SFERENCE_SERVICE_TIER=flex` for the flex tier.
 *   - Cost: recomputed with Sference's flex and off-peak rates.
 *
 * Values already in a payload are never overwritten, so models.json
 * `modelOverrides` -> `samplingParams` still win.
 */

import { hostname } from "node:os";

import type { ProviderClassifier } from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ProviderConfig,
	ProviderModelConfig,
} from "@earendil-works/pi-coding-agent";

import { loginWithDeviceFlow, refreshDeviceGrant } from "./lib/auth.ts";
import { fromCatalog, type OffPeak, seedModels, usableEntries } from "./lib/catalog.ts";
import {
	BASE_URL,
	CHAT_API,
	CLASSIFIER_API,
	DEFAULT_SERVICE_TIER,
	MAX_QUEUE_WAIT_S,
	PROVIDER_ID,
	REFRESH_INTERVAL_MS,
} from "./lib/config.ts";
import { costFor, priceFactor } from "./lib/pricing.ts";

type RefreshContext = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];

const FLEX_STATUS_KEY = "sference-flex";

/**
 * pi's System One classifier, or undefined on a pi without classifier
 * support (chat still works; decision models are hidden). Extensions cannot
 * resolve pi-ai's `./api/*` subpaths (pi 1.7), so take it from the built-in
 * TypeSafe provider.
 */
async function loadSystemOne(): Promise<ProviderClassifier | undefined> {
	try {
		const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
		const typesafe = builtinProviders().find((provider) => provider.id === "typesafe");
		const classify = typesafe?.classify?.bind(typesafe);
		if (classify) return { classify };
	} catch {
		// Fall through: no classifier support in this pi.
	}
	return undefined;
}

export default async function sferenceProvider(pi: ExtensionAPI): Promise<void> {
	const systemOne = await loadSystemOne();

	// Session state. pi re-runs the factory on /reload, which resets it.
	let serviceTier: "flex" | undefined = DEFAULT_SERVICE_TIER;
	let lastServedTier: string | undefined;
	let fetchedThisProcess = false;
	let warnedUnauthorized = false;
	// Off-peak windows come from the live catalog only (pi's persisted models
	// keep pi's own fields). session_start fetches it in the background; until
	// that lands, cost stays at list price, the safe direction.
	const offPeakById = new Map<string, OffPeak>();

	const keepUsable = (models: ProviderModelConfig[]) =>
		systemOne ? models : models.filter((model) => model.type !== "classifier");

	async function refreshCatalog(context: RefreshContext): Promise<ProviderModelConfig[]> {
		const stored = context.stored ? keepUsable(context.stored.models.map(restamp)) : undefined;
		if (!context.allowNetwork) return stored ?? seedModels();

		const checkedAt = context.stored?.checkedAt;
		const fresh = checkedAt !== undefined && Date.now() - checkedAt < REFRESH_INTERVAL_MS;
		if (!context.force && fresh && fetchedThisProcess && stored) return stored;

		// /v1/models is public, but an account can see models (custom
		// deployments) that anonymous callers do not.
		const token =
			context.credential?.type === "api_key"
				? context.credential.key
				: context.credential?.type === "oauth"
					? context.credential.access
					: undefined;
		const response = await fetch(`${BASE_URL}/models`, {
			signal: context.signal,
			headers: token ? { Authorization: `Bearer ${token}` } : undefined,
		});
		if (!response.ok) {
			// Throwing keeps the previous catalog; the next refresh retries.
			throw new Error(`sference: GET /v1/models failed: ${response.status} ${response.statusText}`);
		}
		const entries = usableEntries((await response.json()) as { data?: unknown });
		offPeakById.clear();
		for (const entry of entries) {
			if (entry.pricing?.off_peak) offPeakById.set(entry.id, entry.pricing.off_peak);
		}
		const models = keepUsable(entries.map((entry) => restamp(fromCatalog(entry))));
		fetchedThisProcess = true;
		await context.publish({ persist: { models: models as never, checkedAt: Date.now() } });
		return models;
	}

	pi.registerProvider(PROVIDER_ID, {
		name: "Sference",
		baseUrl: BASE_URL,
		apiKey: "$SFERENCE_API_KEY",
		api: CHAT_API,
		models: keepUsable(seedModels()),
		...(systemOne ? { classifiers: { [CLASSIFIER_API]: systemOne } } : {}),
		refreshModels: refreshCatalog,
		oauth: {
			name: "Sference",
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

		lastServedTier = undefined;
		const patch: Record<string, unknown> = {};
		// The API rejects max_queue_wait_s on background requests, which queue by design.
		if (payload.max_queue_wait_s === undefined && payload.background !== true) {
			patch.max_queue_wait_s = MAX_QUEUE_WAIT_S;
		}
		if (serviceTier && payload.service_tier === undefined) patch.service_tier = serviceTier;
		return Object.keys(patch).length > 0 ? { ...payload, ...patch } : undefined;
	});

	// The served tier is only in the terminal Responses event; it can differ
	// from the requested one (flex on an account without flex runs at default).
	pi.on("provider_stream_event", (event) => {
		if (event.provider !== PROVIDER_ID) return;
		const data = event.data as { type?: unknown; response?: { service_tier?: unknown } } | undefined;
		if (typeof data?.type !== "string" || !data.type.startsWith("response.")) return;
		const tier = data.response?.service_tier;
		if (typeof tier === "string") lastServedTier = tier;
	});

	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.provider !== PROVIDER_ID) return;
		if (message.api !== CHAT_API || !message.usage) return;
		const model = ctx.modelRegistry.find(PROVIDER_ID, message.model);
		if (!model) return;
		const cost = costFor(
			message.usage,
			model.cost,
			priceFactor({
				servedTier: lastServedTier,
				offPeak: offPeakById.get(message.model),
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
			"Sference rejected the credential. Run /login sference to sign in, or set SFERENCE_API_KEY.",
			"error",
		);
	});

	pi.on("session_start", (_event, ctx) => {
		if (serviceTier) ctx.ui.setStatus(FLEX_STATUS_KEY, "flex");
		// pi's own startup refresh does not always run before the first request
		// (not in print mode), so fetch once per process here too: the catalog
		// stays live and the off-peak windows are known.
		if (!fetchedThisProcess && !process.env.PI_OFFLINE) {
			void ctx.modelRegistry
				.refresh({ allowNetwork: true, providers: [PROVIDER_ID] })
				.catch(() => undefined);
		}
		if (isSferenceModel(ctx) && !ctx.modelRegistry.getProviderAuthStatus(PROVIDER_ID).configured) {
			ctx.ui.notify(
				"Sference: not signed in. Run /login sference (SSO), or set SFERENCE_API_KEY.",
				"warning",
			);
		}
	});

	pi.registerCommand("sflex", {
		description: "Toggle the Sference flex tier (service_tier: flex) for this session",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			serviceTier = arg === "on" ? "flex" : arg === "off" ? undefined : serviceTier ? undefined : "flex";
			ctx.ui.setStatus(FLEX_STATUS_KEY, serviceTier ? "flex" : undefined);
			ctx.ui.notify(
				serviceTier
					? "Sference flex tier on: discounted tokens, lower scheduling priority"
					: "Sference flex tier off",
				"info",
			);
		},
	});

	// pi's `update --models` only refreshes models.json providers, not extension ones.
	pi.registerCommand("srefresh", {
		description: "Re-fetch the Sference model catalog from /v1/models",
		handler: async (_args, ctx) => {
			try {
				const result = await ctx.modelRegistry.refresh({
					allowNetwork: true,
					force: true,
					providers: [PROVIDER_ID],
				});
				const error = result.errors.get(PROVIDER_ID);
				if (result.aborted || error) {
					ctx.ui.notify(`Sference catalog refresh failed: ${error?.message ?? "aborted"}`, "error");
					return;
				}
				const chat = ctx.modelRegistry.getModelsOfType("chat", PROVIDER_ID).length;
				const classifiers = ctx.modelRegistry.getModelsOfType("classifier", PROVIDER_ID).length;
				ctx.ui.notify(
					`Sference catalog refreshed: ${chat} chat, ${classifiers} decision models`,
					"info",
				);
			} catch (error) {
				ctx.ui.notify(
					`Sference catalog refresh failed: ${error instanceof Error ? error.message : String(error)}`,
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
	if (model.type === "classifier") {
		return { ...model, provider: PROVIDER_ID, api: CLASSIFIER_API, baseUrl: BASE_URL } as unknown as ProviderModelConfig;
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
