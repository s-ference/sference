/**
 * Mapping from sference's `GET /v1/models` catalog to OpenCode `Model.Info` entries.
 *
 * Picker ids (short lowercase chat ids) and tier speed variants (`-flex`,
 * `-priority`) are derived locally, never stored in the API catalog.
 */

import { Model, Provider } from "@opencode/plugin";

import { DECISION_PACKAGE, DEFAULT_MODEL, MAX_OUTPUT_TOKENS, PROVIDER_ID } from "./config.ts";
import { ratesFor, type Rates, scaleRates } from "./pricing.ts";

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

export interface CatalogPricing {
	input_per_million_usd?: number | null;
	output_per_million_usd?: number | null;
	cached_input_per_million_usd?: number | null;
	off_peak?: OffPeak | null;
	/** Prices by service tier; a tier the model is not sold on is absent. */
	tiers?: { flex?: TierPrices | null; priority?: TierPrices | null } | null;
}

/** One entry of the `GET /v1/models` response (the fields this plugin reads). */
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
 * Reasoning-effort levels sference's `/v1/responses` accepts.
 * `none` disables thinking; models that always reason omit it.
 */
const THINKING_EFFORT_LEVELS = ["none", "low", "medium", "high", "xhigh", "max"] as const;

const SFERENCE_PROVIDER_ID = Provider.ID.make(PROVIDER_ID);

/**
 * The GLM-5.3 family always reasons and the API answers `reasoning.effort:
 * "none"` with a 400. `/v1/models` has no field for it yet, so mirror the API's
 * rule: the id, or the id an alias dispatches to (GLM-5.2 is served by 5.3
 * weights).
 */
export function alwaysReasons(model: SferenceCatalogModel): boolean {
	return [model.id, model.alias_of ?? ""].some((id) => id.toLowerCase().includes("glm-5.3"));
}

export function isAlias(model: SferenceCatalogModel): boolean {
	return typeof model.alias_of === "string" && model.alias_of.trim().length > 0;
}

export function isRetired(model: SferenceCatalogModel, now: number = Date.now()): boolean {
	if (!model.retires_on) return false;
	const retiredAt = Date.parse(model.retires_on);
	return Number.isFinite(retiredAt) && retiredAt <= now;
}

/** Whether OpenCode can use the entry: chat and decisions models only. */
export function isSupported(model: SferenceCatalogModel): boolean {
	const modality = model.modality ?? "text_generation";
	return Boolean(model.id) && (modality === "text_generation" || modality === "decisions");
}

function imageInput(model: SferenceCatalogModel): string[] {
	return model.capabilities?.image_input?.supported ? ["text", "image"] : ["text"];
}

export function shortId(id: string): string {
	return id.slice(id.lastIndexOf("/") + 1).toLowerCase();
}

/** The tiers a chat model is sold on, as the catalog publishes prices for them. */
export function publishedTiers(entry: SferenceCatalogModel): Array<"flex" | "priority"> {
	const tiers = entry.pricing?.tiers;
	return (["flex", "priority"] as const).filter((tier) => Boolean(tiers?.[tier]?.rates));
}

function toCost(rates: Rates | undefined): Model.Cost {
	const cost = rates ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	return {
		input: cost.input as Model.Cost["input"],
		output: cost.output as Model.Cost["output"],
		cache: {
			read: cost.cacheRead as Model.Cost["cache"]["read"],
			write: cost.cacheWrite as Model.Cost["cache"]["write"],
		},
	};
}

function thinkingVariants(entry: SferenceCatalogModel): Model.Variant[] {
	if (!(entry.capabilities?.thinking?.supported ?? false)) return [];
	const skipNone = alwaysReasons(entry);
	return THINKING_EFFORT_LEVELS.filter((level) => !(skipNone && level === "none")).map((level) => ({
		id: Model.VariantID.make(level),
		settings: { reasoningEffort: level },
	}));
}

/** The live, non-retired, non-alias, OpenCode-usable entries of a `/v1/models` payload. */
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

/**
 * Map one catalog entry to an OpenCode `Model.Info` (chat or decision).
 * `pickerId` overrides the visible `id` while `modelID` stays the wire API id.
 */
export function fromCatalog(
	entry: SferenceCatalogModel,
	options: { pickerId?: string; now?: number } = {},
): Model.Info {
	const now = options.now ?? Date.now();
	const contextWindow = entry.context_tokens ?? FALLBACK_CONTEXT_WINDOW;
	const name = entry.display_name || entry.id;
	const wireId = Model.ID.make(entry.id);

	if (entry.modality === "decisions") {
		const id = Model.ID.make(options.pickerId ?? entry.id);
		return {
			...Model.Info.default(SFERENCE_PROVIDER_ID, id),
			id,
			modelID: wireId,
			type: "decision",
			name,
			package: DECISION_PACKAGE,
			compatibility: { mediaInput: "root" },
			capabilities: {
				tools: false,
				input: imageInput(entry),
				output: ["text"],
			},
			variants: [],
			cost: [toCost(ratesFor(entry.pricing, "default", now, true))],
			limit: {
				context: contextWindow,
				output: Math.min(entry.max_output_tokens ?? MAX_OUTPUT_TOKENS, contextWindow),
			},
		};
	}

	const id = Model.ID.make(options.pickerId ?? entry.id);
	return {
		...Model.Info.default(SFERENCE_PROVIDER_ID, id),
		id,
		modelID: wireId,
		type: "chat",
		name,
		compatibility: { supportsPromptCacheKey: true },
		capabilities: {
			tools: true,
			input: imageInput(entry),
			output: ["text"],
		},
		variants: thinkingVariants(entry),
		cost: [toCost(ratesFor(entry.pricing, "default", now))],
		limit: {
			context: contextWindow,
			output: Math.min(entry.max_output_tokens ?? MAX_OUTPUT_TOKENS, contextWindow),
		},
	};
}

/**
 * Derive OpenCode picker models from canonical catalog entries:
 *   - Chat models get short lowercase ids (disambiguated with lab prefix on collision)
 *     plus `-flex` and `-priority` speed variants (unless shadowed by a real model).
 *   - Decision models keep their canonical catalog ids.
 */
export function catalogModels(
	entries: readonly SferenceCatalogModel[],
	now: number = Date.now(),
): Model.Info[] {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		if (entry.modality === "decisions") continue;
		const short = shortId(entry.id);
		counts.set(short, (counts.get(short) ?? 0) + 1);
	}

	const baseModels: Array<{ entry: SferenceCatalogModel; model: Model.Info }> = [];
	for (const entry of entries) {
		if (entry.modality === "decisions") {
			baseModels.push({ entry, model: fromCatalog(entry, { now }) });
			continue;
		}
		const short = shortId(entry.id);
		// Keep the lab for ambiguous names, independent of catalog order.
		const pickerId = counts.get(short) === 1 ? short : entry.id.toLowerCase();
		baseModels.push({ entry, model: fromCatalog(entry, { pickerId, now }) });
	}

	const taken = new Set(baseModels.map(({ model }) => model.id.toLowerCase()));
	const variants: Model.Info[] = [];

	for (const { entry, model } of baseModels) {
		if (model.type === "decision") continue;
		// Only tiers the catalog publishes prices for; the others are not for sale.
		for (const tier of publishedTiers(entry)) {
			const id = `${model.id}-${tier}`;
			if (taken.has(id)) continue;
			variants.push({
				...model,
				id: Model.ID.make(id),
				name: tier === "flex" ? `${model.name} (Flex)` : `${model.name} (Priority)`,
				body: { ...model.body, service_tier: tier },
				// Flex requests can queue up to 30 min while the server sends SSE keepalives.
				...(tier === "flex"
					? { settings: { ...model.settings, timeout: false, headerTimeout: false, chunkTimeout: false } }
					: {}),
				cost: [toCost(ratesFor(entry.pricing, tier, now))],
				experimental: {
					...model.experimental,
					speed: {
						base: model.id,
						id: tier,
						faster: tier === "priority",
					},
				},
			});
		}
	}

	return [...baseModels.map(({ model }) => model), ...variants];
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
