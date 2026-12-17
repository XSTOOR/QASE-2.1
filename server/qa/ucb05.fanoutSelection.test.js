/**
 * UCB-05 (#24464) — fan-out honors the per-run engine selection.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createCrossBrowserFanout, resolveCrossBrowserEngines } from './crossBrowserFanout.js';

const BASE_ENV = { QASE_CROSS_BROWSER: 'true' };

function harness(session, env = BASE_ENV) {
	const cycles = [];
	const fanout = createCrossBrowserFanout({
		session,
		env,
		engineRegistry: async () => ({ available: true, reason: null }),
		runCycle: async engineId => {
			cycles.push(engineId);
			return { runtimeFacts: { launchedEngineId: engineId, browserVersion: '1.0' }, cycles: { inspection: { status: 'done', elements: 3 } } };
		}
	});
	return { fanout, cycles };
}

test('per-run selection overrides the env default (session.crossBrowserEngines)', async () => {
	const session = { id: 's1', crossBrowserEngines: ['edge', 'firefox'], crossBrowser: undefined };
	const { fanout, cycles } = harness(session, { ...BASE_ENV, QASE_CROSS_BROWSER_ENGINES: 'chromium,webkit' });
	await fanout.execute('chromium', null);
	assert.deepEqual(cycles, ['edge', 'firefox']);
	assert.deepEqual(session.crossBrowser.subExecutions.map(sub => sub.engine), ['edge', 'firefox']);
	assert.ok(session.crossBrowser.subExecutions.every(sub => sub.status === 'completed'));
});

test('no per-run selection → env default applies exactly as before (legacy parity)', async () => {
	const session = { id: 's2' };
	const { fanout, cycles } = harness(session, { ...BASE_ENV, QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' });
	await fanout.execute('chromium', null);
	assert.deepEqual(cycles, ['firefox', 'webkit']);
});

test('junk in the per-run list is dropped, safari never runs (defense in depth)', async () => {
	const session = { id: 's3', crossBrowserEngines: ['edge', 'safari', 'junk', 'firefox'] };
	const { fanout, cycles } = harness(session, { ...BASE_ENV, QASE_CROSS_BROWSER_ENGINES: 'chromium,webkit' });
	await fanout.execute('chromium', null);
	assert.deepEqual(cycles, ['edge', 'firefox']);
});

test('per-run single engine runs as the ONE additional engine (explicit request)', async () => {
	const session = { id: 's4', crossBrowserEngines: ['edge'] };
	const { fanout, cycles } = harness(session, { ...BASE_ENV, QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' });
	await fanout.execute('chromium', null);
	// A single per-run engine is an explicit additional-engine request on
	// top of the primary — it runs (UCB-05 semantics).
	assert.deepEqual(cycles, ['edge']);
	assert.deepEqual(session.crossBrowser.subExecutions.map(sub => sub.engine), ['edge']);
	// ...and it is NOT re-run when it IS the primary engine.
	const session2 = { id: 's4b', crossBrowserEngines: ['edge'] };
	const { fanout: fanout2, cycles: cycles2 } = harness(session2, { ...BASE_ENV, QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' });
	await fanout2.execute('edge', null);
	assert.deepEqual(cycles2, []);
});

test('enginesOverride beats the session selection (injection seam for tests/routes)', async () => {
	const session = { id: 's5', crossBrowserEngines: ['firefox'] };
	const cycles = [];
	const fanout = createCrossBrowserFanout({
		session, env: BASE_ENV, enginesOverride: ['edge', 'webkit'],
		engineRegistry: async () => ({ available: true, reason: null }),
		runCycle: async engineId => { cycles.push(engineId); return { runtimeFacts: {}, cycles: {} }; }
	});
	await fanout.execute('chromium', null);
	assert.deepEqual(cycles, ['edge', 'webkit']);
});

test('the QASE_CROSS_BROWSER gate still applies to per-run selections', async () => {
	const session = { id: 's6', crossBrowserEngines: ['edge', 'firefox'] };
	const { fanout, cycles } = harness(session, { QASE_CROSS_BROWSER: 'false', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' });
	await fanout.execute('chromium', null);
	assert.deepEqual(cycles, []);
});

test('resolveCrossBrowserEngines still parses env (unchanged semantics)', () => {
	assert.deepEqual(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_ENGINES: 'edge,firefox,webkit' }), ['edge', 'firefox', 'webkit']);
	assert.deepEqual(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_ENGINES: 'edge,safari,junk' }), ['edge']);
});
