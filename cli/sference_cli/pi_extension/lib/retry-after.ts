import timers from "node:timers/promises";
import { lazyStream } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";

type Stream = NonNullable<ProviderConfig["streamSimple"]>;

function retryDeadline(headers: Record<string, string>): number | undefined {
	const ms = headers["retry-after-ms"]?.trim();
	if (ms && /^\d+$/u.test(ms)) return Date.now() + Number(ms);
	const value = headers["retry-after"]?.trim();
	if (!value) return undefined;
	if (/^\d+$/u.test(value)) return Date.now() + Number(value) * 1000;
	// Date.parse also accepts bare numbers and negative delays as dates.
	return /^[a-z]{3}, /iu.test(value) ? Date.parse(value) : undefined;
}

/**
 * Pi's agent retries use exponential backoff, not Retry-After. Remember the
 * server's deadline across attempts, without starting retries of our own.
 * Wrap the native Responses adapter so compaction gets the same protection
 * and each request has its own model and abort signal.
 */
export function respectRetryAfter(stream: Stream, onWait: (until: number) => void): Stream {
	const deadlines = new Map<string, number>();
	return (model, context, options) => {
		const send = () =>
			stream(model, context, {
				...options,
				onResponse(response, actualModel) {
					if (response.status === 429 || response.status === 503) {
						const until = retryDeadline(response.headers);
						if (until && Number.isSafeInteger(until) && until > Date.now()) {
							deadlines.set(model.id, Math.max(until, deadlines.get(model.id) ?? 0));
						}
					}
					return options?.onResponse?.(response, actualModel);
				},
			});
		if (!deadlines.has(model.id)) return send();
		return lazyStream(model, async () => {
			// A concurrent refusal can extend the deadline while we're asleep.
			for (;;) {
				const until = deadlines.get(model.id);
				if (!until || until <= Date.now()) break;
				onWait(until);
				// Node treats an overflowing timer as a 1 ms delay.
				const delay = Math.min(until - Date.now(), 2_147_483_647);
				await timers.setTimeout(delay, undefined, { signal: options?.signal });
			}
			deadlines.delete(model.id);
			return send();
		}, undefined, options?.signal);
	};
}
