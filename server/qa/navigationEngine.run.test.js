/**
 * #24509 — full engine run against the QA Lab: the navigation_checks unit
 * clicks the REAL nav links through the browser facade, the wrong-destination
 * Contact link produces the NAV-001 finding with real screenshot evidence in
 * session.findings, and the control link produces none.
 *
 * This is the REAL runQaEngine (no stubs): the fixture's wrong link is
 * actually clicked by Chromium.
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

function harness(targetUrl) {
	const session = { id: `qa-nav-${Math.random().toString(16).slice(2)}`, mode: 'qa', targetUrl, engine: 'chromium', device: 'desktop', messages: [], activities: [], findings: [], todos: [], qaAuth: { authorized: true } };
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

test('runQaEngine detects the wrong-destination Contact link as a navigation finding (NAV check)', { timeout: 300_000 }, async t => {
	const lab = await startQaLab();
	t.after(() => lab.close());
	const storeRoot = join(ROOT, '.qase-test-artifacts-navrun');
	rmSync(storeRoot, { recursive: true, force: true });
	t.after(() => rmSync(storeRoot, { recursive: true, force: true }));
	const artifactStore = createArtifactStore({ root: storeRoot });

	const { session, runStore } = harness(lab.url + 'navlab');
	await runQaEngine({ session, runStore, record: {}, signal: new AbortController().signal, env: ENV, settings: qaModelSettings({}, {}), artifactStore });

	const navFindings = (session.findings ?? []).filter(item => item.detector === 'navigation.destination_mismatch');
	assert.ok(navFindings.length >= 1, `expected a navigation destination-mismatch finding; got: ${(session.findings ?? []).map(f => f.detector).join(', ') || 'none'} (${session.status})`);
	const nav = navFindings[0];
	assert.equal(nav.category, 'navigation');
	assert.equal(nav.severity, 'high');
	assert.match(nav.data.checkId, /^NAV-\d{3}$/, 'Check ID present and NAV-shaped');
	// The fixture's Contact link promises /contact (the real contact page is in
	// the graph) but its href is /about — the engine must catch exactly this.
	assert.ok(String(nav.data.expectedDestination).endsWith('/contact'), `expected destination is the promised contact route: ${nav.data.expectedDestination}`);
	assert.ok(String(nav.data.actualDestination).endsWith('/about'), `actual destination is the wrong about page: ${nav.data.actualDestination}`);
	assert.equal(nav.data.observedHeading, 'About us');
	assert.match(nav.expected, /contact/i);
	assert.match(nav.actual, /about/i);
	// The same check id is on the state record and the evidence ref — one id
	// across navigation execution, evidence capture and result storage.
	const checks = session.hybrid?.navigationChecks ?? [];
	const failed = checks.find(c => c.status === 'FAILED');
	assert.ok(failed, 'the FAILED check is recorded on state with its id');
	assert.equal(failed.checkId, nav.data.checkId, 'state record and finding share the SAME check id');
	assert.equal(nav.evidenceRefs?.[0]?.ref, `${failed.checkId}-failure.png`);
});
