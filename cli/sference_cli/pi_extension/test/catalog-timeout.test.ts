import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

// The extension reads its config at import time; pin a 1s catalog timeout for
// this suite (must run before the dynamic imports below).
process.env.SFERENCE_CATALOG_TIMEOUT_S = "1";

const { default: sferenceProvider } = await import("../index.ts");

function registrationOnlyPi() {
	const providers = new Map<string, Record<string, unknown>>();
	return {
		pi: {
			on: () => {},
			registerCommand: () => {},
			registerProvider: (id: string, config: Record<string, unknown>) => providers.set(id, config),
		},
		providers,
	};
}

function refreshContext() {
	return {
		allowNetwork: true,
		force: true,
		signal: new AbortController().signal,
		publish: async () => true,
	};
}

describe("catalog fetch timeout", () => {
	const originalFetch = globalThis.fetch;
	// AbortSignal.timeout's timer does not keep the event loop alive; inside
	// pi one is always running, but this bare test process needs one.
	let keepLoopAlive: ReturnType<typeof setInterval> | undefined;

	beforeEach(() => {
		keepLoopAlive = setInterval(() => {}, 60_000);
	});

	afterEach(() => {
		clearInterval(keepLoopAlive);
		globalThis.fetch = originalFetch;
	});

	it("gives up on a /v1/models that never answers, with a message naming the timeout", async () => {
		// A fetch that hangs until its signal aborts, like a wedged server.
		// Undici semantics: reject with the aborting signal's reason, which for
		// AbortSignal.timeout is a TimeoutError DOMException.
		globalThis.fetch = ((_url: string | URL, init?: RequestInit) =>
			new Promise<never>((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
			})) as typeof fetch;

		const mock = registrationOnlyPi();
		await sferenceProvider(mock.pi as never);
		const refreshModels = mock.providers.get("sference")!.refreshModels as (context: unknown) => Promise<unknown>;

		await assert.rejects(refreshModels(refreshContext()), /timed out after 1s/u);
	});
});
