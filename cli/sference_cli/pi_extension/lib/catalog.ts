/**
 * Mapping from sference's `GET /v1/models` catalog to pi model configs.
 *
 * Pure (type-only imports) so `node --test` runs it without pi installed.
 */

import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

import { CHAT_API, CLASSIFIER_API, DEFAULT_MODEL, MAX_OUTPUT_TOKENS } from "./config.ts";

export interface OffPeak {
	/** "HH:MM" local to `timezone`; the window may wrap midnight. */
	start: string;
	end: string;
	timezone: string;
	price_factor: number;
}

/** One entry of the `GET /v1/models` response (the fields this extension reads). */
export interface SferenceCatalogModel {
	id: string;
	display_name?: string;
	/** `text_generation` (default), `decisions`, `embeddings`, ... */
	modality?: string;
	alias_of?: string | null;
	context_tokens?: number | null;
	/** Not published today; honoured if the catalog starts to. */
	max_output_tokens?: number | null;
	capabilities?: {
		image_input?: { supported?: boolean };
		thinking?: { supported?: boolean };
	};
	pricing?: {
		input_per_million_usd?: number | null;
		output_per_million_usd?: number | null;
		cached_input_per_million_usd?: number | null;
		off_peak?: OffPeak | null;
	};
	/** ISO date the model is retired; retired models are skipped. */
	retires_on?: string | null;
}

const FALLBACK_CONTEXT_WINDOW = 131072;

/**
 * Levels the API accepts beyond pi's defaults. pi only offers `xhigh`/`max`
 * when the map names them; both are valid `reasoning.effort` values.
 */
const THINKING_LEVELS = { xhigh: "xhigh", max: "max" } as const;

/**
 * The GLM-5.3 family always reasons and the API answers `reasoning.effort:
 * "none"` with a 400. /v1/models has no field for it yet, so mirror the API's
 * rule: the id, or the id an alias dispatches to (GLM-5.2 is served by 5.3
 * weights).
 * TODO: switch to a catalog capability once /v1/models publishes one
 * (s-ference/sference-platform#1380); this rule silently misses any new
 * always-reasoning family.
 */
export function alwaysReasons(model: SferenceCatalogModel): boolean {
	return [model.id, model.alias_of ?? ""].some((id) => id.toLowerCase().includes("glm-5.3"));
}

export function isRetired(model: SferenceCatalogModel, now: number = Date.now()): boolean {
	if (!model.retires_on) return false;
	const retiredAt = Date.parse(model.retires_on);
	return Number.isFinite(retiredAt) && retiredAt <= now;
}

/** Whether pi can use the entry: chat and decisions models only. */
export function isSupported(model: SferenceCatalogModel): boolean {
	const modality = model.modality ?? "text_generation";
	return Boolean(model.id) && (modality === "text_generation" || modality === "decisions");
}

function imageInput(model: SferenceCatalogModel): ("text" | "image")[] {
	return model.capabilities?.image_input?.supported ? ["text", "image"] : ["text"];
}

/** Map one catalog entry to a pi model config (chat or classifier). */
export function fromCatalog(model: SferenceCatalogModel): ProviderModelConfig {
	const contextWindow = model.context_tokens ?? FALLBACK_CONTEXT_WINDOW;
	const pricing = model.pricing ?? {};
	const name = model.display_name || model.id;

	if (model.modality === "decisions") {
		return {
			type: "classifier",
			id: model.id,
			name,
			api: CLASSIFIER_API,
			input: imageInput(model),
			cost: {
				input: pricing.input_per_million_usd ?? 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow,
			// Without this pi assumes TypeSafe: images as `assets` plus an
			// opt-in header. sference takes data URLs in a top-level `images`.
			compat: { imageInput: "images", sendImageOptInHeader: false },
		} as ProviderModelConfig;
	}

	const reasoning = model.capabilities?.thinking?.supported ?? false;
	return {
		id: model.id,
		name,
		api: CHAT_API,
		reasoning,
		...(reasoning
			? {
					thinkingLevelMap: alwaysReasons(model)
						? // null marks "off" unsupported, so pi clamps it up to the
							// lowest level instead of sending effort "none".
							{ ...THINKING_LEVELS, off: null }
						: { ...THINKING_LEVELS },
				}
			: {}),
		input: imageInput(model),
		cost: {
			input: pricing.input_per_million_usd ?? 0,
			output: pricing.output_per_million_usd ?? 0,
			cacheRead: pricing.cached_input_per_million_usd ?? 0,
			cacheWrite: 0,
		},
		contextWindow,
		// Prompt and output share the window, so a larger cap is never valid.
		maxTokens: Math.min(model.max_output_tokens ?? MAX_OUTPUT_TOKENS, contextWindow),
		// Leave the cap to the server (see MAX_OUTPUT_TOKENS).
		compat: { supportsMaxOutputTokens: false },
	};
}

/** The live, non-retired, pi-usable entries of a `/v1/models` payload. */
export function usableEntries(
	payload: { data?: unknown },
	now: number = Date.now(),
): SferenceCatalogModel[] {
	const data = Array.isArray(payload.data) ? payload.data : [];
	return data.filter(
		(entry): entry is SferenceCatalogModel =>
			typeof entry === "object" &&
			entry !== null &&
			typeof (entry as SferenceCatalogModel).id === "string" &&
			isSupported(entry as SferenceCatalogModel) &&
			!isRetired(entry as SferenceCatalogModel, now),
	);
}

/**
 * Day-0 catalog, used only until the first /v1/models fetch is persisted.
 * Holds the default model plus `SFERENCE_MODEL` (which `sference launch pi`
 * sets), so `--model` resolves on a first, offline start.
 */
export function seedModels(selected: string | undefined = process.env.SFERENCE_MODEL): ProviderModelConfig[] {
	const seed: ProviderModelConfig[] = [
		fromCatalog({
			id: DEFAULT_MODEL,
			display_name: "DeepSeek V4.1 Flash (1017)",
			context_tokens: 1048576,
			capabilities: { image_input: { supported: true }, thinking: { supported: true } },
			pricing: {
				input_per_million_usd: 0.35,
				output_per_million_usd: 1.32,
				cached_input_per_million_usd: 0.03,
			},
		}),
	];
	const id = selected?.trim();
	if (id && id !== DEFAULT_MODEL) {
		// Metadata is unknown until the first fetch; assume a reasoning model so
		// thinking levels stay available.
		seed.push(fromCatalog({ id, capabilities: { thinking: { supported: true } } }));
	}
	return seed;
}
