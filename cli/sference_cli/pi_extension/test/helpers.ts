/**
 * Shared harness for the extension's factory tests: a pi mock that captures
 * registrations and events, plus the fixtures the suites drive through them.
 */
import type { OffPeak } from "../lib/catalog.ts";
import { CHAT_API, DEFAULT_MODEL, PROVIDER_ID } from "../lib/config.ts";

/**
 * A pi mock: captures registrations and events so the factory's wiring can be
 * driven exactly like pi would.
 */
export function mockPi() {
	const handlers = new Map<string, Array<(event: never, ctx: never) => unknown>>();
	const providers = new Map<string, Record<string, unknown>>();
	const commands = new Map<
		string,
		{ description: string; handler: (args: string, ctx: never) => Promise<void> }
	>();
	const pi = {
		on: (event: string, handler: (event: never, ctx: never) => unknown) => {
			const list = handlers.get(event) ?? [];
			list.push(handler);
			handlers.set(event, list);
		},
		registerProvider: (id: string, config: Record<string, unknown>) => providers.set(id, config),
		registerCommand: (
			name: string,
			options: { description: string; handler: (args: string, ctx: never) => Promise<void> },
		) => commands.set(name, options),
	};
	/** Run the registered handlers; the last defined result wins, like pi's chaining. */
	const fire = (event: string, ctx: unknown, payload?: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) {
			const value = (handler as (event: unknown, ctx: unknown) => unknown)(payload ?? { type: event }, ctx);
			if (value !== undefined) result = value;
		}
		return result;
	};
	return { pi, fire, providers, commands };
}

/** A model registry that resolves one model, for message_end pricing. */
export function registryWith(cost: { input: number; output: number; cacheRead: number; cacheWrite: number }) {
	return {
		find: () => ({ cost }),
		getModelsOfType: () => [],
		refresh: async () => ({ errors: new Map(), aborted: false }),
	};
}

/** A model cost shape the catalog uses (per-1M-token USD). */
export const RATES = { input: 0.35, output: 1.32, cacheRead: 0.03, cacheWrite: 0 };

/** An assistant message as pi finalizes it; `piCostTotal` is what pi priced it at. */
export function assistantMessage(options: { responseId?: string; piCostTotal: number; timestamp?: number }) {
	return {
		role: "assistant",
		provider: PROVIDER_ID,
		api: CHAT_API,
		model: DEFAULT_MODEL,
		responseId: options.responseId,
		timestamp: options.timestamp ?? Date.now(),
		usage: {
			input: 1_000_000,
			output: 1_000_000,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 3.99, output: 0, cacheRead: 0, cacheWrite: 0, total: options.piCostTotal },
		},
	};
}

/** The sference-list cost of the message above (1M input + 1M output at RATES). */
export const LIST_COST = RATES.input + RATES.output;

/** Drive `provider_stream_event` with a Responses event carrying a served tier. */
export function serveTier(harness: ReturnType<typeof mockPi>, responseId: string, tier: string) {
	harness.fire("provider_stream_event", undefined, {
		type: "provider_stream_event",
		provider: PROVIDER_ID,
		api: CHAT_API,
		model: "m",
		data: { type: "response.completed", response: { id: responseId, service_tier: tier } },
	});
}

/** The pricing result a message_end rewrite produced, or undefined when none. */
export function rewrittenCost(result: unknown): number | undefined {
	const message = (result as { message?: { usage?: { cost?: { total?: number } } } } | undefined)?.message;
	return message?.usage?.cost?.total;
}

/** A refreshModels context as pi passes it, with recorded publications. */
export function refreshContext(overrides: Record<string, unknown> = {}) {
	const publications: unknown[] = [];
	return {
		context: {
			allowNetwork: true,
			force: true,
			signal: new AbortController().signal,
			credential: { type: "api_key", key: "sk_test" },
			publish: async (publication: unknown) => {
				publications.push(publication);
				return true;
			},
			...overrides,
		},
		publications,
	};
}

/** An off-peak window in UTC that provably contains "now" (for cost wiring tests). */
export function utcOffPeakNow(): OffPeak {
	const minutes = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
	const hhmm = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
	return {
		start: hhmm(Math.max(0, minutes - 1)),
		end: hhmm(Math.min(23 * 60 + 59, minutes + 1)),
		timezone: "UTC",
		price_factor: 0.5,
	};
}
