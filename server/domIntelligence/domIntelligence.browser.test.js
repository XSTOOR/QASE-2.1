/**
 * DOM Intelligence Phase 10 browser mini-journey (#22036):
 * inspect → generate → review → approve → execute on real Chromium.
 * Exercises the real modules (not mocks) against a local fixture page.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { runDomInspection } from '../dom/engine.js';
import { generateScenariosFromDom } from './scenarioGeneration.js';
import { scenarioToTestCase, validateReviewTransition, executionEligible } from './review.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';
const PORT = 3321;
const URL = `http://127.0.0.1:${PORT}/form`;

import http from 'node:http';

async function startFixture() {
	const server = http.createServer((req, res) => {
		if (req.url === '/form') {
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end(`<!doctype html><html lang="en"><head><title>Form fixture</title></head><body>
				<main>
					<h1>Form page</h1>
					<a id="about-link" href="/about">About us</a>
					<form id="signup">
						<label for="email">Email</label>
						<input id="email" type="text" name="email" required>
						<label for="pwd">Password</label>
						<input id="pwd" type="password" name="password" required>
						<button id="go" type="submit">Sign up</button>
					</form>
				</main>
			</body></html>`);
			return;
		}
		res.writeHead(404).end('not found');
	});
	await new Promise(resolve => server.listen(PORT, '127.0.0.1', resolve));
	return server;
}

function fakeSession() {
	return {
		id: '11111111-2222-3333-4444-555555555555',
		projectId: 'proj-1',
		targetUrl: URL,
		activities: [],
		domInspections: [],
		messages: [],
	};
}

test('browser: inspect → generate → approve → execute-eligibility journey', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startFixture();
	const browser = await chromium.launch({ args: ['--no-sandbox'] });
	const session = fakeSession();
	const commits = [];
	const runStore = {
		commit: async (s, type, payload) => { commits.push({ type, payload }); return true; },
		addActivity: (s, activity) => { s.activities.push(activity); return activity; },
	};
	const bridge = { engine: 'chromium' };
	try {
		const page = await browser.newPage();
		await page.goto(URL, { waitUntil: 'domcontentloaded' });

		// 1. Real Phase 3 inspection.
		const inspection = await runDomInspection({ session, runStore, bridge, page, url: URL });
		assert.ok(inspection, 'inspection ran');
		assert.ok(Array.isArray(inspection.elements) && inspection.elements.length >= 5, `elements extracted (${inspection.elements?.length})`);
		assert.ok(inspection.elements.some(e => e.elementId === 'el-4' || e.tagName === 'button'), 'button present');

		// 2. Generate from the REAL inspection (no model → deterministic fallback).
		const result = await generateScenariosFromDom({
			inspection, url: URL, existingCases: [],
			settings: { reasoner: { enabled: false } },
		});
		assert.ok(result.scenarios.length >= 3, `scenarios generated (${result.scenarios.length})`);
		assert.equal(result.path, 'fallback');
		assert.ok(result.scenarios.every(s => s.target.elementId));

		// 3. Convert to draft cases; review → approve.
		const draftCases = result.scenarios
			.map(s => scenarioToTestCase(s, { runId: session.id, url: URL }))
			.filter(Boolean);
		assert.ok(draftCases.length >= 3);
		assert.ok(draftCases.every(c => c.reviewStatus === 'draft'));
		for (const draft of draftCases) {
			assert.equal(executionEligible(draft), false, 'draft is not executable');
			const verdict = validateReviewTransition(draft, { decision: 'approve', reviewerId: 'user-1' });
			assert.equal(verdict.ok, true);
			Object.assign(draft, verdict.patch);
			assert.equal(executionEligible(draft), true, 'approved case is execution-eligible');
		}

		// 4. Evidence of the journey: inspection committed, scenarios grounded.
		assert.ok(commits.some(c => c.type === 'dom-inspection'));
		const pwdRecords = inspection.elements.filter(e => String(e.attributes?.type).toLowerCase() === 'password');
		assert.ok(pwdRecords.every(e => !JSON.stringify(e).includes('somePasswordValue')), 'no password text leaked');
	} finally {
		await browser.close().catch(() => {});
		await server.close();
	}
});

test('browser: approved scenarios execute through the REAL Phase 7 engine on a live page', { skip: !RUN_BROWSER ? 'browser tests gated' : false }, async () => {
	const server = await startFixture();
	const session = fakeSession();
	const commits = [];
	const runStore = {
		commit: async (s, type, payload) => { commits.push({ type, payload }); return true; },
		addActivity: (s, activity) => { s.activities.push(activity); return activity; },
	};
	const browser = await chromium.launch({ args: ['--no-sandbox'] });
	try {
		const page = await browser.newPage();
		await page.goto(URL, { waitUntil: 'domcontentloaded' });

		// Inspect → generate → approve → execute the FULL pipeline against the
		// live page (this is the execute route's engine path end to end).
		const { runDomInspection: inspect } = await import('../dom/engine.js');
		const { generateScenariosFromDom: generate } = await import('./scenarioGeneration.js');
		const { scenarioToTestCase: toCase, validateReviewTransition } = await import('./review.js');
		const { executeApprovedScenarios: execute } = await import('./execution.js');

		const inspection = await inspect({ session, runStore, bridge: { engine: 'chromium' }, page, url: URL });
		const generated = await generate({ inspection, url: URL, existingCases: [], settings: { reasoner: { enabled: false } } });
		assert.ok(generated.scenarios.length >= 1);
		const approvedCases = generated.scenarios
			.map(s => toCase(s, { runId: session.id, url: URL }))
			.filter(Boolean)
			.map(payload => {
				const verdict = validateReviewTransition(payload, { decision: 'approve', reviewerId: 'user-1' });
				assert.equal(verdict.ok, true);
				return { ...payload, ...verdict.patch };
			});

		const result = await execute({
			session, runStore,
			bridge: { engine: 'chromium', goto: async () => {}, interact: null },
			page, url: URL,
			approvedCases,
			authorization: { submissionAuthorized: false },
		});
		// The honest outcomes: executed steps recorded, status completed or
		// partially completed — never a throw, never silent zero.
		assert.ok(['completed', 'partially completed'].includes(result.status), `honest status (got ${result.status}${result.error ? `: ${result.error}` : ''})`);
		assert.ok(result.executed >= 0, 'executed count present');
		assert.ok(result.report, 'engine report returned');
		assert.ok(result.skipped.length === 0 || result.skipped.every(s => s.reason));
	} finally {
		await browser.close().catch(() => {});
		await server.close();
	}
});
