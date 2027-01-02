/**
 * Pricing helpers for sference's published service-tier prices.
 *
 * `GET /v1/models` publishes each tier's prices as a complete per-1M-token
 * USD rate set, with every multiplier already applied:
 *   - `tiers.<tier>.rates` for a request arriving outside the model's
 *     off-peak window;
 *   - `tiers.<tier>.off_peak_rates` for one arriving inside it (flex takes
 *     the lower of its own discount and the off-peak one, priority applies
 *     its premium to the discounted rates);
 *   - the top-level rates for the default tier, discounted by the window's
 *     `price_factor` inside it.
 * Nothing is derived: a model without published prices for a tier is not
 * sold on it, and the picker offers no such variant.
 */

import type { CatalogPricing, OffPeak, PublishedRates, TierPrices } from "./catalog.ts";

export interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

function minutesOfDay(hhmm: string): number | undefined {
	const match = /^(\d{1,2}):(\d{2})$/u.exec(hhmm.trim());
	return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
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
		return false; // unknown timezone: price at the published non-off-peak rates rather than guess
	}
	const hour = Number(parts.find((part) => part.type === "hour")?.value);
	const minute = Number(parts.find((part) => part.type === "minute")?.value);
	if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
	const now = hour * 60 + minute;
	return start < end ? now >= start && now < end : now >= start || now < end;
}

function fromPublished(rates: PublishedRates | null | undefined, output = true): Rates | undefined {
	if (!rates || rates.input_per_million_usd === undefined || rates.output_per_million_usd === undefined) {
		return undefined;
	}
	return {
		input: rates.input_per_million_usd,
		output: output ? rates.output_per_million_usd : 0,
		// A published set may omit the cached-input rate; cached reads are then
		// billed at the input rate.
		cacheRead: output ? (rates.cached_input_per_million_usd ?? rates.input_per_million_usd) : 0,
		cacheWrite: 0,
	};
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

/**
 * The published per-million-token rates for a request on `tier` that arrived
 * at `requestedAt` (the server prices by arrival time), or undefined when the
 * catalog publishes no prices for that tier on this model. Decision models
 * bill input tokens only.
 */
export function ratesFor(
	pricing: CatalogPricing | undefined,
	tier: "default" | "flex" | "priority",
	requestedAt: number,
	isDecision = false,
): Rates | undefined {
	const base = fromPublished(
		{
			input_per_million_usd: pricing?.input_per_million_usd ?? undefined,
			output_per_million_usd: pricing?.output_per_million_usd ?? undefined,
			cached_input_per_million_usd: pricing?.cached_input_per_million_usd,
		},
		!isDecision,
	);
	if (!base) return undefined;
	if (tier === "default") {
		const offPeak = pricing?.off_peak;
		const inWindow = offPeak && inOffPeakWindow(offPeak, requestedAt);
		// The window's factor is a discount; one that is not leaves list price alone.
		const factor = inWindow && offPeak.price_factor > 0 && offPeak.price_factor < 1 ? offPeak.price_factor : 1;
		return scaleRates(base, factor);
	}
	const tierPrices: TierPrices | null | undefined = pricing?.tiers?.[tier];
	if (!tierPrices) return undefined;
	const offPeak = pricing?.off_peak;
	if (offPeak && inOffPeakWindow(offPeak, requestedAt) && tierPrices.off_peak_rates) {
		return fromPublished(tierPrices.off_peak_rates, !isDecision);
	}
	return fromPublished(tierPrices.rates, !isDecision);
}
