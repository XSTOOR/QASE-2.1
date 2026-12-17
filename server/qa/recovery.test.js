import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRecovery, attemptRecovery } from './recovery.js';
import { HEALTH_STATUS } from './browserHealth.js';
import { CDP_ERROR_CODES } from './cdp/errors.js';

function fakeBrowser({ healthStatus = HEALTH_STATUS.CONNECTED, pages = [], cdpStatus = 'connected' } = {}) {
	return {
		health: { snapshot: () => ({ status: healthStatus }) },
		cdp: { getConnectionStatus: () => cdpStatus, reconnectSession: page => Promise.resolve({ status: 'connected', id: 'cdp-new1', reason: null }) },
		pages: () => pages
	};
}

function fakePage({ closed = false } = {}) {
	return { isClosed: () => closed };
}

test('recovery: transport-level timeout on open owned page is recoverable', () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('CDP command timed out'), { code: CDP_ERROR_CODES.TIMEOUT }), page });
	assert.equal(verdict.recoverable, true);
	assert.equal(verdict.action, 'reconnect-cdp-session');
	assert.equal(verdict.continued, false);
});

test('recovery: destructive operations are never recoverable, even with a healthy browser', () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('timed out'), { code: CDP_ERROR_CODES.TIMEOUT }), page, destructive: true });
	assert.equal(verdict.recoverable, false);
	assert.equal(verdict.action, 'mark-failed');
});

for (const status of [HEALTH_STATUS.CLOSED, HEALTH_STATUS.FAILED, HEALTH_STATUS.DISCONNECTED]) {
	test(`recovery: browser ${status} blocks recovery (failed/blocked, never retry)`, () => {
		const page = fakePage();
		const browser = fakeBrowser({ healthStatus: status, pages: [page] });
		const verdict = classifyRecovery({ browser, error: Object.assign(new Error('x'), { code: CDP_ERROR_CODES.TIMEOUT }), page });
		assert.equal(verdict.recoverable, false);
		assert.ok(['mark-failed', 'mark-blocked'].includes(verdict.action));
	});
}

test('recovery: non-transport failure is not recoverable', () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('element not visible'), { code: 'functional.not-visible' }), page });
	assert.equal(verdict.recoverable, false);
	assert.equal(verdict.action, 'mark-failed');
});

test('recovery: a closed page is not recoverable', () => {
	const page = fakePage({ closed: true });
	const browser = fakeBrowser({ pages: [page] });
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('timed out'), { code: CDP_ERROR_CODES.TIMEOUT }), page });
	assert.equal(verdict.recoverable, false);
});

test('recovery: a page owned by another browser is not recoverable', () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [] }); // registry does not contain the page
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('detached'), { code: CDP_ERROR_CODES.DETACHED }), page });
	assert.equal(verdict.recoverable, false);
	assert.match(verdict.reason, /not owned/);
});

test('recovery: no page → inconclusive, not a retry loop', () => {
	const browser = fakeBrowser();
	const verdict = classifyRecovery({ browser, error: Object.assign(new Error('browser disconnected'), { code: CDP_ERROR_CODES.DISCONNECTED }) });
	assert.equal(verdict.recoverable, false);
	assert.equal(verdict.action, 'mark-inconclusive');
});

test('recovery: message-based transport detection without a code', () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	assert.equal(classifyRecovery({ browser, error: new Error('Session detached.'), page }).recoverable, true);
	assert.equal(classifyRecovery({ browser, error: new Error('some element text mismatch'), page }).recoverable, false);
});

test('attemptRecovery: executes the bounded CDP reconnect; a NEW session is never a continuation', async () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	const result = await attemptRecovery({ browser, page });
	assert.equal(result.recovered, true);
	assert.equal(result.continued, false);
	assert.equal(result.sessionId, 'cdp-new1');
});

test('attemptRecovery: exhausted budget degrades to recovered=false, no throw', async () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	browser.cdp.reconnectSession = () => Promise.resolve({ status: 'failed', id: 'cdp-x', reason: 'Recovery exhausted after 2 attempts.' });
	const result = await attemptRecovery({ browser, page });
	assert.equal(result.recovered, false);
	assert.match(result.reason, /exhausted/);
});

test('attemptRecovery: a throwing manager never throws upward', async () => {
	const page = fakePage();
	const browser = fakeBrowser({ pages: [page] });
	browser.cdp.reconnectSession = () => Promise.reject(new Error('boom'));
	const result = await attemptRecovery({ browser, page });
	assert.equal(result.recovered, false);
	assert.match(result.reason, /boom/);
});

test('recovery: missing browser is a hard error (programmer mistake, not runtime)', () => {
	assert.throws(() => classifyRecovery({ browser: null, error: new Error('x') }), /browser/);
});
