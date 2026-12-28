/**
 * Environment-driven configuration. Read once at load; OpenCode re-runs
 * plugin setup on reload, so env or option changes apply on reload or restart.
 */

function positiveIntFromEnv(name: string, fallback: number): number {
	const parsed = Number.parseInt(process.env[name] ?? "", 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function positiveFloatFromEnv(name: string, fallback: number): number {
	const parsed = Number.parseFloat(process.env[name] ?? "");
	return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * `SFERENCE_BASE_URL` follows the CLI's convention (the API origin), but a
 * value that already ends in `/v1` is accepted too.
 */
export function normalizeBaseUrl(raw: string | undefined): string {
	const base = (raw?.trim() || "https://api.sference.com").replace(/\/+$/u, "");
	return base.endsWith("/v1") ? base : `${base}/v1`;
}

export const BASE_URL = normalizeBaseUrl(process.env.SFERENCE_BASE_URL);

export const PROVIDER_ID = "sference";
export const INTEGRATION_ID = "sference";

/** Chat runs on `/v1/responses`: native reasoning effort, service tiers, and `prompt_cache_key` worker affinity. */
export const CHAT_PACKAGE = "@opencode/ai/providers/openai-compatible/responses";

/** sference's `/v1/decisions` speaks System One; OpenCode's adapter posts to the `/v1/systemone` alias. */
export const DECISION_PACKAGE = "@opencode/ai/providers/openai-compatible/decisions";

/** Canonical API id for the OpenCode launcher's pinned snapshot. */
export const DEFAULT_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1214";

const requestedQueueWait = positiveIntFromEnv("SFERENCE_MAX_QUEUE_WAIT_S", 0);

/**
 * Default and priority get the full API allowance (5–300s). Flex's deliberate
 * hold can exceed even that. Without a client bound the server opens SSE
 * immediately and sends keepalives instead of parking the HTTP headers.
 */
export function queueWaitForTier(tier: unknown, override: number = requestedQueueWait): number | undefined {
	if (override > 0) return Math.min(Math.max(override, 5), 300);
	return tier === "flex" ? undefined : 300;
}

/**
 * OpenCode's output budget (compaction reserve, context math). Not sent on the
 * wire: the server applies the same 32768 to every streaming request and clamps
 * it to the window with the real prompt length.
 */
export const MAX_OUTPUT_TOKENS = 32768;

/**
 * Flex bills every token component at this factor of list price: the
 * catalog-wide default, which every live model uses today.
 */
export const FLEX_PRICE_FACTOR = positiveFloatFromEnv("SFERENCE_FLEX_PRICE_FACTOR", 0.7);

/**
 * Priority bills every token component at this factor of list price (a
 * premium, for being scheduled ahead of default traffic).
 */
export const PRIORITY_PRICE_FACTOR = positiveFloatFromEnv("SFERENCE_PRIORITY_PRICE_FACTOR", 1.3);

/** Re-check /v1/models at most this often within one server process. */
export const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

/** How long a single /v1/models fetch may hang before giving up. */
export const CATALOG_TIMEOUT_S = positiveIntFromEnv("SFERENCE_CATALOG_TIMEOUT_S", 10);

/**
 * How long a failed /v1/models attempt holds off further non-forced fetches,
 * so a struggling API is not hammered; /sference-refresh ignores it.
 */
export const FETCH_FAILURE_BACKOFF_MS = 60_000;

/**
 * Device-flow client. The platform registers `sference-cli` and
 * `sference-switch` only; OpenCode logs in as `sference-cli` but gets its own
 * grant, so its rotating refresh token never races the CLI's.
 */
export const OAUTH_CLIENT_ID = "sference-cli";
