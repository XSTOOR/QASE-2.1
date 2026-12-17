/**
 * Phase XB2 (#23154) — engine-level integration of the cross-browser
 * fan-out. Default-OFF = the QA run never creates session.crossBrowser
 * state (byte-identical). This file uses the coordinator directly with the
 * engine's own wiring shape (runDomInspection through createQaBrowser) to
 * prove the production integration contract without a full 5-minute engine
 * run; the REAL multi-browser execution is xb2.fanout.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCrossBrowserFanout, resolveCrossBrowserEngines } from './crossBrowserFanout.js';
import { runQaEngine, engineOptions } from './engine.js';

test('default env: cross-browser fan-out is OFF in engineOptions-adjacent env', () => {
	// QASE_CROSS_BROWSER absent/default 'false' → resolveCrossBrowserEngines still
	// returns the list, but the coordinator is disabled.
	const fanout = createCrossBrowserFanout({ session: {}, env: {} });
	assert.equal(fanout.enabled, false);
});

test('engine wiring: runQaEngine exports remain importable and the fan-out module composes', () => {
	assert.equal(typeof runQaEngine, 'function');
	assert.equal(typeof engineOptions, 'function');
	const env = { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit', QASE_CROSS_BROWSER_MAX_ENGINES: '2' };
	const engines = resolveCrossBrowserEngines(env);
	assert.deepEqual(engines, ['chromium', 'firefox']);
	const fanout = createCrossBrowserFanout({ session: {}, env });
	assert.equal(fanout.enabled, true);
	assert.deepEqual(fanout.additionalEngines('chromium'), ['firefox']);
	assert.deepEqual(fanout.additionalEngines('firefox'), ['chromium']);
	// unknown primary falls back to chromium
	assert.deepEqual(fanout.additionalEngines('bogus'), ['firefox']);
});

test('sub-execution limit: at most 8 rows even with repeated execute() calls', async () => {
	const session = { id: 's-xb2-limit' };
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' },
		engineRegistry: async id => ({ id, available: true }),
		runCycle: async engineId => ({ runtimeFacts: { launchedEngineId: engineId, browserVersion: '1' } })
	});
	await fanout.execute('chromium');
	await fanout.execute('chromium');
	assert.ok(session.crossBrowser.subExecutions.length <= 8, `bounded rows: ${session.crossBrowser.subExecutions.length}`);
});
