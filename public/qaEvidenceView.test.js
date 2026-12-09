import assert from 'node:assert/strict';
import test from 'node:test';
import { qaBrowserSummary } from './qaEvidenceView.js';

const surface = { device: 'Surface Laptop 5', os: 'Windows', osVersion: '11' };

for (const [browser, browserVersion] of [['Edge', '124'], ['Chrome', '151']]) {
	test(`a ${browser} profile is displayed separately from the observed Chromium runtime`, () => {
		const identity = Object.freeze({
			status: 'launched', selectedProfile: Object.freeze({ ...surface, browser, browserVersion }),
			engine: 'chromium', version: '151.0.7922.34', emulationMode: 'emulated',
			observedUserAgent: `${browser}/${browserVersion}.0.0.0`, browserBrand: null
		});
		assert.deepEqual(qaBrowserSummary({ report: { runtimeIdentity: identity } }), {
			requested: `Surface Laptop 5 · Windows 11 · ${browser} ${browserVersion}`,
			executed: 'Chromium 151.0.7922.34 · Emulated'
		});
	});
}

test('an unavailable browser displays the saved reason even if the session has older execution facts', () => {
	const reason = 'DuckDuckGo is not supported by the local execution provider.';
	const session = {
		engine: 'chromium', runtimeFacts: { launchedEngineId: 'chromium', browserVersion: '151.0.7922.34' },
		report: { runtimeIdentity: { status: 'unavailable', reason, selectedProfile: { ...surface, browser: 'DuckDuckGo' } } }
	};
	assert.deepEqual(qaBrowserSummary(session), {
		requested: 'Surface Laptop 5 · Windows 11 · DuckDuckGo',
		executed: 'Browser execution did not start', reason
	});
});

test('historical reports use only saved runtime facts and leave the stored record untouched', () => {
	const session = {
		engine: 'chromium', environmentSnapshot: { ...surface, browser: 'Edge', browserVersion: '124' },
		report: { runtimeIdentity: { engine: 'chromium', version: '151.0.7922.34' } }
	};
	const before = structuredClone(session);
	assert.deepEqual(qaBrowserSummary(session), {
		requested: 'Surface Laptop 5 · Windows 11 · Edge 124',
		executed: 'Chromium 151.0.7922.34 · Emulation unrecorded'
	});
	assert.deepEqual(qaBrowserSummary({ ...session, report: {} }), {
		requested: 'Surface Laptop 5 · Windows 11 · Edge 124',
		executed: 'Runtime identity unrecorded'
	});
	assert.deepEqual(session, before);
});

test('a current report with unknown values does not fall back to stale facts', () => {
	const session = {
		runtimeFacts: { browserVersion: '151.0.7922.34', executionLevel: 'SIMULATED' },
		report: { runtimeIdentity: { status: 'launched', engine: 'webkit', version: null, emulationMode: null } }
	};
	assert.equal(qaBrowserSummary(session).executed, 'WebKit · Runtime version unrecorded · Emulation unrecorded');
});
