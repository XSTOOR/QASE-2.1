/**
 * Phase 10N · #24356 — WebSocket lifecycle classification.
 *
 * The QA live page monitor (server/qa/browser.js:375-382) already captures
 * raw WebSocket entries into log.websockets (URL masked via policy, frame
 * counts, error text, opened/closed timestamps — NEVER payloads). This module
 * classifies those entries AFTER the capture window: it owns no listeners of
 * its own (no duplicate page.on('websocket') registrations) and stores only
 * metadata — masked URL, lifecycle state, close code/reason, duration, frame
 * counts. Message payloads and authentication tokens are never recorded.
 */

/** Close-code classification (RFC 6455 + common browser-observed codes). */
export function classifyCloseCode(code) {
	if (code === 1000) return { category: 'normal', label: 'Normal closure', expected: true };
	if (code === 1001) return { category: 'going-away', label: 'Endpoint going away (navigation/teardown)', expected: true };
	if (code === 1005) return { category: 'no-status', label: 'No status code present', expected: true };
	if (code === 1006) return { category: 'abnormal', label: 'Abnormal closure (transport dropped)', expected: false };
	if (code === 1015) return { category: 'tls', label: 'TLS handshake failure', expected: false };
	if (code >= 1012 && code <= 1014) return { category: 'server', label: 'Server terminating connection', expected: false };
	if (code === 1008) return { category: 'policy', label: 'Policy violation', expected: false };
	if (code >= 4000) return { category: 'application', label: 'Application-defined close', expected: false };
	return { category: 'unknown', label: `Close code ${code}`, expected: false };
}

/** WebSocket failure reasons from the raw socket errors array. */
function classifySocketErrors(errors = []) {
	for (const err of errors ?? []) {
		const text = String(err ?? '');
		if (/handshake/i.test(text)) return { kind: 'handshake', evidence: text.slice(0, 200) };
		if (/refused|dns|tls|certificate|reset/i.test(text)) return { kind: 'connection', evidence: text.slice(0, 200) };
	}
	return null;
}

/**
 * Classify a single raw websocket entry from log.websockets.
 * Returns null when nothing notable happened (opened, used, closed normally
 * — an entirely healthy socket produces no finding).
 */
export function classifyWebsocketEntry(entry) {
	if (!entry || typeof entry !== 'object') return null;
	const openedAt = entry.openedAt ?? null;
	const closedAt = entry.closedAt ?? undefined;
	const frames = entry.frames ?? 0;
	const errors = entry.errors ?? [];
	const maskedUrl = typeof entry.url === 'string' ? entry.url : '';

	const lifecycle = closedAt === undefined
		? (errors.length ? 'failed' : 'established')
		: 'closed';
	const durationMs = closedAt !== undefined && openedAt ? closedAt - openedAt : null;
	// The QA monitor records no close code (Playwright does not expose it on
	// 'close'); we never fabricate one. Page teardown closing the socket is
	// not a failure.
	const teardownClose = closedAt !== undefined && openedAt === null;

	const socketError = classifySocketErrors(errors);

	const finding = {
		category: 'websocket',
		lifecycle,
		durationMs,
		frames,
		evidence: {
			url: maskedUrl,
			frames,
			errors: errors.slice(0, 3),
			closed: closedAt !== undefined,
		},
	};

	if (socketError) {
		return { ...finding, severity: 'high', kind: 'websocket-connection-failure', message: `WebSocket connection failure (${socketError.kind}) — ${maskedUrl || 'unknown origin'}.` };
	}
	if (closedAt !== undefined && durationMs !== null && durationMs < 300 && frames === 0) {
		// Opened and closed almost immediately with no traffic — handshake
		// level problem (e.g. rejected upgrade), browser-observable.
		return { ...finding, severity: 'medium', kind: 'websocket-connection-failure', message: `WebSocket closed immediately after connect (${durationMs}ms, no frames) — ${maskedUrl || 'unknown origin'}.` };
	}
	if (lifecycle === 'failed') {
		return { ...finding, severity: 'high', kind: 'websocket-connection-failure', message: `WebSocket reported a socket error — ${maskedUrl || 'unknown origin'}.` };
	}
	// Healthy / teardown socket — captured as a lifecycle record, no finding.
	return null;
}

/**
 * #24928: reconnection detection — group entries by URL and observe
 * close→reopen sequences. A client that reconnects produces multiple
 * log.websockets entries for the same URL (page.on('websocket') fires
 * per socket). We detect:
 *  - reconnects: an entry whose openedAt follows a sibling's closedAt
 *  - a reconnect after a FAILED socket (previous entry errored) is the
 *    strongest signal — the app itself detected the drop and retried.
 * Honest limits: entries are capped at maxSockets and ordered by capture
 * order (the QA monitor pushes in event order); we never fabricate gaps.
 */
function detectReconnections(entries, entriesByUrl) {
	const reconnects = [];
	for (const [url, group] of entriesByUrl) {
		if (group.length < 2) continue;
		const sorted = [...group].sort((a, b) => (a.openedAt ?? 0) - (b.openedAt ?? 0));
		for (let i = 1; i < sorted.length; i++) {
			const previous = sorted[i - 1];
			const current = sorted[i];
			if (previous.closedAt === undefined) continue; // never closed — parallel sockets, not a reconnect
			if (current.openedAt != null && current.openedAt >= previous.closedAt) {
				reconnects.push({
					url,
					occurrences: 0, // filled by caller with the group count
					previousFailure: Boolean(previous.errors?.length) || classifyWebsocketEntry(previous) !== null,
					previousClosedAt: previous.closedAt,
					reopenedAt: current.openedAt,
					gapMs: current.openedAt - previous.closedAt,
				});
			}
		}
	}
	return reconnects.map(r => ({ ...r, occurrences: (entriesByUrl.get(r.url) ?? []).length }));
}

/**
 * Classify all WebSocket entries from a page log.
 * Returns { sockets, findings, totalSockets, failedSockets } — findings only
 * for failure-shaped sockets, lifecycle entries (metadata only) for all.
 * #24928: also returns reconnections (same-URL close→reopen sequences) and
 * an honest reconnection summary; a failed socket that reconnects is noted
 * on the summary, never on a fabricated finding.
 */
export function classifyWebsockets(websocketEntries = [], options = {}) {
	const maxSockets = options.maxSockets ?? 50;
	const sockets = [];
	const findings = [];
	for (const entry of websocketEntries?.slice(0, maxSockets) ?? []) {
		const lifecycle = {
			url: typeof entry.url === 'string' ? entry.url : '',
			state: entry.closedAt !== undefined ? 'closed' : (entry.errors?.length ? 'failed' : 'established'),
			openedAt: entry.openedAt ?? null,
			closedAt: entry.closedAt ?? undefined,
			durationMs: entry.closedAt !== undefined && entry.openedAt ? entry.closedAt - entry.openedAt : null,
			frames: entry.frames ?? 0,
			// Message payloads are NEVER copied — count only.
		};
		const finding = classifyWebsocketEntry(entry);
		if (finding) {
			findings.push(finding);
			lifecycle.failureKind = finding.kind;
			lifecycle.severity = finding.severity;
		}
		sockets.push(lifecycle);
	}
	// #24928: reconnection analysis — group the RAW entries by URL (errors
	// are on the raw entries, not the lifecycle projection).
	const entriesByUrl = new Map();
	const capped = (websocketEntries ?? []).slice(0, maxSockets);
	for (const entry of capped) {
		const url = typeof entry?.url === 'string' ? entry.url : '';
		if (!url) continue;
		if (!entriesByUrl.has(url)) entriesByUrl.set(url, []);
		entriesByUrl.get(url).push(entry);
	}
	const reconnects = detectReconnections(capped, entriesByUrl);
	const reconnectingUrls = [...new Set(reconnects.map(r => r.url))];
	const summary = {
		totalSockets: sockets.length,
		failedSockets: findings.length,
		reconnectingUrls: reconnectingUrls.length,
		// Honest note: the page's WS client retried after a drop (or drops).
		// This is browser-observed behavior, not a defect verdict.
		note: reconnects.length
			? `${reconnects.length} reconnect event(s) across ${reconnectingUrls.length} endpoint(s) — the client retried after closing.`
			: null,
	};
	return {
		sockets,
		findings,
		totalSockets: sockets.length,
		failedSockets: findings.length,
		reconnections: reconnects,
		reconnectionSummary: reconnects.length ? summary : null,
	};
}
