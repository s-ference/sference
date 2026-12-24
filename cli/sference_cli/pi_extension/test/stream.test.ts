import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { type Model, normalizeContext } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-responses";
import { type ProviderConfig, resolveCliModel } from "@earendil-works/pi-coding-agent";

import sferenceProvider from "../index.ts";
import { PROVIDER_ID } from "../lib/config.ts";
import { mockPi } from "./helpers.ts";

it("never sends Pi's unknown-model fallback to a different model at realtime prices", async () => {
	const harness = mockPi();
	await sferenceProvider(harness.pi as never);
	const config = harness.providers.get(PROVIDER_ID)! as unknown as ProviderConfig;
	const models = config.models!.map((m) => ({ ...m, provider: PROVIDER_ID, baseUrl: "https://example.invalid/v1" }));
	const { model } = resolveCliModel({
		cliProvider: PROVIDER_ID,
		cliModel: "not-found-flex",
		modelRuntime: { getModels: () => models, hasConfiguredAuth: () => true } as never,
	});
	assert.ok(model);
	let sent = false;
	const result = await config.streamSimple!(model, normalizeContext({ messages: [] }), {
		apiKey: "test",
		fetch: async () => {
			sent = true;
			return new Response(null, { status: 400 });
		},
	}).result();
	assert.equal(sent, false);
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage ?? "", /not-found-flex/);
});

it("respects Retry-After across Pi attempts, including cancellation during the wait", async (t) => {
	const harness = mockPi();
	await sferenceProvider(harness.pi as never);
	const config = harness.providers.get(PROVIDER_ID)! as unknown as ProviderConfig;
	const model = {
		...config.models!.find((m) => m.id.endsWith("-flex")),
		provider: PROVIDER_ID,
		baseUrl: "https://example.invalid/v1",
	} as Model<"openai-responses">;
	const send = config.streamSimple ?? streamSimple;
	const attempts: number[] = [];
	const statuses: number[] = [];
	const request = (signal?: AbortSignal) =>
		send(model, normalizeContext({ messages: [] }), {
			apiKey: "test",
			signal,
			onResponse: ({ status }) => {
				statuses.push(status);
			},
			fetch: async () => {
				attempts.push(Date.now());
				if (attempts.length === 1) {
					return Response.json(
						{ error: { message: "rate limit exceeded" } },
						{ status: 429, headers: { "Retry-After": "120" } },
					);
				}
				return new Response('data: {"type":"response.completed","response":{"status":"completed"}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				});
			},
		}).result();

	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	assert.equal((await request()).stopReason, "error");
	t.mock.timers.tick(2_000); // Pi has already spent part of the wait backing off.
	const controller = new AbortController();
	const cancelled = request(controller.signal);
	await setImmediate();
	assert.deepEqual(attempts, [0]);
	controller.abort();
	assert.equal((await cancelled).stopReason, "aborted");

	const retry = request();
	await setImmediate();
	t.mock.timers.tick(117_999);
	await setImmediate();
	assert.deepEqual(attempts, [0]);
	t.mock.timers.tick(1);
	assert.equal((await retry).stopReason, "stop");
	assert.deepEqual(attempts, [0, 120_000]);
	assert.deepEqual(statuses, [429, 200]);
});
