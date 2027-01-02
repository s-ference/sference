import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import type { Model, Provider } from "@opencode/plugin";
import type { IntegrationMethodRegistration } from "@opencode/plugin/promise/integration";
import type { Context } from "@opencode/plugin/promise/plugin";

import plugin from "../index.ts";
import { CHAT_PACKAGE, DECISION_PACKAGE, DEFAULT_MODEL, PROVIDER_ID } from "../lib/config.ts";

interface HarnessOptions {
	options?: Record<string, unknown>;
	storedCatalog?: unknown;
	activeConnection?:
		| { type: "env"; name: string }
		| { type: "credential"; id: string; label: string; method: "key" | "oauth" | "external" };
	resolvedCredential?: { type: "key"; key: string } | { type: "oauth"; access: string; refresh: string; expires: number };
	events?: Array<{ type: string; data: Record<string, unknown> }>;
}

function createHarness(opts: HarnessOptions = {}) {
	const storage = new Map<string, unknown>();
	if (opts.storedCatalog !== undefined) storage.set("catalog", opts.storedCatalog);

	const providerTransforms: Array<(editor: unknown) => void> = [];
	const integrationMethods: IntegrationMethodRegistration[] = [];
	const commands = new Map<string, { description?: string; execute: (input: { sessionID: string }) => Promise<void> }>();
	const sessionHooks = new Map<string, Array<(event: unknown) => Promise<void> | void>>();
	const syntheticMessages: Array<{ sessionID: string; text: string; resume?: boolean }> = [];
	const connectionStatuses: Array<unknown> = [];

	let addedProviders = new Map<string, { info: Provider.Info; models: readonly Model.Info[] }>();
	let reloadCount = 0;

	function replayProviders() {
		addedProviders = new Map();
		const editor = {
			list: () => [],
			get: (id: string) => addedProviders.get(id),
			add: (input: { info: Provider.Info; models: readonly Model.Info[] }) => {
				addedProviders.set(input.info.id, input);
			},
			update: () => {},
			remove: () => {},
			models: { set: () => {}, update: () => {}, remove: () => {} },
		};
		for (const transform of providerTransforms) transform(editor);
	}

	const ctx = {
		options: opts.options ?? {},
		storage: {
			get: async (key: string) => storage.get(key),
			set: async (key: string, value: unknown) => {
				storage.set(key, value);
			},
			remove: async (key: string) => {
				storage.delete(key);
			},
		},
		provider: {
			transform: async (cb: (editor: unknown) => void) => {
				providerTransforms.push(cb);
				replayProviders();
				return { dispose: async () => {} };
			},
			reload: async () => {
				reloadCount += 1;
				replayProviders();
			},
		},
		integration: {
			transform: async (cb: (editor: unknown) => void) => {
				cb({
					list: () => [],
					get: () => undefined,
					update: () => {},
					remove: () => {},
					method: {
						list: () => [],
						update: (reg: IntegrationMethodRegistration) => integrationMethods.push(reg),
						remove: () => {},
					},
				});
				return { dispose: async () => {} };
			},
			connection: {
				active: async () => opts.activeConnection,
				resolve: async () => opts.resolvedCredential,
				status: async (input: unknown) => {
					connectionStatuses.push(input);
				},
			},
		},
		session: {
			hook: async (name: string, cb: (event: unknown) => Promise<void> | void) => {
				const list = sessionHooks.get(name) ?? [];
				list.push(cb);
				sessionHooks.set(name, list);
				return { dispose: async () => {} };
			},
			synthetic: async (input: { sessionID: string; text: string; resume?: boolean }) => {
				syntheticMessages.push(input);
			},
		},
		command: {
			transform: async (cb: (editor: unknown) => void) => {
				cb({
					add: (def: { name: string; description?: string; execute: (input: { sessionID: string }) => Promise<void> }) => {
						commands.set(def.name, def);
					},
				});
				return { dispose: async () => {} };
			},
		},
		event: {
			subscribe: () => ({
				async *[Symbol.asyncIterator]() {
					for (const ev of opts.events ?? []) yield ev;
				},
			}),
		},
	};

	return {
		ctx: ctx as unknown as Context,
		storage,
		getProvider: () => addedProviders.get(PROVIDER_ID),
		getReloadCount: () => reloadCount,
		integrationMethods,
		commands,
		sessionHooks,
		syntheticMessages,
		connectionStatuses,
	};
}

const originalFetch = globalThis.fetch;

afterEach(() => {
	globalThis.fetch = originalFetch;
	delete process.env.OPENCODE_OFFLINE;
	delete process.env.SFERENCE_API_KEY;
});

describe("@sference/opencode plugin", () => {
	it("registers the sference provider with seed models and OAuth, key, and env auth methods", async () => {
		process.env.OPENCODE_OFFLINE = "1";
		const harness = createHarness();
		const cleanup = await plugin.setup(harness.ctx);
		try {
			const provider = harness.getProvider();
			assert.ok(provider);
			assert.equal(provider.info.id, PROVIDER_ID);
			assert.equal(provider.info.integrationID, PROVIDER_ID);
			assert.equal(provider.info.package, CHAT_PACKAGE);
			assert.equal(provider.info.settings?.baseURL, "https://api.sference.com/v1");
			assert.equal(provider.models[0]?.id, "deepseek-v4.1-flash-1214");
			assert.equal(provider.models[0]?.modelID, DEFAULT_MODEL);

			const types = harness.integrationMethods.map((m) => m.method.type);
			assert.deepEqual(types, ["oauth", "key", "env"]);
			const envMethod = harness.integrationMethods.find((m) => m.method.type === "env");
			assert.deepEqual(envMethod?.method.type === "env" ? envMethod.method.names : [], ["SFERENCE_API_KEY"]);
		} finally {
			await cleanup?.();
		}
	});

	it("hydrates persisted catalog on startup and refreshes live models via /sference-refresh", async () => {
		process.env.OPENCODE_OFFLINE = "1";
		const fetchCalls: Array<{ url: string; auth: string | null }> = [];
		globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			fetchCalls.push({ url: String(url), auth: headers.get("authorization") });
			return new Response(
				JSON.stringify({
					data: [
						{
							id: "zai-org/GLM-5.3",
							modality: "text_generation",
							capabilities: { thinking: { supported: true } },
							pricing: {
								input_per_million_usd: 1.2,
								output_per_million_usd: 4.2,
								tiers: {
									flex: { rates: { input_per_million_usd: 0.84, output_per_million_usd: 2.94 }, off_peak_rates: null },
									priority: { rates: { input_per_million_usd: 1.56, output_per_million_usd: 5.46 }, off_peak_rates: null },
								},
							},
						},
						{ id: "Cloudflare/clef", modality: "decisions", capabilities: { image_input: { supported: true } } },
						{ id: "x/retired", modality: "text_generation", retires_on: "2000-01-01" },
					],
				}),
				{ status: 200 },
			);
		}) as typeof fetch;

		const harness = createHarness({
			storedCatalog: {
				checkedAt: Date.now(),
				entries: [{ id: "cached/Model", modality: "text_generation" }],
			},
			activeConnection: { type: "credential", id: "cred_1", label: "SSO", method: "oauth" },
			resolvedCredential: { type: "oauth", access: "jwt_live", refresh: "rt", expires: Date.now() + 60_000 },
		});
		const cleanup = await plugin.setup(harness.ctx);
		try {
			// Hydrated immediately from storage before any network call.
			assert.equal(harness.getProvider()?.models[0]?.id, "model");
			assert.equal(fetchCalls.length, 0);

			// /sference-refresh fetches with the active credential, persists, reloads, and reports counts.
			await harness.commands.get("sference-refresh")!.execute({ sessionID: "sess_1" });
			assert.deepEqual(fetchCalls, [{ url: "https://api.sference.com/v1/models", auth: "Bearer jwt_live" }]);
			assert.equal(harness.getReloadCount(), 1);

			const models = harness.getProvider()!.models;
			assert.deepEqual(
				models.map((m) => m.id),
				["glm-5.3", "Cloudflare/clef", "glm-5.3-flex", "glm-5.3-priority"],
			);
			assert.equal(models.find((m) => m.id === "Cloudflare/clef")?.package, DECISION_PACKAGE);
			assert.equal(harness.syntheticMessages.at(-1)?.resume, false);
			assert.match(harness.syntheticMessages.at(-1)?.text ?? "", /1 chat, 1 decision/);
		} finally {
			await cleanup?.();
		}
	});

	it("wires http.request tuning, 429 Retry-After into retry hook, and 401 needs_auth status", async () => {
		process.env.OPENCODE_OFFLINE = "1";
		const harness = createHarness({
			activeConnection: { type: "env", name: "SFERENCE_API_KEY" },
		});
		const cleanup = await plugin.setup(harness.ctx);
		try {
			// http.request strips max_output_tokens and injects max_queue_wait_s.
			const reqEvent = {
				request: new Request("https://api.sference.com/v1/responses", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ model: "zai-org/GLM-5.3", input: "hi", max_output_tokens: 32768 }),
				}),
			};
			for (const hook of harness.sessionHooks.get("http.request") ?? []) await hook(reqEvent);
			assert.deepEqual(await reqEvent.request.json(), {
				model: "zai-org/GLM-5.3",
				input: "hi",
				max_queue_wait_s: 300,
			});

			// http.response records Retry-After on 429 and retry hook raises delay.
			for (const hook of harness.sessionHooks.get("http.response") ?? []) {
				await hook({
					model: { id: "glm-5.3" },
					response: new Response("", { status: 429, headers: { "retry-after": "12" } }),
				});
			}
			const retryEvent = {
				model: { id: "glm-5.3" },
				error: { status: 429 },
				decision: { retry: true, delay: 1000 },
			};
			for (const hook of harness.sessionHooks.get("retry") ?? []) await hook(retryEvent);
			assert.ok(retryEvent.decision.delay > 10_000 && retryEvent.decision.delay <= 12_000);

			// 401 reports needs_auth once.
			for (let i = 0; i < 2; i++) {
				for (const hook of harness.sessionHooks.get("http.response") ?? []) {
					await hook({
						model: { id: "glm-5.3" },
						response: new Response("", { status: 401 }),
					});
				}
			}
			assert.equal(harness.connectionStatuses.length, 1);
		} finally {
			await cleanup?.();
		}
	});

	it("reports /sference-refresh errors cleanly without crashing", async () => {
		process.env.OPENCODE_OFFLINE = "1";
		globalThis.fetch = (async () => new Response("unavailable", { status: 503, statusText: "Service Unavailable" })) as typeof fetch;
		const harness = createHarness();
		const cleanup = await plugin.setup(harness.ctx);
		try {
			await harness.commands.get("sference-refresh")!.execute({ sessionID: "sess_err" });
			assert.match(harness.syntheticMessages.at(-1)?.text ?? "", /refresh failed.*503/);
		} finally {
			await cleanup?.();
		}
	});

	it("does not let a slow startup refresh overwrite a newer forced refresh", async () => {
		let releaseSlow!: (res: Response) => void;
		let call = 0;
		globalThis.fetch = (() => {
			call += 1;
			if (call === 1) {
				return new Promise<Response>((resolve) => {
					releaseSlow = resolve;
				});
			}
			return Promise.resolve(
				new Response(JSON.stringify({ data: [{ id: "new/Fresh", modality: "text_generation" }] }), { status: 200 }),
			);
		}) as typeof fetch;

		const harness = createHarness();
		const cleanup = await plugin.setup(harness.ctx);
		try {
			// Forced refresh resolves immediately with "fresh".
			await harness.commands.get("sference-refresh")!.execute({ sessionID: "sess_race" });
			assert.equal(harness.getProvider()!.models[0]?.id, "fresh");

			// Now the slow startup fetch finishes with stale data — it must not overwrite "fresh".
			releaseSlow(
				new Response(JSON.stringify({ data: [{ id: "old/Stale", modality: "text_generation" }] }), { status: 200 }),
			);
			await new Promise((resolve) => setTimeout(resolve, 10));
			assert.equal(harness.getProvider()!.models[0]?.id, "fresh");
			assert.equal(harness.getReloadCount(), 1);
		} finally {
			await cleanup?.();
		}
	});
});
