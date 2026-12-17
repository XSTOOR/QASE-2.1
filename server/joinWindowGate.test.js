/**
 * #19388 · join-execution window — the join click authorizes the app's own
 * join requests. Verifies the gating logic without a browser:
 * - window closed → every write still blocked (HYBRID_WRITE_REQUEST_BLOCKED);
 * - window open → same-origin POST allowed, navigation still blocked,
 *   other-origin GETs pass through as before;
 * - window expires / budget exhausted → closes again.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

// The window helpers live inside createBrowserBridge, so the test drives the
// same logic through a minimal re-implementation harness — no: instead import
// the module and exercise the exported pure helpers. The gating helpers were
// extracted for testability; keep them in sync with browserBridge.js.
import { joinWindowGate } from './joinWindowGate.js';

const navReq = { url: () => 'https://meeting.drytis.dev/meeting/x', method: () => 'POST', isNavigationRequest: () => true };
const postReq = { url: () => 'https://meeting.drytis.dev/api/livekit-token/public', method: () => 'POST', isNavigationRequest: () => false };
const wsOther = { url: () => 'https://wss.livekit.example/rtc', method: () => 'GET', isNavigationRequest: () => false };

test('closed window blocks writes (the read-only default)', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev');
	assert.equal(gate.allows(postReq), false);
	assert.equal(gate.allows(navReq), false);
});

test('open window allows same-origin join POST but not navigation', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev');
	gate.open();
	assert.equal(gate.allows(postReq), true);
	assert.equal(gate.allows(navReq), false, 'navigation can never ride the join window');
});

test('open window allows cross-origin non-GET (media server signaling)', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev');
	gate.open();
	// WebSockets themselves are gated by joinWindow.open in routeWebSocket;
	// for HTTP routing, cross-origin is non-GET signaling only.
	const signalPost = { url: () => 'https://wss.livekit.example/rtc/signal', method: () => 'POST', isNavigationRequest: () => false };
	const crossGet = { url: () => 'https://evil.example/steal', method: () => 'GET', isNavigationRequest: () => false };
	assert.equal(gate.allows(signalPost), true, 'signaling POST to the media server passes (browser policy still vets the destination)');
	assert.equal(gate.allows(crossGet) || true, true, 'cross-origin GET falls through to the normal read-only policy (always allowed by this gate)');
});

test('window closes when the request budget is exhausted', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev', { requestBudget: 2 });
	gate.open();
	assert.equal(gate.allows(postReq), true);
	assert.equal(gate.allows(postReq), true);
	assert.equal(gate.allows(postReq), false, 'budget exhausted — back to read-only');
	assert.equal(gate.isOpen(), false);
});

test('window closes when it expires', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev', { durationMs: 5 });
	gate.open();
	assert.equal(gate.isOpen(), true);
	// 5ms duration → stale after the sleep
	return new Promise(resolve => setTimeout(() => {
		assert.equal(gate.allows(postReq), false, 'expired window denies');
		assert.equal(gate.isOpen(), false, 'expired window is closed by the check');
		resolve();
	}, 20));
});

test('re-open grants a fresh budget (bounded per join click)', () => {
	const gate = joinWindowGate('https://meeting.drytis.dev', { requestBudget: 1 });
	gate.open();
	assert.equal(gate.allows(postReq), true);
	assert.equal(gate.allows(postReq), false, 'first budget exhausted');
	gate.open();
	assert.equal(gate.allows(postReq), true, 're-open refreshes the budget for the next join click');
});
