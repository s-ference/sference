/**
 * Sference SSO for pi: the RFC 8628 device flow `sference auth login` uses,
 * exposed through pi's `/login sference`.
 *
 * pi stores the grant in its own auth.json and refreshes it under its
 * credential-store lock. That matters: the platform rotates the refresh token
 * on every refresh and revokes the whole grant when a rotated-out token is
 * presented again. Sharing `~/.sference/credentials.json` with the CLI would
 * let the two race each other into a revoked grant, so pi gets a grant of its
 * own.
 *
 * Pure apart from `fetch` (injectable) so it is testable without pi.
 */

import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";

import { OAUTH_CLIENT_ID } from "./config.ts";

/** Refresh this long before expiry so a token never dies mid-request. */
const EXPIRY_SKEW_MS = 60_000;
/** RFC 8628: `slow_down` adds 5 seconds to the polling interval. */
const SLOW_DOWN_STEP_S = 5;

type Fetch = typeof fetch;

export interface DeviceFlowDeps {
	fetch?: Fetch;
	sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
	now?: () => number;
	deviceLabel?: string;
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

function toCredentials(tokens: Record<string, unknown>, now: number): OAuthCredentials {
	const { access_token, refresh_token, expires_in } = tokens as Partial<TokenResponse>;
	if (typeof access_token !== "string" || typeof refresh_token !== "string") {
		throw new SferenceAuthError("invalid_response", "token response is missing tokens");
	}
	const lifetimeMs = (typeof expires_in === "number" ? expires_in : 0) * 1000;
	return { access: access_token, refresh: refresh_token, expires: now + lifetimeMs - EXPIRY_SKEW_MS };
}

/** Run the device flow: show the code, wait for approval in the console, return the grant. */
export async function loginWithDeviceFlow(
	baseUrl: string,
	callbacks: OAuthLoginCallbacks,
	deps: DeviceFlowDeps = {},
): Promise<OAuthCredentials> {
	const fetchImpl = deps.fetch ?? fetch;
	const sleep = deps.sleep ?? abortableSleep;
	const now = deps.now ?? Date.now;
	const signal = callbacks.signal;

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

	callbacks.onDeviceCode({
		userCode,
		// The console pre-fills the code from the query string, as `sference auth login` opens it.
		verificationUri: `${verificationUri}?code=${encodeURIComponent(userCode)}`,
		intervalSeconds: intervalS,
		expiresInSeconds: expiresInS,
	});
	callbacks.onProgress?.("Waiting for approval in the Sference console...");

	const deadline = now() + expiresInS * 1000;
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
}

/**
 * Exchange the refresh token. The server rotates it: the returned pair
 * replaces the old one, which pi persists before anything else can reuse it.
 */
export async function refreshDeviceGrant(
	baseUrl: string,
	credentials: OAuthCredentials,
	signal: AbortSignal,
	deps: Pick<DeviceFlowDeps, "fetch" | "now"> = {},
): Promise<OAuthCredentials> {
	const fetchImpl = deps.fetch ?? fetch;
	const now = deps.now ?? Date.now;
	const result = await postJson(
		fetchImpl,
		`${baseUrl}/oauth/token`,
		{ grant_type: "refresh_token", client_id: OAUTH_CLIENT_ID, refresh_token: credentials.refresh },
		signal,
	);
	if (result.status !== 200) {
		throw errorFrom(
			result.status,
			result.body,
			"token refresh failed",
			"Run /login sference to sign in again.",
		);
	}
	return toCredentials(result.body, now());
}
