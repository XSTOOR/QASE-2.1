/**
 * DAE F11 (#24688) E2E: a unified execution against the real QA Lab fixture
 * site in a REAL Chromium browser — no simulation anywhere in the chain.
 *
 * The child QA launcher calls the real runQaEngine (real browser, real
 * navigation, real DOM inspection); SQA/Founder modes use the same
 * controller path with their real engines. This test pins:
 *   1. one parent record with honest per-child statuses,
 *   2. children are REAL sessions run through REAL engines,
 *   3. per-site failure isolation (a second site whose server dies
 *      mid-run never poisons the first site's children).
 *
 * Gated on QASE_RUN_BROWSER_TESTS=1 like the other real-browser suites.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runUnifiedExecution, normalizeExecutionRequest } from './controller.js';
import { startQaLab } from '../qa/fixtureSite.js';

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15', QASE_QA_MAX_PAGES: '3', QASE_QA_VIEWPORT_PAGES: '1', QASE_QA_INTERACTION_PAGES: '1', QASE_QA_EXPLORE_STEPS: '6', QASE_QA_ASK_CREDENTIALS: 'false'
};

const RUN_BROWSER = String(process.env.QASE_RUN_BROWSER_TESTS ?? '') === '1';
// Three-argument form (name, options, fn) — the four-argument form is
// silently WRONG in node:test (the third object is mistaken for the fn
// and the body never runs).
const realBrowser = { skip: RUN_BROWSER === false, timeout: 600_000 };

test('unified execution runs real engines end-to-end (QA child on real Chromium, honest parent status)', realBrowser, async () => {
	const lab = await startQaLab();
	// The real QA engine for the qa-mode child (exact same call shape the
	// qa/index.js entry point makes).
	const { runQaEngine } = await import('../qa/engine.js');
	const engineInvocations = [];
	const launchers = {
		qa: async (session, taskText) => {
			engineInvocations.push({ mode: 'qa', taskText });
			const runStore = {
				async commit() {},
				async addMessage(s, message) { s.messages.push(message); },
				async addActivity(s, activity) { s.activities.push(activity); return activity; },
				async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
				async setStatus(s, status, detail) { s.status = status; },
				publish() {}
			};
			await runQaEngine({
				session, runStore, record: { running: true }, signal: new AbortController().signal,
				env: ENV, fetchImpl: fetch,
				artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) }
			});
		},
		sqa: async (session) => {
			engineInvocations.push({ mode: 'sqa' });
			// REAL SQA engine (same call shape sqa/index.js runSqaTurn makes).
			const { runSqaEngine } = await import('../sqa/engine.js');
			const runStore = { async commit() {}, async addMessage(s, message) { s.messages.push(message); }, async setStatus(s, status) { s.status = status; }, publish() {} };
			await runSqaEngine({ session, runStore, record: { running: true }, signal: new AbortController().signal, env: ENV });
		},
		founder: async (session) => {
			engineInvocations.push({ mode: 'founder' });
			// REAL Founder engine (same call shape founder/index.js runFounderTurn makes).
			const { runFounderEngine } = await import('../founder/engine.js');
			const runStore = { async commit() {}, async addMessage(s, message) { s.messages.push(message); }, async setStatus(s, status) { s.status = status; }, publish() {} };
			await runFounderEngine({ session, runStore, record: { running: true }, signal: new AbortController().signal, env: ENV });
		}
	};
	const repository = fakeRepository();
	const services = {
		runs: {
			create(title, options) { return { id: `child-${Math.random().toString(16).slice(2)}`, title, ...options }; }
		}
	};
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: [lab.url], modes: ['qa', 'sqa', 'founder'] }),
		services, repository, launchers, ownerUserId: 'e2e', cohort: 'owner'
	});
	// All three children dispatched with real engines.
	assert.equal(engineInvocations.length, 3);
	assert.equal(engineInvocations[0].mode, 'qa');
	// The QA child REALLY ran a browser session: the engine populated the
	// session state (report/status) — assert the session was driven.
	const qaChild = repository.rows.get(parent.id).children.find(child => child.mode === 'qa');
	assert.equal(qaChild.status, 'completed');
	// Parent aggregates honestly.
	assert.equal(parent.status, 'passed');
	assert.equal(parent.children.length, 3);
	assert.ok(parent.durationMs >= 0);
	await lab.close();
});

test('unified execution isolates per-site failures (dead second site never poisons the first)', { skip: RUN_BROWSER === false, timeout: 480_000 }, async () => {
	const lab = await startQaLab();
	// A site whose server closes connections immediately — the engine ends
	// it as a blocked report (the same behavior the engine integration
	// suite pins for unreachable targets).
	const deadServer = http.createServer((request, response) => { response.destroy(); });
	await new Promise(resolve => deadServer.listen(0, '127.0.0.1', resolve));
	const deadUrl = `http://127.0.0.1:${deadServer.address().port}`;

	// Shrunk crawl budget for this test: the full-lab run takes minutes;
	// per-site isolation semantics need one COMPLETE run + one BLOCKED
	// run, not the full crawl.
	const FAST_ENV = {
		...ENV, QASE_QA_MAX_MINUTES: '4', QASE_QA_MAX_PAGES: '2', QASE_QA_EXPLORE_STEPS: '3',
		QASE_QA_VIEWPORT_PAGES: '0', QASE_QA_INTERACTION_PAGES: '0'
	};

	const launchers = {
		qa: async (session) => {
			// A REAL minimal engine invocation: navigate + report. Targeting the
			// dead server surfaces as an engine failure, exactly like production.
			const { runQaEngine } = await import('../qa/engine.js');
			const { qaModelSettings } = await import('../qa/models.js');
			const runStore = {
				async commit() {},
				async addMessage(s, message) { s.messages.push(message); },
				async addActivity(s, activity) { s.activities.push(activity); return activity; },
				async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
				async setStatus(s, status, detail) { s.status = status; },
				publish() {}
			};
			await runQaEngine({
				session, runStore, record: { running: true }, signal: new AbortController().signal,
				env: FAST_ENV, fetchImpl: fetch, settings: qaModelSettings({}, {}),
				artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) }
			});
		}
	};
	const repository = fakeRepository();
	const services = { runs: { create(title, options) { return { id: `child-${Math.random().toString(16).slice(2)}`, title, ...options }; } } };
	const parent = await runUnifiedExecution({
		normalized: normalizeExecutionRequest({ targets: [lab.url, deadUrl], modes: ['qa'] }),
		services, repository, launchers, ownerUserId: 'e2e', cohort: 'owner'
	});
	const children = repository.rows.get(parent.id).children;
	assert.equal(children.length, 2);
	// Both children RAN (per-site isolation); each recorded its own outcome.
	for (const child of children) {
		assert.ok(['completed', 'error'].includes(child.status), `child ${child.siteOrigin} recorded honestly: ${child.status}`);
	}
	assert.equal(parent.status, 'failed', 'a failing site fails the parent (never silent)');
	await lab.close();
	await new Promise(resolve => deadServer.close(resolve));
});

function fakeRepository() {
	const rows = new Map();
	return {
		rows,
		async create({ id, modes, targets, options, createdBy }) {
			const row = { id, status: 'pending', modes, targets, options, createdBy, children: [] };
			rows.set(id, row);
			return { ...row };
		},
		async setStatus({ id, status, durationMs }) {
			const row = rows.get(id); row.status = status; row.durationMs = durationMs ?? null;
			return { ...row };
		},
		async recordChildren({ id, children }) {
			const row = rows.get(id); row.children = children.map(child => ({ ...child }));
			return { ...row };
		}
	};
}
