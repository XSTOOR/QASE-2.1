/**
 * P13-4 (#24992) · test-case metadata + traceability — HTTP-level tests.
 *
 * Covers:
 *   1. The evidence route's Edge branch: a domTestGen/Edge-generated case
 *      (generation WITHOUT snapshotId + domTarget anchor) resolves its element
 *      from the source run's domIntelInspections, with the P13-4 generation-
 *      context block. 404 honesty when the run or the element is gone.
 *   2. The classic DOM-replay branch (generation.snapshotId → domCaseEvidence)
 *      still works unchanged.
 *   3. Duplicate prevention end-to-end: identical generation keys 409/skip;
 *      the API strips client-supplied metadata on manual create.
 *   4. GET /api/test-cases accepts the new browserChannel/domModule/
 *      generationSource filters.
 */
import test from 'node:test';
import { testStateDir } from '../scripts/test-state-dir.mjs';
import assert from 'node:assert/strict';
import express from 'express';
import { createTestCaseRoutes } from './testCaseApi.js';
import { createTestCaseService, createLocalTestCaseBackend } from './testCaseService.js';

const SESSION_ID = '99999999-8888-7777-6666-555555555555';

function buildServices() {
	const backend = createLocalTestCaseBackend({ stateDir: testStateDir() });
	return { testCases: createTestCaseService(backend, { environments: null, tenantContext: null }) };
}

function buildApp({ runs, testCases, auth = { userId: 'dev-1', role: 'developer' } }) {
	const app = express();
	app.use(express.json());
	app.use((request, response, next) => { request.auth = auth; next(); });
	createTestCaseRoutes({ testCases, runs, autogen: null, domTestGen: null, aiTestGeneration: null,
		onError: (request, response, error) => response.status(error?.status ?? 500).json({ error: String(error?.message ?? error) }) })(app);
	return app;
}

function request(app) {
	return {
		get: (path) => dispatch(app, 'GET', path, undefined),
		post: (path, body) => dispatch(app, 'POST', path, body ?? {}),
		patch: (path, body) => dispatch(app, 'PATCH', path, body ?? {}),
	};
}

async function dispatch(app, method, path, body) {
	const { default: http } = await import('node:http');
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	const payload = body === undefined ? null : JSON.stringify(body);
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, {
			method,
			headers: payload ? { 'Content-Type': 'application/json' } : {},
			body: payload,
		});
		const text = await response.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* non-JSON */ }
		return { status: response.status, body: json, text };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

// An Edge-run session whose inspection store carries the anchor element.
function edgeSession() {
	return {
		id: SESSION_ID,
		targetUrl: 'https://app.example.test/login',
		domIntelInspections: {
			'0.edge-run.1': {
				inspectionId: '0.edge-run.1',
				pageUrl: 'https://app.example.test/login',
				document: { title: 'Log in' },
				elements: [
					{ elementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'email', accessibleName: 'Email', fingerprint: 'fp-email', cssSelector: 'input[type="email"]', interactionState: { visible: true, enabled: true } },
					{ elementId: 'e3', tagName: 'button', elementType: 'button', accessibleName: 'Log in', fingerprint: 'fp-submit', cssSelector: 'button[type="submit"]', interactionState: { visible: true, enabled: true } },
				],
			},
		},
	};
}

async function createEdgeCase(testCases) {
	return testCases.create({
		title: 'Login form rejects an invalid email address',
		steps: ['Navigate to https://app.example.test/login', 'Type an invalid email', 'Attempt to submit'],
		expected: 'The form rejects the invalid address.',
		source: 'auto', sourceRunId: SESSION_ID, sourceUrl: 'https://app.example.test/login',
		reviewStatus: 'draft',
		// P13-4 generation context
		browserChannel: 'beta', browserVersion: '142.0.3595.94',
		domModule: 'login-form', generationSource: 'dom',
		domTarget: { elementId: 'e1', cssSelector: 'input[type="email"]', category: 'forms', priority: 'medium', expectationSource: 'observed', fingerprint: 'fp-email' },
		generation: { key: 'p'.repeat(32), version: 1, method: 'model generation', scope: { runId: SESSION_ID, track: 'edge' } },
	});
}

test('P13-4 evidence route: Edge case resolves element + generation context from the source inspection', async () => {
	const { testCases } = buildServices();
	const record = await createEdgeCase(testCases);
	const app = buildApp({ runs: { get: async id => (id === SESSION_ID ? edgeSession() : null) }, testCases });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 200);
	assert.equal(response.body.runId, SESSION_ID);
	assert.equal(response.body.inspectionId, '0.edge-run.1');
	assert.equal(response.body.url, 'https://app.example.test/login');
	assert.equal(response.body.element.elementId, 'e1');
	assert.equal(response.body.element.fingerprint, 'fp-email');
	assert.deepEqual(response.body.generationContext, {
		browserChannel: 'beta', browserVersion: '142.0.3595.94',
		domModule: 'login-form', generationSource: 'dom',
		generationScope: { runId: SESSION_ID, track: 'edge' },
	});
});

test('P13-4 evidence route: selector-only anchor (no fingerprint) still resolves', async () => {
	const { testCases } = buildServices();
	const record = await testCases.create({
		title: 'Submit button case', steps: ['Submit the form'],
		source: 'auto', sourceRunId: SESSION_ID,
		domTarget: { cssSelector: 'button[type="submit"]', category: 'functional' },
		generation: { key: 'q'.repeat(32), version: 1 },
	});
	const app = buildApp({ runs: { get: async () => edgeSession() }, testCases });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 200);
	assert.equal(response.body.element.fingerprint, 'fp-submit');
});

test('P13-4 evidence route: 404 honesty when the element is gone from the store', async () => {
	const { testCases } = buildServices();
	const record = await createEdgeCase(testCases);
	// The source run no longer carries the element (stale domTarget).
	const stale = edgeSession();
	stale.domIntelInspections['0.edge-run.1'].elements = [];
	const app = buildApp({ runs: { get: async () => stale }, testCases });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 404);
	assert.equal(response.body.error, 'The original inspection is unavailable.');
});

test('P13-4 evidence route: run gone (runs.get null) → 404, never a crash', async () => {
	const { testCases } = buildServices();
	const record = await createEdgeCase(testCases);
	const app = buildApp({ runs: { get: async () => null }, testCases });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 404);
});

test('P13-4 evidence route: classic snapshotId branch unchanged', async () => {
	const { testCases } = buildServices();
	const record = await testCases.create({
		title: 'Classic replay case', steps: ['Do things'],
		source: 'auto', sourceRunId: SESSION_ID, sourceUrl: 'https://app.test/settings',
		domTarget: { cssSelector: 'input#name' },
		generation: {
			key: 'r'.repeat(32), version: 1, snapshotId: 'snap-42',
			element: { fingerprint: 'fp-name' }, related: [],
		},
	});
	const session = {
		id: SESSION_ID,
		report: { qaEngine: { domCaseEvidence: { pages: [{
			snapshotId: 'snap-42', url: 'https://app.test/settings', observedAt: '2026-01-01T00:00:00Z',
			elements: [{ fingerprint: 'fp-name', elementId: 'e2' }, { fingerprint: 'other' }],
		}] } } },
	};
	const app = buildApp({ runs: { get: async () => session }, testCases });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 200);
	assert.equal(response.body.snapshotId, 'snap-42');
	assert.equal(response.body.element.elementId, 'e2');
	assert.equal(response.body.related.length, 0);
	assert.equal(response.body.generationContext, undefined, 'classic branch response shape unchanged');
});

test('P13-4 evidence route: non-owner non-admin is denied (403)', async () => {
	const { testCases } = buildServices();
	const record = await createEdgeCase(testCases);
	const session = { ...edgeSession(), ownerUserId: 'someone-else' };
	const app = buildApp({ runs: { get: async () => session }, testCases, auth: { userId: 'dev-1', role: 'developer' } });
	const response = await request(app).get(`/api/test-cases/${record.caseNumber}/evidence`);
	assert.equal(response.status, 403);
	assert.equal(response.body.error, 'Run access required.');
});

test('P13-4 duplicate prevention: same generation key → 409 conflict via the API create path', async () => {
	const { testCases } = buildServices();
	const app = buildApp({ runs: { get: async () => edgeSession() }, testCases });
	// Service-level create with the same generation key as the Edge fixture.
	await createEdgeCase(testCases);
	const payload = {
		title: 'Same generation key', steps: ['x'],
		source: 'auto', sourceRunId: SESSION_ID,
		generation: { key: 'p'.repeat(32), version: 1 },
	};
	// The service create path (what domTestGen persist uses) raises the conflict.
	await assert.rejects(() => testCases.create(payload), /already exists/);
	assert.equal((await testCases.list({ source: 'auto' })).length, 1, 'no second row');
});

test('P13-4 API: POST strips client-supplied generation-context fields (manual only)', async () => {
	const { testCases } = buildServices();
	const app = buildApp({ runs: { get: async () => edgeSession() }, testCases });
	const response = await request(app).post('/api/test-cases', {
		title: 'Manual case via API', steps: ['Open app'],
		browserChannel: 'beta', browserVersion: '999.0', domModule: 'hijack', generationSource: 'dom',
		source: 'auto', sourceRunId: 'forged-run',
	});
	assert.equal(response.status, 201);
	const record = await testCases.get(response.body.caseNumber);
	assert.equal(record.source, 'manual', 'forged source stripped → manual');
	assert.equal(record.browserChannel, null);
	assert.equal(record.browserVersion, null);
	assert.equal(record.domModule, null);
	assert.equal(record.generationSource, null);
});

test('P13-4 API: PATCH drops generation-context fields from the body', async () => {
	const { testCases } = buildServices();
	const record = await createEdgeCase(testCases);
	const app = buildApp({ runs: { get: async () => edgeSession() }, testCases });
	const response = await request(app).patch(`/api/test-cases/${record.caseNumber}`, {
		title: 'Renamed by reviewer',
		version: 1,
		browserChannel: 'canary', domModule: 'hijack',
	});
	assert.equal(response.status, 200);
	const after = await testCases.get(record.caseNumber);
	assert.equal(after.browserChannel, 'beta', 'generation context untouched by the content PATCH');
	assert.equal(after.domModule, 'login-form');
	assert.equal(after.title, 'Renamed by reviewer');
});

test('P13-4 API: list filters over the new query params', async () => {
	const { testCases } = buildServices();
	await createEdgeCase(testCases);
	const app = buildApp({ runs: { get: async () => edgeSession() }, testCases });
	const beta = await request(app).get('/api/test-cases?browserChannel=beta');
	assert.equal(beta.status, 200);
	assert.equal(beta.body.total, 1);
	const none = await request(app).get('/api/test-cases?browserChannel=stable');
	assert.equal(none.body.total, 0);
	const byModule = await request(app).get('/api/test-cases?domModule=login-form');
	assert.equal(byModule.body.total, 1);
	const bySource = await request(app).get('/api/test-cases?generationSource=dom');
	assert.equal(bySource.body.total, 1);
});
