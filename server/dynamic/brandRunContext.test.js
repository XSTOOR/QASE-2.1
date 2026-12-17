/**
 * Phase 09 Edge P1 (#24365) — dynamic engine runContext brand identity.
 *
 * runDynamicTests derives brand-honest identity from the bridge's
 * brandFacts() (real launch outcome) — a branded Edge binary that launched
 → browserName 'Microsoft Edge <version>'; a fallback → honest note, never
 * the brand; no branded binary → null brand fields. Verified through the
 * report.runContext contract without launching a browser (page stubbed —
 * the brand derivation happens before any page interaction).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runDynamicTests } from './engine.js';

/** Minimal page stub: the engine settles, installs watches (all no-op via
 *  evaluate mocks), harvests empty and finalizes honestly. */
function pageStub() {
	return {
		url: () => 'https://x.test/',
		isClosed: () => false,
		// settle + installs are awaited timers/evaluates — make them fast.
		evaluate: async () => null,
		frames: () => [],
		$: async () => null,
		$$: async () => [],
		waitForTimeout: async () => {},
	};
}

function bridgeStub({ brandFacts } = {}) {
	return {
		engine: 'chromium',
		version: () => '120.0.2212.61',
		connectionInfo: {
			executionId: 'exec-1', testRunId: 'run-1',
			browserEngine: 'chromium', browserVersion: '120.0.2212.61',
		},
		brandFacts: brandFacts === undefined ? () => null : typeof brandFacts === 'function' ? brandFacts : () => brandFacts,
	};
}

async function runWith(bridge) {
	const session = { runId: 'run-1', projectId: 'p1', targetUrl: 'https://x.test/', viewport: null, environmentSnapshot: null };
	return runDynamicTests({
		session, runStore: null, page: pageStub(), url: 'https://x.test/',
		bridge, options: { settleMs: 1, observeMs: 1, renderSampleIntervalMs: 5, renderMaxSamples: 1, lazyValidation: false, layoutStability: false },
	});
}

test('engine runContext: branded Edge binary that launched → Microsoft Edge identity on the report', async () => {
	const report = await runWith(bridgeStub({
		brandFacts: { path: '/workspace/.local-browsers/edge/.../microsoft-edge', fallbackUsed: false, browserCode: 'edge' },
	}));
	assert.equal(report.runContext.browserEngine, 'chromium'); // engine honesty
	assert.equal(report.runContext.browserBrand, 'edge');
	assert.ok(report.runContext.browserName.startsWith('Microsoft Edge'));
	assert.ok(report.runContext.browserName.includes('120.0.2212.61'));
	assert.equal(report.runContext.brandFallback, false);
});

test('engine runContext: branded binary that fell back → honest note, no brand claim', async () => {
	const report = await runWith(bridgeStub({
		brandFacts: { path: '/x/msedge', fallbackUsed: true, error: 'spawn failed', browserCode: 'edge' },
	}));
	assert.equal(report.runContext.browserBrand, null);
	assert.equal(report.runContext.brandFallback, true);
	assert.ok(report.runContext.browserName.includes('fallback: bundled Chromium engine'));
	assert.ok(report.runContext.browserName.includes('spawn failed'));
});

test('engine runContext: plain chromium run → brand fields null/false (legacy shape)', async () => {
	const report = await runWith(bridgeStub({ brandFacts: null }));
	assert.equal(report.runContext.browserName, null);
	assert.equal(report.runContext.browserBrand, null);
	assert.equal(report.runContext.brandFallback, false);
	assert.equal(report.runContext.browserEngine, 'chromium');
});
