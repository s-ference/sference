import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { patchResponsesPayload, rewriteResponsesRequest } from "../lib/http.ts";
import { RetryAfterTracker, parseRetryAfterMs } from "../lib/retry-after.ts";

describe("patchResponsesPayload", () => {
	it("strips max_output_tokens and sets max_queue_wait_s for default and priority, omits for flex", () => {
		assert.deepEqual(
			patchResponsesPayload({ model: "m", input: "hi", max_output_tokens: 32768 }),
			{ model: "m", input: "hi", max_queue_wait_s: 300 },
		);
		assert.deepEqual(
			patchResponsesPayload({ model: "m", input: "hi", service_tier: "priority" }),
			{ model: "m", input: "hi", service_tier: "priority", max_queue_wait_s: 300 },
		);
		assert.deepEqual(
			patchResponsesPayload({ model: "m", input: "hi", service_tier: "flex", max_output_tokens: 32768 }),
			{ model: "m", input: "hi", service_tier: "flex" },
		);
		// Flex with no max_output_tokens and no override needs no rewrite.
		assert.equal(patchResponsesPayload({ model: "m", input: "hi", service_tier: "flex" }), undefined);
	});

	it("preserves caller-set max_queue_wait_s and skips background and decision payloads", () => {
		assert.equal(patchResponsesPayload({ input: "hi", max_queue_wait_s: 15 }), undefined);
		assert.equal(patchResponsesPayload({ input: "hi", background: true }), undefined);
		assert.equal(patchResponsesPayload({ state: {}, questions: {} }), undefined);
	});

	it("clamps explicit queue-wait override to [5, 300] even on flex", () => {
		assert.deepEqual(
			patchResponsesPayload({ input: "hi", service_tier: "flex" }, 2),
			{ input: "hi", service_tier: "flex", max_queue_wait_s: 5 },
		);
		assert.deepEqual(
			patchResponsesPayload({ input: "hi", service_tier: "flex" }, 900),
			{ input: "hi", service_tier: "flex", max_queue_wait_s: 300 },
		);
	});
});

describe("rewriteResponsesRequest", () => {
	it("rewrites POST /v1/responses JSON requests and preserves headers minus content-length", async () => {
		const req = new Request("https://api.sference.com/v1/responses", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"content-length": "999",
				authorization: "Bearer sk_test",
			},
			body: JSON.stringify({ model: "zai-org/GLM-5.3", input: "hi", max_output_tokens: 32768 }),
		});
		const rewritten = await rewriteResponsesRequest(req);
		assert.ok(rewritten);
		assert.equal(rewritten.headers.get("authorization"), "Bearer sk_test");
		assert.equal(rewritten.headers.get("content-length"), null);
		assert.deepEqual(await rewritten.json(), {
			model: "zai-org/GLM-5.3",
			input: "hi",
			max_queue_wait_s: 300,
		});
	});

	it("leaves /v1/systemone and GET requests untouched", async () => {
		const systemOne = new Request("https://api.sference.com/v1/systemone", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ state: "x", questions: {} }),
		});
		assert.equal(await rewriteResponsesRequest(systemOne), undefined);

		const getReq = new Request("https://api.sference.com/v1/models", { method: "GET" });
		assert.equal(await rewriteResponsesRequest(getReq), undefined);
	});
});

describe("parseRetryAfterMs & RetryAfterTracker", () => {
	it("parses retry-after-ms, delta seconds, and HTTP-date while ignoring junk", () => {
		const now = Date.parse("2026-12-24T12:00:00Z");
		assert.equal(parseRetryAfterMs(new Headers({ "retry-after-ms": "2500", "retry-after": "10" }), now), 2500);
		assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "7" }), now), 7000);
		assert.equal(
			parseRetryAfterMs(new Headers({ "retry-after": "Thu, 24 Dec 2026 12:00:15 GMT" }), now),
			15_000,
		);
		assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "-5" }), now), undefined);
		assert.equal(parseRetryAfterMs(new Headers({ "retry-after": "not-a-date" }), now), undefined);
	});

	it("tracks deadlines per model for 429/503 only and honours the longest delay", () => {
		const tracker = new RetryAfterTracker();
		tracker.record("glm-5.3", 500, new Headers({ "retry-after": "60" }), 1000);
		assert.equal(tracker.delayFor("glm-5.3", undefined, 1000), undefined);

		tracker.record("glm-5.3", 429, new Headers({ "retry-after": "10" }), 1000);
		tracker.record("glm-5.3", 503, new Headers({ "retry-after": "4" }), 2000);
		// Original deadline (11000) beats shorter later refusal (6000).
		assert.equal(tracker.delayFor("glm-5.3", 3000, 3000), 8000);
		// Error-supplied retryAfterMs wins when larger.
		assert.equal(tracker.delayFor("glm-5.3", 12_000, 3000), 12_000);
		// Once expired, deadline is cleared.
		assert.equal(tracker.delayFor("glm-5.3", undefined, 12_000), undefined);
	});
});
