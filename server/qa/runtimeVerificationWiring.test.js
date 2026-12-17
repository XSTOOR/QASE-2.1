import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('engine executor includes the safari row even when fan-out lists only chromium', async () => {
	const { verifyEngine } = await import('./runtimeVerification.js');
	const safariRow = await verifyEngine('safari');
	assert.equal(safariRow.engine, 'safari');
	assert.ok(safariRow.launchStatus === 'blocked', 'safari row is honestly BLOCKED without QASE_SAFARI_ENABLED');
	assert.ok(safariRow.browserName.includes('Safari'), 'safari row identifies as Safari, not WebKit');
});

test('engine.js executor requests safari + fanout engines for the in-run matrix', () => {
	const source = readFileSync(new URL('./engine.js', import.meta.url), 'utf8');
	assert.ok(source.includes('...crossBrowserFanout.engines,') && source.includes("'safari'"), 'executor includes safari alongside fan-out engines');
	assert.ok(source.includes('state.runtimeVerification = result'), 'executor stores the matrix on state');
	assert.ok(source.includes("runtimeVerificationEnabled: env.QASE_QA_RUNTIME_VERIFICATION === 'true'"), 'executor is gated ON only by exact true');
});