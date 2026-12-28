/**
 * Pricing helpers for sference tiers and off-peak windows.
 *
 * sference bills:
 *   - flex at `FLEX_PRICE_FACTOR` (0.7x) of list price;
 *   - priority at `PRIORITY_PRICE_FACTOR` (1.3x), a premium for being
 *     scheduled ahead of default traffic;
 *   - off-peak at the catalog's `off_peak.price_factor` for requests that
 *     arrive inside the window;
 *   - flex and off-peak do not stack: the lower factor wins. Priority is a
 *     premium, not a discount, so it multiplies with the off-peak factor.
 */

import type { OffPeak } from "./catalog.ts";
import { FLEX_PRICE_FACTOR, PRIORITY_PRICE_FACTOR } from "./config.ts";

export interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function minutesOfDay(hhmm: string): number | undefined {
	const match = /^(\d{1,2}):(\d{2})$/u.exec(hhmm.trim());
	if (!match) return undefined;
	return Number(match[1]) * 60 + Number(match[2]);
}

/** Whether `at` falls in the off-peak window, evaluated in the window's own timezone. */
export function inOffPeakWindow(offPeak: OffPeak, at: number): boolean {
	const start = minutesOfDay(offPeak.start);
	const end = minutesOfDay(offPeak.end);
	if (start === undefined || end === undefined || start === end) return false;
	let parts: Intl.DateTimeFormatPart[];
	try {
		parts = new Intl.DateTimeFormat("en-GB", {
			timeZone: offPeak.timezone,
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}).formatToParts(new Date(at));
	} catch {
		return false; // unknown timezone: bill at list price rather than guess
	}
	const hour = Number(parts.find((part) => part.type === "hour")?.value);
	const minute = Number(parts.find((part) => part.type === "minute")?.value);
	if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
	const now = hour * 60 + minute;
	return start < end ? now >= start && now < end : now >= start || now < end;
}

/**
 * The multiplier sference applies to list price for a given tier and arrival time.
 */
export function priceFactor(options: {
	servedTier?: string;
	offPeak?: OffPeak | null;
	requestedAt: number;
	flexFactor?: number;
	priorityFactor?: number;
}): number {
	const tier =
		options.servedTier === "flex"
			? (options.flexFactor ?? FLEX_PRICE_FACTOR)
			: options.servedTier === "priority"
				? (options.priorityFactor ?? PRIORITY_PRICE_FACTOR)
				: 1;
	const offPeakFactor =
		options.offPeak &&
		options.offPeak.price_factor > 0 &&
		options.offPeak.price_factor < 1 &&
		inOffPeakWindow(options.offPeak, options.requestedAt)
			? options.offPeak.price_factor
			: 1;
	// Flex and off-peak are both discounts: the lower one wins. Priority is a
	// premium, so it multiplies with the off-peak discount instead.
	return options.servedTier === "priority" ? tier * offPeakFactor : Math.min(tier, offPeakFactor);
}

/** Scale per-million-token rates by `factor`. */
export function scaleRates(rates: Rates, factor: number): Rates {
	return {
		input: rates.input * factor,
		output: rates.output * factor,
		cacheRead: rates.cacheRead * factor,
		cacheWrite: rates.cacheWrite * factor,
	};
}
