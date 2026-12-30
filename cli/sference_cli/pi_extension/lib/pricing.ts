/**
 * Cost accounting for chat requests.
 *
 * pi prices a message at list rates, and its Responses adapter applies
 * OpenAI's own tier multipliers whenever the response echoes a tier (flex
 * 0.5x, priority 2x). sference bills differently:
 *   - flex at `FLEX_PRICE_FACTOR` (0.7x) of list price;
 *   - priority at `PRIORITY_PRICE_FACTOR` (1.3x), a premium for being
 *     scheduled ahead of default traffic;
 *   - off-peak at the catalog's `off_peak.price_factor` for requests that
 *     arrive inside the window;
 *   - flex and off-peak do not stack: the lower factor wins. Priority is a
 *     premium, not a discount, so it multiplies with the off-peak factor.
 * So the cost is recomputed from token counts rather than scaled from pi's.
 */

import { FLEX_PRICE_FACTOR, PRIORITY_PRICE_FACTOR } from "./config.ts";
import type { OffPeak, SferenceCatalogModel, TierRates } from "./catalog.ts";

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

/** Per-million-token list rates, as pi stores them on a model. */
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
 * The multiplier sference applies to list price. `servedTier` is what the
 * response says was served (a flex request on an account without flex is
 * served, and billed, at the default tier; priority is never downgraded —
 * an account without it rejects the request). `requestedAt` is when the
 * request arrived: the server prices by arrival time.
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

export type TierPricing = NonNullable<SferenceCatalogModel["pricing"]>["tiers"];

/**
 * The served tier's published rates for a request that arrived at `requestedAt`:
 * the off-peak set when the model offers a window and the request arrived inside it
 * (and the tier is discounted there — batch is not, and flex already takes the lower),
 * otherwise the standard set. Undefined when the catalog publishes no rates for the
 * tier (an older API, or a tier the model is not sold on): the list x priceFactor()
 * path applies instead.
 */
export function publishedTierRates(
	tiers: TierPricing,
	servedTier: string | undefined,
	offPeak: OffPeak | null | undefined,
	requestedAt: number,
): TierRates | undefined {
	const published =
		servedTier === "flex" ? tiers?.flex : servedTier === "priority" ? tiers?.priority : undefined;
	if (!published) return undefined;
	const inWindow =
		offPeak && offPeak.price_factor > 0 && offPeak.price_factor < 1 && inOffPeakWindow(offPeak, requestedAt);
	return inWindow && published.off_peak_rates ? published.off_peak_rates : published.rates;
}

/** pi's per-million rate shape from a published tier's rates (cache write is never priced). */
export function ratesFrom(tier: TierRates): Rates {
	return {
		input: tier.input_per_million_usd ?? 0,
		output: tier.output_per_million_usd ?? 0,
		cacheRead: tier.cached_input_per_million_usd ?? tier.input_per_million_usd ?? 0,
		cacheWrite: 0,
	};
}

/** Cost of `tokens` at `rates` (per million) scaled by `factor`. */
export function costFor(tokens: UsageTokens, rates: Rates, factor: number): UsageCost {
	const input = ((tokens.input * rates.input) / 1e6) * factor;
	const output = ((tokens.output * rates.output) / 1e6) * factor;
	const cacheRead = ((tokens.cacheRead * rates.cacheRead) / 1e6) * factor;
	const cacheWrite = ((tokens.cacheWrite * rates.cacheWrite) / 1e6) * factor;
	return { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite };
}
