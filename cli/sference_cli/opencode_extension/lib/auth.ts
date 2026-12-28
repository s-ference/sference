/**
 * sference SSO for OpenCode: the RFC 8628 device flow `sference auth login`
 * uses, exposed through OpenCode's integration auth (`opencode auth login
 * sference` or `/connect`).
 *
 * OpenCode stores the grant in its own credential store and refreshes it under
 * its own lock. That matters: the platform rotates the refresh token on every
 * refresh and revokes the whole grant when a rotated-out token is presented
 * again. Sharing `~/.sference/credentials.json` with the CLI would let the two
 * race each other into a revoked grant, so OpenCode gets a grant of its own.
 *
 * Pure apart from `fetch` (injectable) so it is testable without OpenCode.
 */

import { Credential, Integration } from "@opencode/plugin";
import type { IntegrationOAuthAuthorization } from "@opencode/plugin/promise/integration";

import { OAUTH_CLIENT_ID } from "./config.ts";

/** Refresh this long before expiry so a token never dies mid-request. */
const EXPIRY_SKEW_MS = 60_000;
/** RFC 8628: `slow_down` adds 5 seconds to the polling interval. */
const SLOW_DOWN_STEP_S = 5;

export const OAUTH_METHOD_ID = Integration.MethodID.make("oauth");

type Fetch = typeof fetch;

export interface DeviceFlowDeps {
	fetch?: Fetch;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	now?: () => number;
	deviceLabel?: string;
	signal?: AbortSignal;
}

interface TokenResponse {
	access_token: string;
	refresh_token: string;
	expires_in: number;
}

export class SferenceAuthError extends Error {
	readonly code: string;

	constructor(code: string, description: string, hint?: string) {
		super(`${description} (${code})${hint ? `. ${hint}` : ""}`);
		this.code = code;
	}
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/** POST JSON; HTTP error statuses are data (the device flow signals state through 400 bodies). */
async function postJson(
	fetchImpl: Fetch,
	url: string,
	body: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetchImpl(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify(body),
		signal,
	});
	const text = await response.text();
	let parsed: unknown = {};
	try {
		parsed = text ? JSON.parse(text) : {};
	} catch {
		parsed = {};
	}
	return {
		status: response.status,
		body: typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {},
	};
}

function errorFrom(
	status: number,
	body: Record<string, unknown>,
	fallback: string,
	hint?: string,
): SferenceAuthError {
	const code = typeof body.error === "string" ? body.error : `http_${status}`;
	const description = typeof body.error_description === "string" ? body.error_description : fallback;
	return new SferenceAuthError(code, description, hint);
}

function toCredentials(
	tokens: Record<string, unknown>,
	now: number,
	methodID: Integration.MethodID = OAUTH_METHOD_ID,
): Credential.OAuth {
	const { access_token, refresh_token, expires_in } = tokens as Partial<TokenResponse>;
	if (typeof access_token !== "string" || typeof refresh_token !== "string") {
		throw new SferenceAuthError("invalid_response", "token response is missing tokens");
	}
	const lifetimeMs = (typeof expires_in === "number" ? expires_in : 0) * 1000;
	return {
		type: "oauth",
		methodID,
		access: access_token,
		refresh: refresh_token,
		expires: Math.floor(now + lifetimeMs - EXPIRY_SKEW_MS),
	};
}

/**
 * Start the RFC 8628 device flow and return OpenCode's `auto` OAuth
 * authorization descriptor. The `callback` promise polls `/oauth/token` until
 * the user approves in the sference console, denies, or the device code expires.
 */
export async function startDeviceAuthorization(
	baseUrl: string,
	deps: DeviceFlowDeps = {},
): Promise<IntegrationOAuthAuthorization> {
	const fetchImpl = deps.fetch ?? fetch;
	const sleep = deps.sleep ?? abortableSleep;
	const now = deps.now ?? Date.now;
	const signal = deps.signal;

	const start = await postJson(
		fetchImpl,
		`${baseUrl}/oauth/device_code`,
		{
			client_id: OAUTH_CLIENT_ID,
			...(deps.deviceLabel ? { device_label: deps.deviceLabel } : {}),
		},
		signal,
	);
	if (start.status !== 200) throw errorFrom(start.status, start.body, "could not start device login");
	const userCode = String(start.body.user_code ?? "");
	const deviceCode = String(start.body.device_code ?? "");
	const verificationUri = String(start.body.verification_uri ?? "");
	if (!userCode || !deviceCode || !verificationUri) {
		throw new SferenceAuthError("invalid_response", "device_code response is incomplete");
	}
	let intervalS = Number(start.body.interval) || 5;
	const expiresInS = Number(start.body.expires_in) || 600;
	const deadline = Math.floor(now() + expiresInS * 1000);

	// The console pre-fills the code from the query string, as `sference auth login` opens it.
	const url = `${verificationUri}?code=${encodeURIComponent(userCode)}`;

	const callback = (async (): Promise<Credential.OAuth> => {
		while (true) {
			if (now() + intervalS * 1000 > deadline) {
				throw new SferenceAuthError("expired_token", "device code expired before approval");
			}
			await sleep(intervalS * 1000, signal);
			const poll = await postJson(
				fetchImpl,
				`${baseUrl}/oauth/token`,
				{
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
					client_id: OAUTH_CLIENT_ID,
					device_code: deviceCode,
				},
				signal,
			);
			if (poll.status === 200) return toCredentials(poll.body, now());
			const code = typeof poll.body.error === "string" ? poll.body.error : "";
			if (code === "authorization_pending") continue;
			if (code === "slow_down") {
				intervalS += SLOW_DOWN_STEP_S;
				continue;
			}
			throw errorFrom(poll.status, poll.body, "device login failed");
		}
	})();

	return {
		url,
		instructions: `Confirm code ${userCode} and approve this device in the sference console.`,
		expiresAt: deadline,
		mode: "auto",
		callback,
	};
}

/**
 * Exchange the refresh token. The server rotates it: the returned pair
 * replaces the old one, which OpenCode persists before anything else reuses it.
 */
export async function refreshDeviceGrant(
	baseUrl: string,
	credential: Credential.OAuth,
	deps: Pick<DeviceFlowDeps, "fetch" | "now" | "signal"> = {},
): Promise<Credential.OAuth> {
	const fetchImpl = deps.fetch ?? fetch;
	const now = deps.now ?? Date.now;
	const result = await postJson(
		fetchImpl,
		`${baseUrl}/oauth/token`,
		{ grant_type: "refresh_token", client_id: OAUTH_CLIENT_ID, refresh_token: credential.refresh },
		deps.signal,
	);
	if (result.status !== 200) {
		throw errorFrom(
			result.status,
			result.body,
			"token refresh failed",
			"Run `opencode auth login sference` to sign in again.",
		);
	}
	return toCredentials(result.body, now(), credential.methodID);
}
