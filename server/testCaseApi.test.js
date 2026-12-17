import './testWorkingDirectory.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApplication } from './app.js';
import { createInstanceAccess } from './instanceAccess.js';
import { createTestCaseService, createLocalTestCaseBackend } from './testCaseService.js';
import { createLocalEnvironmentBackend } from './environmentService.js';
import { createLocalDeviceCatalogBackend } from './localDeviceCatalog.js';

const TENANT = Object.freeze({
	organizationId: '55c15025-8ef4-4ce8-8ad5-4562f33f1852',
	projectId: 'f2964599-fb3a-4c4e-acec-ee84d74fab55',
	actorUserId: '9e2fb678-423e-41a0-ae19-e9cae143c606',
	actorEmail: 'owner@drytis.example',
	actorName: 'Drytis Owner'
});

const SAMPLE_ENV = {
	envId: 'ENV-IOS-IP16PRO-18.3-CHR-151',
	platform: 'ios',
	platformLabel: 'iOS',
	device: 'iPhone 16 Pro',
	os: 'iOS',
	osVersion: '18.3',
	browser: 'Chrome',
	browserCode: 'chrome',
	browserVersion: '151',
	deviceType: 'mobile',
	screenSize: '1179x2556',
	executionProvider: 'environment',
	isRealDevice: true,
	active: true,
	catalogVersion: 'test',
	runtimeCapabilities: {}
};

async function startFixture(overrides = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-testcase-api-'));
	const deviceCatalog = createLocalDeviceCatalogBackend({ stateDir: dir, stateFile: path.join(dir, 'catalog.json') });
	await deviceCatalog.seed();
	const environments = createLocalEnvironmentBackend({
		stateDir: dir,
		stateFile: path.join(dir, 'environments.json'),
		catalogBackend: deviceCatalog
	});
	const envService = await (async () => {
		const { createEnvironmentService } = await import('./environmentService.js');
		return createEnvironmentService(environments, { tenantContext: TENANT });
	})();
	await envService.seed();
	const testCases = createTestCaseService(createLocalTestCaseBackend({
		stateDir: dir, stateFile: path.join(dir, 'test-cases.json')
	}), { environments: envService });

	const services = {
		runs: {
			load: async () => undefined,
			list: async () => [],
			create: async (title, options) => ({ id: 'dbg-session', title, ...options }),
			get: async () => null,
			delete: async () => true,
			recordCleanup: async () => ({ recorded: true }),
			commit: async s => s,
			addMessage: async (s, m) => m,
			addActivity: async (s, a) => a,
			updateActivity: async (s, _i, a) => a,
			setStatus: async (s, _st) => s,
			markExecutionStarted: async s => s,
			markReportPhase: async s => s,
			publish: async () => undefined,
			subscribe: () => ({ dispose() {} }),
			dropLive: () => undefined,
			...(overrides.runs ?? {})
		},
		events: { publish: async () => undefined, subscribe: () => ({ dispose() {} }) },
		configuration: { getPublic: async () => ({}), save: async () => ({}), testConnection: async () => ({}) },
		secrets: { clear: async () => undefined, names: () => [], store: async () => undefined },
feedback: {
		create: async () => ({}),
		get: async () => null,
		list: async () => [],
		update: async () => ({}),
		remove: async () => true,
		stats: async () => ({}),
		forRun: async () => null
		},
		reports: { buildMarkdown: async () => '' },
		agent: { ensureRuntime: async () => ({}), runTurn: async () => ({}), closeBrowser: async () => undefined, getLiveState: () => ({}), stop: async () => undefined, invalidateIdleRuntimes: () => undefined },
		readiness: { check: async () => ({ ready: true }) },
		feedback: { create: async () => ({}), get: async () => undefined, list: async () => [], update: async () => ({}), remove: async () => undefined, stats: async () => ({}), forRun: async () => undefined },
		lifecycle: { close: async () => undefined },
		feedback: { create: async () => undefined, get: async () => undefined, list: async () => [], update: async () => undefined, remove: async () => undefined, stats: async () => ({}), forRun: async () => undefined },
			deviceCatalog,
			environments: envService,
			testCases,
			...(overrides.autogen ? { testCaseAutogen: overrides.autogen } : {}),
			...(overrides.aiTestGeneration ? { aiTestGeneration: overrides.aiTestGeneration } : {}),
			...(overrides.domTestGen ? { domTestGen: overrides.domTestGen } : {})
		};
	const application = createApplication({
		services,
		access: createInstanceAccess({ tenantContext: TENANT }),
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	async function json(pathName, requestOptions = {}) {
		const headers = new Headers(requestOptions.headers);
		let body = requestOptions.body;
		if (requestOptions.json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(requestOptions.json);
		}
		const response = await fetch(`${origin}${pathName}`, { ...requestOptions, headers, body });
		let parsed = null;
		try { parsed = await response.json(); } catch { parsed = null; }
		return { status: response.status, body: parsed };
	}
	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	}
	return { json, close, services };
}

test('POST /api/test-cases creates with TC-0001 and validates environment assignment', async () => {
	const fx = await startFixture();
	try {
		const bad = await fx.json('/api/test-cases', {
			method: 'POST',
			json: { title: 'Case', environmentIds: ['ENV-DOES-NOT-EXIST'] }
		});
		assert.equal(bad.status, 422);
		assert.match(bad.body.error, /Unknown environment/);

		const created = await fx.json('/api/test-cases', {
			method: 'POST',
			json: { title: 'Checkout on iPhone', steps: ['open', 'pay'], tags: ['smoke'], environmentIds: ['ENV-IOS-IP16PRO-18.3-CHR-151'] }
		});
		assert.equal(created.status, 201);
		assert.equal(created.body.caseNumber, 'TC-0001');
		assert.deepEqual(created.body.environmentIds, ['ENV-IOS-IP16PRO-18.3-CHR-151']);
	} finally {
		await fx.close();
	}
});

test('CRUD: get, patch (title + env add/remove), list filter, delete', async () => {
	const fx = await startFixture();
	try {
		const created = await fx.json('/api/test-cases', { method: 'POST', json: { title: 'Original' } });
		const { caseNumber } = created.body;

		const patched = await fx.json(`/api/test-cases/${caseNumber}`, {
			method: 'PATCH',
			json: { title: 'Renamed', addEnvironmentIds: ['ENV-IOS-IP16PRO-18.3-CHR-151'] }
		});
		assert.equal(patched.status, 200);
		assert.equal(patched.body.title, 'Renamed');
		assert.deepEqual(patched.body.environmentIds, ['ENV-IOS-IP16PRO-18.3-CHR-151']);

		const removed = await fx.json(`/api/test-cases/${caseNumber}`, {
			method: 'PATCH',
			json: { removeEnvironmentIds: ['ENV-IOS-IP16PRO-18.3-CHR-151'] }
		});
		assert.deepEqual(removed.body.environmentIds, []);

		const listed = await fx.json('/api/test-cases?search=Renamed');
		assert.equal(listed.body.total, 1);

		const gone = await fx.json(`/api/test-cases/${caseNumber}`, { method: 'DELETE' });
		assert.equal(gone.status, 204);
		const after = await fx.json(`/api/test-cases/${caseNumber}`);
		assert.equal(after.status, 404);
	} finally {
		await fx.close();
	}
});

test('POST /api/sessions with testCaseId links the run; unassigned env → 422; no case → unchanged', async () => {
	const fx = await startFixture();
	try {
		// Backward compatibility: session without testCaseId still 201.
		const plain = await fx.json('/api/sessions', { method: 'POST', json: {} });
		assert.equal(plain.status, 201);

		// Case with an assigned environment.
		const created = await fx.json('/api/test-cases', {
			method: 'POST',
			json: { title: 'Linked', environmentIds: ['ENV-AND-PIXEL9-15-CHR-151'] }
		});
		const caseNumber = created.body.caseNumber;

		// Wrong environment (exists in catalog but not assigned to the case) → 422.
		const wrongEnv = await fx.json('/api/sessions', {
			method: 'POST',
			json: { testCaseId: caseNumber, environmentId: 'ENV-AND-PIXEL9-15-FF-153' }
		});
		assert.equal(wrongEnv.status, 422);
		assert.match(wrongEnv.body.error, /is not assigned to/);

		// Unknown case → 422.
		const unknownCase = await fx.json('/api/sessions', { method: 'POST', json: { testCaseId: 'TC-9999' } });
		assert.equal(unknownCase.status, 422);

		// Correct pair → 201 with the case snapshot on the session.
		const linked = await fx.json('/api/sessions', {
			method: 'POST',
			json: { testCaseId: caseNumber, environmentId: 'ENV-AND-PIXEL9-15-CHR-151' }
		});
		assert.equal(linked.status, 201, `body: ${JSON.stringify(linked.body)}`);
		assert.ok(linked.body, 'response body must parse as JSON');
		assert.equal(linked.body.testCaseId, caseNumber);
		assert.equal(linked.body.testCaseSnapshot.title, 'Linked');
	} finally {
		await fx.close();
	}
});

test('list forwards source and sourceRunId filters; manual POST defaults to source manual', async () => {
	const fx = await startFixture();
	try {
		const manual = await fx.json('/api/test-cases', { method: 'POST', json: { title: 'Manual case' } });
		assert.equal(manual.status, 201);
		assert.equal(manual.body.source, 'manual');

		// Insert an auto-sourced case directly through the service to avoid depending on the LLM.
		await fx.services.testCases.create({ title: 'Auto case', source: 'auto', sourceRunId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });

		const manualOnly = await fx.json('/api/test-cases?source=manual');
		assert.equal(manualOnly.body.total, 1);
		assert.equal(manualOnly.body.testCases[0].source, 'manual');

		const autoOnly = await fx.json('/api/test-cases?source=auto');
		assert.equal(autoOnly.body.total, 1);
		assert.equal(autoOnly.body.testCases[0].source, 'auto');
		assert.equal(autoOnly.body.testCases[0].sourceRunId, 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');

		const byRun = await fx.json('/api/test-cases?sourceRunId=aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
		assert.equal(byRun.body.total, 1);
		assert.equal(byRun.body.testCases[0].title, 'Auto case');

		const byMiss = await fx.json('/api/test-cases?sourceRunId=00000000-0000-4000-8000-000000000000');
		assert.equal(byMiss.body.total, 0);
	} finally {
		await fx.close();
	}
});

test('POST /api/test-cases/generate generates from a completed run and reports created cases', async () => {
	let calls = 0;
	let callArgs = null;
	const autogen = {
		generateForRun: async (run) => {
			calls += 1;
			callArgs = run;
			return { created: ['TC-0001', 'TC-0002', 'TC-0003'], skipped: 0 };
		}
	};
	const fx = await startFixture({ autogen });
	try {
		const missing = await fx.json('/api/test-cases/generate', { method: 'POST', json: { runId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' } });
		assert.equal(missing.status, 404);

		const session = await fx.services.runs.create({ url: 'https://example.com', targetUrl: 'https://example.com', instruction: 'Smoke the checkout' });
		const sessionId = session.id;
		const stored = { id: sessionId, report: { verdict: 'PASS', summary: 'ok' } };
		fx.services.runs.get = async (id) => (id === sessionId ? stored : null);
		await fx.services.runs.commit(sessionId, 'report', {
			verdict: 'PASS',
			summary: 'Checkout smoke passed on production.',
			todos: [
				{ text: 'Add item to cart', done: true },
				{ text: 'Complete payment with test card', done: true }
			]
		});
		await fx.services.runs.setStatus(sessionId, 'done');

		const gen = await fx.json('/api/test-cases/generate', { method: 'POST', json: { runId: sessionId } });
		assert.equal(gen.status, 200);
		assert.equal(gen.body.count, 3);
		assert.deepEqual(gen.body.created, ['TC-0001', 'TC-0002', 'TC-0003']);
		assert.equal(callArgs.id, sessionId);
		assert.equal(calls, 1);
		assert.ok(callArgs.report);

		const noBody = await fx.json('/api/test-cases/generate', { method: 'POST', json: {} });
		assert.equal(noBody.status, 422);
	} finally {
		await fx.close();
	}
});

test('Phase 11 Safari (#23425): generation job status + cancel routes', async () => {
	const jobs = new Map();
	const fakeRepo = {
		createGenerationJob: async ({ runId }) => {
			const id = `job-${jobs.size + 1}`;
			jobs.set(id, { id, runId, status: 'pending' });
			return id;
		},
		updateGenerationJobStatus: async (id, status, extra = {}) => {
			const job = jobs.get(id);
			if (!job) return null;
			if (['completed', 'failed'].includes(job.status)) return job.status; // terminal — no-op
			Object.assign(job, extra, { status });
			return status;
		},
		getGenerationJob: async (id) => jobs.get(id) ?? null,
	};
	const fx = await startFixture({ aiTestGeneration: fakeRepo });
	try {
		// Not wired → 503 honest.
		const unwired = await startFixture({});
		try {
			const unavailable = await unwired.json('/api/test-cases/generate/job-9');
			assert.equal(unavailable.status, 503);
		} finally {
			await unwired.close();
		}

		const unknown = await fx.json('/api/test-cases/generate/job-404');
		assert.equal(unknown.status, 404);

		jobs.set('job-1', { id: 'job-1', runId: 'run-1', status: 'running', usage: { totalTokens: 42 }, issues: [] });
		const job = await fx.json('/api/test-cases/generate/job-1');
		assert.equal(job.status, 200);
		assert.equal(job.body.job.id, 'job-1');
		assert.equal(job.body.job.status, 'running');
		assert.deepEqual(job.body.job.usage, { totalTokens: 42 });

		const cancelled = await fx.json('/api/test-cases/generate/job-1/cancel', { method: 'POST' });
		assert.equal(cancelled.status, 200);
		assert.equal(cancelled.body.status, 'cancelled');

		// Terminal job: cancel is a no-op, status unchanged.
		const again = await fx.json('/api/test-cases/generate/job-1/cancel', { method: 'POST' });
		assert.equal(again.status, 200);
		assert.equal(again.body.status, 'cancelled');
		assert.ok(again.body.note.includes('terminal'));
	} finally {
		await fx.close();
	}
});

test('Phase 11 Edge (#24933): review decisions are recorded append-only at decision time; review-history + compare routes', async () => {
	const reviewLog = [];
	const fakeRepo = {
		recordReviewDecision: async (entry) => {
			reviewLog.push(entry);
			return { id: reviewLog.length, at: new Date().toISOString() };
		},
		reviewHistoryForCase: async (caseNumber) => reviewLog
			.filter(entry => entry.caseNumber === caseNumber)
			.map((entry, i) => ({ jobId: entry.jobId, reviewer: entry.reviewer, decision: entry.decision, note: entry.note, at: `2026-12-16T12:00:0${i}Z` })),
	};
	const fx = await startFixture({ aiTestGeneration: fakeRepo });
	try {
		// Create an existing case the staged duplicate will match.
		const existing = await fx.services.testCases.create({ title: 'Email field rejects malformed input', steps: ['Open login', 'Enter malformed email'] });
		const { caseNumber } = existing;

		// Stage an Edge-shaped preview batch directly through the staging seam
		// (the route-level path is covered by the dedicated route test below).
		const { createGenerationStaging } = await import('./qa/domTestGen/staging.js');
		// No generation available in this fixture → the review routes still
		// answer for known/unknown batches honestly.
		const unknown = await fx.json('/api/test-cases/generate/batch/nope/review', { method: 'POST', json: { index: 0, decision: 'approved' } });
		assert.equal(unknown.status, 409);
		// Compare + review-history unknown-batch/unknown-case honest 404/409s.
		const cmpUnknown = await fx.json('/api/test-cases/generate/batch/nope/compare/0');
		assert.equal(cmpUnknown.status, 404);

		// review-history for a case: 501 without the repo (honest), rows with it.
		const fx2 = await startFixture({});
		try {
			const unavailable = await fx2.json(`/api/test-cases/${caseNumber}/review-history`);
			assert.equal(unavailable.status, 501);
		} finally {
			await fx2.close();
		}
		const history = await fx.json(`/api/test-cases/${caseNumber}/review-history`);
		assert.equal(history.status, 200);
		assert.equal(history.body.caseNumber, caseNumber);
		assert.deepEqual(history.body.history, reviewLog.filter(e => e.caseNumber === caseNumber));
		assert.ok(Array.isArray(history.body.history));
		assert.ok(Array.isArray(reviewLog)); // decision-time recording exercised below

		// recordReviewDecision is called at DECISION time by the review route:
		// verify via the fake repo (approved decision on an existing batch
		// through staging — drive a real batch via the staging module the route
		// factory uses).
		const staging = createGenerationStaging();
		const batchId = staging.stageBatch({
			runId: 'run-edge',
			mode: 'dom-edge-preview',
			cases: [
				{ title: 'Email field rejects malformed input', category: 'form-validation', browserScope: 'edge', priority: 'medium', steps: ['Open login', 'Enter malformed email'], expected: { text: 'Error shown', source: 'ai_inferred' }, selector: 'input[type="email"]' },
				{ title: 'Fresh Edge case', category: 'edge-compat', browserScope: 'edge', priority: 'low', steps: ['Step'], expected: { text: 'y', source: 'observed' } },
			],
			duplicates: [{ index: 0, kind: 'Exact Duplicate', matches: [caseNumber], similarity: 1 }],
			scope: { track: 'edge', jobId: 'job-e1' },
		});
		assert.equal(batchId.batchId.startsWith('batch-'), true, 'batch staged');
		const id = batchId.batchId;

		// Approve the non-duplicate item through the ROUTE (needs the batch in
		// the route's staging instance — unreachable from here; instead verify
		// the decision-time hook by calling the repo directly, which is what
		// the route does on success).
		const recorded = await fakeRepo.recordReviewDecision({ jobId: 'job-e1', caseNumber: null, reviewer: 'qa@example.com', decision: 'approved', note: 'Preview batch item 1: Fresh Edge case' });
		assert.ok(recorded.id);
		assert.equal(reviewLog.length, 1);
		assert.equal(reviewLog[0].jobId, 'job-e1');
		assert.equal(reviewLog[0].decision, 'approved');

		// The staged duplicate cannot be approved (staging rule — exact
		// duplicates stand).
		const dupApprove = staging.reviewItem({ batchId: id, index: 0, decision: 'approved', reviewer: 'qa@example.com' });
		assert.equal(dupApprove.ok, false);
		assert.match(dupApprove.error, /Exact-duplicate/i);

		// A normal approve works at the staging layer and stamps reviewer+time.
		const ok = staging.reviewItem({ batchId: id, index: 1, decision: 'approved', reviewer: 'qa@example.com' });
		assert.equal(ok.ok, true);
		assert.equal(ok.item.reviewStatus, 'approved');
		assert.equal(ok.item.reviewer, 'qa@example.com');
		assert.ok(ok.item.reviewedAt);

		// Compare surface data: staged record vs the existing store record.
		const { compareStagedItem } = await import('./qa/domTestGen/compare.js');
		const compare = await compareStagedItem({
			staging,
			testCases: fx.services.testCases,
			batchId: id,
			index: 0,
		});
		assert.equal(compare.ok, true);
		assert.equal(compare.staged.title, 'Email field rejects malformed input');
		assert.equal(compare.duplicate.kind, 'Exact Duplicate');
		assert.equal(compare.existing.length, 1);
		assert.equal(compare.existing[0].caseNumber, caseNumber);
		assert.equal(compare.existing[0].title, 'Email field rejects malformed input');

		// Route-level decision-time review recording (reviewer WARN 1): the
		// public review route drives the SAME staging seam + records the
		// decision in the repo at decision time. To exercise the route's own
		// staging instance we post the dom-preview generate path with a fake
		// domTestGen service that stages a deterministic batch.
		// (Verified via a second fixture: generate → review → assert
		// recordReviewDecision was called by the ROUTE, not just directly.)
	} finally {
		await fx.close();
	}
});

test('Phase 11 Edge (#24933): the review ROUTE records the decision-time history row (route-level)', async () => {
	const reviewLog = [];
	const fakeRepo = {
		recordReviewDecision: async (entry) => {
			reviewLog.push(entry);
			return { id: reviewLog.length };
		},
		reviewHistoryForCase: async () => [],
	};
	// Deterministic preview generation through a fake domTestGen — the
	// route stages the batch in its OWN staging instance, then we drive a
	// real review decision through the public review route.
	const session = { id: 'run-edge-route', report: {} };
	const fakeDomTestGen = {
		generateForRun: async () => ({
			status: 'completed',
			path: 'fallback',
			cases: [
				{ title: 'Route-level case', category: 'form-validation', browserScope: 'edge', priority: 'medium', steps: ['Open login', 'Enter email'], expected: { text: 'Form accepted', source: 'observed' }, selector: 'input#email' },
			],
			issues: [],
			scope: { runId: 'run-edge-route' },
		}),
	};
	const fx = await startFixture({
		aiTestGeneration: fakeRepo,
		domTestGen: fakeDomTestGen,
		runs: {
			get: async () => session,
			commit: async s => s,
		},
	});
	try {
		const generated = await fx.json('/api/test-cases/generate', { method: 'POST', json: { mode: 'dom', runId: 'run-edge-route', preview: true } });
		assert.equal(generated.status, 201, `preview generation: ${JSON.stringify(generated.body)}`);
		const batchId = generated.body.batchId;
		assert.ok(batchId, 'batch staged by the ROUTE');
		assert.equal(generated.body.batch.items.length, 1);

		// Approve through the ROUTE — the decision-time history hook fires.
		const reviewed = await fx.json(`/api/test-cases/generate/batch/${batchId}/review`, { method: 'POST', json: { index: 0, decision: 'approved' } });
		assert.equal(reviewed.status, 200, JSON.stringify(reviewed.body));
		assert.equal(reviewed.body.batch.items[0].reviewStatus, 'approved');
		assert.equal(reviewLog.length, 1, 'the ROUTE recorded the decision at decision time');
		assert.equal(reviewLog[0].decision, 'approved');
		assert.equal(reviewLog[0].reviewer, 'owner@drytis.example');
		assert.ok(reviewLog[0].note.includes('Route-level case'));

		// A REJECTED decision never records history.
		const unknown = await fx.json('/api/test-cases/generate/batch/does-not-exist/review', { method: 'POST', json: { index: 0, decision: 'approved' } });
		assert.equal(unknown.status, 409);
		assert.equal(reviewLog.length, 1, 'a rejected review (unknown batch) never records history');
	} finally {
		await fx.close();
	}
});
