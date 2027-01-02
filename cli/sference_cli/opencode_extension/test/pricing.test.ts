import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { CatalogPricing } from "../lib/catalog.ts";
import { inOffPeakWindow, ratesFor, scaleRates } from "../lib/pricing.ts";

const offPeak = { start: "22:00", end: "06:00", timezone: "Europe/Berlin", price_factor: 0.5 };
// Europe/Berlin is UTC+1 in December.
const berlinNoon = Date.parse("2026-12-02T11:00:00Z");
const berlin2300 = Date.parse("2026-12-02T22:00:00Z");
const berlin0559 = Date.parse("2026-12-03T04:59:00Z");
const berlin0600 = Date.parse("2026-12-03T05:00:00Z");

/** Prices as `GET /v1/models` publishes them for a model sold on every tier. */
const pricing: CatalogPricing = {
	input_per_million_usd: 0.35,
	output_per_million_usd: 1.32,
	cached_input_per_million_usd: 0.03,
	off_peak: offPeak,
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
};

describe("inOffPeakWindow", () => {
	it("handles a window that wraps midnight, in the window's timezone", () => {
		assert.equal(inOffPeakWindow(offPeak, berlinNoon), false);
		assert.equal(inOffPeakWindow(offPeak, berlin2300), true);
		assert.equal(inOffPeakWindow(offPeak, berlin0559), true);
		assert.equal(inOffPeakWindow(offPeak, berlin0600), false);
	});

	it("handles a same-day window and treats invalid timezone or time as outside", () => {
		assert.equal(inOffPeakWindow({ ...offPeak, start: "10:00", end: "14:00" }, berlinNoon), true);
		assert.equal(inOffPeakWindow({ ...offPeak, start: "10:00", end: "14:00" }, berlin2300), false);
		assert.equal(inOffPeakWindow({ ...offPeak, timezone: "Nowhere/Land" }, berlin2300), false);
		assert.equal(inOffPeakWindow({ ...offPeak, start: "late" }, berlin2300), false);
	});
});

describe("ratesFor", () => {
	it("prices the default tier at list, discounted by the window factor inside the window", () => {
		assert.deepEqual(ratesFor(pricing, "default", berlinNoon), { input: 0.35, output: 1.32, cacheRead: 0.03, cacheWrite: 0 });
		assert.deepEqual(ratesFor(pricing, "default", berlin2300), { input: 0.175, output: 0.66, cacheRead: 0.015, cacheWrite: 0 });
	});

	it("uses the published tier rates outside the window", () => {
		assert.deepEqual(ratesFor(pricing, "flex", berlinNoon), { input: 0.245, output: 0.924, cacheRead: 0.021, cacheWrite: 0 });
		assert.deepEqual(ratesFor(pricing, "priority", berlinNoon), { input: 0.455, output: 1.716, cacheRead: 0.039, cacheWrite: 0 });
	});

	it("switches to the tier's published off-peak rates inside the window", () => {
		assert.deepEqual(ratesFor(pricing, "flex", berlin2300), { input: 0.175, output: 0.66, cacheRead: 0.015, cacheWrite: 0 });
		assert.deepEqual(ratesFor(pricing, "priority", berlin2300), { input: 0.2275, output: 0.858, cacheRead: 0.0195, cacheWrite: 0 });
		assert.equal(ratesFor(pricing, "flex", berlin0600)?.input, 0.245);
	});

	it("never derives a tier's price: a tier without published rates has none", () => {
		const noTiers: CatalogPricing = { input_per_million_usd: 0.35, output_per_million_usd: 1.32, off_peak: offPeak };
		assert.equal(ratesFor(noTiers, "flex", berlinNoon), undefined);
		assert.equal(ratesFor(noTiers, "priority", berlin2300), undefined);
		assert.equal(ratesFor(noTiers, "default", berlinNoon)?.input, 0.35);

		const flexOnly: CatalogPricing = { ...noTiers, tiers: { flex: pricing.tiers!.flex! } };
		assert.equal(ratesFor(flexOnly, "flex", berlinNoon)?.input, 0.245);
		assert.equal(ratesFor(flexOnly, "priority", berlinNoon), undefined);
	});

	it("keeps a tier's regular rates inside the window when it publishes no off-peak rates", () => {
		const noOffPeak: CatalogPricing = {
			...pricing,
			tiers: { flex: { rates: pricing.tiers!.flex!.rates, off_peak_rates: null } },
		};
		assert.equal(ratesFor(noOffPeak, "flex", berlin2300)?.input, 0.245);
	});

	it("ignores a window whose factor is not a discount", () => {
		const listOnly: CatalogPricing = { input_per_million_usd: 0.35, output_per_million_usd: 1.32, off_peak: { ...offPeak, price_factor: 1 } };
		assert.equal(ratesFor(listOnly, "default", berlin2300)?.input, 0.35);
	});

	it("bills input tokens only for a decision model", () => {
		const decision: CatalogPricing = { input_per_million_usd: 0.24, output_per_million_usd: 0, cached_input_per_million_usd: null };
		assert.deepEqual(ratesFor(decision, "default", berlinNoon, true), { input: 0.24, output: 0, cacheRead: 0, cacheWrite: 0 });
	});
});

describe("scaleRates", () => {
	it("scales every rate component by the factor", () => {
		const scaled = scaleRates({ input: 0.35, output: 1.32, cacheRead: 0.03, cacheWrite: 0 }, 0.5);
		assert.ok(Math.abs(scaled.input - 0.175) < 1e-12);
		assert.ok(Math.abs(scaled.output - 0.66) < 1e-12);
		assert.ok(Math.abs(scaled.cacheRead - 0.015) < 1e-12);
		assert.equal(scaled.cacheWrite, 0);
	});
});
