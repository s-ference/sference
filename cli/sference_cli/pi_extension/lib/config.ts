/**
 * Environment-driven configuration. Read once at load; pi re-runs the factory
 * on `/reload`, so env changes apply on the next reload or launch.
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

/** Chat runs on `/v1/responses`: one native reasoning knob, and pi sends `prompt_cache_key` for worker affinity. */
export const CHAT_API = "openai-responses";

/** sference's `/v1/decisions` speaks System One; pi's adapter posts to the `/v1/systemone` alias. */
export const CLASSIFIER_API = "typesafe-system-one";

/** Same default as `sference launch` (a pinned snapshot, not the retiring alias). */
export const DEFAULT_MODEL = "deepseek-ai/DeepSeek-V4.1-Flash-1017";

/**
 * Queue admission ceiling, injected as `max_queue_wait_s` (API range 5–300).
 * Without it streaming requests fail once the queue projects past 60s.
 */
export const MAX_QUEUE_WAIT_S = Math.min(
	Math.max(positiveIntFromEnv("SFERENCE_MAX_QUEUE_WAIT_S", 300), 5),
	300,
);

/**
 * pi's own output budget (compaction reserve, context math). Not sent: the
 * server applies the same 32768 to every streaming request and clamps it to
 * the window with the real prompt length, which pi can only estimate.
 */
export const MAX_OUTPUT_TOKENS = 32768;

/**
 * Flex bills every token component at this factor of list price: the
 * catalog-wide default, which every live model uses today.
 * TODO: read it from /v1/models, or use the billed cost, once the API exposes
 * either (s-ference/sference-platform#1381); a per-model or per-user override
 * makes this constant wrong.
 */
export const FLEX_PRICE_FACTOR = positiveFloatFromEnv("SFERENCE_FLEX_PRICE_FACTOR", 0.7);

/**
 * Priority bills every token component at this factor of list price (a
 * premium, for being scheduled ahead of default traffic): the platform's
 * DEFAULT_PRIORITY_PRICE_FACTOR, applied when no per-user or per-model
 * override exists. The tier is org-gated: an account without it gets a 400,
 * not a silent downgrade.
 * TODO: read it from /v1/models, or use the billed cost, once the API exposes
 * either (s-ference/sference-platform#1381); a per-model or per-user override
 * makes this constant wrong.
 */
export const PRIORITY_PRICE_FACTOR = positiveFloatFromEnv("SFERENCE_PRIORITY_PRICE_FACTOR", 1.3);

/** Re-check /v1/models at most this often within one process (pi's built-in catalogs use the same). */
export const REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;

/**
 * How long a single /v1/models fetch may hang before the refresh gives up on
 * it (pi's own catalog client uses a 4s per-attempt timeout with retries;
 * we make one attempt and let the next refresh retry).
 */
export const CATALOG_TIMEOUT_S = positiveIntFromEnv("SFERENCE_CATALOG_TIMEOUT_S", 10);

/**
 * Only `flex` and `priority` change behaviour; `auto`/`default`/`scale` are
 * served at the default tier. Priority is rejected (400) on accounts
 * without the tier enabled.
 */
const requestedServiceTier = process.env.SFERENCE_SERVICE_TIER;
export const DEFAULT_SERVICE_TIER: "flex" | "priority" | undefined =
	requestedServiceTier === "flex" || requestedServiceTier === "priority"
		? requestedServiceTier
		: undefined;

/**
 * Device-flow client. The platform registers `sference-cli` and
 * `sference-switch` only; pi logs in as `sference-cli` but gets its own grant,
 * so its rotating refresh token never races the CLI's.
 */
export const OAUTH_CLIENT_ID = "sference-cli";
