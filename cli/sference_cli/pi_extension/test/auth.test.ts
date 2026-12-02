import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { loginWithDeviceFlow, refreshDeviceGrant } from "../lib/auth.ts";

const BASE = "https://api.example.test/v1";

/** A fetch that answers each call with the next scripted response and records the requests. */
function scripted(responses: Array<[number, unknown]>) {
	const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
	const fetchImpl = (async (url: string, init?: RequestInit) => {
		calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) });
		const [status, body] = responses.shift() ?? [500, {}];
		return new Response(JSON.stringify(body), { status });
	}) as typeof fetch;
	return { fetchImpl, calls };
}

function callbacks() {
	const shown: Array<{ userCode: string; verificationUri: string }> = [];
	return {
		shown,
		cb: {
			onAuth: () => {},
			onDeviceCode: (info: { userCode: string; verificationUri: string }) => shown.push(info),
			onPrompt: async () => "",
			onSelect: async () => undefined,
		},
	};
}

describe("loginWithDeviceFlow", () => {
	it("shows the code, honours pending and slow_down, and returns the grant", async () => {
		const { fetchImpl, calls } = scripted([
			[
				200,
				{
					device_code: "dc",
					user_code: "ABCD-EFGH",
					verification_uri: "https://console.example.test/device",
					expires_in: 600,
					interval: 5,
				},
			],
			[400, { error: "authorization_pending" }],
			[400, { error: "slow_down" }],
			[200, { access_token: "at", refresh_token: "rt", expires_in: 86400 }],
		]);
		const sleeps: number[] = [];
		let clock = 1_000_000;
		const { shown, cb } = callbacks();

		const creds = await loginWithDeviceFlow(BASE, cb, {
			fetch: fetchImpl,
			sleep: async (ms) => {
				sleeps.push(ms);
				clock += ms;
			},
			now: () => clock,
			deviceLabel: "pi on host",
		});

		assert.deepEqual(calls[0], {
			url: `${BASE}/oauth/device_code`,
			body: { client_id: "sference-cli", device_label: "pi on host" },
		});
		assert.equal(shown[0]?.userCode, "ABCD-EFGH");
		assert.equal(shown[0]?.verificationUri, "https://console.example.test/device?code=ABCD-EFGH");
		assert.deepEqual(calls[1]?.body, {
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			client_id: "sference-cli",
			device_code: "dc",
		});
		// slow_down adds 5s to every later poll.
		assert.deepEqual(sleeps, [5000, 5000, 10000]);
		assert.equal(creds.access, "at");
		assert.equal(creds.refresh, "rt");
		// Expiry is absolute and lands a minute early, so pi refreshes before the server rejects.
		assert.equal(creds.expires, clock + 86_400_000 - 60_000);
	});

	it("fails on a terminal error instead of polling on", async () => {
		const { fetchImpl } = scripted([
			[200, { device_code: "dc", user_code: "C", verification_uri: "u", expires_in: 600, interval: 1 }],
			[400, { error: "access_denied", error_description: "The user denied the request" }],
		]);
		await assert.rejects(
			loginWithDeviceFlow(BASE, callbacks().cb, { fetch: fetchImpl, sleep: async () => {} }),
			/The user denied the request \(access_denied\)/u,
		);
	});

	it("gives up when the device code expires", async () => {
		const { fetchImpl } = scripted([
			[200, { device_code: "dc", user_code: "C", verification_uri: "u", expires_in: 12, interval: 5 }],
			[400, { error: "authorization_pending" }],
			[400, { error: "authorization_pending" }],
		]);
		let clock = 0;
		await assert.rejects(
			loginWithDeviceFlow(BASE, callbacks().cb, {
				fetch: fetchImpl,
				sleep: async (ms) => {
					clock += ms;
				},
				now: () => clock,
			}),
			/expired before approval/u,
		);
	});
});

describe("refreshDeviceGrant", () => {
	it("presents the refresh token and returns the rotated pair", async () => {
		const { fetchImpl, calls } = scripted([
			[200, { access_token: "at2", refresh_token: "rt2", expires_in: 100 }],
		]);
		const creds = await refreshDeviceGrant(
			BASE,
			{ access: "at", refresh: "rt", expires: 0 },
			new AbortController().signal,
			{ fetch: fetchImpl, now: () => 0 },
		);
		assert.deepEqual(calls[0], {
			url: `${BASE}/oauth/token`,
			body: { grant_type: "refresh_token", client_id: "sference-cli", refresh_token: "rt" },
		});
		assert.deepEqual(creds, { access: "at2", refresh: "rt2", expires: 100_000 - 60_000 });
	});

	it("tells the user to sign in again when the grant is gone", async () => {
		const { fetchImpl } = scripted([
			[400, { error: "invalid_grant", error_description: "Unknown refresh token" }],
		]);
		await assert.rejects(
			refreshDeviceGrant(BASE, { access: "a", refresh: "r", expires: 0 }, new AbortController().signal, {
				fetch: fetchImpl,
			}),
			/Unknown refresh token \(invalid_grant\)\. Run \/login sference/u,
		);
	});
});
