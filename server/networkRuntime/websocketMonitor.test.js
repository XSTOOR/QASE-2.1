import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCloseCode, classifyWebsocketEntry, classifyWebsockets } from './websocketMonitor.js';
import { isEventStream, classifyStreamingResponses, finalizeStreaming } from './streamingMonitor.js';

const base = (url = 'wss://example.com/socket') => ({ url, frames: 42, errors: [], closedAt: undefined, openedAt: Date.now() - 1000 });

test('#24356: classifyCloseCode maps codes with expectedness', () => {
	assert.equal(classifyCloseCode(1000).expected, true);   // normal closure
	assert.equal(classifyCloseCode(1001).expected, true);   // teardown
	assert.equal(classifyCloseCode(1006).expected, false);  // abnormal
	assert.equal(classifyCloseCode(1015).category, 'tls');
	assert.equal(classifyCloseCode(4100).category, 'application');
});

test('#24356: healthy websocket produces NO finding', () => {
	assert.equal(classifyWebsocketEntry(base()), null);
});

test('#24356: socket error produces a WebSocket Connection Failure finding (high)', () => {
	const finding = classifyWebsocketEntry({ ...base(), errors: ['WebSocket handshake error'] });
	assert.equal(finding.kind, 'websocket-connection-failure');
	assert.equal(finding.severity, 'high');
	assert.equal(finding.evidence.url, 'wss://example.com/socket');
	assert.equal(finding.evidence.frames, 42);
	// payload fields never exist on the finding
	assert.equal(finding.evidence.payload, undefined);
});

test('#24356: immediate close with no frames is a connection failure (medium)', () => {
	const now = Date.now();
	const finding = classifyWebsocketEntry({ ...base(), closedAt: now - 900, openedAt: now - 990, frames: 0 });
	assert.equal(finding.kind, 'websocket-connection-failure');
	assert.equal(finding.severity, 'medium');
});

test('#24356: classifyWebsockets produces lifecycle records + findings, no payloads', () => {
	const result = classifyWebsockets([
		{ ...base(), frames: 10 },
		{ ...base('wss://bad.example/ws'), errors: ['connection refused'], frames: 0 },
	]);
	assert.equal(result.totalSockets, 2);
	assert.equal(result.failedSockets, 1);
	assert.equal(result.sockets[0].state, 'established');
	assert.equal(result.sockets[1].state, 'failed');
	assert.equal(result.sockets[0].payload, undefined);
	assert.equal(result.sockets[1].frames, 0);
	assert.ok(!('messages' in result.sockets[1]));
});

test('#24356: teardown-close (no openedAt) is not a failure', () => {
	const finding = classifyWebsocketEntry({ url: 'wss://example.com/s', frames: 5, errors: [], closedAt: Date.now(), openedAt: null });
	assert.equal(finding, null);
});

test('#24356: isEventStream detects SSE content types', () => {
	assert.equal(isEventStream('text/event-stream'), true);
	assert.equal(isEventStream('text/event-stream; charset=utf-8'), true);
	assert.equal(isEventStream('application/json'), false);
	assert.equal(isEventStream(''), false);
});

test('#24356: SSE response detected as stream; long-lived stream is NOT a timeout', () => {
	const result = classifyStreamingResponses([
		{ url: 'https://example.com/api/events', status: 200, contentType: 'text/event-stream', durationMs: 60000 },
		{ url: 'https://example.com/api/data', status: 200, contentType: 'application/json', durationMs: 700 },
	]);
	assert.equal(result.streamCount, 1);
	assert.equal(result.streams[0].kind, 'sse');
	assert.equal(result.streams[0].open, true);
	assert.equal(result.findings.length, 0); // 60s+ open stream — no timeout finding
});

test('#24356: SSE endpoint returning 5xx is a streaming failure', () => {
	const result = classifyStreamingResponses([
		{ url: 'https://example.com/api/sse', status: 500, contentType: 'text/event-stream' },
	]);
	assert.equal(result.findings[0].kind, 'streaming-failure');
	assert.equal(result.findings[0].severity, 'high');
	assert.equal(result.findings[0].evidence.status, 500);
});

test('#24356: non-SSE long-lived responses become long-lived-response records', () => {
	const result = classifyStreamingResponses([
		{ url: 'https://example.com/api/long', status: 200, contentType: 'application/octet-stream', durationMs: 9000 },
	]);
	assert.equal(result.streams[0].kind, 'long-lived-response');
	assert.equal(result.findings.length, 0);
});

test('#24356: finalizeStreaming marks natural vs error termination, open stays open', () => {
	const analysis = classifyStreamingResponses([{ url: 'https://example.com/api/events', status: 200, contentType: 'text/event-stream' }]);
	finalizeStreaming(analysis, [
		{ url: 'https://example.com/api/events?token=x', ts: 123, failed: false },
		{ url: 'https://example.com/api/other', failed: false },
	]);
	assert.equal(analysis.streams[0].open, false);
	assert.equal(analysis.streams[0].termination, 'natural');
	// still-open stream never gains a timeout
	const analysis2 = classifyStreamingResponses([{ url: 'https://example.com/api/open', status: 200, contentType: 'text/event-stream' }]);
	finalizeStreaming(analysis2, []);
	assert.equal(analysis2.streams[0].open, true);
	assert.equal(analysis2.findings.length, 0);
});

test('#24356: finalizeStreaming flags error termination', () => {
	const analysis = classifyStreamingResponses([{ url: 'https://example.com/api/broke', status: 200, contentType: 'text/event-stream' }]);
	finalizeStreaming(analysis, [{ url: 'https://example.com/api/broke', ts: 999, failed: true }]);
	assert.equal(analysis.streams[0].termination, 'error');
});

// --- #24928: WebSocket reconnection detection ---

test('#24928: same-URL close→reopen sequence is detected as a reconnect', () => {
	const result = classifyWebsockets([
		{ url: 'wss://example.com/live', openedAt: 1000, closedAt: 4000, frames: 12, errors: [] },
		{ url: 'wss://example.com/live', openedAt: 4600, closedAt: 9000, frames: 20, errors: [] },
	]);
	assert.equal(result.reconnections.length, 1, 'the close→reopen pair is one reconnect');
	assert.equal(result.reconnections[0].url, 'wss://example.com/live');
	assert.equal(result.reconnections[0].gapMs, 600, 'reconnect gap = reopenedAt - previousClosedAt');
	assert.equal(result.reconnections[0].occurrences, 2, 'occurrences = sockets on the URL');
	assert.equal(result.reconnections[0].previousFailure, false, 'first socket was healthy');
	assert.ok(result.reconnectionSummary, 'summary present when reconnections exist');
	assert.match(result.reconnectionSummary.note, /1 reconnect event/);
});

test('#24928: reconnect after a FAILED socket flags previousFailure honestly', () => {
	const result = classifyWebsockets([
		{ url: 'wss://example.com/drop', openedAt: 1000, closedAt: 2000, frames: 0, errors: ['connection reset'] },
		{ url: 'wss://example.com/drop', openedAt: 2500, closedAt: 6000, frames: 8, errors: [] },
	]);
	assert.equal(result.reconnections.length, 1);
	assert.equal(result.reconnections[0].previousFailure, true, 'the dropped socket is recorded as the previous failure');
	// The failure itself still files as a finding — reconnection is metadata.
	assert.ok(result.findings.length >= 1, 'the failed socket is still a failure finding');
});

test('#24928: parallel sockets (no close before the next open) are NOT reconnects', () => {
	const result = classifyWebsockets([
		{ url: 'wss://example.com/parallel', openedAt: 1000, closedAt: undefined, frames: 5, errors: [] },
		{ url: 'wss://example.com/parallel', openedAt: 1200, closedAt: 5000, frames: 6, errors: [] },
	]);
	assert.equal(result.reconnections.length, 0, 'open open → parallel, not a reconnect');
	assert.equal(result.reconnectionSummary, null, 'no summary without reconnects');
});

test('#24928: different URLs never group into reconnects', () => {
	const result = classifyWebsockets([
		{ url: 'wss://a.example.com/live', openedAt: 1000, closedAt: 2000, frames: 3, errors: [] },
		{ url: 'wss://b.example.com/live', openedAt: 3000, closedAt: 4000, frames: 3, errors: [] },
	]);
	assert.equal(result.reconnections.length, 0);
});

test('#24928: three swings on one URL yield two reconnect events', () => {
	const result = classifyWebsockets([
		{ url: 'wss://example.com/flaky', openedAt: 1000, closedAt: 2000, frames: 1, errors: [] },
		{ url: 'wss://example.com/flaky', openedAt: 2500, closedAt: 3000, frames: 1, errors: [] },
		{ url: 'wss://example.com/flaky', openedAt: 3500, closedAt: undefined, frames: 1, errors: [] },
	]);
	assert.equal(result.reconnections.length, 2);
	assert.equal(result.reconnectionSummary.reconnectingUrls, 1);
});
