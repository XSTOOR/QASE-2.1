import assert from 'node:assert/strict';
import test from 'node:test';
import { qaBrowserComparison } from './browserComparison.js';

const targetUrl = 'https://fixture.test/';
const scenarioId = 'history:/|/about';
const expected = 'Back restores /';

function session(id, engine, browser, options = {}) {
	const failed = options.failed ?? false;
	const run = {
		id, mode: 'qa', status: 'done', targetUrl, environmentId: id + '-profile', matrixRunId: 'matrix', ownerUserId: 'owner',
		runtimeFacts: { viewport: { width: 2256, height: 1504 } },
		report: {
			runtimeIdentity: {
				status: 'launched', engine, version: '151.0.0.0', browserBrand: null,
				selectedProfile: { device: 'Surface Laptop 5', os: 'Windows', osVersion: '11', browser },
				emulationMode: 'emulated', sources: { engine: 'Playwright', version: 'Playwright', emulationMode: 'context' }
			},
			qaEngine: {
				passEvidenceVersion: 1, passedCheckCount: failed ? 0 : 1, applicationGraph: { auth: { signedIn: false } },
				plan: { scenarios: [{ id: scenarioId, unit: 'history', title: 'Back/forward navigation', state: failed ? 'failed' : 'passed', tested: 1,
					targets: [targetUrl, targetUrl + 'about'], viewports: ['2256×1504'] }] },
				capabilityMatrix: [{
					id: 'back_forward', name: 'Back and forward navigation', state: failed ? 'failed' : 'passed',
					evidence: failed ? [] : [{ id: id + '/assertion', runId: id, scenarioId, capabilityId: 'back_forward', expected: options.expected ?? expected, actual: 'Reached /' }]
				}]
			}
		},
		findings: failed ? [{ id: id + '-finding', runId: id, scenarioId, expected, actual: 'Reached /wrong', steps: ['Press Back'] }] : []
	};
	return run;
}

function compare(runs, extraItems = []) {
	const matrix = { id: 'matrix', ownerUserId: 'owner', targetUrl, items: [
		...runs.map(run => ({ sessionId: run.id, environmentId: run.environmentId, device: 'Surface Laptop 5',
			browser: run.report.runtimeIdentity.selectedProfile.browser, status: 'DONE' })),
		...extraItems
	] };
	return qaBrowserComparison(runs[0], matrix, id => runs.find(run => run.id === id));
}

test('a matrix presents both outcomes and their separate links even when the browsers disagree', async () => {
	const chrome = session('a', 'chromium', 'Chrome');
	const firefox = session('b', 'firefox', 'Firefox', {failed: true});
	// Published summaries omit the targets, which the executor plan retains.
	firefox.hybrid = { plan: structuredClone(firefox.report.qaEngine.plan) };
	delete firefox.report.qaEngine.plan.scenarios[0].targets;
	const result = await compare([chrome, firefox]);
	assert.deepEqual(result.checks[0].outcomes.map(x => [x.runId, x.outcome, x.comparable]), [['a', 'Passed', true], ['b', 'Failed', true]]);
	assert.equal(result.checks[0].outcomes[0].evidenceId, 'a/history%3A%2F%7C%2Fabout/back_forward');
	assert.equal(result.checks[0].outcomes[1].evidenceId, 'b/history%3A%2F%7C%2Fabout/');
});

test('two browser profiles sharing Chromium expose individual evidence without comparison credit', async () => {
	const result = await compare([session('a', 'chromium', 'Edge'), session('b', 'chromium', 'Chrome')]);
	assert.deepEqual(result.profiles.map(x => x.requested), ['Surface Laptop 5 · Windows 11 · Edge', 'Surface Laptop 5 · Windows 11 · Chrome']);
	assert.ok(result.checks[0].outcomes.every(x => !x.comparable && x.evidenceId));
});

test('different expectations, layouts and target paths cannot establish comparable evidence', async () => {
	const chrome = session('a', 'chromium', 'Chrome');
	const firefox = session('b', 'firefox', 'Firefox', {expected: 'Back restores /start'});
	const variants = [firefox, session('b', 'firefox', 'Firefox'), session('b', 'firefox', 'Firefox')];
	variants[1].report.qaEngine.plan.scenarios[0].viewports = ['390×844'];
	variants[2].report.qaEngine.plan.scenarios[0].targets[1] = targetUrl + 'contact';
	for (const variant of variants) {
		const result = await compare([chrome, variant]);
		assert.equal(result.checks[0].outcomes.length, 2);
		assert.ok(result.checks[0].outcomes.every(x => !x.comparable));
	}
});

test('unavailable, unrelated, and insufficient runtime records do not count as a second browser', async () => {
	const chrome = session('a', 'chromium', 'Chrome');
	const firefox = session('b', 'firefox', 'Firefox');
	const unavailable = { browser: 'DuckDuckGo', status: 'NOT_SUPPORTED', reason: 'Browser unavailable' };
	const result = await compare([chrome], [unavailable]);
	assert.equal(result.profiles[1].reason, 'Browser unavailable');
	assert.deepEqual(result.checks[0].outcomes.map(x => x.comparable), [false]);
	delete firefox.report.runtimeIdentity.sources;
	const legacy = await compare([chrome, firefox]);
	assert.equal(legacy.profiles[1].status, 'Runtime identity insufficient');
	assert.ok(legacy.checks[0].outcomes.every(x => !x.comparable));
	for (const patch of [{matrixRunId: 'unrelated'}, {ownerUserId: 'other'}, {targetUrl: 'https://other.test/'}]) {
		const unrelated = await compare([chrome, {...firefox, ...patch}]);
		assert.equal(unrelated.profiles[1].runId, null);
		assert.equal(unrelated.checks[0].outcomes.length, 1);
	}
	assert.equal(await compare([chrome]), null);
	assert.equal(await qaBrowserComparison(chrome, { id: 'matrix', ownerUserId: null, targetUrl,
		items: [{ sessionId: chrome.id }, { sessionId: firefox.id }] }, () => firefox), null);
});

test('an executed check with unlinked evidence remains visible without credit or a link', async () => {
	const chrome = session('a', 'chromium', 'Chrome');
	const firefox = session('b', 'firefox', 'Firefox');
	firefox.report.qaEngine.capabilityMatrix[0].evidence[0].runId = 'outside';
	const result = await compare([chrome, firefox]);
	assert.equal(result.checks[0].outcomes[1].outcome, 'Executed · outcome evidence unlinked');
	assert.equal(result.checks[0].outcomes[1].evidenceId, undefined);
	assert.ok(result.checks[0].outcomes.every(x => !x.comparable));
});
