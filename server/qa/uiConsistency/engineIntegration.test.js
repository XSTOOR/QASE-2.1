/**
 * UIC-12 (#24554) — full-engine integration test (real browser).
 *
 * Runs the REAL runQaEngine against a local 3-page site (same design system,
 * one page with a seeded border-radius inconsistency) with the
 * cross-page-consistency scope selected and the env gate ON. Verifies the
 * engine-level wiring, not just the runner: the cycle is driven by the
 * engine's own browser + openPage factory, the report lands in
 * session.domIntelPhaseReports.uiConsistency, defect candidates flow through
 * addCandidates into session.findings, and the run outcome is unchanged by
 * the UIC cycle (fire-and-guarded).
 *
 * A seeded APPROVED rule makes the radius divergence a DEFECT — without a
 * rule the diff is informational by UIC-05 contract (never a defect without
 * an approved rule).
 *
 * Gate: QASE_RUN_BROWSER_TESTS=1 (pattern: ucb08/xb/engine suites).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runQaEngine } from '../engine.js';
import { qaModelSettings } from '../models.js';
import { storeSecrets, clearSecrets } from '../../secrets.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';

const STYLE = `
	<style>
		* { font-family: 'Segoe UI', sans-serif; box-sizing: border-box; margin: 0; }
		body { padding: 24px; color: #1a1a1a; }
		header { padding: 12px 20px; background: #0a2540; color: #fff; }
		nav a { color: #fff; text-decoration: none; margin-right: 12px; }
		.btn { display: inline-block; padding: 10px 24px; border-radius: 6px; font-size: 14px;
			background: #2563eb; color: #ffffff; border: none; height: 40px; }
		footer { margin-top: 32px; padding: 16px; background: #f3f4f6; font-size: 12px; }
	</style>`;

const PAGES = {
	'/': `${STYLE}
		<header><nav><a href="/">Home</a><a href="/about/">About</a><a href="/contact/">Contact</a></nav></header>
		<button class="btn">Get started</button>
		<footer>Footer</footer>`,
	'/about/': `${STYLE}
		<header><nav><a href="/">Home</a><a href="/about/">About</a><a href="/contact/">Contact</a></nav></header>
		<button class="btn">Learn more</button>
		<footer>Footer</footer>`,
	// Seeded inconsistency: the button radius diverges from the other pages.
	'/contact/': `${STYLE}
		<style>.btn { border-radius: 20px; }</style>
		<header><nav><a href="/">Home</a><a href="/about/">About</a><a href="/contact/">Contact</a></nav></header>
		<button class="btn">Contact us</button>
		<footer>Footer</footer>`
};

function startSite() {
	return new Promise(resolve => {
		const server = http.createServer((request, response) => {
			const page = PAGES[request.url.split('?')[0]];
			if (page) {
				response.writeHead(200, { 'content-type': 'text/html' });
				response.end(page);
			} else {
				response.writeHead(404);
				response.end('not found');
			}
		});
		server.listen(0, '127.0.0.1', () => {
			resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
		});
	});
}

function harness(targetUrl) {
	const session = {
		id: `qa-uic-${Math.random().toString(16).slice(2)}`,
		mode: 'qa',
		targetUrl,
		engine: 'chromium',
		device: 'desktop',
		messages: [],
		activities: [],
		findings: [],
		todos: [],
		scopeSelection: ['cross-page-consistency'],
		// Approved rule: a border-radius divergence IS a defect (severity high).
		uiConsistencyRules: { rules: [{ id: 'r-radius', property: 'border-radius', severity: 'high' }] }
	};
	const runStore = {
		commits: [],
		async commit(_s, type, payload) { this.commits.push({ type, payload }); },
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status, detail) { s.status = status; },
		publish() {}
	};
	return { session, runStore, artifactStore: { save: () => ({ artifactId: `ART-${Math.random().toString(16).slice(2, 8)}` }) } };
}

const ENV = {
	...process.env,
	NODE_ENV: 'test',
	QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '15',
	QASE_QA_MAX_PAGES: '4',
	QASE_QA_VIEWPORT_PAGES: '1',
	QASE_QA_INTERACTION_PAGES: '1',
	QASE_QA_EXPLORE_STEPS: '6',
	QASE_QA_ASK_CREDENTIALS: 'false',
	// UIC gate ON — the wiring under test.
	QASE_UI_CONSISTENCY_VALIDATION: 'true'
};

let harnessSession = null;

test('engine drives the Cross-Page UI Consistency cycle and surfaces the seeded defect', { skip: !RUN_BROWSER_TESTS }, async t => {
	const site = await startSite();
	t.after(() => new Promise(resolve => site.server.close(resolve)));

	const { session, runStore, artifactStore } = harness(site.url + '/');
	storeSecrets(session.id, { QA_USERNAME: 'qa@lab.test', QA_PASSWORD: 'lab-pass' });
	t.after(() => { clearSecrets(session.id); });
	const controller = new AbortController();
	// Hard-stop the engine once the UIC report lands (bounded test budget) —
	// the full engine run takes ~2 minutes (crawl, audit, scenarios, fan-out).
	const watchdog = setTimeout(() => controller.abort(), 300000);
	t.after(() => clearTimeout(watchdog));

	await runQaEngine({
		session,
		runStore,
		record: {},
		signal: controller.signal,
		env: ENV,
		settings: qaModelSettings({}, {}),
		artifactStore
	});

	// 1. The UIC cycle ran and stashed its report (append-only slot).
	const cycles = session.domIntelPhaseReports?.uiConsistency;
	assert.ok(Array.isArray(cycles) && cycles.length >= 1, 'uiConsistency report stashed on the session');
	const report = cycles[cycles.length - 1];
	assert.equal(report.status, 'completed', `cycle completed (got ${report.status})`);
	assert.ok(report.summary?.pagesConsidered >= 2, `at least 2 pages considered (got ${report.summary?.pagesConsidered})`);
	assert.ok(report.summary?.groups >= 1, 'component groups formed');

	// 2. The seeded border-radius defect surfaced as a real PUBLISHED finding
	//    through the addCandidates → triage → publish funnel (detector 'uic.*').
	const uicFindings = (session.findings ?? []).filter(f => f?.detector?.startsWith('uic.') || f?.data?.uic);
	assert.ok(uicFindings.length >= 1, `UIC findings present (got ${uicFindings.length})`);
	const radiusDefect = uicFindings.find(f => /border-radius/i.test(String(f.title)) || /border-radius/i.test(String(f.actual ?? f.data?.uic?.property ?? '')));
	assert.ok(radiusDefect, `border-radius defect among findings: ${uicFindings.map(f => f.title).join(' | ').slice(0, 300)}`);
	assert.ok(radiusDefect.severity === 'high', `severity comes from the approved rule (high) (got ${radiusDefect.severity})`);
	assert.match(String(radiusDefect.actual ?? ''), /20px|6px/, 'real computed values in the finding');

	// 3. Fire-and-guarded: the UIC cycle never changes the run outcome — the
	//    run must reach a normal terminal state regardless.
	assert.ok(typeof session.status === 'string', 'session has a terminal status');

	// 4. The report was committed to the run store for the dashboard.
	const commitTypes = runStore.commits.map(c => c.type);
	assert.ok(commitTypes.includes('ui-consistency-report'), `ui-consistency-report commit present (got ${commitTypes.join(',').slice(0, 200)})`);
});
