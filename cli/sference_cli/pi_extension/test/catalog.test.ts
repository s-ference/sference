import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fromCatalog, pickerModels, usableEntries } from "../lib/catalog.ts";
import { MAX_OUTPUT_TOKENS } from "../lib/config.ts";

// Shapes as GET /v1/models serves them.
const deepseek = {
	id: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
	display_name: "DeepSeek V4.1 Flash (1017)",
	modality: "text_generation",
	alias_of: null,
	context_tokens: 1048576,
	capabilities: { image_input: { supported: true }, thinking: { supported: true } },
	pricing: {
		input_per_million_usd: 0.35,
		output_per_million_usd: 1.32,
		cached_input_per_million_usd: 0.03,
		off_peak: { start: "22:00", end: "06:00", timezone: "Europe/Berlin", price_factor: 0.5 },
		tiers: {
			flex: {
				rates: { input_per_million_usd: 0.245, output_per_million_usd: 0.924, cached_input_per_million_usd: 0.021 },
				off_peak_rates: { input_per_million_usd: 0.175, output_per_million_usd: 0.66, cached_input_per_million_usd: 0.015 },
			},
			priority: {
				rates: { input_per_million_usd: 0.455, output_per_million_usd: 1.716, cached_input_per_million_usd: 0.039 },
				off_peak_rates: { input_per_million_usd: 0.2275, output_per_million_usd: 0.858, cached_input_per_million_usd: 0.0195 },
			},
		},
	},
};
const glmAlias = {
	id: "zai-org/GLM-5.2",
	modality: "text_generation",
	alias_of: "zai-org/GLM-5.3",
	context_tokens: 1048576,
	capabilities: { thinking: { supported: true } },
};
const clef = {
	id: "Cloudflare/clef",
	display_name: "Clef 27B",
	modality: "decisions",
	context_tokens: 65536,
	capabilities: { image_input: { supported: true }, thinking: { supported: false } },
	pricing: { input_per_million_usd: 0.24, output_per_million_usd: 0, cached_input_per_million_usd: null },
};

describe("fromCatalog: chat", () => {
	it("maps a reasoning model with every effort the API accepts", () => {
		assert.deepEqual(fromCatalog(deepseek), {
			id: deepseek.id,
			name: "DeepSeek V4.1 Flash (1017)",
			api: "openai-responses",
			reasoning: true,
			// max is a valid reasoning.effort; pi only offers xhigh/max when mapped.
			thinkingLevelMap: { xhigh: "xhigh", max: "max" },
			input: ["text", "image"],
			cost: { input: 0.35, output: 1.32, cacheRead: 0.03, cacheWrite: 0 },
			contextWindow: 1048576,
			maxTokens: MAX_OUTPUT_TOKENS,
			// The server applies and clamps the output cap itself.
			compat: { supportsMaxOutputTokens: false },
			// Only the tiers the catalog publishes prices for.
			serviceTiers: ["flex", "priority"],
		});
	});

	it("offers no tier the catalog publishes no prices for", () => {
		const tiersOf = (entry: Parameters<typeof fromCatalog>[0]) => (fromCatalog(entry) as { serviceTiers?: string[] }).serviceTiers;
		assert.deepEqual(tiersOf({ ...deepseek, pricing: { input_per_million_usd: 0.35, output_per_million_usd: 1.32 } }), []);
		assert.deepEqual(tiersOf({ id: "x/unpriced" }), []);
		const flexOnly = { ...deepseek, pricing: { ...deepseek.pricing, tiers: { flex: deepseek.pricing.tiers.flex } } };
		assert.deepEqual(tiersOf(flexOnly), ["flex"]);
	});

	it("never offers thinking off to a model that always reasons", () => {
		// The API 400s on effort "none" for GLM-5.3 and aliases served by it.
		const model = fromCatalog(glmAlias);
		assert.equal(model.type, undefined);
		assert.deepEqual((model as { thinkingLevelMap?: unknown }).thinkingLevelMap, {
			xhigh: "xhigh",
			max: "max",
			off: null,
		});
	});

	it("gives a non-reasoning model no effort levels", () => {
		const model = fromCatalog({ id: "x/plain", capabilities: { thinking: { supported: false } } });
		assert.equal((model as { reasoning?: boolean }).reasoning, false);
		assert.equal("thinkingLevelMap" in model, false);
	});

	it("clamps the output cap to the context window", () => {
		const model = fromCatalog({ id: "x/small", context_tokens: 8192 });
		assert.equal((model as { maxTokens?: number }).maxTokens, 8192);
		const published = fromCatalog({ id: "x/big", context_tokens: 1_000_000, max_output_tokens: 65536 });
		assert.equal((published as { maxTokens?: number }).maxTokens, 65536);
	});
});

describe("fromCatalog: decisions", () => {
	it("maps a decision model to a System One classifier with sference's image format", () => {
		assert.deepEqual(fromCatalog(clef), {
			type: "classifier",
			id: "Cloudflare/clef",
			name: "Clef 27B",
			api: "typesafe-system-one",
			input: ["text", "image"],
			cost: { input: 0.24, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 65536,
			compat: { imageInput: "images", sendImageOptInHeader: false },
		});
	});
});

describe("usableEntries", () => {
	const now = Date.parse("2026-12-02T12:00:00Z");

	it("keeps chat and decision models, drops aliases, other modalities, and retired ones", () => {
		const ids = usableEntries(
			{
				data: [
					deepseek,
					clef,
					// The same deployment under another name: listed once, under its target.
					glmAlias,
					{ id: "x/embed", modality: "embeddings" },
					{ id: "x/old", retires_on: "2026-11-01" },
					{ id: "x/later", retires_on: "2027-01-01" },
					{ modality: "text_generation" },
					"junk",
				],
			},
			now,
		).map((entry) => entry.id);
		assert.deepEqual(ids, [deepseek.id, clef.id, "x/later"]);
	});

	it("tolerates a payload without data", () => {
		assert.deepEqual(usableEntries({}), []);
	});
});

describe("pickerModels", () => {
	it("disambiguates identical short ids and never shadows a real model with a tier suffix", () => {
		const models = pickerModels(
			["one/Chat", "two/chat", "three/Other", "three/Other-Flex"].map((id) => fromCatalog({ id })),
		);
		const ids = models.map((m) => m.id);
		assert.equal(ids.length, new Set(ids).size);
		assert.ok(!ids.includes("chat"));
		for (const [id, wire] of [["one/chat", "one/Chat"], ["two/chat", "two/chat"], ["other-flex", "three/Other-Flex"]]) {
			const model = models.find((m) => m.id === id);
			assert.ok(model && "samplingParams" in model);
			assert.equal(model.samplingParams?.model, wire);
			assert.equal(model.samplingParams?.service_tier, undefined);
		}
	});
});
