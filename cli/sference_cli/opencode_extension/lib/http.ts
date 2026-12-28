/**
 * Request body tuning for sference's `/v1/responses` endpoint:
 *   - Strips `max_output_tokens` so the server applies its own 32768 cap and
 *     clamps it to the real prompt length rather than a client estimate.
 *   - Injects `max_queue_wait_s` per service tier (300 s for default/priority,
 *     omitted for flex so SSE opens immediately and streams keepalives while
 *     queued). Caller-set values and background requests are untouched.
 */

import { queueWaitForTier } from "./config.ts";

export function patchResponsesPayload(
	body: unknown,
	queueWaitOverride?: number,
): Record<string, unknown> | undefined {
	// Responses bodies only. Decisions bodies (`state`/`questions`) reject
	// unknown fields with a 400.
	if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
	const payload = body as Record<string, unknown>;
	if (!("input" in payload) || "questions" in payload) return undefined;

	let changed = false;
	const next: Record<string, unknown> = { ...payload };

	if ("max_output_tokens" in next) {
		delete next.max_output_tokens;
		changed = true;
	}

	// Background requests queue by design and reject max_queue_wait_s.
	if (next.max_queue_wait_s === undefined && next.background !== true) {
		const wait = queueWaitForTier(next.service_tier, queueWaitOverride);
		if (wait !== undefined) {
			next.max_queue_wait_s = wait;
			changed = true;
		}
	}

	return changed ? next : undefined;
}

export async function rewriteResponsesRequest(
	request: Request,
	queueWaitOverride?: number,
): Promise<Request | undefined> {
	if (request.method.toUpperCase() !== "POST") return undefined;
	let pathname: string;
	try {
		pathname = new URL(request.url).pathname;
	} catch {
		return undefined;
	}
	if (!pathname.endsWith("/responses")) return undefined;

	const contentType = request.headers.get("content-type") ?? "";
	if (contentType && !contentType.toLowerCase().includes("json")) return undefined;

	let parsed: unknown;
	try {
		parsed = JSON.parse(await request.clone().text());
	} catch {
		return undefined;
	}

	const patched = patchResponsesPayload(parsed, queueWaitOverride);
	if (!patched) return undefined;

	const headers = new Headers(request.headers);
	headers.delete("content-length");
	return new Request(request.url, {
		method: request.method,
		headers,
		body: JSON.stringify(patched),
		signal: request.signal,
	});
}
