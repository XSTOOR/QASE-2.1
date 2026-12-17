/**
 * Phase 11 Edge (#24933) · Edge preview/review/persist API integration.
 *
 * Express-level tests of the Edge track through the existing REST surface:
 *   POST /api/test-cases/generate {track:'edge', preview:true} → staged
 *   batch with §9 fields; approve/reject through the shared batch routes;
 *   save persists ONLY approved records (test_cases + review history);
 *   the Edge job view endpoint reports the §14 state ladder.
 *
 * The Edge job runner is wired through a domTestGen stub (the generation
 * itself is unit-covered in edgeJobs.test.js; here we test the ROUTES).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import express from 'express';
import { createTestCaseRoutes } from './testCaseApi.js';
import { createTestCaseService, createLocalTestCaseBackend } from './testCaseService.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEdgeJobRunner } from './qa/domTestGen/edgeJobs.js';

const reviewer = { role: 'owner', userId: 'fixture-reviewer', email: 'reviewer@example.test' };

function stubEdgeService(result) {
	return { generateEdgeForRun: async () => result };
}

function edgeResultFixture() {
	return {
		status: 'completed',
		path: 'fallback',
		cases: [
			{
				title: 'Email field accepts input',
				targetPage: 'https://app.example.test/login',
				selector: 'input[type="email"]',
				elementId: 'e1',
				category: 'form-validation',
				priority: 'medium',
				preconditions: ['The login page is loaded.'],
				steps: ['Navigate to https://app.example.test/login', 'Enter a value into input[type="email"]', 'Submit the form'],
				testData: 'user@example.test',
				expected: { text: 'The field accepts the input.', source: 'observed', evidenceRefs: ['0.edge-run.1'] },
				browserScope: 'edge',
				generationSource: 'dom',
				assumptionNotes: ['Assumes the field is interactive as inspected.'],
				generation: { key: 'edge-fixture-1' },
			},
			{
				title: 'Controls behave consistently under Microsoft Edge',
				targetPage: 'https://app.example.test/login',
				selector: 'button[type="submit"]',
				elementId: 'e3',
				category: 'edge-compat',
				priority: 'high',
				preconditions: ['The login page is loaded in Microsoft Edge.'],
				steps: ['Navigate to https://app.example.test/login', 'Activate the Log in control'],
				testData: null,
				expected: { text: 'The recorded controls remain usable.', source: 'observed', evidenceRefs: ['0.edge-run.1'] },
				browserScope: 'edge',
				generationSource: 'dom',
				assumptionNotes: ['Assumes Edge rendering matches the inspected evidence.'],
				generation: { key: 'edge-fixture-2' },
			},
		],
		issues: [],
		usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
		edge: { version: '1.0.0', engine: 'edge', phaseEvidence: { networkRuntime: { present: false, cycles: 0 } } },
		context: { pages: [{ url: 'https://app.example.test/login', inspectionId: '0.edge-run.1', engineId: 'edge', elements: [
			{ elementId: 'e1', tag: 'input', type: 'email', selector: 'input[type="email"]', fingerprint: 'fp-1', accessibleName: 'Email', interactionState: { visible: true, enabled: true }, inputConstraints: { required: true, maxlength: 80 } },
			{ elementId: 'e3', tag: 'button', type: 'button', selector: 'button[type="submit"]', fingerprint: 'fp-3', accessibleName: 'Log in', interactionState: { visible: true, enabled: true } },
		] }] },
	};
}

async function buildServer({ result = edgeResultFixture() } = {}) {
	const stateDir = await mkdtemp(path.join(tmpdir(), 'qase-edge-'));
	const testCases = createTestCaseService(createLocalTestCaseBackend({ stateDir }));
	const session = {
		id: 'edge-run-1', runId: 'edge-run-1', status: 'done', projectId: 'fixture-project',
		ownerUserId: 'fixture-reviewer',
		runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' },
	};
	const edgeJobs = createEdgeJobRunner({ service: stubEdgeService(result), logger: () => {} });
	const domTestGen = {
		edgeJobs: {
			version: edgeJobs.version,
			startEdgeGeneration: edgeJobs.startEdgeGeneration,
			cancelEdgeJob: edgeJobs.cancelEdgeJob,
			getJobView: edgeJobs.getJobView,
		},
		persistApproved: async (runSession, { records }) => {
			const created = [];
			for (const record of records) {
				created.push(await testCases.create({
					title: record.title,
					preconditions: record.preconditions,
					steps: record.steps,
					expected: record.expected?.text ?? record.expected,
					priority: record.priority,
					source: 'auto',
					sourceRunId: runSession.id,
					tags: ['auto', 'dom', 'edge'],
					domTarget: { browserScope: record.browserScope ?? 'edge' },
					generation: record.generation,
				}));
			}
			return { created, duplicates: [], issues: [], counts: { accepted: created.length, created: created.length } };
		},
	};
	const apiApp = express();
	apiApp.use(express.json());
	apiApp.use((req, _res, next) => { req.auth = reviewer; next(); });
	createTestCaseRoutes({ testCases, runs: { get: async id => (id === session.id ? session : null) }, domTestGen, onError: (_req, res) => res.sendStatus(500) })(apiApp);
	const server = http.createServer(apiApp);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const base = `http://127.0.0.1:${server.address().port}`;
	const post = async (path_, body) => {
		const response = await fetch(base + path_, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
		return { status: response.status, json: await response.json().catch(() => null) };
	};
	const get = async path_ => {
		const response = await fetch(base + path_);
		return { status: response.status, json: await response.json().catch(() => null) };
	};
	return { server, base, post, get, testCases };
}

test('Edge preview: stage → review → only approved persist', { timeout: 30000 }, async t => {
	const { server, post, get, testCases } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });

	// 1. Edge preview generation stages a batch, persists NOTHING.
	const generated = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'edge-run-1', preview: true, categories: ['form-validation', 'edge-compat'] });
	assert.equal(generated.status, 201, JSON.stringify(generated.json));
	assert.equal(generated.json.track, 'edge');
	assert.ok(generated.json.batchId);
	assert.equal(generated.json.count, 2);
	const initial = await testCases.list({});
	assert.equal(initial.length, 0, 'preview must not persist anything');

	// 2. The staged batch carries the §9 review fields.
	const batch = await get(`/api/test-cases/generate/batch/${generated.json.batchId}`);
	assert.equal(batch.status, 200);
	const items = batch.json.batch.items;
	assert.equal(items.length, 2);
	assert.equal(items[0].record.title, 'Email field accepts input');
	assert.equal(items[0].record.browserScope, 'edge');
	assert.equal(items[0].record.expected.source, 'observed');
	assert.equal(items[0].meta.elementId, 'e1');
	assert.equal(items[1].record.category, 'edge-compat');

	// 3. Approve one, reject the other; save persists ONLY the approved.
	const approve = await post(`/api/test-cases/generate/batch/${generated.json.batchId}/review`, { index: 0, decision: 'approved' });
	assert.equal(approve.status, 200);
	const reject = await post(`/api/test-cases/generate/batch/${generated.json.batchId}/review`, { index: 1, decision: 'rejected' });
	assert.equal(reject.status, 200);
	const saved = await post(`/api/test-cases/generate/batch/${generated.json.batchId}/save`, {});
	assert.equal(saved.status, 201);
	assert.equal(saved.json.count, 1);
	assert.equal(saved.json.created[0].title, 'Email field accepts input');

	// 4. Only the approved case exists; it carries AI provenance.
	const cases = await testCases.list({});
	assert.equal(cases.length, 1);
	assert.equal(cases[0].source, 'auto');
	// Rejected case never persisted.
	assert.ok(!cases.some(c => c.title === 'Controls behave consistently under Microsoft Edge'));
	// The batch is closed after save (getBatch drops it → 404 expired).
	const reSave = await post(`/api/test-cases/generate/batch/${generated.json.batchId}/save`, {});
	assert.equal(reSave.status, 404);
});

test('Edge preview: unknown category rejected with the full vocabulary', { timeout: 30000 }, async t => {
	const { server, post } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });
	const bad = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'edge-run-1', categories: ['smoke'] });
	assert.equal(bad.status, 422);
	assert.match(bad.json.error, /Unknown categor/);
	assert.match(bad.json.error, /edge-compat/);
});

test('Edge preview: unknown run → 404 honest', { timeout: 30000 }, async t => {
	const { server, post } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });
	const missing = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'nope', preview: true });
	assert.equal(missing.status, 404);
});

test('Edge metrics endpoint: generation-only model, honest 204 for unknown runs', { timeout: 30000 }, async t => {
	const { server, post, get, testCases } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });
	// Nothing recorded → honest absence (204 with note, not zero rows).
	const empty = await get('/api/test-cases/generate/edge/metrics/edge-run-none');
	assert.equal(empty.status, 204);
	// Generate + save an approved case, then the run has recorded activity.
	const generated = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'edge-run-1', preview: true, categories: ['form-validation'] });
	assert.equal(generated.status, 201);
	await post(`/api/test-cases/generate/batch/${generated.json.batchId}/review`, { index: 0, decision: 'approved' });
	const saved = await post(`/api/test-cases/generate/batch/${generated.json.batchId}/save`, {});
	assert.equal(saved.status, 201);
	const metrics = await get('/api/test-cases/generate/edge/metrics/edge-run-1');
	assert.equal(metrics.status, 200);
	assert.ok(metrics.json);
	// Saved-case tail is real; generation totals are NOT invented from it.
	assert.equal(metrics.json.saved, 1);
	// No execution pass/fail keys anywhere in the payload.
	const serialized = JSON.stringify(metrics.json);
	assert.ok(!/passRate|pass_rate|executed|executionStatus/i.test(serialized), 'metrics never mix execution outcomes');
});

test('Edge job view endpoint: §14 states exposed after generation', { timeout: 30000 }, async t => {
	const { server, post, get } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });
	const generated = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'edge-run-1', preview: true, categories: ['form-validation'] });
	assert.equal(generated.status, 201);
	// Local mode: no DB job row → the view is keyed in-memory only; the
	// endpoint honestly 404s for an unknown id.
	const unknown = await get('/api/test-cases/generate/edge/no-such-job');
	assert.equal(unknown.status, 404);
	// The generation result itself carries the progress ladder.
	assert.ok(generated.json.progress.some(p => p.state === 'awaiting-qa-review'));
	assert.ok(generated.json.progress.some(p => p.state === 'completed'));
});

test('Edge report endpoint: nine-section markdown, no execution pass/fail', { timeout: 30000 }, async t => {
	const { server, post } = await buildServer();
	t.after(() => { server.closeAllConnections(); server.close(); });
	const generated = await post('/api/test-cases/generate', { mode: 'dom', track: 'edge', runId: 'edge-run-1', preview: true, categories: ['form-validation'] });
	assert.equal(generated.status, 201);
	const reportResponse = await fetch(`${'http://127.0.0.1:' + server.address().port}/api/test-cases/generate/edge/report`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ runId: 'edge-run-1', jobIds: [generated.json.jobId].filter(Boolean), batchId: generated.json.batchId }),
	});
	assert.equal(reportResponse.status, 200);
	assert.match(reportResponse.headers.get('content-type'), /text\/markdown/);
	const report = await reportResponse.text();
	for (const section of ['## 1 ', '## 2 ', '## 3 ', '## 4 ', '## 5 ', '## 6 ', '## 7 ', '## 8 ', '## 9 ']) {
		assert.ok(report.includes(section), `report missing section ${section}`);
	}
	// Generation-only: no execution results mixed in.
	assert.doesNotMatch(report, /pass rate|execution: pass/i);
	// The staged cases appear in the generated-cases section (from the batch).
	assert.match(report, /Email field accepts input/);
});
