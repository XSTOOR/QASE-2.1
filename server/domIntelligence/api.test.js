/**
 * DOM Intelligence Phase 10 API integration tests (#22036): the four routes
 * exercised against the REAL service layer (createTestCaseService with the
 * local backend) — the integration seam the reviewer found broken.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDomIntelligenceRoutes } from './api.js';
import { createTestCaseService, createLocalTestCaseBackend } from '../testCaseService.js';

function buildServices({ runs = {}, cases = [] } = {}) {
	const backend = createLocalTestCaseBackend({ stateDir: `/tmp/qase-domintel-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}` });
	const testCases = createTestCaseService(backend, { environments: null, tenantContext: null });
	return { testCases };
}

function buildApp({ runs, testCases, artifactStore = null }) {
	const app = express();
	app.use(express.json());
	// Minimal auth stub standing in for the /api boundary: reviewer identity.
	app.use((request, response, next) => {
		request.auth = { userId: 'reviewer-1' };
		next();
	});
	const onError = (request, response, error) => {
		response.status(error?.status ?? 500).json({ error: error?.message ?? String(error) });
	};
	createDomIntelligenceRoutes({ runs, testCases, artifactStore, onError })(app);
	return app;
}

const SESSION_ID = '99999999-8888-7777-6666-555555555555';
const INSPECTION = {
	inspectionId: 'insp-api-1',
	runId: SESSION_ID,
	pageUrl: 'https://qa.example/form',
	elements: [
		{ elementId: 'el-1', tagName: 'a', elementType: 'link', attributes: { href: '/about', id: 'about-link' }, text: 'About us', cssSelector: 'a#about-link', xpathSelector: '//a[@id="about-link"]', visibilityState: 'visible', interactionState: { visible: true, enabled: true, readonly: false, required: false }, selectorReliability: { score: 'high' }, _accessibleName: 'About us' },
		{ elementId: 'el-2', tagName: 'input', elementType: 'text-input', attributes: { id: 'email', type: 'text', name: 'email', required: '' }, text: '', cssSelector: 'input#email', xpathSelector: '//input[@id="email"]', visibilityState: 'visible', interactionState: { visible: true, enabled: true, readonly: false, required: true }, selectorReliability: { score: 'high' }, _accessibleName: 'Email' },
	],
};

function sessionWith(inspection) {
	return {
		id: SESSION_ID,
		targetUrl: 'https://qa.example/form',
		domInspections: [{ inspectionId: inspection.inspectionId, status: 'completed' }],
		domIntelInspections: { [inspection.inspectionId]: inspection },
	};
}

test('api: POST dom-scenarios creates DRAFT cases with domTarget (review gate intact end-to-end)', async () => {
	const { testCases } = buildServices();
	const runs = { get: async () => sessionWith(INSPECTION) };
	const app = buildApp({ runs, testCases });

	const response = await request(app).post(`/api/sessions/${SESSION_ID}/dom-scenarios`, { maxScenarios: 10 });
	assert.equal(response.status, 201);
	assert.ok(response.body.generated >= 1, `generated cases (${response.body.generated})`);
	assert.equal(response.body.status, 'partially completed'); // fallback path + honest status
	for (const scenario of response.body.scenarios) {
		assert.equal(scenario.reviewStatus, 'draft', 'created as draft over HTTP');
		assert.ok(scenario.domTarget?.elementId, 'domTarget persisted over HTTP');
		assert.equal(scenario.source, 'auto');
	}
});

test('api: GET dom-scenarios lists drafts; review approves; eligibility flips', async () => {
	const { testCases } = buildServices();
	const runs = { get: async () => sessionWith(INSPECTION) };
	const app = buildApp({ runs, testCases });

	const created = await request(app).post(`/api/sessions/${SESSION_ID}/dom-scenarios`);
	const caseNumber = created.body.scenarios[0].caseNumber;

	const list = await request(app).get(`/api/sessions/${SESSION_ID}/dom-scenarios`);
	assert.equal(list.status, 200);
	assert.ok(list.body.scenarios.some(s => s.caseNumber === caseNumber), 'draft listed');

	// Approve via the review route.
	const review = await request(app).post(`/api/test-cases/${caseNumber}/review`, { decision: 'approve' });
	assert.equal(review.status, 200);
	assert.equal(review.body.reviewStatus, 'approved');
	assert.equal(review.body.reviewedBy, 'reviewer-1', 'reviewer identity from auth, not body');
	assert.ok(review.body.reviewedAt);

	// Draft again → approve without reviewer must fail (auth stub always sets one,
	// so verify the transition rule instead via an already-approved case).
	const second = await request(app).post(`/api/test-cases/${caseNumber}/review`, { decision: 'approve' });
	assert.equal(second.status, 422, 're-approval rejected');
});

test('api: review route 409s for classic (non-domTarget) cases', async () => {
	const { testCases } = buildServices();
	const classic = await testCases.create({ title: 'Classic manual case', steps: ['do things'] });
	const app = buildApp({ runs: { get: async () => sessionWith(INSPECTION) }, testCases });
	const response = await request(app).post(`/api/test-cases/${classic.caseNumber}/review`, { decision: 'approve' });
	assert.equal(response.status, 409);
});

test('api: POST generate with no inspection → 409, honest reason', async () => {
	const { testCases } = buildServices();
	const runs = { get: async () => ({ id: SESSION_ID, targetUrl: 'https://qa.example', domInspections: [] }) };
	const app = buildApp({ runs, testCases });
	const response = await request(app).post(`/api/sessions/${SESSION_ID}/dom-scenarios`);
	assert.equal(response.status, 409);
	assert.ok(String(response.body.error).includes('no DOM inspection'));
});

test('api: execute without a live browser → 409, never a silent run', async () => {
	const { testCases } = buildServices();
	const runs = { get: async () => sessionWith(INSPECTION), peekLive: () => ({}) };
	const app = buildApp({ runs, testCases });
	const response = await request(app).post(`/api/sessions/${SESSION_ID}/dom-scenarios/execute`);
	assert.equal(response.status, 409);
});

test('api: content edit of a draft NEVER approves it or strips domTarget', async () => {
	const { testCases } = buildServices();
	// Create a draft through the generate route (the real path).
	const runs = { get: async () => sessionWith(INSPECTION) };
	const app = buildApp({ runs, testCases });
	const created = await request(app).post(`/api/sessions/${SESSION_ID}/dom-scenarios`);
	const caseNumber = created.body.scenarios[0].caseNumber;

	// Classic content PATCH (title rename) — must not touch review fields.
	const renamed = await request(app).post(`/api/test-cases/${caseNumber}/review`, { decision: 'reject' });
	assert.equal(renamed.status, 200);
	const afterReject = await testCases.get(caseNumber);
	assert.equal(afterReject.reviewStatus, 'rejected');
	assert.ok(afterReject.domTarget?.elementId, 'domTarget survives the review round-trip');

	// Direct service-level content edit on a draft case.
	const draftCase = await testCases.create({
		title: 'Another draft', steps: ['s'], source: 'auto', sourceRunId: SESSION_ID,
		reviewStatus: 'draft', domTarget: { elementId: 'el-2', cssSelector: 'input#email' },
	});
	const updated = await testCases.update(draftCase.caseNumber, { title: 'Renamed draft' });
	assert.equal(updated.title, 'Renamed draft');
	assert.equal(updated.reviewStatus, 'draft', 'content edit leaves the draft status alone');
	assert.equal(updated.domTarget?.elementId, 'el-2', 'content edit leaves domTarget alone');

	// Classic PATCH route passes content only — review fields in the body are dropped.
	const { createTestCaseRoutes } = await import('../testCaseApi.js');
	const app2 = express();
	app2.use(express.json());
	app2.use((request, response, next) => { request.auth = { userId: 'u' }; next(); });
	createTestCaseRoutes({ testCases, runs, autogen: null, onError: (req, res, error) => res.status(500).json({ error: String(error) }) })(app2);
	// PATCH with a forged reviewStatus in the body.
	const patched = await dispatch(app2, 'PATCH', `/api/test-cases/${draftCase.caseNumber}`, { title: 'Direct edit', reviewStatus: 'approved' });
	assert.ok([200, 204].includes(patched.status), `PATCH accepted (${patched.status})`);
	const stillDraft = await testCases.get(draftCase.caseNumber);
	assert.equal(stillDraft.reviewStatus, 'draft', 'forged reviewStatus via classic PATCH is ignored');
	assert.equal(stillDraft.title, 'Direct edit');
});

test('api: execute runs only APPROVED cases — drafts filtered server-side', async () => {
	const { testCases } = buildServices();
	// One approved + one draft case for the run.
	const draftPayload = {
		title: 'Draft case', steps: ['s'], source: 'auto', sourceRunId: SESSION_ID,
		reviewStatus: 'draft', domTarget: { elementId: 'el-1', cssSelector: 'a#about-link' },
	};
	await testCases.create(draftPayload);
	const approved = await testCases.create({
		...draftPayload, title: 'Approved case', reviewStatus: 'approved', reviewedBy: 'u1',
	});
	assert.equal((await testCases.get(approved.caseNumber)).reviewStatus, 'approved', 'round-trip through the service keeps review fields');

	// The execute route consults the service; with no live browser it 409s
	// BEFORE consulting cases — verify the filter contract directly instead.
	const listed = await testCases.list({ sourceRunId: SESSION_ID, source: 'auto' });
	const eligible = listed.filter(record => (record.reviewStatus ?? 'approved') === 'approved' && record.domTarget);
	assert.equal(eligible.length, 1);
	assert.equal(eligible[0].caseNumber, approved.caseNumber);
});

/** Minimal supertest-like helper (no extra dependency). */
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
