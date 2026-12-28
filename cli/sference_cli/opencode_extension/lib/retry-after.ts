/**
 * Respect `Retry-After` / `Retry-After-Ms` on HTTP 429 and 503 responses
 * across OpenCode's session retry hook, without adding extra retry attempts.
 */

export function parseRetryAfterMs(headers: Headers, now: number = Date.now()): number | undefined {
	const ms = headers.get("retry-after-ms")?.trim();
	if (ms && /^\d+$/u.test(ms)) {
		const delay = Number(ms);
		return Number.isSafeInteger(delay) && delay > 0 ? delay : undefined;
	}
	const value = headers.get("retry-after")?.trim();
	if (!value) return undefined;
	if (/^\d+$/u.test(value)) {
		const delay = Number(value) * 1000;
		return Number.isSafeInteger(delay) && delay > 0 ? delay : undefined;
	}
	// Date.parse also accepts bare numbers and negative delays as dates.
	if (!/^[a-z]{3}, /iu.test(value)) return undefined;
	const target = Date.parse(value);
	if (!Number.isSafeInteger(target)) return undefined;
	const delay = target - now;
	return delay > 0 ? delay : undefined;
}

export class RetryAfterTracker {
	private readonly deadlines = new Map<string, number>();

	record(modelKey: string, status: number, headers: Headers, now: number = Date.now()): number | undefined {
		if (status !== 429 && status !== 503) return undefined;
		const delay = parseRetryAfterMs(headers, now);
		if (delay === undefined) return undefined;
		const until = now + delay;
		const merged = Math.max(until, this.deadlines.get(modelKey) ?? 0);
		this.deadlines.set(modelKey, merged);
		return merged;
	}

	delayFor(modelKey: string, fallbackRetryAfterMs?: number, now: number = Date.now()): number | undefined {
		const recorded = this.deadlines.get(modelKey);
		let remaining: number | undefined;
		if (recorded !== undefined) {
			if (recorded <= now) {
				this.deadlines.delete(modelKey);
			} else {
				remaining = recorded - now;
			}
		}
		const fallback =
			typeof fallbackRetryAfterMs === "number" && Number.isFinite(fallbackRetryAfterMs) && fallbackRetryAfterMs > 0
				? fallbackRetryAfterMs
				: undefined;
		if (remaining === undefined) return fallback;
		if (fallback === undefined) return remaining;
		return Math.max(remaining, fallback);
	}

	clear(modelKey?: string): void {
		if (modelKey === undefined) {
			this.deadlines.clear();
		} else {
			this.deadlines.delete(modelKey);
		}
	}
}
