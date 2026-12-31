import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { SferenceCatalogModel } from "../lib/catalog.ts";
import { costFor, inOffPeakWindow, priceFactor, publishedTierRates, ratesFrom } from "../lib/pricing.ts";

const offPeak = { start: "22:00", end: "06:00", timezone: "Europe/Berlin", price_factor: 0.5 };
// Europe/Berlin is UTC+1 in December.
const berlinNoon = Date.parse("2026-12-02T11:00:00Z");
const berlin2300 = Date.parse("2026-12-02T22:00:00Z");
const berlin0559 = Date.parse("2026-12-03T04:59:00Z");
const berlin0600 = Date.parse("2026-12-03T05:00:00Z");

describe("inOffPeakWindow", () => {
	it("handles a window that wraps midnight, in the window's timezone", () => {
		assert.equal(inOffPeakWindow(offPeak, berlinNoon), false);
		assert.equal(inOffPeakWindow(offPeak, berlin2300), true);
		assert.equal(inOffPeakWindow(offPeak, berlin0559), true);
		assert.equal(inOffPeakWindow(offPeak, berlin0600), false);
	});

	it("handles a same-day window", () => {
		const day = { ...offPeak, start: "10:00", end: "14:00" };
		assert.equal(inOffPeakWindow(day, berlinNoon), true);
		assert.equal(inOffPeakWindow(day, berlin2300), false);
	});

	it("treats an unknown timezone or malformed times as outside the window", () => {
		assert.equal(inOffPeakWindow({ ...offPeak, timezone: "Nowhere/Land" }, berlin2300), false);
		assert.equal(inOffPeakWindow({ ...offPeak, start: "late" }, berlin2300), false);
	});
});

describe("priceFactor", () => {
	it("is list price on the default tier outside off-peak", () => {
		assert.equal(priceFactor({ servedTier: "default", offPeak, requestedAt: berlinNoon }), 1);
	});

	it("uses the flex factor only when flex was actually served", () => {
		assert.equal(priceFactor({ servedTier: "flex", requestedAt: berlinNoon, flexFactor: 0.7 }), 0.7);
		assert.equal(priceFactor({ servedTier: undefined, requestedAt: berlinNoon, flexFactor: 0.7 }), 1);
	});

	it("prices priority at its premium, and only when priority was served", () => {
		assert.equal(priceFactor({ servedTier: "priority", requestedAt: berlinNoon, priorityFactor: 1.3 }), 1.3);
		assert.equal(priceFactor({ servedTier: undefined, requestedAt: berlinNoon, priorityFactor: 1.3 }), 1);
		assert.equal(priceFactor({ servedTier: "default", requestedAt: berlinNoon, priorityFactor: 1.3 }), 1);
	});

	it("multiplies the priority premium with off-peak (unlike flex, which takes the lower)", () => {
		// Priority is a premium, not a discount, so it stacks with off-peak.
		assert.equal(
			priceFactor({ servedTier: "priority", offPeak, requestedAt: berlin2300, priorityFactor: 1.3 }),
			0.65,
		);
		// An off-peak factor that is not a discount is ignored.
		assert.equal(
			priceFactor({
				servedTier: "priority",
				offPeak: { ...offPeak, price_factor: 1 },
				requestedAt: berlin2300,
				priorityFactor: 1.3,
			}),
			1.3,
		);
	});

	it("does not stack flex with off-peak: the lower factor wins", () => {
		assert.equal(
			priceFactor({ servedTier: "flex", offPeak, requestedAt: berlin2300, flexFactor: 0.7 }),
			0.5,
		);
		assert.equal(
			priceFactor({
				servedTier: "flex",
				offPeak: { ...offPeak, price_factor: 0.8 },
				requestedAt: berlin2300,
				flexFactor: 0.7,
			}),
			0.7,
		);
	});

	it("ignores an off-peak factor that is not a discount", () => {
		assert.equal(
			priceFactor({ offPeak: { ...offPeak, price_factor: 1 }, requestedAt: berlin2300 }),
			1,
		);
	});
});

describe("costFor", () => {
	it("prices every component per million tokens and scales by the factor", () => {
		const cost = costFor(
			{ input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 0 },
			{ input: 0.35, output: 1.32, cacheRead: 0.03, cacheWrite: 0 },
			0.5,
		);
		assert.ok(Math.abs(cost.input - 0.175) < 1e-12);
		assert.ok(Math.abs(cost.output - 0.33) < 1e-12);
		assert.ok(Math.abs(cost.cacheRead - 0.03) < 1e-12);
		assert.equal(cost.cacheWrite, 0);
		assert.ok(Math.abs(cost.total - 0.535) < 1e-12);
	});
});

describe("published tier rates", () => {
	const rates = {
		flex: { input_per_million_usd: 0.84, output_per_million_usd: 2.94, cached_input_per_million_usd: 0.182 },
		priority: { input_per_million_usd: 1.56, output_per_million_usd: 5.46, cached_input_per_million_usd: 0.338 },
		batch: { input_per_million_usd: 0.6, output_per_million_usd: 2.1, cached_input_per_million_usd: 0.13 },
	};
	const nightRates = {
		flex: { ...rates.flex, input_per_million_usd: 0.6, output_per_million_usd: 2.1, cached_input_per_million_usd: 0.13 },
		priority: { ...rates.priority, input_per_million_usd: 0.78, output_per_million_usd: 2.73, cached_input_per_million_usd: 0.169 },
	};
	const tiers = {
		flex: { rates: rates.flex, off_peak_rates: nightRates.flex },
		priority: { rates: rates.priority, off_peak_rates: nightRates.priority },
		// Batch is never discounted off-peak: no off_peak_rates published.
		batch: { rates: rates.batch, off_peak_rates: null },
	};
	const tokens = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 };
	const sum = (r: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
		r.input + r.output + r.cacheRead;

	it("charges published rates as is, by arrival time: off-peak set at night, standard by day", () => {
		const day = publishedTierRates(tiers, "flex", offPeak, berlinNoon);
		const night = publishedTierRates(tiers, "flex", offPeak, berlin2300);
		assert.ok(day && night);
		assert.ok(Math.abs(costFor(tokens, ratesFrom(day), 1).total - 3.962) < 1e-12);
		assert.ok(Math.abs(costFor(tokens, ratesFrom(night), 1).total - 2.83) < 1e-12);
	});

	it("uses published priority off-peak rates inside the window (already discounted, never twice)", () => {
		const night = publishedTierRates(tiers, "priority", offPeak, berlin2300);
		assert.ok(night);
		const cost = costFor(tokens, ratesFrom(night), 1);
		assert.ok(Math.abs(cost.total - (0.78 + 2.73 + 0.169)) < 1e-12);
	});

	it("does not select batch prices by served tier: batch is a separate request dimension", () => {
		assert.equal(publishedTierRates(tiers, "default", offPeak, berlin2300), undefined);
		// And batch publishes no off-peak set, since it is never discounted in the window.
		assert.equal(tiers.batch.off_peak_rates, null);
	});

	it("falls back to list x priceFactor() when the tier is not published", () => {
		assert.equal(publishedTierRates(tiers, "default", offPeak, berlin2300), undefined);
		assert.equal(publishedTierRates(undefined, "flex", offPeak, berlin2300), undefined);
		assert.equal(publishedTierRates({}, "priority", offPeak, berlin2300), undefined);
	});

	it("reads the keys exactly as GET /v1/models publishes them", () => {
		// A verbatim entry (snake_case, like `off_peak` and `price_factor`): the extension does
		// no key conversion, so a camelCase read would silently fall back to daytime rates.
		const entry = {
			id: "zai-org/GLM-5.3",
			pricing: {
				input_per_million_usd: 1.2,
				off_peak: { start: "22:00", end: "06:00", timezone: "Europe/Berlin", price_factor: 0.5 },
				tiers: {
					flex: {
						rates: { input_per_million_usd: 0.84, output_per_million_usd: 2.94, cached_input_per_million_usd: 0.182 },
						off_peak_rates: { input_per_million_usd: 0.6, output_per_million_usd: 2.1, cached_input_per_million_usd: 0.13 },
					},
					priority: {
						rates: { input_per_million_usd: 1.56, output_per_million_usd: 5.46, cached_input_per_million_usd: 0.338 },
						off_peak_rates: { input_per_million_usd: 0.78, output_per_million_usd: 2.73, cached_input_per_million_usd: 0.169 },
					},
				},
			},
		} satisfies SferenceCatalogModel;
		const flex = publishedTierRates(entry.pricing!.tiers!, "flex", entry.pricing!.off_peak!, berlin2300);
		assert.ok(flex);
		assert.equal(flex.input_per_million_usd, 0.6);
		const priority = publishedTierRates(entry.pricing!.tiers!, "priority", entry.pricing!.off_peak!, berlin2300);
		assert.ok(priority);
		assert.equal(priority.output_per_million_usd, 2.73);
		const day = publishedTierRates(entry.pricing!.tiers!, "flex", entry.pricing!.off_peak!, berlinNoon);
		assert.ok(day);
		assert.equal(day.input_per_million_usd, 0.84);
	});

	it("a tier with no off-peak set is not discounted by the window", () => {
		const only = { flex: { rates: rates.flex } };
		const r = publishedTierRates(only, "flex", offPeak, berlin2300);
		assert.ok(r);
		assert.ok(Math.abs(sum(ratesFrom(r)) - (0.84 + 2.94 + 0.182)) < 1e-12);
	});
});
