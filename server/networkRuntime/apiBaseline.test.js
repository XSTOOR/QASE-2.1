/**
 * UCB-10 (#24469) — derived API baseline (default API validation).
 *
 * With NO explicit expectations and API scope selected, step 24.5 inventories
 * observed XHR/fetch endpoints (cap 20, field names+types only, never values,
 * never bodies) and applies ONE universal contract: an application/json
 * response must parse. Malformed JSON escalates through classifyIssues as
 * api-response-failure (high). No status/content-type contracts are ever
 * asserted by defaults — that would fabricate an API contract.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { executeNetworkRuntimeValidation } from './executionEngine.js';
import { classifyIssues } from './issueClassifier.js';

/** Fake page: no live requests, responses come from the log. */
function fakeDriver(responses, extra = {}) {
	return {
		page: {
			url: () => 'https://example.com/app',
			context: () => ({ browser: () => ({ browserType: () => ({ name: 'chromium' }) }) }),
			waitForTimeout: async () => {},
			evaluate: async () => {},
			request: { get: async () => null },
			on: () => {},
			removeListener: () => {},
		},
		log: {
			console: [], pageErrors: [], failedRequests: [],
			responses,
			...extra,
		},
		onProgress: () => {},
	};
}

function xhr(url, over = {}) {
	return { url, resourceType: 'xhr', method: 'GET', status: 200, contentType: 'application/json', ts: Date.now(), ...over };
}

test('#24469: derived baseline inventories observed xhr/fetch endpoints (cap 20), never script/css/document', async () => {
	const responses = [
		xhr('https://example.com/api/users'),
		xhr('https://example.com/api/users?page=2'), // same path — dedupe
		{ url: 'https://example.com/app.js', resourceType: 'script', method: 'GET', status: 200 },
		{ url: 'https://example.com/app.css', resourceType: 'stylesheet', method: 'GET', status: 200 },
		xhr('https://example.com/api/orders', { method: 'POST' }),
	];
	const report = await executeNetworkRuntimeValidation(
		fakeDriver(responses),
		{ subcategorySelection: ['api-response-validation'], options: { monitoringDurationMs: 100 } }
	);
	const step = report.steps.find(s => s.step === 24.5);
	assert.equal(step.status, 'completed');
	assert.match(step.detail, /derived baseline: 2 endpoint\(s\) inventoried/);
	assert.ok(report.apiBaseline, 'apiBaseline present');
	assert.equal(report.apiBaseline.mode, 'derived');
	assert.equal(report.apiBaseline.endpoints.length, 2);
	const paths = report.apiBaseline.endpoints.map(e => e.path);
	assert.ok(paths.includes('/api/users'));
	assert.ok(paths.includes('/api/orders'));
	assert.ok(!paths.some(p => p.endsWith('.js') || p.endsWith('.css')));
	const users = report.apiBaseline.endpoints.find(e => e.path === '/api/users');
	assert.equal(users.method, 'GET');
	// No fabricated contract asserted: no status/content-type/field failures.
	assert.ok(!report.apiValidation, 'explicit apiValidation section absent in derived mode');
	assert.equal(report.issues.filter(i => i.category === 'api-response-failure').length, 0);
	assert.ok(report.limitations.some(l => l.includes('derived-baseline mode')), 'honest limitation note');
});

test('#24469: cap 20 — 30 unique paths yield exactly 20 baseline entries', async () => {
	const responses = Array.from({ length: 30 }, (_, i) => xhr(`https://example.com/api/item-${i}`));
	const report = await executeNetworkRuntimeValidation(
		fakeDriver(responses),
		{ subcategorySelection: ['api-response-validation'], options: { monitoringDurationMs: 100 } }
	);
	assert.equal(report.apiBaseline.endpoints.length, 20);
});

test('#24469: explicit expectations still take precedence — unchanged path', async () => {
	const report = await executeNetworkRuntimeValidation(
		fakeDriver([xhr('https://example.com/api/users')]),
		{
			subcategorySelection: ['api-response-validation'],
			apiExpectations: [{ id: 'users', urlPath: '/api/users', expectedStatuses: [200], expectedContentType: 'application/json' }],
			options: { monitoringDurationMs: 100 },
		}
	);
	assert.ok(report.apiValidation, 'explicit expectations → apiValidation section');
	assert.ok(!report.apiBaseline, 'no derived baseline when expectations exist');
	assert.equal(report.apiValidation.explicit, true);
});

test('#24469: malformed application/json escalates as api-response-failure (high)', async () => {
	const responses = [xhr('https://example.com/api/broken')];
	// findPageResponse → page.request.get returns null → no live inspection;
	// record-level jsonParse=false is applied by the derived collector when
	// the live inspect fails to parse. Simulate the inspected record shape.
	const report = await executeNetworkRuntimeValidation(
	{
		...fakeDriver(responses),
		page: {
			...fakeDriver(responses).page,
			request: {
				get: async () => ({
					status: () => 200,
					headers: () => ({ 'content-type': 'application/json', 'content-length': '11', 'content-encoding': 'identity' }),
					body: async () => Buffer.from('{"broken": '),
				}),
			},
		},
	},
		{ subcategorySelection: ['api-response-validation'], options: { monitoringDurationMs: 100 } }
	);
	const apiIssues = report.issues.filter(i => i.category === 'api-response-failure');
	assert.equal(apiIssues.length, 1);
	assert.equal(apiIssues[0].severity, 'high');
	assert.match(apiIssues[0].description, /Malformed JSON response/);
	// Evidence carries path + jsonParse only — no body.
	assert.equal(apiIssues[0].requestUrl, '/api/broken');
	const broken = report.apiBaseline.endpoints.find(e => e.path === '/api/broken');
	assert.equal(broken.jsonParse, false);
});

test('#24469: classifyIssues maps derived findings (unit, classifier-level)', () => {
	const issues = classifyIssues({
		apiDerived: [{
			category: 'api-response-failure',
			severity: 'high',
			kind: 'api-response-failure',
			message: 'Malformed JSON response — /api/broken (derived baseline check).',
			evidence: { urlPath: '/api/broken', jsonParse: false, derived: true },
		}],
		pageUrl: 'https://example.com/app',
		engine: { browserName: 'Microsoft Edge', browserVersion: '142.0.3595.94' },
	});
	assert.equal(issues.length, 1);
	const issue = issues[0];
	assert.equal(issue.category, 'api-response-failure');
	assert.equal(issue.severity, 'high');
	assert.equal(issue.requestUrl, '/api/broken');
	assert.match(issue.title, /API Response Failure/);
	assert.ok(issue.id.startsWith('nr-'));
	// Field names/types only — no values ever.
	const serialized = JSON.stringify(issue);
	assert.ok(!serialized.includes('"broken"'));
});

test('#24469: healthy JSON endpoints produce no findings in derived mode', async () => {
	const responses = [xhr('https://example.com/api/ok')];
	const report = await executeNetworkRuntimeValidation(
		{
			...fakeDriver(responses),
			page: {
				...fakeDriver(responses).page,
				request: {
					get: async () => ({
						status: () => 200,
						headers: () => ({ 'content-type': 'application/json', 'content-length': '32' }),
						body: async () => Buffer.from('{"ok":true,"count":3,"name":"x"}'),
					}),
				},
			},
		},
		{ subcategorySelection: ['api-response-validation'], options: { monitoringDurationMs: 100 } }
	);
	assert.equal(report.issues.filter(i => i.category === 'api-response-failure').length, 0);
	const ok = report.apiBaseline.endpoints.find(e => e.path === '/api/ok');
	assert.equal(ok.jsonParse, true);
	// Field NAMES + TYPES only — never values.
	assert.deepEqual(ok.fields, { ok: 'boolean', count: 'number', name: 'string' });
});
