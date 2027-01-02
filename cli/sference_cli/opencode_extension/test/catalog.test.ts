import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { catalogModels, fromCatalog, usableEntries } from "../lib/catalog.ts";
import { DECISION_PACKAGE, MAX_OUTPUT_TOKENS, PROVIDER_ID } from "../lib/config.ts";

const berlinNoon = Date.parse("2026-12-02T11:00:00Z");
const berlin2300 = Date.parse("2026-12-02T22:00:00Z");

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

describe("fromCatalog", () => {
	it("maps a thinking chat model with all accepted effort variants and cache affinity", () => {
		const model = fromCatalog(deepseek, { pickerId: "deepseek-v4.1-flash-1017", now: berlinNoon });
		assert.equal(model.id, "deepseek-v4.1-flash-1017");
		assert.equal(model.modelID, deepseek.id);
		assert.equal(model.providerID, PROVIDER_ID);
		assert.equal(model.type, "chat");
		assert.equal(model.name, "DeepSeek V4.1 Flash (1017)");
		assert.deepEqual(model.compatibility, { supportsPromptCacheKey: true });
		assert.deepEqual(model.capabilities, { tools: true, input: ["text", "image"], output: ["text"] });
		assert.deepEqual(
			model.variants.map((v) => [v.id, v.settings?.reasoningEffort]),
			[
				["none", "none"],
				["low", "low"],
				["medium", "medium"],
				["high", "high"],
				["xhigh", "xhigh"],
				["max", "max"],
			],
		);
		assert.deepEqual(model.cost, [{ input: 0.35, output: 1.32, cache: { read: 0.03, write: 0 } }]);
		assert.deepEqual(model.limit, { context: 1048576, output: MAX_OUTPUT_TOKENS });
	});

	it("omits effort 'none' for models that always reason", () => {
		const model = fromCatalog(glmAlias, { now: berlinNoon });
		assert.deepEqual(
			model.variants.map((v) => v.id),
			["low", "medium", "high", "xhigh", "max"],
		);
	});

	it("gives a non-reasoning model no variants and clamps output to context window", () => {
		const model = fromCatalog({ id: "x/small", context_tokens: 8192, capabilities: { thinking: { supported: false } } });
		assert.deepEqual(model.variants, []);
		assert.equal(model.limit.output, 8192);
	});

	it("maps a decision model to System One with root image input", () => {
		const model = fromCatalog(clef, { now: berlinNoon });
		assert.equal(model.id, "Cloudflare/clef");
		assert.equal(model.modelID, "Cloudflare/clef");
		assert.equal(model.type, "decision");
		assert.equal(model.package, DECISION_PACKAGE);
		assert.deepEqual(model.compatibility, { mediaInput: "root" });
		assert.deepEqual(model.capabilities, { tools: false, input: ["text", "image"], output: ["text"] });
		assert.deepEqual(model.cost, [{ input: 0.24, output: 0, cache: { read: 0, write: 0 } }]);
		assert.deepEqual(model.variants, []);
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

describe("catalogModels", () => {
	it("disambiguates identical short ids and never shadows a real model with a tier suffix", () => {
		const models = catalogModels(
			["one/Chat", "two/chat", "three/Other", "three/Other-Flex"].map((id) => ({ id })),
			berlinNoon,
		);
		const ids = models.map((m) => m.id);
		assert.equal(ids.length, new Set(ids).size);
		assert.ok(!ids.includes("chat" as never));
		for (const [id, wire] of [
			["one/chat", "one/Chat"],
			["two/chat", "two/chat"],
			["other-flex", "three/Other-Flex"],
		]) {
			const model = models.find((m) => m.id === id);
			assert.ok(model, id);
			assert.equal(model.modelID, wire);
			assert.equal(model.body?.service_tier, undefined);
		}
	});

	it("generates flex and priority speed variants with tier pricing and disables timeouts on flex", () => {
		const models = catalogModels([deepseek, clef], berlin2300);
		const base = models.find((m) => m.id === "deepseek-v4.1-flash-1017")!;
		const flex = models.find((m) => m.id === "deepseek-v4.1-flash-1017-flex")!;
		const priority = models.find((m) => m.id === "deepseek-v4.1-flash-1017-priority")!;
		const decision = models.find((m) => m.id === "Cloudflare/clef")!;

		// Decision models do not get flex/priority variants.
		assert.equal(models.length, 4);
		assert.equal(decision.type, "decision");

		// Flex and priority point at the canonical wire id and link back via speed metadata.
		assert.equal(flex.modelID, deepseek.id);
		assert.deepEqual(flex.body, { service_tier: "flex" });
		assert.deepEqual(flex.experimental?.speed, { base: base.id, id: "flex", faster: false });
		assert.equal(flex.settings?.timeout, false);
		assert.equal(flex.settings?.headerTimeout, false);
		assert.equal(flex.settings?.chunkTimeout, false);

		assert.equal(priority.modelID, deepseek.id);
		assert.deepEqual(priority.body, { service_tier: "priority" });
		assert.deepEqual(priority.experimental?.speed, { base: base.id, id: "priority", faster: true });

		// At berlin2300 each variant carries the off-peak rates the catalog
		// published for its tier (the base model: list x the window's factor).
		assert.ok(Math.abs(base.cost[0]!.input - 0.175) < 1e-12);
		assert.ok(Math.abs(flex.cost[0]!.input - 0.175) < 1e-12);
		assert.ok(Math.abs(priority.cost[0]!.input - 0.2275) < 1e-12);
		const atNoon = catalogModels([deepseek, clef], berlinNoon);
		const flexNoon = atNoon.find((m) => m.id === "deepseek-v4.1-flash-1017-flex")!;
		const priorityNoon = atNoon.find((m) => m.id === "deepseek-v4.1-flash-1017-priority")!;
		assert.ok(Math.abs(flexNoon.cost[0]!.input - 0.245) < 1e-12);
		assert.ok(Math.abs(priorityNoon.cost[0]!.input - 0.455) < 1e-12);
	});

	it("offers no tier variant the catalog publishes no prices for", () => {
		const unpriced = { ...deepseek, pricing: { input_per_million_usd: 0.35, output_per_million_usd: 1.32 } };
		assert.deepEqual(
			catalogModels([unpriced], berlinNoon).map((m) => m.id),
			["deepseek-v4.1-flash-1017"],
		);
		const flexOnly = { ...deepseek, pricing: { ...deepseek.pricing, tiers: { flex: deepseek.pricing.tiers.flex } } };
		assert.deepEqual(
			catalogModels([flexOnly], berlinNoon).map((m) => m.id),
			["deepseek-v4.1-flash-1017", "deepseek-v4.1-flash-1017-flex"],
		);
	});
});
