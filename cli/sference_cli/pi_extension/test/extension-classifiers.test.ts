import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";

// Pin the "pi with classifier support" path: a fake TypeSafe provider whose
// classify() records its binding. mock.module() needs the specifier to
// resolve, so the devDependencies must be installed (CI does) — the mock
// then replaces the real pi-ai either way.
const classifyCalls: Array<{ thisId: string | undefined; args: unknown[] }> = [];
const fakeTypesafe = {
	id: "typesafe",
	classify: function (this: { id: string }, ...args: unknown[]) {
		classifyCalls.push({ thisId: this?.id, args });
		return { decision: "ok" };
	},
};
mock.module("@earendil-works/pi-ai/providers/all", {
	namedExports: { builtinProviders: () => [fakeTypesafe] },
});

import sferenceProvider from "../index.ts";
import { CLASSIFIER_API, PROVIDER_ID } from "../lib/config.ts";

function mockPi() {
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

describe("with a System One adapter", () => {
	it("borrows pi's TypeSafe classify and registers it for decision models", async () => {
		const { pi, providers } = mockPi();
		await sferenceProvider(pi as never);
		const config = providers.get(PROVIDER_ID)!;
		const classifiers = config.classifiers as Record<string, { classify: (...args: unknown[]) => unknown }>;
		assert.deepEqual(Object.keys(classifiers), [CLASSIFIER_API]);
		// The borrowed classify keeps its binding to the TypeSafe provider.
		const result = classifiers[CLASSIFIER_API]!.classify({ state: {} }, { signal: new AbortController().signal });
		assert.deepEqual(result, { decision: "ok" });
		assert.equal(classifyCalls[0]?.thisId, "typesafe");

		// The seed is a snapshot of the live catalog, so its decision models are
		// offered before the first fetch too.
		const models = config.models as Array<{ id: string; type?: string }>;
		assert.deepEqual(
			models.filter((model) => model.type === "classifier").map((model) => model.id).sort(),
			["Cloudflare/clef", "baselabs/mammoth-1"],
		);
	});

	it("keeps and re-stamps decision models from the stored catalog", async () => {
		const { pi, providers } = mockPi();
		await sferenceProvider(pi as never);
		const refreshModels = providers.get(PROVIDER_ID)!.refreshModels as (options: unknown) => Promise<unknown>;
		const models = (await refreshModels({
			allowNetwork: false,
			stored: {
				checkedAt: Date.now(),
				models: [
					// serviceTiers records which tiers the catalog published prices
					// for when this entry was stored; the picker offers exactly those.
					{ id: "x/chat", name: "Chat", input: ["text"], type: "chat", serviceTiers: ["flex", "priority"] },
					// As an older extension stored it: no provider fields, no compat.
					{ id: "x/decide", name: "Decide", input: ["text"], type: "classifier" },
				],
			},
		})) as Array<{
			id: string;
			api?: string;
			type?: string;
			compat?: Record<string, unknown>;
		}>;
		assert.deepEqual(models.map((m) => m.id).sort(), ["chat", "chat-flex", "chat-priority", "x/decide"]);
		const decide = models.find((model) => model.id === "x/decide");
		assert.equal(decide?.type, "classifier");
		assert.equal(decide?.api, CLASSIFIER_API);
		// sference's image format is re-stamped even on old stored entries.
		assert.equal(decide?.compat?.imageInput, "images");
		assert.equal(decide?.compat?.sendImageOptInHeader, false);
	});
});
