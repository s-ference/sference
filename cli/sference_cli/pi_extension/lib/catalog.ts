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

/** Per-1M-token USD rates as the catalog publishes them. */
export interface PublishedRates {
	input_per_million_usd?: number;
	output_per_million_usd?: number;
	cached_input_per_million_usd?: number | null;
}

/** One service tier's complete prices: the catalog already applied every multiplier. */
export interface TierPrices {
	/** Rates for a request arriving outside the model's off-peak window. */
	rates: PublishedRates;
	/** Rates for one arriving inside it; null when the tier is not discounted off-peak. */
	off_peak_rates: PublishedRates | null;
}

export type CatalogPricing = {
	input_per_million_usd?: number | null;
	output_per_million_usd?: number | null;
	cached_input_per_million_usd?: number | null;
	off_peak?: OffPeak | null;
	/** Prices by service tier; a tier the model is not sold on is absent. */
	tiers?: { flex?: TierPrices | null; priority?: TierPrices | null; batch?: TierPrices | null } | null;
};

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
	pricing?: CatalogPricing;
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

/** An alias is the same deployment under another name; the picker lists the target once. */
export function isAlias(model: SferenceCatalogModel): boolean {
	return typeof model.alias_of === "string" && model.alias_of.trim().length > 0;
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
		// Which tiers the catalog sells this model on; pickerModels offers only these.
		serviceTiers: publishedTiers(model),
	} as ProviderModelConfig;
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
			!isAlias(entry as SferenceCatalogModel) &&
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
/**
 * Extension-owned marker on a chat model config: the tiers the catalog
 * sells it on. It lives in pi's persisted catalog (the extension owns that
 * entry, so the field round-trips), so the picker derives the same variants
 * from a stored catalog as from a live fetch.
 */
export interface SferenceModelTiers {
	serviceTiers?: Array<"flex" | "priority">;
}

/** The tiers a chat model is sold on, as the catalog publishes prices for them. */
export function publishedTiers(model: SferenceCatalogModel): Array<"flex" | "priority"> {
	const tiers = model.pricing?.tiers;
	return (["flex", "priority"] as const).filter((tier) => Boolean(tiers?.[tier]?.rates));
}

/** The tiers a picker entry offers: only those the catalog publishes prices for. */
export function tiersOf(model: ProviderModelConfig): Array<"flex" | "priority"> {
	return (model as SferenceModelTiers).serviceTiers ?? [];
}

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
		// Only tiers the catalog publishes prices for (see ratesFor); the
		// others are not for sale.
		for (const tier of tiersOf(model)) {
			const id = `${model.id}-${tier}`;
			if (ids.has(id)) continue;
			variants.push({
				...model,
				id,
				rank: tier === "flex" ? 1 : 2,
				label: tier === "flex" ? "up to 30 min" : "premium",
				samplingParams: { ...model.samplingParams, service_tier: tier },
			} as ProviderModelConfig);
		}
	}
	return [...base, ...variants];
}

/**
 * A snapshot of `GET /v1/models` taken on 2027-01-02, trimmed to the fields
 * `fromCatalog` reads and to the entries `usableEntries` keeps (no aliases or
 * retired models). Before the first live fetch it makes the public models, and
 * the tiers the catalog sells them on, pickable at their published prices; a
 * fetch replaces it. To refresh it, paste a live payload's usable entries.
 */
/** Published prices of the GLM 5.3 Flash in the snapshot: list, off-peak window, flex and priority. */
const glmFlashPricing: SferenceCatalogModel["pricing"] = {
		cached_input_per_million_usd: 0.07,
		input_per_million_usd: 0.2,
		off_peak: {
			end: "06:00",
			price_factor: 0.5,
			start: "22:00",
			timezone: "Europe/Berlin"
		},
		output_per_million_usd: 0.6,
		tiers: {
			flex: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.035,
					input_per_million_usd: 0.1,
					output_per_million_usd: 0.3
				},
				rates: {
					cached_input_per_million_usd: 0.049,
					input_per_million_usd: 0.14,
					output_per_million_usd: 0.42
				}
			},
			priority: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.0455,
					input_per_million_usd: 0.13,
					output_per_million_usd: 0.39
				},
				rates: {
					cached_input_per_million_usd: 0.091,
					input_per_million_usd: 0.26,
					output_per_million_usd: 0.78
				}
			}
		}
	};

/** Published prices of the GLM 5.4 in the snapshot: list, off-peak window, flex and priority. */
const glmPricing: SferenceCatalogModel["pricing"] = {
		cached_input_per_million_usd: 0.26,
		input_per_million_usd: 1.2,
		off_peak: {
			end: "06:00",
			price_factor: 0.5,
			start: "22:00",
			timezone: "Europe/Berlin"
		},
		output_per_million_usd: 4.2,
		tiers: {
			flex: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.13,
					input_per_million_usd: 0.6,
					output_per_million_usd: 2.1
				},
				rates: {
					cached_input_per_million_usd: 0.182,
					input_per_million_usd: 0.84,
					output_per_million_usd: 2.94
				}
			},
			priority: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.169,
					input_per_million_usd: 0.78,
					output_per_million_usd: 2.73
				},
				rates: {
					cached_input_per_million_usd: 0.338,
					input_per_million_usd: 1.56,
					output_per_million_usd: 5.46
				}
			}
		}
	};

/** Published prices of the DeepSeek V4.1 Flash models in the snapshot: list, off-peak window, flex and priority. */
const deepseekPricing: SferenceCatalogModel["pricing"] = {
		cached_input_per_million_usd: 0.03,
		input_per_million_usd: 0.35,
		off_peak: {
			end: "06:00",
			price_factor: 0.5,
			start: "22:00",
			timezone: "Europe/Berlin"
		},
		output_per_million_usd: 1.32,
		tiers: {
			flex: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.015,
					input_per_million_usd: 0.175,
					output_per_million_usd: 0.66
				},
				rates: {
					cached_input_per_million_usd: 0.021,
					input_per_million_usd: 0.245,
					output_per_million_usd: 0.924
				}
			},
			priority: {
				off_peak_rates: {
					cached_input_per_million_usd: 0.0195,
					input_per_million_usd: 0.2275,
					output_per_million_usd: 0.858
				},
				rates: {
					cached_input_per_million_usd: 0.039,
					input_per_million_usd: 0.455,
					output_per_million_usd: 1.716
				}
			}
		}
	};

/** The seed as pi model configs; `pickerModels` adds the published tier variants. */
export function seedModels(): ProviderModelConfig[] {
	return seedEntries().map((entry) => fromCatalog(entry));
}

export function seedEntries(): SferenceCatalogModel[] {
	return [
		{
			id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
			display_name: "DeepSeek V4.1 Flash (1214)",
			modality: "text_generation",
			alias_of: null,
			context_tokens: 1048576,
			capabilities: { image_input: { supported: true }, thinking: { supported: true } },
			pricing: deepseekPricing,
		},
		{
			id: "zai-org/GLM-5.3-Flash",
			display_name: "GLM 5.3 Flash",
			modality: "text_generation",
			alias_of: null,
			context_tokens: 1048576,
			capabilities: { image_input: { supported: true }, thinking: { supported: true } },
			pricing: glmFlashPricing,
		},
		{
			id: "zai-org/GLM-5.4",
			display_name: "GLM 5.4",
			modality: "text_generation",
			alias_of: null,
			context_tokens: 1048576,
			capabilities: { image_input: { supported: true }, thinking: { supported: true } },
			pricing: glmPricing,
		},
		{
			id: "Cloudflare/clef",
			display_name: "Clef 27B",
			modality: "decisions",
			alias_of: null,
			context_tokens: 65536,
			capabilities: { image_input: { supported: true }, thinking: { supported: false } },
			pricing: { input_per_million_usd: 0.24, output_per_million_usd: 0, cached_input_per_million_usd: null },
		},
		{
			id: "baselabs/mammoth-1",
			display_name: "Mammoth 1 27B",
			modality: "decisions",
			alias_of: null,
			context_tokens: 16384,
			capabilities: { image_input: { supported: true }, thinking: { supported: false } },
			pricing: { input_per_million_usd: 0.1, output_per_million_usd: 0, cached_input_per_million_usd: null },
		},
	];
}
