import '../../testWorkingDirectory.js';
/**
 * Phase 11 (#22676): review-workflow extensions, risk gate + API wiring.
 *
 * - testCaseService.review: expectationDemoted cases reject approve;
 *   High/Destructive risk requires riskApproval:true.
 * - testCaseService.resolveForRun: High/Destructive risk blocks execution
 *   without execution.riskApproval === true.
 * - API POST /api/test-cases/generate {mode:'dom'}: category validation,
 *   owner scoping, honest response shape (real services, no model: the
 *   deterministic fallback path is exercised end-to-end).
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

process.chdir(fs.mkdtempSync(path.join(os.tmpdir(), 'qase-domgen-api-')));
const { createConfiguredApplicationServices } = await import('../../serviceFactory.js');
const { createTestCaseRoutes } = await import('../../testCaseApi.js');

const ORIGINAL_CWD = process.cwd();
test.after(() => { process.chdir(ORIGINAL_CWD); });

function makeTempHome() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-domgen-int-'));
	process.chdir(dir);
	return dir;
}

async function buildServices(overrides = {}) {
	const home = makeTempHome();
	const environment = {
		QASE_STATE_DIR: path.join(home, '.qase'),
		QASE_AUTOGEN_TESTCASES: 'off', // classic autogen OFF: Phase 11 only.
		QASE_DOMGEN_ENABLED: 'true',
		...overrides
	};
	const result = await createConfiguredApplicationServices({
		environment,
		// No model key: the service must fall back to deterministic drafts.
		getConfig: () => ({ provider: 'custom', apiKey: '', baseUrl: '', model: '' })
	});
	const services = result.services;
	await services.runs.load();
	return { services, home, lifecycle: result.services.lifecycle };
}

/** A stored run carrying Phase 3-style DOM inspection evidence. */
async function createDomRun(services) {
	const session = await services.runs.create('dom generation run', { id: crypto.randomUUID() });
	const inspectionId = `0.${session.id}.1`;
	const payload = {
		inspectionId,
		pageUrl: 'https://app.test/settings',
		document: { title: 'Settings' },
		metadata: { viewport: { width: 1280, height: 800 } },
		elements: [
			{ elementId: 'e1', tagName: 'input', selector: 'form#profile input#name', inputType: 'text', inputConstraints: { maxlength: 40, required: true }, interactionState: { visible: true, required: true } },
			{ elementId: 'e2', tagName: 'button', selector: 'form#profile button[type="submit"]', interactionState: { visible: true } },
		],
	};
	session.domInspections = [{ inspectionId, at: Date.now() }];
	session.domIntelInspections = { [inspectionId]: payload };
	session.targetUrl = 'https://app.test/settings';
	await services.runs.commit(session, 'dom-inspection', { inspectionId, summary: { pages: 1 } });
	return session;
}

// Use express from node_modules the way app.js does.
async function buildApp(services) {
	const { default: express } = await import('express');
	const app = express();
	app.use(express.json({ limit: '1mb' }));
	app.use((request, response, next) => {
		request.auth = { userId: 'u1', role: 'owner' };
		next();
	});
	const { createTestCaseRoutes } = await import('../../testCaseApi.js');
	createTestCaseRoutes({
		testCases: services.testCases,
		runs: services.runs,
		autogen: null,
		domTestGen: services.domTestGen,
		onError: (_request, response, error) => { response.status(500).json({ error: String(error?.message ?? error) }); },
	})(app);
	return app;
}

describe('review workflow extensions (#22676)', () => {
	test('expectation-demoted case cannot be approved as-is', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const created = await services.testCases.create({
				title: 'Demoted case',
				expected: 'Asserted requirement.',
				steps: ['Navigate', 'Observe'],
				source: 'auto',
				sourceRunId: 'r1',
				reviewStatus: 'draft',
				generation: {
					key: 'c'.repeat(32), version: 1, reviewStatus: 'Pending Review',
					expectationSource: 'unknown', expectationDemoted: true, risk: { level: 'Low' },
					original: { expected: 'Asserted requirement.', steps: ['Navigate', 'Observe'], testData: null },
				},
				domTarget: { elementId: 'e1', cssSelector: 'input#name', category: 'functional' },
			});
			await assert.rejects(
				() => services.testCases.review(created.caseNumber, { decision: 'approve', version: 1 }, { role: 'owner', userId: 'u1' }),
				/demoted|unknown/i,
			);
			// reject still works:
			const rejected = await services.testCases.review(created.caseNumber, { decision: 'reject', version: 1 }, { role: 'owner', userId: 'u1' });
			assert.equal(rejected.generation.reviewStatus, 'Rejected');
		} finally {
			await lifecycle.close();
		}
	});

	test('destructive-risk approval requires riskApproval:true', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const created = await services.testCases.create({
				title: 'Delete the account permanently',
				expected: 'The account is deleted.',
				steps: ['Navigate', 'Click delete'],
				source: 'auto',
				sourceRunId: 'r1',
				reviewStatus: 'draft',
				generation: {
					key: 'd'.repeat(32), version: 1, reviewStatus: 'Pending Review',
					expectationSource: 'observed',
					risk: { level: 'Destructive', requiresApproval: true },
					testData: null, original: { expected: 'The account is deleted.', steps: ['Navigate', 'Click delete'], testData: null },
				},
				domTarget: { elementId: 'e2', cssSelector: 'button#delete', category: 'functional' },
			});
			await assert.rejects(
				() => services.testCases.review(created.caseNumber, { decision: 'approve', version: 1 }, { role: 'owner', userId: 'u1' }),
				/High\/Destructive risk/i,
			);
			const approved = await services.testCases.review(created.caseNumber, { decision: 'approve', version: 1, riskApproval: true }, { role: 'owner', userId: 'u1' });
			assert.equal(approved.generation.reviewStatus, 'Ready for Execution');
			// execution still blocked without per-execution risk approval:
			await assert.rejects(
				() => services.testCases.resolveForRun(created.caseNumber, null, { role: 'owner', userId: 'u1' }),
				/High\/Destructive risk/i,
			);
			const resolved = await services.testCases.resolveForRun(created.caseNumber, null, { role: 'owner', userId: 'u1', riskApproval: true });
			assert.equal(resolved.caseNumber, created.caseNumber);
		} finally {
			await lifecycle.close();
		}
	});

	test('legacy generated cases (no risk field) resolve exactly as before', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const created = await services.testCases.create({
				title: 'Legacy generated case',
				expected: 'Observed behavior.',
				steps: ['Navigate'],
				source: 'auto',
				sourceRunId: 'r1',
				reviewStatus: 'draft',
				generation: { key: 'e'.repeat(32), version: 1, reviewStatus: 'Pending Review', testData: null, original: { expected: 'Observed behavior.', steps: ['Navigate'], testData: null } },
				domTarget: { elementId: 'e1', cssSelector: 'input#name', category: 'functional' },
			});
			const approved = await services.testCases.review(created.caseNumber, { decision: 'approve', version: 1 }, { role: 'owner', userId: 'u1' });
			assert.equal(approved.generation.reviewStatus, 'Ready for Execution');
			const resolved = await services.testCases.resolveForRun(created.caseNumber, null, { role: 'owner', userId: 'u1' });
			assert.equal(resolved.caseNumber, created.caseNumber);
		} finally {
			await lifecycle.close();
		}
	});
});

describe('generate-dom API wiring (#22676)', () => {
	test('mode:dom generates from a run with DOM evidence (fallback path, no model)', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const session = await createDomRun(services);
			const app = await buildApp(services);
			const server = app.listen(0);
			const port = server.address().port;
			try {
				const res = await fetch(`http://localhost:${port}/api/test-cases/generate`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ mode: 'dom', runId: session.id }),
				});
				const body = await res.json().catch(() => null);
				assert.ok([200, 201].includes(res.status), `expected 2xx, got ${res.status}: ${JSON.stringify(body)}`);
				assert.equal(body.mode, 'dom');
				assert.ok(Array.isArray(body.created));
				assert.ok(body.created.length >= 1, 'deterministic fallback must produce evidence-based drafts');
				assert.ok(body.created.every(record => record.source === 'auto' && record.reviewStatus === 'draft'));
				assert.ok(body.created.every(record => record.generation?.reviewStatus === 'Pending Review'));
				// No duplicate storage: a second identical request hits the
				// generation-key uniqueness and skips.
				const again = await fetch(`http://localhost:${port}/api/test-cases/generate`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ mode: 'dom', runId: session.id }),
				});
				const body2 = await again.json();
				assert.equal(body2.count, 0);
				assert.ok(body2.issues.some(i => i.includes('Exact Duplicate')));
				const all = await services.testCases.list({ source: 'auto' });
				assert.equal(all.length, body.created.length, 'no duplicate storage across requests');
			} finally {
				server.close();
			}
		} finally {
			await lifecycle.close();
		}
	});

	test('unknown categories are rejected with the valid list, never silently ignored', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const session = await createDomRun(services);
			const app = await buildApp(services);
			const server = app.listen(0);
			const port = server.address().port;
			try {
				const res = await fetch(`http://localhost:${port}/api/test-cases/generate`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ mode: 'dom', runId: session.id, categories: ['functional', 'cosmic'] }),
				});
				assert.equal(res.status, 422);
				const body = await res.json();
				assert.match(body.error, /cosmic/);
				assert.match(body.error, /functional/);
			} finally {
				server.close();
			}
		} finally {
			await lifecycle.close();
		}
	});

	test('unknown run → 404; missing runId → 422; no domTestGen → 501', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const app = await buildApp(services);
			const server = app.listen(0);
			const port = server.address().port;
			try {
				const noRunId = await fetch(`http://localhost:${port}/api/test-cases/generate`, {
					method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'dom' }),
				});
				assert.equal(noRunId.status, 422);
				const unknownRun = await fetch(`http://localhost:${port}/api/test-cases/generate`, {
					method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'dom', runId: 'missing-run' }),
				});
				assert.equal(unknownRun.status, 404);
			} finally {
				server.close();
			}
			// 501: build a second app without the domTestGen handle.
			const { default: express } = await import('express');
			const bare = express();
			bare.use(express.json());
			bare.use((request, response, next) => { request.auth = { userId: 'u1', role: 'owner' }; next(); });
			createTestCaseRoutes({
				testCases: services.testCases, runs: services.runs, autogen: null, domTestGen: null,
				onError: (_request, response, error) => { response.status(500).json({ error: String(error?.message ?? error) }); },
			})(bare);
			const server2 = bare.listen(0);
			try {
				const res = await fetch(`http://localhost:${server2.address().port}/api/test-cases/generate`, {
					method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'dom', runId: 'x' }),
				});
				assert.equal(res.status, 501);
			} finally {
				server2.close();
			}
		} finally {
			await lifecycle.close();
		}
	});

	test('concurrent generateForRun calls: second caller awaits the SAME full result (no double spend, no malformed response)', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			const session = await createDomRun(services);
			// Two overlapping calls — the first creates the job, the second must
			// join it and receive the complete result shape, not {issues} only.
			const [first, second] = await Promise.all([
				services.domTestGen.generateForRun(session),
				services.domTestGen.generateForRun(session),
			]);
			assert.ok(first.status, 'first result must have a status');
			assert.ok(Array.isArray(first.created) && first.created.length >= 1, 'first call creates the cases');
			assert.equal(second.status, first.status, 'second caller sees the same status');
			assert.equal(second.count ?? second.created?.length, first.created.length, 'second caller sees the same created cases');
			assert.equal(second.path, first.path);
			assert.equal(second.deduplicated, true);
			assert.ok(second.issues.some(i => i.includes('already in flight')));
			// No double storage: exactly one batch of cases.
			const all = await services.testCases.list({ source: 'auto' });
			assert.equal(all.length, first.created.length);
		} finally {
			await lifecycle.close();
		}
	});

	test('serviceFactory wires services.domTestGen (local + generation is on-demand)', async () => {
		const { services, lifecycle } = await buildServices();
		try {
			assert.ok(services.domTestGen, 'services.domTestGen must exist');
			assert.equal(typeof services.domTestGen.generateForRun, 'function');
			// No report event ever triggers it (on-demand contract):
			const session = await createDomRun(services);
			session.report = { verdict: 'pass' };
			await services.runs.publish(session, 'report', { report: session.report });
			await new Promise(resolve => setTimeout(resolve, 120));
			const auto = await services.testCases.list({ source: 'auto' });
			assert.equal(auto.length, 0, 'report events must never auto-trigger Phase 11 generation');
		} finally {
			await lifecycle.close();
		}
	});
});
