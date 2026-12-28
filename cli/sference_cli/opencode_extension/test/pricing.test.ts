import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { inOffPeakWindow, priceFactor, scaleRates } from "../lib/pricing.ts";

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

	it("handles a same-day window and treats invalid timezone or time as outside", () => {
		assert.equal(inOffPeakWindow({ ...offPeak, start: "10:00", end: "14:00" }, berlinNoon), true);
		assert.equal(inOffPeakWindow({ ...offPeak, start: "10:00", end: "14:00" }, berlin2300), false);
		assert.equal(inOffPeakWindow({ ...offPeak, timezone: "Nowhere/Land" }, berlin2300), false);
		assert.equal(inOffPeakWindow({ ...offPeak, start: "late" }, berlin2300), false);
	});
});

describe("priceFactor", () => {
	it("combines flex, priority, and off-peak per sference billing rules", () => {
		assert.equal(priceFactor({ servedTier: "default", offPeak, requestedAt: berlinNoon }), 1);
		assert.equal(priceFactor({ servedTier: "flex", requestedAt: berlinNoon, flexFactor: 0.7 }), 0.7);
		assert.equal(priceFactor({ servedTier: "priority", requestedAt: berlinNoon, priorityFactor: 1.3 }), 1.3);
		// Flex and off-peak do not stack: the lower factor wins.
		assert.equal(priceFactor({ servedTier: "flex", offPeak, requestedAt: berlin2300, flexFactor: 0.7 }), 0.5);
		assert.equal(
			priceFactor({ servedTier: "flex", offPeak: { ...offPeak, price_factor: 0.8 }, requestedAt: berlin2300, flexFactor: 0.7 }),
			0.7,
		);
		// Priority is a premium, so it multiplies with off-peak.
		assert.equal(priceFactor({ servedTier: "priority", offPeak, requestedAt: berlin2300, priorityFactor: 1.3 }), 0.65);
		// A non-discount off-peak factor is ignored.
		assert.equal(priceFactor({ offPeak: { ...offPeak, price_factor: 1 }, requestedAt: berlin2300 }), 1);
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
