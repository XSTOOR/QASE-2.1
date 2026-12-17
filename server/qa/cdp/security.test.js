/**
 * Security & logging tests (ticket #21554): every structured event the CDP
 * manager emits must be redaction-safe (no passwords, tokens, cookies, auth
 * headers, sensitive query params; sanitized URLs), and sessions must be
 * strictly isolated across runs (cross-run / cross-user access rejected).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpConnectionManager } from './connectionManager.js';
import { cdpEvent, redactCdpPayload, pageTargetLabel, cdpActivityNote } from './logging.js';
import { CDP_ERROR_CODES, CDP_STATUS, classifyCdpFailure } from './errors.js';

function fakeCdpSession() {
	const listeners = new Map();
	return {
		sent: [], async send() { return { ok: true }; },
		on(event, handler) { (listeners.get(event) ?? listeners.set(event, []).get(event)).push(handler); },
		once(event, handler) { this.on(event, handler); },
		removeListener() {}, async detach() { this.detached = true; }
	};
}

function fakePageIn(ctx) {
	const page = {
		cdpSession: undefined, closed: false, handlers: {},
		url: () => 'https://example.org/page',
		context: () => ctx, isClosed: () => page.closed,
		on(event, handler) { (page.handlers[event] ??= []).push(handler); },
		once(event, handler) { (page.handlers[event] ??= []).push(handler); },
		emit(event, arg) { for (const h of page.handlers[event] ?? []) h(arg); },
		close: async () => { page.closed = true; for (const h of page.handlers.close ?? []) h(); }
	};
	return page;
}

function fakeContext() {
	return {
		newCDPSession: async page => { page.cdpSession = fakeCdpSession(); return page.cdpSession; },
		handlers: {}, on(event, handler) { (this.handlers[event] ??= []).push(handler); },
		close: async () => {}
	};
}

/** Two complete, independent run browsers (two managers = two runs). */
function twoRuns() {
	const runA = { ctx: fakeContext(), pages: [] };
	const runB = { ctx: fakeContext(), pages: [] };
	for (const run of [runA, runB]) run.browser = { contexts: () => [run.ctx], close: async () => {} };
	runA.manager = createCdpConnectionManager({ browser: runA.browser, engineId: 'chromium', runId: 'run-A', logger: undefined });
	runB.manager = createCdpConnectionManager({ browser: runB.browser, engineId: 'chromium', runId: 'run-B', logger: undefined });
	runA.manager.registerContext(runA.ctx);
	runB.manager.registerContext(runB.ctx);
	return { runA, runB };
}

test('cross-run isolation: run A cannot create a session on run B\'s page', async () => {
	const { runA, runB } = twoRuns();
	const pageB = fakePageIn(runB.ctx);
	runB.pages.push(pageB);
	await assert.rejects(() => runA.manager.createSession(pageB), error => {
		assert.equal(error.code, CDP_ERROR_CODES.NOT_OWNED);
		return true;
	});
	// Run B itself still can.
	await runB.manager.createSession(pageB);
	assert.equal(runB.manager.getConnectionStatus(pageB), CDP_STATUS.CONNECTED);
});

test('cross-run isolation: commands to a foreign page are rejected, sessions stay private', async () => {
	const { runA, runB } = twoRuns();
	const pageB = fakePageIn(runB.ctx);
	const pageA = fakePageIn(runA.ctx);
	await runA.manager.createSession(pageA);
	await runB.manager.createSession(pageB);
	await assert.rejects(() => runA.manager.sendCommand(pageB, 'DOM.getDocument', {}), error => {
		assert.equal(error.code, CDP_ERROR_CODES.NOT_OWNED);
		return true;
	});
	assert.equal(runB.manager.getConnectionStatus(pageB), CDP_STATUS.CONNECTED);
	// The foreign run never appears in the manager's session list.
	assert.equal(runA.manager.listSessions().length, 1);
});

test('cross-run isolation: cleanupAll in run A leaves run B untouched', async () => {
	const { runA, runB } = twoRuns();
	const pageA = fakePageIn(runA.ctx);
	const pageB = fakePageIn(runB.ctx);
	await runA.manager.createSession(pageA);
	await runB.manager.createSession(pageB);
	await runA.manager.cleanupAll();
	assert.equal(runB.manager.getConnectionStatus(pageB), CDP_STATUS.CONNECTED);
	assert.equal(runA.manager.listSessions().length, 0);
});

test('structured events carry run/session/status/target identity', () => {
	const event = cdpEvent('created', { runId: 'run-1', targetId: 'https://example.org/page', browserRef: 'run:run-1', status: CDP_STATUS.CONNECTED }, { sessionId: 'cdp-1', retries: 0 });
	assert.equal(event.event, 'cdp.session.created');
	assert.equal(event.runId, 'run-1');
	assert.equal(event.status, CDP_STATUS.CONNECTED);
	assert.ok(event.at);
	assert.ok(!('frame' in event));
});

test('URLs are logged as origin+path only, never query strings', () => {
	const label = pageTargetLabel({ url: () => 'https://app.example.org/profile?token=SECRETTOKEN&session=abc123&password=hunter2' });
	assert.equal(label, 'https://app.example.org/profile');
	assert.ok(!label.includes('SECRETTOKEN'));
	assert.ok(!label.includes('hunter2'));
	assert.ok(!label.includes('abc123'));
});

test('redactCdpPayload drops sensitive keys at any depth', () => {
	const payload = {
		cookies: [{ name: 'session', value: 'SECRETSSECRETS' }],
		headers: { Authorization: 'Bearer abc.def.ghi', 'X-Api-Key': 'sk-12345' },
		nested: { token: 'tok', keep: 'fine' },
		list: [{ password: 'x' }, { ok: 1 }]
	};
	const redacted = redactCdpPayload(payload);
	assert.equal(redacted.cookies, '[redacted]');
	assert.equal(redacted.headers.Authorization, '[redacted]');
	assert.equal(redacted.headers['X-Api-Key'], '[redacted]');
	assert.equal(redacted.nested.token, '[redacted]');
	assert.equal(redacted.nested.keep, 'fine');
	assert.equal(redacted.list[0].password, '[redacted]');
	assert.equal(redacted.list[1].ok, 1);
});

test('redactCdpPayload truncates huge values and depth', () => {
	const redacted = redactCdpPayload({ big: 'x'.repeat(5000) }, { maxString: 100 });
	assert.ok(redacted.big.length <= 101);
	const deep = { a: { b: { c: { d: { e: 'bottom' } } } } };
	const out = redactCdpPayload(deep, { maxDepth: 2 });
	assert.ok(JSON.stringify(out).includes('[truncated]'));
});

test('the manager\'s emitted events never contain secrets (full-lifecycle capture)', async () => {
	const captured = [];
	const ctx = fakeContext();
	const browser = { contexts: () => [ctx], close: async () => {} };
	const logger = { info: (event, fields) => captured.push({ event, ...fields }) };
	const manager = createCdpConnectionManager({ browser, engineId: 'chromium', runId: 'run-log', logger });
	manager.registerContext(ctx);
	const page = fakePageIn(ctx);
	page.url = () => 'https://app.example.org/checkout?password=hunter2&token=SECRETTOKEN123';
	await manager.createSession(page);
	await manager.enableDomains(page, ['DOM', 'Runtime']);
	await manager.sendCommand(page, 'DOM.getDocument', { depth: 1 });
	await manager.sendCommand(page, 'Runtime.evaluate', { expression: 'localStorage.setItem("auth","secret")' });
	await manager.noteNavigation(page, { isMain: true, url: 'https://app.example.org/next?session=SESS123' });
	await manager.cleanupSession(page, { reason: 'run complete' });
	const blob = JSON.stringify(captured);
	assert.ok(captured.length >= 5, 'events were captured');
	for (const secret of ['hunter2', 'SECRETTOKEN123', 'SESS123', 'secret', 'auth', 'localStorage']) {
		assert.ok(!blob.includes(secret), `log blob must not contain "${secret}": ${blob.slice(0, 400)}`);
	}
});

test('command params are not logged (only method names)', async () => {
	const captured = [];
	const ctx = fakeContext();
	const browser = { contexts: () => [ctx], close: async () => {} };
	const logger = { info: (event, fields) => captured.push({ event, ...fields }) };
	const manager = createCdpConnectionManager({ browser, engineId: 'chromium', runId: 'run-log2', logger });
	manager.registerContext(ctx);
	const page = fakePageIn(ctx);
	await manager.createSession(page);
	await manager.sendCommand(page, 'Network.setCookie', { name: 'session', value: 'TOPSECRET', domain: 'example.org' });
	const blob = JSON.stringify(captured);
	assert.ok(blob.includes('Network.setCookie'), 'method name is logged for correlation');
	assert.ok(!blob.includes('TOPSECRET'), 'command params are never logged');
});

test('cdpActivityNote caps length for run-feed activity notes', () => {
	const note = cdpActivityNote('CDP diagnostics: ' + 'x'.repeat(2000));
	assert.ok(note.length <= 401); // cap plus one ellipsis marker
});

test('error classification strips stack/protocol noise from log detail', () => {
	const classified = classifyCdpFailure(new Error('Target closed\n    at SomeInternal (file:///workspace/server/qa/secret-path.js:12:3)\n    more'));
	assert.ok(classified.message.length <= 320);
	assert.ok(!classified.message.includes('secret-path'));
	assert.ok(classified.message.startsWith('CDP connection lost:'));
});
