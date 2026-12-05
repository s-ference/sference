import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { costFor, inOffPeakWindow, priceFactor } from "../lib/pricing.ts";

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
