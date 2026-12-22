import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";

// Pin the "pi without classifier support" path: no TypeSafe provider to
// borrow, so decision models are hidden. mock.module() replaces pi-ai's
// providers wholesale, so the suite is deterministic whether or not a real
// pi-ai is installed — but the specifier must resolve, which needs the
// devDependencies installed (CI does this before running the tests).
mock.module("@earendil-works/pi-ai/providers/all", {
	namedExports: { builtinProviders: () => [] },
});

import sferenceProvider from "../index.ts";
import { CHAT_API, DEFAULT_MODEL, MAX_QUEUE_WAIT_S, PROVIDER_ID } from "../lib/config.ts";
import {
	LIST_COST,
	RATES,
	assistantMessage,
	mockPi,
	refreshContext,
	registryWith,
	rewrittenCost,
	serveTier,
	utcOffPeakNow,
} from "./helpers.ts";

async function start() {
	const mock = mockPi();
	await sferenceProvider(mock.pi as never);
	return mock;
}

const beforeProviderCtx = { model: { provider: PROVIDER_ID } };

afterEach(() => {
	delete process.env.PI_OFFLINE;
	delete process.env.SFERENCE_CLI_UPDATE_NOTICE;
});

describe("provider registration", () => {
	it("registers sference with the seed catalog and SSO, but no classifier adapter", async () => {
		const { providers } = await start();
		const config = providers.get(PROVIDER_ID);
		assert.ok(config);
		assert.equal(config.api, CHAT_API);
		assert.equal(config.baseUrl, "https://api.sference.com/v1");
		assert.equal(config.apiKey, "$SFERENCE_API_KEY");
		const models = config.models as Array<{ id: string; type?: string }>;
		assert.deepEqual(models.map((model) => model.id), [DEFAULT_MODEL]);
		assert.ok(models.every((model) => model.type !== "classifier"));
		assert.equal(typeof config.refreshModels, "function");
		assert.equal(typeof (config.oauth as { login: unknown }).login, "function");
		// Without a System One adapter there is nothing to register decisions on.
		assert.equal("classifiers" in config, false);
	});
});

describe("before_provider_request", () => {
	it("adds the queue wait to chat requests", async () => {
		const { fire } = await start();
		const patched = fire("before_provider_request", beforeProviderCtx, { payload: { input: "hi" } }) as
			| Record<string, unknown>
			| undefined;
		assert.equal(patched?.max_queue_wait_s, MAX_QUEUE_WAIT_S);
		assert.equal("service_tier" in (patched ?? {}), false);
	});

	it("keeps caller-set values and skips background and decisions payloads", async () => {
		const { fire } = await start();
		assert.equal(
			fire("before_provider_request", beforeProviderCtx, { payload: { input: "hi", max_queue_wait_s: 10 } }),
			undefined,
		);
		assert.equal(fire("before_provider_request", beforeProviderCtx, { payload: { input: "hi", background: true } }), undefined);
		assert.equal(fire("before_provider_request", beforeProviderCtx, { payload: { state: {}, questions: [] } }), undefined);
	});

	it("ignores other providers", async () => {
		const { fire } = await start();
		assert.equal(
			fire("before_provider_request", { model: { provider: "other" } }, { payload: { input: "hi" } }),
			undefined,
		);
	});

	it("patches service_tier as /sference-tier selects it, and clears it on off", async () => {
		const { fire, commands } = await start();
		const statuses: Array<[string, string | undefined]> = [];
		const ui = {
			setStatus: (key: string, value?: string) => statuses.push([key, value]),
			notify: () => {},
		};
		const tierCommand = commands.get("sference-tier")!;
		const patch = () =>
			fire("before_provider_request", beforeProviderCtx, { payload: { input: "hi" } }) as
				| Record<string, unknown>
				| undefined;

		// No argument cycles off → flex → priority → off.
		await tierCommand.handler("", { ui } as never);
		let patched = patch();
		assert.equal(patched?.service_tier, "flex");
		assert.equal(patched?.max_queue_wait_s, MAX_QUEUE_WAIT_S);
		await tierCommand.handler("", { ui } as never);
		patched = patch();
		assert.equal(patched?.service_tier, "priority");
		await tierCommand.handler("", { ui } as never);
		assert.equal("service_tier" in (patch() ?? {}), false);

		// Explicit args select and clear; a payload that already chose a tier keeps it.
		await tierCommand.handler("priority", { ui } as never);
		const chosen = fire("before_provider_request", beforeProviderCtx, {
			payload: { input: "hi", service_tier: "default" },
		}) as Record<string, unknown> | undefined;
		assert.equal(chosen?.service_tier, "default");
		await tierCommand.handler("flex", { ui } as never);
		assert.equal(patch()?.service_tier, "flex");
		await tierCommand.handler("off", { ui } as never);
		assert.equal("service_tier" in (patch() ?? {}), false);

		// The status line mirrors the tier on the extension's key.
		assert.deepEqual(statuses, [
			["sference-tier", "flex"],
			["sference-tier", "priority"],
			["sference-tier", undefined],
			["sference-tier", "priority"],
			["sference-tier", "flex"],
			["sference-tier", undefined],
		]);
	});
});

describe("message_end cost", () => {
	it("prices each message by its own response's served tier, not the last stream's", async () => {
		const harness = await start();
		const ctx = { modelRegistry: registryWith(RATES) };
		// Two interleaved responses: resp_b runs at default, resp_a at flex.
		serveTier(harness, "resp_a", "flex");
		serveTier(harness, "resp_b", "default");
		serveTier(harness, "resp_a", "flex");

		const pricedB = rewrittenCost(
			harness.fire("message_end", ctx, {
				message: assistantMessage({ responseId: "resp_b", piCostTotal: LIST_COST * 0.5 }),
			}),
		);
		// resp_b was served at default: list price, not the other stream's flex.
		assert.ok(Math.abs((pricedB ?? NaN) - LIST_COST) < 1e-12);

		const pricedA = rewrittenCost(
			harness.fire("message_end", ctx, {
				message: assistantMessage({ responseId: "resp_a", piCostTotal: LIST_COST * 0.5 }),
			}),
		);
		assert.ok(Math.abs((pricedA ?? NaN) - LIST_COST * 0.7) < 1e-12);
	});

	it("prices a priority-served message at the premium, overriding pi's own tier pricing", async () => {
		const harness = await start();
		const ctx = { modelRegistry: registryWith(RATES) };
		serveTier(harness, "resp_p", "priority");
		const priced = rewrittenCost(
			harness.fire("message_end", ctx, {
				// pi's adapter prices served priority at OpenAI's 2x.
				message: assistantMessage({ responseId: "resp_p", piCostTotal: LIST_COST * 2 }),
			}),
		);
		// sference bills priority at 1.3x list.
		assert.ok(Math.abs((priced ?? NaN) - LIST_COST * 1.3) < 1e-12);
	});

	it("falls back to the last served tier for a message without a response id", async () => {
		const harness = await start();
		const ctx = { modelRegistry: registryWith(RATES) };
		serveTier(harness, "resp_a", "flex");
		const priced = rewrittenCost(
			harness.fire("message_end", ctx, { message: assistantMessage({ piCostTotal: LIST_COST }) }),
		);
		assert.ok(Math.abs((priced ?? NaN) - LIST_COST * 0.7) < 1e-12);
	});

	it("leaves pi's cost alone when it already matches", async () => {
		const harness = await start();
		const ctx = { modelRegistry: registryWith(RATES) };
		assert.equal(
			harness.fire("message_end", ctx, { message: assistantMessage({ piCostTotal: LIST_COST }) }),
			undefined,
		);
	});
});

describe("refreshModels", () => {
	const originalFetch = globalThis.fetch;
	let fetchCalls: Array<{ url: string; headers: Record<string, string> | undefined }> = [];

	function stubFetch(status: number, body: unknown) {
		fetchCalls = [];
		globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
			fetchCalls.push({ url: String(url), headers: init?.headers as Record<string, string> | undefined });
			return new Response(JSON.stringify(body), { status });
		}) as typeof fetch;
	}

	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it("fetches the catalog with the credential, publishes it, and wires off-peak pricing", async () => {
		const harness = await start();
		const refreshModels = harness.providers.get(PROVIDER_ID)!.refreshModels as (context: unknown) => Promise<unknown>;
		const offPeak = utcOffPeakNow();
		stubFetch(200, {
			data: [
				{
					id: DEFAULT_MODEL,
					modality: "text_generation",
					capabilities: { thinking: { supported: false } },
					pricing: { input_per_million_usd: 0.35, output_per_million_usd: 1.32, off_peak: offPeak },
				},
				{ id: "org/decisions", modality: "decisions" },
				{ id: "org/retired", modality: "text_generation", retires_on: "2000-01-01" },
				{ id: "org/embeddings", modality: "embeddings" },
			],
		});
		const { context, publications } = refreshContext();
		const models = (await refreshModels(context)) as Array<{ id: string; type?: string; provider?: string }>;
		// Chat only: without an adapter the decision model is dropped, and
		// retired/embedding entries never make it through.
		assert.deepEqual(models.map((model) => model.id), [DEFAULT_MODEL]);
		assert.equal(models[0]?.provider, PROVIDER_ID);
		assert.equal(fetchCalls[0]?.url, "https://api.sference.com/v1/models");
		assert.deepEqual(fetchCalls[0]?.headers, { Authorization: "Bearer sk_test" });
		const persisted = (publications[0] as { persist: { models: unknown[]; checkedAt: number } }).persist;
		assert.equal(persisted.models.length, 1);

		// The off-peak window from the catalog now prices this factory's messages.
		const ctx = { modelRegistry: registryWith(RATES) };
		const priced = rewrittenCost(
			harness.fire("message_end", ctx, {
				message: assistantMessage({ piCostTotal: LIST_COST, timestamp: Date.now() }),
			}),
		);
		assert.ok(Math.abs((priced ?? NaN) - LIST_COST * 0.5) < 1e-12);
	});

	it("re-stamps a fresh stored catalog without a fetch", async () => {
		const harness = await start();
		const refreshModels = harness.providers.get(PROVIDER_ID)!.refreshModels as (context: unknown) => Promise<unknown>;
		// A first fetch in this process marks the catalog as fetched.
		stubFetch(200, { data: [{ id: DEFAULT_MODEL, modality: "text_generation" }] });
		await refreshModels(refreshContext().context);
		// From now on any network attempt would fail the test.
		stubFetch(500, {});
		// A fresh stored catalog then serves without another round trip.
		const { context } = refreshContext({
			force: false,
			credential: undefined,
			stored: {
				checkedAt: Date.now(),
				models: [
					{ id: "x/chat", name: "Chat", input: ["text"], type: "chat" },
					{ id: "x/decide", name: "Decide", input: ["text"], type: "classifier" },
				],
			},
		});
		const models = (await refreshModels(context)) as Array<{
			id: string;
			provider?: string;
			api?: string;
			baseUrl?: string;
			type?: string;
			compat?: Record<string, unknown>;
		}>;
		assert.equal(fetchCalls.length, 0);
		// Stored entries are re-stamped with the provider fields and compat.
		const chat = models.find((model) => model.id === "x/chat");
		assert.equal(chat?.provider, PROVIDER_ID);
		assert.equal(chat?.api, CHAT_API);
		assert.equal(chat?.baseUrl, "https://api.sference.com/v1");
		assert.equal(chat?.compat?.supportsMaxOutputTokens, false);
		// No classifier adapter here, so the stored decision model is hidden;
		// its compat is re-stamped on a pi with classifier support (see
		// extension-classifiers.test.ts).
		assert.equal(models.some((model) => model.type === "classifier"), false);
	});

	it("seeds when offline and throws on a failed fetch, keeping the previous catalog", async () => {
		const harness = await start();
		const refreshModels = harness.providers.get(PROVIDER_ID)!.refreshModels as (context: unknown) => Promise<unknown>;
		const offline = (await refreshModels({ allowNetwork: false })) as Array<{ id: string }>;
		assert.deepEqual(offline.map((model) => model.id), [DEFAULT_MODEL]);

		stubFetch(503, {});
		await assert.rejects(refreshModels(refreshContext().context), /503/u);
	});

	it("backs off after a failed fetch; a forced refresh ignores the backoff", async () => {
		const harness = await start();
		const refreshModels = harness.providers.get(PROVIDER_ID)!.refreshModels as (context: unknown) => Promise<unknown>;
		stubFetch(503, {});
		await assert.rejects(refreshModels(refreshContext().context), /503/u);
		assert.equal(fetchCalls.length, 1);

		// A non-forced refresh inside the backoff window serves the stored
		// catalog (re-stamped) without touching the network.
		stubFetch(500, {}); // any attempt now would fail the assertions below
		const stored = {
			checkedAt: 0,
			models: [{ id: "x/stored", name: "Stored", input: ["text"], type: "chat" }],
		};
		const { context } = refreshContext({ force: false, stored });
		const models = (await refreshModels(context)) as Array<{ id: string; provider?: string }>;
		assert.equal(fetchCalls.length, 0);
		assert.deepEqual(models.map((model) => model.id), ["x/stored"]);
		assert.equal(models[0]?.provider, PROVIDER_ID);

		// A forced refresh (/sference-refresh) retries immediately.
		stubFetch(200, { data: [{ id: "x/fresh", modality: "text_generation" }] });
		const forced = refreshContext({ force: true, stored });
		const fresh = (await refreshModels(forced.context)) as Array<{ id: string }>;
		assert.equal(fetchCalls.length, 1);
		assert.deepEqual(fresh.map((model) => model.id), ["x/fresh"]);
	});
});

describe("sference-cli update notice", () => {
	const sessionCtx = (notes: Array<[string, string]>) => ({
		model: { provider: "other" },
		modelRegistry: registryWith(RATES),
		ui: {
			setStatus: () => {},
			notify: (message: string, level: string) => notes.push([message, level]),
		},
	});

	it("shows the launcher's notice once per process, across extension reloads", async () => {
		process.env.PI_OFFLINE = "1";
		process.env.SFERENCE_CLI_UPDATE_NOTICE = "Update available: sference-cli 0.11.0 -> 0.12.0.";
		const notes: Array<[string, string]> = [];
		const first = await start();
		first.fire("session_start", sessionCtx(notes));
		first.fire("session_start", sessionCtx(notes));
		// pi runs the factory again on /reload and when it rebinds extensions.
		const reloaded = await start();
		reloaded.fire("session_start", sessionCtx(notes));
		assert.deepEqual(notes, [["Update available: sference-cli 0.11.0 -> 0.12.0.", "warning"]]);
		assert.equal(process.env.SFERENCE_CLI_UPDATE_NOTICE, undefined, "not inherited by tools pi starts");
	});

	it("says nothing when the launcher passed no notice", async () => {
		process.env.PI_OFFLINE = "1";
		const { fire } = await start();
		const notes: Array<[string, string]> = [];
		fire("session_start", sessionCtx(notes));
		assert.deepEqual(notes, []);
	});
});

describe("/sference-refresh", () => {
	it("reports the refreshed catalog", async () => {
		const { commands } = await start();
		const notes: Array<[string, string]> = [];
		await commands.get("sference-refresh")!.handler("", {
			modelRegistry: registryWith(RATES),
			ui: { notify: (message: string, level: string) => notes.push([message, level]) },
		} as never);
		assert.deepEqual(notes, [["sference catalog refreshed: 0 chat, 0 decision models", "info"]]);
	});

	it("reports a failed refresh", async () => {
		const { commands } = await start();
		const notes: Array<[string, string]> = [];
		await commands.get("sference-refresh")!.handler("", {
			modelRegistry: {
				...registryWith(RATES),
				refresh: async () => ({ errors: new Map([[PROVIDER_ID, { message: "boom" }]]), aborted: false }),
			},
			ui: { notify: (message: string, level: string) => notes.push([message, level]) },
		} as never);
		assert.deepEqual(notes, [["sference catalog refresh failed: boom", "error"]]);
	});
});

describe("duplicate copy guard", () => {
	it("steps aside when another copy of the extension is already loaded", async () => {
		// This suite's top-level import claimed the guard slot, so a second
		// module instance — the shape of a leftover local copy next to the
		// npm package — must register nothing. Node caches modules by URL,
		// so the query string forces a fresh instance with a different
		// import.meta.url.
		const fresh = mockPi();
		// A non-literal specifier keeps tsc from trying to resolve the URL
		// with its query string; node happily imports a second instance.
		const secondCopy = "../index.ts?second-copy" as string;
		const dupe = (await import(secondCopy)).default;
		await dupe(fresh.pi as never);
		assert.equal(fresh.providers.size, 0);
		assert.equal(fresh.commands.size, 0);
	});
});

describe("session_start sign-in prompt", () => {
	function sessionCtx(options: { mode: string; configured: boolean; editor?: string }) {
		const notices: string[] = [];
		let editor = options.editor ?? "";
		const ctx = {
			mode: options.mode,
			model: { provider: PROVIDER_ID },
			modelRegistry: { getProviderAuthStatus: () => ({ configured: options.configured }) },
			ui: {
				notify: (message: string) => notices.push(message),
				setStatus: () => undefined,
				getEditorText: () => editor,
				setEditorText: (text: string) => {
					editor = text;
				},
			},
		};
		return { ctx, notices, editor: () => editor };
	}

	it("stages /login sference in an empty TUI editor when not signed in", async () => {
		process.env.PI_OFFLINE = "1";
		const { fire } = await start();
		const session = sessionCtx({ mode: "tui", configured: false });
		fire("session_start", session.ctx);
		assert.equal(session.editor(), "/login sference");
		assert.match(session.notices[0] ?? "", /Press Enter to sign in/);
	});

	it("never overwrites text the user already typed", async () => {
		process.env.PI_OFFLINE = "1";
		const { fire } = await start();
		const session = sessionCtx({ mode: "tui", configured: false, editor: "fix the bug" });
		fire("session_start", session.ctx);
		assert.equal(session.editor(), "fix the bug");
		assert.match(session.notices[0] ?? "", /Run \/login sference/);
	});

	it("only warns outside the TUI, and stays quiet when signed in", async () => {
		process.env.PI_OFFLINE = "1";
		const { fire } = await start();
		const print = sessionCtx({ mode: "print", configured: false });
		fire("session_start", print.ctx);
		assert.equal(print.editor(), "");
		assert.match(print.notices[0] ?? "", /Run \/login sference/);

		const signedIn = sessionCtx({ mode: "tui", configured: true });
		fire("session_start", signedIn.ctx);
		assert.equal(signedIn.editor(), "");
		assert.deepEqual(signedIn.notices, []);
	});
});
