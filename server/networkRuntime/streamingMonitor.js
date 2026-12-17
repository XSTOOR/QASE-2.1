/**
 * Phase 10N · #24356 — SSE / streaming response monitoring.
 *
 * Detects text/event-stream (SSE) and other long-lived streaming responses
 * from the request/response records already captured by the QA monitor and
 * the in-page collector (URL + status + resourceType + timing metadata —
 * never bodies). Intentional long-lived streams are lifecycle records, NOT
 * timeouts: a 60s+ open stream is expected behavior for SSE and must never
 * be classified as a timeout finding.
 */

/** Response content-type, headers object or Playwright Response. */
function contentTypeFrom(response) {
	try {
		const headers = response?.headers?.() ?? response?.headers ?? {};
		const ct = headers['content-type'] ?? headers['Content-Type'] ?? '';
		return String(ct);
	} catch { return ''; }
}

export function isEventStream(contentType = '') {
	return /text\/event-stream/i.test(String(contentType ?? ''));
}

/**
 * Classify response records for streaming behavior.
 * Each record: { url, status, resourceType?, contentLength?, durationMs?, contentType?, body? }
 * (metadata only — this module never reads or stores response bodies).
 */
export function classifyStreamingResponses(responses = [], options = {}) {
	const streamDurationMs = options.streamDurationMs ?? 5000;   // "long-lived" threshold
	const streams = [];
	const findings = [];

	for (const response of responses ?? []) {
		const contentType = response?.contentType ?? '';
		const url = typeof response?.url === 'string' ? response.url : '';
		const status = response?.status ?? null;
		const durationMs = response?.durationMs ?? null;
		const resourceType = response?.resourceType ?? null;

		const sse = isEventStream(contentType);
		// Long-lived non-SSE streaming (chunked downloads, media) — only when
		// the record itself carries timing evidence.
		const longLived = !sse && durationMs !== null && durationMs >= streamDurationMs;

		if (!sse && !longLived) continue;

		const stream = {
			url,
			status,
			kind: sse ? 'sse' : 'long-lived-response',
			contentType: sse ? 'text/event-stream' : (contentType || null),
			durationMs,
			open: true, // updated below when the record is finished
		};
		streams.push(stream);

		// SSE handshake failures — browser-observable via status.
		if (sse && status !== null && status >= 400) {
			findings.push({
				category: 'streaming',
				severity: status >= 500 ? 'high' : 'medium',
				kind: 'streaming-failure',
				message: `SSE endpoint returned HTTP ${status} — ${url || 'unknown origin'}.`,
				evidence: { url, status, kind: 'sse' },
			});
		}
	}

	return { streams, findings, streamCount: streams.length, note: 'long-lived streams are expected (not timeouts)' };
}

/**
 * Finalize streaming records against the drained in-page net events.
 * A stream that ended during the window is recorded as ended (natural vs
 * error termination); one still open at drain time stays open — NOT a
 * timeout.
 */
export function finalizeStreaming(streamingAnalysis = {}, netEvents = []) {
	for (const stream of streamingAnalysis.streams ?? []) {
		if (!stream?.url) continue;
		// Look for the same request (path only, query strings vary) finishing.
		const match = netEvents.find(e => {
			if (!e?.url) return false;
			const pathA = String(e.url).split('?')[0];
			const pathB = String(stream.url).split('?')[0];
			return pathA === pathB;
		});
		if (match) {
			stream.open = false;
			stream.endedAt = match.ts ?? null;
			// Error termination: in-page collector reports failure for the URL.
			if (match.failed) {
				stream.termination = 'error';
			} else {
				stream.termination = 'natural';
			}
		}
	}
	return streamingAnalysis;
}
