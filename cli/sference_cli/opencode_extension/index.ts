/**
 * sference provider plugin for OpenCode, installed and kept current by
 * `sference launch opencode` or `opencode plugin add @sference/opencode`.
 *
 *   - Chat models on `/v1/responses` and decision models through OpenCode's
 *     native System One adapter (`/v1/systemone`), both discovered from
 *     `GET /v1/models`. The catalog persists in plugin storage for instant,
 *     offline-safe startup, re-fetches in the background (then at most every
 *     4h, or immediately on login), and `/sference-refresh` forces a fetch.
 *   - SSO: `opencode auth login sference` (or `/connect`) runs the RFC 8628
 *     device flow `sference auth login` uses; OpenCode stores and refreshes
 *     the grant. API key auth and `SFERENCE_API_KEY` work too.
 *   - Short lowercase chat ids, thinking-effort variants (never offering
 *     `none` on always-reasoning models), and `-flex` / `-priority` speed
 *     variants with tier-aware queue limits and off-peak pricing.
 *   - Request tuning: omits `max_output_tokens` (server applies & clamps to
 *     real prompt length), sets `max_queue_wait_s` per tier, and honours
 *     `Retry-After` on 429/503 responses.
 */

import { hostname } from "node:os";

import { Integration, Plugin, Provider } from "@opencode/plugin";
import type { Context } from "@opencode/plugin/promise/plugin";

import { OAUTH_METHOD_ID, refreshDeviceGrant, startDeviceAuthorization } from "./lib/auth.ts";
import { type SferenceCatalogModel, catalogModels, seedEntries, usableEntries } from "./lib/catalog.ts";
import {
	BASE_URL,
	CATALOG_TIMEOUT_S,
	CHAT_PACKAGE,
	FETCH_FAILURE_BACKOFF_MS,
	INTEGRATION_ID,
	PROVIDER_ID,
	REFRESH_INTERVAL_MS,
	normalizeBaseUrl,
} from "./lib/config.ts";
import { rewriteResponsesRequest } from "./lib/http.ts";
import { RetryAfterTracker } from "./lib/retry-after.ts";

const STORAGE_CATALOG_KEY = "catalog";

interface StoredCatalog {
	checkedAt: number;
	entries: SferenceCatalogModel[];
}

function parseStoredCatalog(raw: unknown): StoredCatalog | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as { checkedAt?: unknown; entries?: unknown };
	if (typeof record.checkedAt !== "number" || !Number.isFinite(record.checkedAt)) return undefined;
	const entries = usableEntries({ data: record.entries });
	if (entries.length === 0) return undefined;
	return { checkedAt: record.checkedAt, entries };
}

function resolveBaseUrl(options: Readonly<Record<string, unknown>>): string {
	const configured = typeof options.baseURL === "string" ? options.baseURL : undefined;
	return configured?.trim() ? normalizeBaseUrl(configured) : BASE_URL;
}

async function resolveToken(ctx: Context): Promise<string | undefined> {
	try {
		const connection = await ctx.integration.connection.active(INTEGRATION_ID);
		if (connection?.type === "env") {
			return process.env[connection.name]?.trim() || undefined;
		}
		if (connection?.type === "credential") {
			const value = await ctx.integration.connection.resolve(connection);
			if (value?.type === "key") return value.key;
			if (value?.type === "oauth") return value.access;
		}
	} catch {
		// Fall back to ambient env var or anonymous catalog discovery.
	}
	return process.env.SFERENCE_API_KEY?.trim() || undefined;
}

function safeHostname(): string {
	try {
		return hostname() || "this device";
	} catch {
		return "this device";
	}
}

export default Plugin.define({
	id: PROVIDER_ID,
	async setup(ctx) {
		const baseURL = resolveBaseUrl(ctx.options);
		const providerID = Provider.ID.make(PROVIDER_ID);
		const integrationID = Integration.ID.make(INTEGRATION_ID);
		const shutdown = new AbortController();
		const retryAfter = new RetryAfterTracker();

		// Hydrate persisted catalog for instant, offline-safe startup.
		let stored: StoredCatalog | undefined;
		try {
			stored = parseStoredCatalog(await ctx.storage.get(STORAGE_CATALOG_KEY));
		} catch {
			stored = undefined;
		}
		let currentEntries: SferenceCatalogModel[] = stored?.entries ?? seedEntries();
		let lastCheckedAt: number | undefined = stored?.checkedAt;
		let fetchedThisProcess = false;
		let lastFetchFailedAt: number | undefined;
		let inFlightRefresh: Promise<SferenceCatalogModel[]> | undefined;
		let latestRefreshSeq = 0;
		let warnedUnauthorized = false;

		async function fetchAndStoreCatalog(force: boolean): Promise<SferenceCatalogModel[]> {
			const fresh = lastCheckedAt !== undefined && Date.now() - lastCheckedAt < REFRESH_INTERVAL_MS;
			if (!force && fresh && fetchedThisProcess) return currentEntries;
			if (
				!force &&
				lastFetchFailedAt !== undefined &&
				Date.now() - lastFetchFailedAt < FETCH_FAILURE_BACKOFF_MS
			) {
				return currentEntries;
			}

			const seq = ++latestRefreshSeq;
			const token = await resolveToken(ctx);
			try {
				let response: Response;
				try {
					response = await fetch(`${baseURL}/models`, {
						signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(CATALOG_TIMEOUT_S * 1000)]),
						headers: token ? { Authorization: `Bearer ${token}` } : undefined,
					});
				} catch (error) {
					if (shutdown.signal.aborted) throw error;
					throw error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")
						? new Error(`sference: GET /v1/models timed out after ${CATALOG_TIMEOUT_S}s`)
						: error;
				}
				if (!response.ok) {
					throw new Error(`sference: GET /v1/models failed: ${response.status} ${response.statusText}`);
				}
				const entries = usableEntries((await response.json()) as { data?: unknown });
				// A newer refresh (e.g. /sference-refresh or credential change) superseded this one.
				if (seq !== latestRefreshSeq) return currentEntries;
				const checkedAt = Date.now();
				currentEntries = entries.length > 0 ? entries : currentEntries;
				lastCheckedAt = checkedAt;
				fetchedThisProcess = true;
				lastFetchFailedAt = undefined;
				if (entries.length > 0) {
					await ctx.storage
						.set(STORAGE_CATALOG_KEY, { checkedAt, entries } as unknown as Parameters<typeof ctx.storage.set>[1])
						.catch(() => undefined);
					await ctx.provider.reload();
				}
				return currentEntries;
			} catch (error) {
				if (!shutdown.signal.aborted && seq === latestRefreshSeq) lastFetchFailedAt = Date.now();
				throw error;
			}
		}

		function refreshCatalog(force: boolean): Promise<SferenceCatalogModel[]> {
			if (!force && inFlightRefresh) return inFlightRefresh;
			const run = fetchAndStoreCatalog(force).finally(() => {
				if (inFlightRefresh === run) inFlightRefresh = undefined;
			});
			if (!force) inFlightRefresh = run;
			return run;
		}

		await ctx.provider.transform((editor) => {
			editor.add({
				info: {
					...Provider.Info.empty(providerID),
					integrationID,
					name: "sference",
					activation: "enabled",
					package: CHAT_PACKAGE,
					compatibility: { supportsPromptCacheKey: true },
					settings: { baseURL },
				},
				models: catalogModels(currentEntries),
			});
		});

		await ctx.integration.transform((editor) => {
			editor.method.update({
				integrationID,
				method: { id: OAUTH_METHOD_ID, type: "oauth", label: "Sign in with SSO" },
				authorize: () =>
					startDeviceAuthorization(baseURL, {
						deviceLabel: `opencode on ${safeHostname()}`,
						signal: shutdown.signal,
					}),
				refresh: (credential) =>
					refreshDeviceGrant(baseURL, credential, {
						signal: shutdown.signal,
					}),
			});
			editor.method.update({
				integrationID,
				method: { type: "key", label: "API Key" },
			});
			editor.method.update({
				integrationID,
				method: { type: "env", names: ["SFERENCE_API_KEY"] },
			});
		});

		await ctx.session.hook(
			"http.request",
			async (event) => {
				const rewritten = await rewriteResponsesRequest(event.request);
				if (rewritten) event.request = rewritten;
			},
			{ providerID },
		);

		await ctx.session.hook(
			"http.response",
			async (event) => {
				retryAfter.record(event.model.id, event.response.status, event.response.headers);
				if (event.response.status === 401 && !warnedUnauthorized) {
					warnedUnauthorized = true;
					try {
						const connection = await ctx.integration.connection.active(INTEGRATION_ID);
						if (connection) {
							await ctx.integration.connection.status({
								integrationID,
								connection,
								status: {
									status: "needs_auth",
									message:
										"sference rejected the credential. Run `opencode auth login sference` to sign in, or set SFERENCE_API_KEY.",
								},
							});
						}
					} catch {
						// Best-effort status hint; never break response handling.
					}
				}
			},
			{ providerID },
		);

		await ctx.session.hook(
			"retry",
			(event) => {
				if (!event.decision.retry) return;
				if (event.error.status !== 429 && event.error.status !== 503) return;
				const delay = retryAfter.delayFor(event.model.id, event.error.retryAfterMs);
				if (delay !== undefined && delay > event.decision.delay) {
					event.decision = { retry: true, delay };
				}
			},
			{ providerID },
		);

		await ctx.command.transform((editor) => {
			editor.add({
				name: "sference-refresh",
				description: "Re-fetch the sference model catalog from /v1/models",
				execute: async (input) => {
					try {
						const entries = await refreshCatalog(true);
						const chat = entries.filter((entry) => (entry.modality ?? "text_generation") === "text_generation").length;
						const decisions = entries.filter((entry) => entry.modality === "decisions").length;
						await ctx.session.synthetic({
							sessionID: input.sessionID,
							text: `sference catalog refreshed: ${chat} chat, ${decisions} decision models`,
							description: "sference catalog refresh",
							resume: false,
						});
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						await ctx.session.synthetic({
							sessionID: input.sessionID,
							text: `sference catalog refresh failed: ${message}`,
							description: "sference catalog refresh failed",
							resume: false,
						});
					}
				},
			});
		});

		// Refresh catalog when the user signs in or switches sference credentials
		// so account-specific deployments appear immediately.
		void (async () => {
			try {
				for await (const event of ctx.event.subscribe({
					types: ["credential.updated", "credential.switched"],
					signal: shutdown.signal,
				})) {
					if (event.data.integrationID !== INTEGRATION_ID) continue;
					warnedUnauthorized = false;
					void refreshCatalog(true).catch(() => undefined);
				}
			} catch {
				// Expected on shutdown abort or when event stream closes.
			}
		})();

		// Fetch live catalog in the background once per server process unless offline.
		if (!process.env.OPENCODE_OFFLINE) {
			void refreshCatalog(false).catch(() => undefined);
		}

		return () => {
			shutdown.abort();
			retryAfter.clear();
		};
	},
});
