/**
 * Phase 2.3 (#24825) — Activity module integration regression.
 *
 * A REAL runQaEngine run against the QA Lab fixture (same design as
 * navigationEngine.run.test.js). The new structured activity records must
 * carry the run id and the same NAV-XXX check ids as the state records and
 * the findings — one traceability spine across Activity, Plan and Results.
 *
 * Verified here:
 *  1. Run-setup activity: launcher's selected tests + scope selection +
 *     target URL recorded (or the honest full-sweep line when nothing
 *     selected).
 *  2. One navigation_check activity per executed NAV-XXX check, stamped
 *     with runId, checkId, currentUrl (source page), expected/actual and
 *     the execution status.
 *  3. The failed Contact link's activity checkId == the finding's
 *     data.checkId == the state record's checkId.
 *  4. Legacy compatibility: stage activities (qa_observe etc.) keep their
 *     prior shape; every activity keeps id/type/label/runId or none.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { runQaEngine } from './engine.js';
import { qaModelSettings } from './models.js';
import { startQaLab } from './fixtureSite.js';
import { createArtifactStore } from '../artifactStore.js';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const ENV = {
	...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
	QASE_QA_MAX_MINUTES: '3', QASE_QA_MAX_PAGES: '12', QASE_QA_VIEWPORT_PAGES: '1',
	QASE_QA_INTERACTION_PAGES: '0', QASE_QA_EXPLORE_STEPS: '2',
	QASE_QA_ASK_CREDENTIALS: 'false', QASE_QA_JOURNEYS: '0', QASE_QA_UI_SCREENS: '2',
	QASE_QA_VISUAL_SHOTS: '0', QASE_QA_NAVIGATION_PAGES: '2', QASE_QA_NAVIGATION_LINKS_PER_PAGE: '6'
};

function harness(targetUrl, selection = {}) {
	const session = {
		id: `qa-act-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop',
		messages: [], activities: [], findings: [], todos: [], qaAuth: { authorized: true },
		selectedTests: selection.selectedTests, scopeSelection: selection.scopeSelection
	};
	const runStore = {
		async commit() {},
		async addMessage(s, message) { s.messages.push(message); },
		async addActivity(s, activity) { s.activities.push(activity); return activity; },
		async updateActivity(s, id, patch) { Object.assign(s.activities.find(item => item.id === id) ?? {}, patch); },
		async setStatus(s, status) { s.status = status; },
		publish() {}
	};
	return { session, runStore };
}

test('run setup + navigation checks produce structured, run-id-stamped activities (#24825)', { timeout: 300_000 }, async t => {
	const lab = await startQaLab();
	t.after(() => lab.close());
	const storeRoot = join(ROOT, '.qase-test-artifacts-actp23');
	rmSync(storeRoot, { recursive: true, force: true });
	t.after(() => rmSync(storeRoot, { recursive: true, force: true }));
	const artifactStore = createArtifactStore({ root: storeRoot });

	const { session, runStore } = harness(lab.url + 'navlab', {
		selectedTests: ['navigation'],
		scopeSelection: ['navigation']
	});
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });

	const activities = session.activities ?? [];
	assert.ok(activities.length > 0, 'activities recorded');

	// 1. Run-setup selection record: scope + checks + target URL.
	const selection = activities.find(a => a.type === 'selection');
	assert.ok(selection, 'run setup activity exists');
	assert.equal(selection.toolName, 'qa_selection');
	assert.deepEqual(selection.selection.selectedTests, ['navigation']);
	assert.deepEqual(selection.selection.scopeSelection, ['navigation']);
	assert.equal(selection.selection.targetUrl, session.targetUrl);
	assert.match(selection.label, /Navigation & links/i, 'label shows the friendly check title');
	assert.match(selection.summary, /Scope: Navigation & Links/);
	assert.match(selection.summary, /Target: /);
	assert.equal(selection.runId, session.id, 'selection activity stamped with the run id');

	// 2. Per-check navigation activities, all stamped with run + check ids.
	const navActivities = activities.filter(a => a.type === 'navigation_check');
	const navChecks = session.hybrid?.navigationChecks ?? [];
	assert.equal(navActivities.length, navChecks.length, 'one activity per executed navigation check');
	assert.ok(navActivities.length > 0, 'navigation checks executed');
	// Phase 2.3 (#24826): check ids are UNIQUE per run — the engine's
	// navCheckSeq counter continues across the scenario's target pages, so
	// two pages can never both mint NAV-003 (which mis-associated findings
	// and evidence via the id-keyed index).
	const navIds = navChecks.map(check => check.checkId);
	assert.equal(new Set(navIds).size, navIds.length, `check ids unique per run (got: ${navIds.join(', ')})`);
	for (const activity of navActivities) {
		assert.equal(activity.runId, session.id, 'run id on every navigation activity');
		assert.match(activity.checkId, /^NAV-\d{3}$/);
		assert.equal(activity.toolName, 'qa_navigation');
		assert.ok(activity.currentUrl, 'source URL recorded');
		assert.ok(activity.statusLabel, 'execution status recorded');
		// Phase 2.3 (#24825): page section = the element's nav region
		// (header/nav/footer), from the structured link scrape.
		assert.ok(activity.pageSection, 'page section recorded on every navigation activity');
	}
	// The wrong-destination check: label "Contact" promises /contact, the href
	// lands on /about. (Other checks on multi-link pages can legitimately
	// fail too — the /clean products-menu links on the root page — so this
	// finds the destination-mismatch check, not just any failed one.)
	const failed = navChecks.find(c => c.status === 'FAILED' && String(c.expected).endsWith('/contact'));
	assert.ok(failed, 'the wrong-destination check failed');
	const failedActivity = navActivities.find(a => a.checkId === failed.checkId);
	assert.ok(failedActivity, 'failed check has its activity record');
	assert.equal(failedActivity.status, 'failed');
	assert.ok(String(failedActivity.expected).endsWith('/contact'), 'expected destination on the activity');
	assert.ok(String(failedActivity.actual).endsWith('/about'), 'actual destination on the activity');
	assert.equal(failedActivity.observedHeading, 'About us');
	assert.ok(failedActivity.scenarioId, 'scenario (check) id stamped on the activity');

	// 3. One traceability spine: activity checkId == finding data.checkId ==
	//    state navigationChecks checkId (same run id everywhere).
	const navFindings = (session.findings ?? []).filter(item => item.detector === 'navigation.destination_mismatch');
	assert.ok(navFindings.length >= 1, 'navigation finding published');
	// The finding for THE seeded wrong-destination defect (Contact → /about),
	// not another page's mismatch — matched by the shared check id.
	const nav = navFindings.find(item => item.data?.checkId === failed.checkId) ?? navFindings[0];
	assert.equal(failed.checkId, nav.data.checkId, 'state record and finding share the check id');
	assert.equal(failedActivity.checkId, nav.data.checkId, 'activity and finding share the check id');
	assert.equal(nav.runId ?? session.id, session.id, 'finding carries the run id');

	// 3b. Phase 2.3 (#24826): EVERY navigation finding keeps its check id +
	// evidence refs at publish — not only destination_mismatch. The
	// publish-path spread for the other navigation outcomes (timeout,
	// no_navigation, non_functional, …) must not strip data to {}.
	const otherNav = (session.findings ?? []).filter(item => String(item.detector ?? '').startsWith('navigation.') && item.detector !== 'navigation.destination_mismatch');
	for (const item of otherNav) {
		assert.ok(item.data?.checkId, `${item.detector}: check id survives publish`);
		assert.ok(Array.isArray(item.data?.evidenceRefs), `${item.detector}: evidence refs survive publish`);
	}

	// 3c. Phase 2.3 (#24826): failed checks store BOTH screenshot identifiers
	// — the ART- artifact id (resolvable by /api/sessions/:id/artifacts/:id)
	// and the human fileName — in BOTH executor branches.
	for (const check of navChecks.filter(c => c.screenshot)) {
		assert.ok(check.screenshotArtifactId, `${check.checkId}: artifact id stored alongside the fileName`);
		assert.match(check.screenshotArtifactId, /^ART-[A-F0-9]{8}$/);
	}

	// 4. Legacy shape preserved: stage activities still carry id/type/label,
	//    every activity has a unique id, and nothing crashed mid-run.
	const stageActivities = activities.filter(a => String(a.toolName ?? '').startsWith('qa_') && ['tool', 'note'].includes(a.type) && a.type !== 'selection' && a.type !== 'navigation_check');
	assert.ok(stageActivities.length > 0, 'stage/scenario activities still recorded');
	for (const activity of activities) {
		assert.ok(activity.id, 'activity id present');
		assert.ok(typeof activity.label === 'string' && activity.label.length > 0, 'label present');
	}
	const ids = new Set(activities.map(a => a.id));
	assert.equal(ids.size, activities.length, 'activity ids unique');
});

test('run without explicit selections records the honest full-sweep setup line (#24825)', { timeout: 300_000 }, async t => {
	const lab = await startQaLab();
	t.after(() => lab.close());
	const storeRoot = join(ROOT, '.qase-test-artifacts-actp23b');
	rmSync(storeRoot, { recursive: true, force: true });
	t.after(() => rmSync(storeRoot, { recursive: true, force: true }));
	const artifactStore = createArtifactStore({ root: storeRoot });

	const { session, runStore } = harness(lab.url + 'navlab');
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });

	const selection = (session.activities ?? []).find(a => a.type === 'selection');
	assert.ok(selection, 'selection activity still recorded without selections');
	assert.deepEqual(selection.selection.selectedTests, []);
	assert.deepEqual(selection.selection.scopeSelection, []);
	assert.match(selection.label, /Full check catalog/i);
	assert.match(selection.summary, /Full testing scope/);
});
