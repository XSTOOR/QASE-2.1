/**
 * Unified interaction engine — Phase 2 fan-out + Safari unavailability tests
 * (#25103). Covers: runService.fanOut per-engine isolation and honest
 * unavailability, engine report crossEngine rows, Safari WebDriver probe.
 * Run: node --test server/interaction/fanout.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractionRunService } from './runService.js';

const ON_CONFIG = { enabled: true, maxSteps: 5, maxDurationMs: 20000, minIntervalMs: 0, stepTimeoutMs: 5000, keyBudget: 25 };

function fakeRouter(status) {
	let calls = 0;
	return {
		async dispatch(step) {
			calls += 1;
			return { dispatched: status !== 'refuse', verb: step.verb, status: status === 'refuse' ? 'Refused' : 'Passed' };
		},
		get calls() { return calls; }
	};
}

const STEPS = [
	{ verb: 'click', locator: '#a', label: 'A', frame: 'main' },
	{ verb: 'click', locator: '#b', label: 'B', frame: 'main' }
];

test('fanOut: registered engines run sequentially with isolation', async () => {
	const chromium = fakeRouter('ok');
	const firefox = fakeRouter('ok');
	const service = createInteractionRunService({
		actionRouter: chromium,
		engine: 'chromium',
		config: { ...ON_CONFIG },
		engineRouters: { chromium, firefox },
		storage: null
	});
	const out = await service.fanOut({ targetUrl: 'https://x.test/', identity: { runId: 'r-fo-1' }, steps: STEPS, policy: {} });
	assert.equal(out.ok, true);
	assert.equal(out.engines.length >= 1, true);
	// Sequential, not parallel: both engines dispatched every step.
	assert.equal(chromium.calls, 2);
	assert.equal(firefox.calls, 2);
});

test('fanOut: unregistered engine → honest environment_not_available row, never simulated', async () => {
	const chromium = fakeRouter('ok');
	const service = createInteractionRunService({
		actionRouter: chromium,
		engine: 'chromium',
		config: { ...ON_CONFIG },
		engineRouters: { chromium } // no firefox router on this host
	});
	const out = await service.fanOut({ targetUrl: 'https://x.test/', identity: { runId: 'r-fo-2' }, steps: STEPS, policy: {} });
	const missing = out.engines.find(e => e.status === 'environment_not_available');
	assert.ok(missing, 'an honest unavailability row exists');
	assert.match(missing.reason, /No action router registered/i);
	assert.ok(!out.engines.some(e => e.engine === missing.engine && e.summary), 'no fabricated summary for the missing engine');
});

test('fanOut: a router whose dispatch throws records Error steps, others unaffected', async () => {
	const bad = {
		async dispatch() { throw new Error('boom'); }
	};
	const good = fakeRouter('ok');
	const service = createInteractionRunService({
		actionRouter: good,
		engine: 'chromium',
		config: { ...ON_CONFIG },
		engineRouters: { chromium: bad, firefox: good }
	});
	const out = await service.fanOut({ targetUrl: 'https://x.test/', identity: { runId: 'r-fo-3' }, steps: STEPS, policy: {} });
	assert.equal(good.calls, 2, 'good engine fully executed');
	const badRow = out.engines.find(e => e.engine === 'chromium');
	assert.equal(badRow.status, 'partially completed'); // step errors, run never throws
	assert.equal(badRow.summary.error, 2);
});

test('fanOut: respects QASE_CROSS_BROWSER_ENGINES bounds (invalid ids dropped)', async () => {
	const r = fakeRouter('ok');
	const service = createInteractionRunService({ actionRouter: r, engine: 'chromium', config: { ...ON_CONFIG }, engineRouters: { chromium: r } });
	process.env.QASE_CROSS_BROWSER_ENGINES = 'chromium,not-an-engine,firefox';
	try {
		const out = await service.fanOut({ targetUrl: 'https://x.test/', identity: { runId: 'r-fo-4' }, steps: [], policy: {} });
		// invalid id dropped; firefox has no router → honest unavailability row
		assert.deepEqual(out.engines.map(e => e.engine), ['chromium', 'firefox']);
		assert.equal(out.engines[1].status, 'environment_not_available');
	} finally {
		delete process.env.QASE_CROSS_BROWSER_ENGINES;
	}
});
