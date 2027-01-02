/**
 * Cost accounting for chat requests.
 *
 * pi prices a message at list rates, and its Responses adapter applies
 * OpenAI's own tier multipliers whenever the response echoes a tier (flex
 * 0.5x, priority 2x). sference publishes its own prices per service tier in
 * `GET /v1/models`, each as a complete rate set:
 *   - `tiers.<tier>.rates` for a request arriving outside the model's
 *     off-peak window;
 *   - `tiers.<tier>.off_peak_rates` for one arriving inside it (flex takes
 *     the lower of its own discount and the off-peak one, priority applies
 *     its premium to the discounted rates);
 *   - the top-level rates for the default tier, discounted inside the window
 *     by the window's own published `price_factor`.
 * Nothing is derived beyond that: a model without published prices for a tier
 * is not sold on it, and the picker offers no such variant. So the cost is
 * recomputed from token counts rather than scaled from pi's.
 */

import type { CatalogPricing, OffPeak, PublishedRates, TierPrices } from "./catalog.ts";

export interface UsageCost {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	total: number;
}

export interface UsageTokens {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/** Per-million-token rates, as pi stores them on a model. */
export interface Rates {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export type ServiceTier = "default" | "flex" | "priority";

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
		return false; // unknown timezone: price at the published non-off-peak rates rather than guess
	}
	const hour = Number(parts.find((part) => part.type === "hour")?.value);
	const minute = Number(parts.find((part) => part.type === "minute")?.value);
	if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
	const now = hour * 60 + minute;
	return start < end ? now >= start && now < end : now >= start || now < end;
}

function publishedRates(prices: PublishedRates | null | undefined): Rates | undefined {
	if (!prices || prices.input_per_million_usd === undefined || prices.output_per_million_usd === undefined) {
		return undefined;
	}
	return {
		input: prices.input_per_million_usd,
		output: prices.output_per_million_usd,
		// A published set may omit the cached-input rate (every field is optional in
		// the contract); cached reads are then billed at the input rate.
		cacheRead: prices.cached_input_per_million_usd ?? prices.input_per_million_usd,
		cacheWrite: 0,
	};
}

/**
 * The published per-million-token rates for `servedTier` on a model, for a
 * request that arrived at `requestedAt` (the server prices by arrival time):
 * the tier's off-peak rates inside the model's window, its other rates
 * otherwise. `servedTier` is what the response says was served (a flex
 * request on an account without flex is served, and billed, at the default
 * tier; priority is never downgraded — an account without it rejects the
 * request). Undefined when the catalog publishes no prices for that tier,
 * so the caller leaves pi's own figure in place rather than guessing.
 */
export function ratesFor(
	pricing: CatalogPricing | undefined,
	servedTier: string | undefined,
	requestedAt: number,
): Rates | undefined {
	const list = publishedRates({
		input_per_million_usd: pricing?.input_per_million_usd ?? undefined,
		output_per_million_usd: pricing?.output_per_million_usd ?? undefined,
		cached_input_per_million_usd: pricing?.cached_input_per_million_usd,
	});
	const offPeak = pricing?.off_peak;
	// An unserved or unknown tier is billed as default, at list price with
	// the window's published discount when the request arrived inside it.
	if (servedTier !== "flex" && servedTier !== "priority") {
		const discount =
			offPeak && offPeak.price_factor > 0 && offPeak.price_factor < 1 && inOffPeakWindow(offPeak, requestedAt)
				? offPeak.price_factor
				: 1;
		return list && scale(list, discount);
	}
	const tierPrices = pricing?.tiers?.[servedTier];
	if (!tierPrices) return undefined;
	const inWindow = offPeak ? inOffPeakWindow(offPeak, requestedAt) : false;
	if (inWindow && tierPrices.off_peak_rates) return publishedRates(tierPrices.off_peak_rates);
	return publishedRates(tierPrices.rates);
}

function scale(rates: Rates, factor: number): Rates {
	return {
		input: rates.input * factor,
		output: rates.output * factor,
		cacheRead: rates.cacheRead * factor,
		cacheWrite: rates.cacheWrite * factor,
	};
}

/** Cost of `tokens` at `rates` (per million). */
export function costFor(tokens: UsageTokens, rates: Rates): UsageCost {
	const input = (tokens.input * rates.input) / 1e6;
	const output = (tokens.output * rates.output) / 1e6;
	const cacheRead = (tokens.cacheRead * rates.cacheRead) / 1e6;
	const cacheWrite = (tokens.cacheWrite * rates.cacheWrite) / 1e6;
	return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
