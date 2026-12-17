/**
 * Phase XB2 (#23154) — cross-engine fan-out coordinator tests.
 * Unit level: engine resolution, opt-in gating, honest BLOCKED/FAILED
 * reporting, per-engine isolation, resource limits. (The real multi-browser
 * execution is proven in xb2.fanout.browser.test.js.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveCrossBrowserEngines, createCrossBrowserFanout } from './crossBrowserFanout.js';

test('S1: default engine list is chromium,firefox,webkit bounded by max 3', () => {
	assert.deepEqual(resolveCrossBrowserEngines({}), ['chromium', 'firefox', 'webkit']);
	assert.deepEqual(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_ENGINES: 'chromium, firefox, chromium' }), ['chromium', 'firefox']);
	// invalid ids dropped, not fatal
	assert.deepEqual(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_ENGINES: 'chromium,bogus,webkit' }), ['chromium', 'webkit']);
});

test('S2: max engines bounded 1..3', () => {
	assert.equal(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_MAX_ENGINES: '99' }).length, 3);
	assert.equal(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_MAX_ENGINES: '1' }).length, 1);
	assert.equal(resolveCrossBrowserEngines({ QASE_CROSS_BROWSER_MAX_ENGINES: '0' }).length, 1);
});

test('S3: fan-out is OFF by default and with a single engine', () => {
	const off = createCrossBrowserFanout({ session: {} });
	assert.equal(off.enabled, false);
	const single = createCrossBrowserFanout({ session: {}, env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium' } });
	assert.equal(single.enabled, false);
});

test('S4: execute() skips the primary engine and records one sub-execution per additional engine', async () => {
	const session = { id: 's-xb2' };
	const ran = [];
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true' },
		engineRegistry: async id => ({ id, available: true, reason: null }),
		runCycle: async engineId => {
			ran.push(engineId);
			return {
				runtimeFacts: { launchedEngineId: engineId, browserVersion: '99.0', viewport: { width: 1280, height: 720 }, devicePixelRatio: 1, capturedAt: Date.now() },
				cycles: { inspection: { status: 'completed' } },
				candidates: [{ detector: 'page.text_overlap', title: 'Text overlap', engine: engineId, severity: 'medium' }]
			};
		},
		onCandidates: () => {}
	});
	const subs = await fanout.execute('chromium');
	assert.deepEqual(ran, ['firefox', 'webkit'], 'primary engine not re-run');
	assert.equal(subs.length, 2);
	assert.equal(subs[0].engine, 'firefox');
	assert.equal(subs[0].status, 'completed');
	assert.equal(subs[0].runtimeFacts.launchedEngineId, 'firefox');
	assert.equal(subs[1].engine, 'webkit');
	assert.equal(subs[1].status, 'completed');
	// recorded on the session
	assert.equal(session.crossBrowser.subExecutions.length, 2);
	assert.ok(subs[0].executionId.startsWith('xb-firefox-'));
	assert.equal(subs[0].sessionId, 's-xb2');
});

test('S5: unavailable engine is honestly BLOCKED with the registry reason', async () => {
	const session = { id: 's-xb2-b' };
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,webkit' },
		engineRegistry: async id => (id === 'webkit'
			? { id, available: false, reason: 'No display available for the WebKit (Safari engine) browser.' }
			: { id, available: true, reason: null }),
		runCycle: async () => ({})
	});
	const subs = await fanout.execute('chromium');
	assert.equal(subs.length, 1);
	assert.equal(subs[0].status, 'blocked');
	assert.match(subs[0].reason, /WebKit/);
	assert.equal(subs[0].runtimeFacts, null, 'blocked engine has no fabricated runtime facts');
});

test('S6: a failing engine is FAILED, the others still run (isolation)', async () => {
	const session = { id: 's-xb2-c' };
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox,webkit' },
		engineRegistry: async id => ({ id, available: true, reason: null }),
		runCycle: async engineId => {
			if (engineId === 'firefox') throw new Error('Target closed unexpectedly\nsecond line ignored');
			return { runtimeFacts: { launchedEngineId: engineId, browserVersion: '1' } };
		}
	});
	const subs = await fanout.execute('chromium');
	assert.equal(subs.length, 2);
	const ff = subs.find(s => s.engine === 'firefox');
	const wk = subs.find(s => s.engine === 'webkit');
	assert.equal(ff.status, 'failed');
	assert.equal(ff.reason, 'Target closed unexpectedly', 'first line, bounded');
	assert.equal(wk.status, 'completed', 'other engine unaffected');
});

test('S7: abort signal stops before the next engine', async () => {
	const session = { id: 's-xb2-d' };
	const controller = new AbortController();
	const ran = [];
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true' },
		engineRegistry: async id => ({ id, available: true, reason: null }),
		runCycle: async engineId => { ran.push(engineId); controller.abort(); return { runtimeFacts: {} }; }
	});
	const subs = await fanout.execute('chromium', controller.signal);
	assert.equal(ran.length, 1, 'abort after the first additional engine');
	assert.equal(subs.length, 1);
});

test('S8: candidates observed via onCandidates carry the engine dimension', async () => {
	const session = { id: 's-xb2-e' };
	const seen = [];
	const fanout = createCrossBrowserFanout({
		session,
		env: { QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox' },
		engineRegistry: async id => ({ id, available: true, reason: null }),
		runCycle: async engineId => ({ candidates: [{ detector: 'd', engine: engineId }] }),
		onCandidates: items => seen.push(...items)
	});
	await fanout.execute('chromium');
	assert.deepEqual(seen.map(i => i.engine), ['firefox']);
});

test('S9: disabled fan-out execute() is a no-op (byte-identical single-engine run)', async () => {
	const session = { id: 's-xb2-f' };
	let ran = 0;
	const fanout = createCrossBrowserFanout({
		session,
		engineRegistry: async id => ({ id, available: true }),
		runCycle: async () => { ran++; return {}; }
	});
	const subs = await fanout.execute('chromium');
	assert.equal(ran, 0);
	assert.deepEqual(subs, []);
	assert.equal(session.crossBrowser.subExecutions.length, 0, 'crossBrowser state stays empty when disabled');
});
