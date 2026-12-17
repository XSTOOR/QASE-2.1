/**
 * #24926 — Phase 10.3: the network-runtime cycle defaults to a REAL
 * Microsoft Edge engine.
 *
 * Static wiring tests (honest contract level):
 *  1. The cycle launches a DEDICATED Edge browser (createQaBrowser with
 *     engine/engineOverride 'edge' — the canonical fan-out pattern), not a
 *     page on the run's primary browser.
 *  2. Edge unavailable → an honest 'engine-unavailable' failed report is
 *     committed (never a silent Chromium relabel), and the cycle skips the
 *     28-step engine without marking anything failed from Chromium.
 *  3. The dedicated Edge browser is closed in the cycle's finally (no leak,
 *     run's primary browser untouched).
 *  4. The QA engine passes the real page from the dedicated browser.
 *  5. resolver level: engineOverride 'edge' on a Chrome environment still
 *     plans the branded Edge binary (re-check of the ucb04 R2 contract in
 *     the networkRuntime context).
 *
 * A REAL browser-level test lives in
 * server/qa/engine.networkRuntimeEdge.browser.test.js (gated on
 * QASE_RUN_BROWSER_TESTS=1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveRunRuntime } from '../runRuntime.js';

const source = readFileSync(new URL('./engine.js', import.meta.url), 'utf8');

/** The networkRuntime cycle block: from the execute call site back to the comment above it. */
function cycleBlock() {
	const execIdx = source.indexOf('networkRuntimeEngine.execute({');
	assert.ok(execIdx > 0, 'execute call site located');
	const start = source.lastIndexOf('PHASE 10N (#24354)', execIdx);
	assert.ok(start > 0, 'cycle comment header located');
	const end = source.indexOf('PHASE 09 (#24367)', execIdx);
	assert.ok(end > start, 'cycle block end located');
	return source.slice(start, end);
}

test('#24926: the cycle launches a dedicated Edge browser (engineOverride pattern)', () => {
	const block = cycleBlock();
	assert.match(block, /createQaBrowser\(\{/, 'createQaBrowser call present');
	assert.match(block, /engine: 'edge', engineOverride: 'edge'/, 'engine + engineOverride force Edge');
	assert.doesNotMatch(block, /openPage\(networkTarget/, 'no page on the run\u2019s primary browser');
});

test('#24926: Edge unavailable → honest engine-unavailable report, never Chromium relabel', () => {
	const block = cycleBlock();
	assert.match(block, /failureKind: 'engine-unavailable'/, 'honest failure kind stamped');
	assert.match(block, /ENGINE_UNAVAILABLE/, 'createQaBrowser\u2019s honest error code is handled');
	assert.match(block, /no Chromium relabel/, 'the relabel ban is documented at the failure site');
	// The unavailable report is committed like a real one (dashboard visibility).
	const commitIdx = block.indexOf("runStore.commit(session, 'network-runtime-report'");
	assert.ok(commitIdx > 0, 'cycle commits its report');
});

test('#24926: the dedicated Edge browser is torn down in the cycle finally', () => {
	const block = cycleBlock();
	assert.match(block, /networkBrowser\?\.close\?\.\(\)\.catch\(\(\) => \{\}\)/, 'browser closed');
	assert.match(block, /networkPage\?\.page\?\.close\(\)\.catch\(\(\) => \{\}\)/, 'page closed');
});

test('#24926: the cycle executes the engine on the dedicated page with CDP + correlation signals', () => {
	const block = cycleBlock();
	assert.match(block, /page: networkPage\.page/, 'engine receives the dedicated page');
	assert.match(block, /chromeSession: \(\) => networkPage\.page\.context\(\)\.newCDPSession\(networkPage\.page\)/, 'CDP from the page\u2019s own context');
	assert.match(block, /interactions: interactionSignals/, 'correlation signals still flow (#24924 intact)');
});

test('#24926: resolver — engineOverride edge wins over a Chrome environment (fan-out contract)', async () => {
	const plan = await resolveRunRuntime({
		environment: {
			id: 'env-win-chrome', platform: 'windows', os: 'Windows', osVersion: '11',
			browser: 'Chrome', browserCode: 'chrome', browserVersion: '151', deviceType: 'desktop'
		},
		engine: 'chromium',
		engineOverride: 'edge',
	});
	assert.equal(plan.engineId, 'edge', 'engine id stays edge');
	// When the branded binary exists locally this is its path; when it does
	// not, resolveRunRuntime THROWS rather than relabeling — either way the
	// id never silently becomes chromium (tested exhaustively in ucb04).
	if (plan.brandedExecutablePath) {
		assert.match(plan.brandedExecutablePath, /msedge|microsoft-edge/i);
	}
});
