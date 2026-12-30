/**
 * Mapping from sference's `GET /v1/models` catalog to pi model configs.
 *
 * Picker variants are derived locally, never stored in the API catalog.
 */

import { type ProviderModelConfig, VERSION } from "@earendil-works/pi-coding-agent";

import { CHAT_API, CLASSIFIER_API, DEFAULT_MODEL, MAX_OUTPUT_TOKENS } from "./config.ts";

export interface OffPeak {
	/** "HH:MM" local to `timezone`; the window may wrap midnight. */
	start: string;
	end: string;
	timezone: string;
	price_factor: number;
}

/** Per-million-token USD rates for one service tier, as the catalog publishes them. */
export interface TierRates {
	input_per_million_usd?: number | null;
	output_per_million_usd?: number | null;
	cached_input_per_million_usd?: number | null;
}

/**
 * One tier's published prices: pick `off_peak_rates` for a request that arrived inside the
 * model's off-peak window (when published), `rates` otherwise. Each set is what a request
 * on that tier is charged — no multipliers to apply.
 */
export interface TierPrices {
	rates: TierRates;
	off_peak_rates?: TierRates | null;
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
		/** Effective rates by service tier, outside and inside the off-peak window. */
		tiers?: {
			flex?: TierPrices | null;
			priority?: TierPrices | null;
			batch?: TierPrices | null;
		} | null;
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

// Pi 1.8's fuzzy --model resolver prefers the lexically last match, so adding
// a suffix could silently change the tier and price. 1.9 added rank.
const [major, minor] = VERSION.split(".").map(Number);
const rankedPicker = (major ?? 0) > 1 || (major === 1 && (minor ?? 0) >= 9);

function shortId(id: string): string {
	return id.slice(id.lastIndexOf("/") + 1).toLowerCase();
}

/** Pi may copy another model's samplingParams when --model isn't found. */
export function matchesPickerId(id: string, apiId: string, tier: unknown): boolean {
	const suffix = tier === "flex" || tier === "priority" ? `-${tier}` : "";
	return id === shortId(apiId) + suffix || id === apiId.toLowerCase() + suffix;
}

/** Derive Pi ids from canonical catalog entries, including on offline restores. */
export function pickerModels(models: ProviderModelConfig[]): ProviderModelConfig[] {
	const counts = new Map<string, number>();
	for (const model of models) {
		const id = shortId(model.id);
		counts.set(id, (counts.get(id) ?? 0) + 1);
	}

	const base = models.map((model) => {
		if (model.type === "classifier" || model.type === "image") return model;
		const short = shortId(model.id);
		// Keep the lab for ambiguous names, independent of catalog order.
		const id = counts.get(short) === 1 ? short : model.id.toLowerCase();
		// Pi merges samplingParams into every Responses request, including
		// compaction and other calls that don't run extension hooks.
		return { ...model, id, samplingParams: { ...model.samplingParams, model: model.id } };
	});
	if (!rankedPicker) return base;

	const ids = new Set(base.map((model) => model.id.toLowerCase()));
	const variants: ProviderModelConfig[] = [];
	for (const model of base) {
		if (model.type === "classifier" || model.type === "image") continue;
		for (const tier of ["flex", "priority"]) {
			const id = `${model.id}-${tier}`;
			if (ids.has(id)) continue;
			variants.push({
				...model,
				id,
				rank: tier === "flex" ? 1 : 2,
				label: tier === "flex" ? "up to 30 min" : "premium",
				samplingParams: { ...model.samplingParams, service_tier: tier },
			});
		}
	}
	return [...base, ...variants];
}

/** Before the first catalog fetch, resolve public short ids without guessing API ids. */
export function seedModels(): ProviderModelConfig[] {
	function seed(id: string, name: string, image: boolean, pricing: SferenceCatalogModel["pricing"]) {
		return fromCatalog({
			id,
			display_name: name,
			context_tokens: 1048576,
			capabilities: { image_input: { supported: image }, thinking: { supported: true } },
			pricing,
		});
	}

	const deepseek = {
		input_per_million_usd: 0.35,
		output_per_million_usd: 1.32,
		cached_input_per_million_usd: 0.03,
	};
	return [
		seed(DEFAULT_MODEL, "DeepSeek V4.1 Flash (1214)", true, deepseek),
		seed("deepseek-ai/DeepSeek-V4.1-Flash", "DeepSeek V4.1 Flash", true, deepseek),
		seed("zai-org/GLM-5.3", "GLM 5.3", false, {
			input_per_million_usd: 1.2,
			output_per_million_usd: 4.2,
			cached_input_per_million_usd: 0.26,
		}),
		seed("zai-org/GLM-5.3-Flash", "GLM 5.3 Flash", true, {
			input_per_million_usd: 0.2,
			output_per_million_usd: 0.6,
			cached_input_per_million_usd: 0.07,
		}),
	];
}
