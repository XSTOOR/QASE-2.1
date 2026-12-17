/**
 * Phase 09 A (#22714) — production-shape engine cycle tests.
 *
 * These tests drive runDynamicTests the way the qa/sqa/founder engines do
 * (full cycle, live page, repository + artifactStore provided) and assert the
 * outputs that were previously dead in production:
 *   - SPA navigation actually detected by the ENGINE cycle (D3)
 *   - never-started animation detection actually fires (D4)
 *   - history persists when a repository is provided; screenshots attach
 *     when an artifactStore is provided (D2/D10)
 *   - cycle cleanup disconnects the recorder and stops the render sampler (D1)
 *   - component archetypes detected and validated in the cycle (D7)
 *   - stuck-loading classification from a real orchestrated cycle (D9)
 *   - id-less containers are still monitored for rendering defects (D8)
 * Gated on QASE_RUN_BROWSER_TESTS=1 + private-host allowlist, real Chromium.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startDynamicFixture } from './fixtures.js';
import { runDynamicTests } from './engine.js';
import { installRecorder } from './recorder.js';

const BROWSER = () => process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS === '127.0.0.1';

let fixture = null;

test.before(async () => {
	if (!BROWSER()) return;
	fixture = await startDynamicFixture();
});

test.after(async () => {
	await fixture?.close?.();
});

async function open(path = '/') {
	const { chromium } = await import('playwright');
	const browser = await chromium.launch();
	const context = await browser.newContext();
	const page = await context.newPage();
	const log = { responses: [], requestStartedAt: new Map() };
	page.on('request', r => log.requestStartedAt.set(r, Date.now()));
	page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), method: r.request().method(), resourceType: r.request().resourceType(), ts: Date.now(), requestStartedAt: log.requestStartedAt.get(r) ?? undefined }));
	await page.goto(new URL(path, fixture.url).href);
	return { browser, context, page, log };
}

const withPage = (path, fn) => async () => {
	if (!BROWSER()) return;
	const opened = await open(path);
	try {
		await fn(opened);
	} finally {
		await opened.browser.close();
	}
};

/** Repository fake: captures persistDynamicEvents calls. */
function fakeRepository() {
	const calls = [];
	return {
		calls,
		persistDynamicEvents: async ({ runId, payload }) => {
			calls.push({ runId, events: payload?.events ?? [], status: payload?.status });
			return { inserted: payload?.events?.length ?? 0 };
		},
	};
}

/** ArtifactStore fake: captures save calls and returns ids. */
function fakeArtifactStore() {
	const saves = [];
	return {
		saves,
		save: async ({ label }) => {
			const id = `ART-${String(saves.length + 1).padStart(5, '0')}`;
			saves.push({ id, label });
			return id;
		},
	};
}

/** Production-shaped cycle: repository + artifactStore + a live page. */
async function productionCycle(page, log, { options = {}, repository = null, artifactStore = null } = {}) {
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } };
	const report = await runDynamicTests({
		session: { id: `p09-${Date.now()}`, projectId: 'p09' },
		runStore, page, url: page.url(), bridge: { engine: 'chromium', log },
		repository, artifactStore,
		options: { settleMs: 200, observeMs: 900, ...options },
	});
	return { report, commits };
}

// ---- D3: SPA navigation detected by the ENGINE cycle (not manual install) ----

test('P09-1 (D3): engine cycle detects SPA pushState navigation', withPage('/spa', async ({ page, log }) => {
	const { report } = await productionCycle(page, log);
	assert.equal(report.summary.spNavigations, 0, 'baseline: no navigation yet');
	// The engine cycle installs the watch itself; a second cycle after a
	// navigation must see it. (The first cycle proves install; the click
	// happens after, within the watch's lifetime on the same document.)
	// Run one cycle that spans a navigation: start the cycle promise, click
	// mid-window.
	const cycle = productionCycle(page, log, { options: { observeMs: 1400 } });
	await page.waitForTimeout(300);
	await page.click('#spa-link');
	const { report: r2 } = await cycle;
	assert.ok(r2.summary.spNavigations >= 1, `spNavigations: ${r2.summary.spNavigations}`);
	const spaClassification = (r2.classifications ?? []).find(c => c.details?.reason?.includes('SPA signal'));
	assert.ok(spaClassification, 'SPA navigation classification present');
	assert.equal(spaClassification.dynamicClass, 'Informational');
}));

// ---- D4: never-started animation detection fires in a real cycle ----

test('P09-2 (D4): declared-but-never-started transition flagged by engine cycle', withPage('/never-starts', async ({ page, log }) => {
	const { report } = await productionCycle(page, log, { options: { animationTimeoutMs: 600, observeMs: 1000 } });
	const neverStarted = (report.classifications ?? []).filter(c =>
		c.details?.animationState === 'never-started' || c.details?.defectKind === 'incomplete-animation-state');
	assert.ok(neverStarted.length >= 1, `never-started classifications: ${neverStarted.length} — classes ${(report.classifications ?? []).map(c => `${c.dynamicClass}/${c.details?.animationState}`).join(', ')}`);
}));

// ---- D2/D10: history + screenshots with repository + artifactStore ----

test('P09-3 (D2/D10): repository persistence + artifact evidence in one cycle', withPage('/flicker', async ({ page, log }) => {
	const repository = fakeRepository();
	const artifactStore = fakeArtifactStore();
	const { report } = await productionCycle(page, log, { repository, artifactStore, options: { observeMs: 1200, renderSampleIntervalMs: 100 } });
	// A flicker defect yields a finding with evidence.
	assert.ok((report.findings ?? []).length >= 1, `findings: ${(report.findings ?? []).length}`);
	assert.equal(report.history.status, 'completed');
	assert.equal(repository.calls.length, 1, 'persistDynamicEvents called once');
	assert.ok(repository.calls[0].events.length >= 1, 'events persisted');
	assert.equal(repository.calls[0].runId, report.runId);
	// Evidence: the artifact store received at least one save for the defect.
	assert.ok(artifactStore.saves.length >= 1, `artifact saves: ${artifactStore.saves.length}`);
	assert.ok(artifactStore.saves.some(s => String(s.label).startsWith('dynamic-')), `labels: ${artifactStore.saves.map(s => s.label).join(', ')}`);
	// The finding carries an evidence reference.
	assert.ok((report.findings ?? []).some(f => f.evidence?.some?.(e => e) || f.evidenceRef || (report.evidence ?? []).length >= 1), 'evidence reference present');
}));

test('P09-4 (honest): no repository → local commit only, never fabricated', withPage('/', async ({ page, log }) => {
	const { report, commits } = await productionCycle(page, log, { options: { observeMs: 700 } });
	if ((report.classifications ?? []).length) {
		assert.ok(commits.some(c => c.type === 'dynamic-event'));
		assert.equal(report.history.pgStatus, 'skipped');
	}
}));

// ---- D1: cleanup ----

test('P09-5 (D1): cycle cleanup disconnects recorder + stops sampler', withPage('/', async ({ page, log }) => {
	// Force a render scope to be sampled: create mutations first.
	await page.evaluate(() => { const el = document.createElement('div'); el.id = 'scope-target'; el.textContent = 'target for sampling'; document.body.appendChild(el); });
	await productionCycle(page, log, { options: { observeMs: 900 } });
	const state = await page.evaluate(() => ({
		recorder: window.__qaseMutRec ? window.__qaseMutRec.state() : null,
		sampler: window.__qaseRenderSampler ? window.__qaseRenderSampler.state() : null,
	}));
	assert.ok(state.recorder, 'recorder installed during cycle (readable after)');
	assert.equal(state.recorder.disconnected, true, 'recorder must be disconnected after the cycle');
	if (state.sampler) {
		assert.equal(state.sampler.timers, 0, `sampler timers must be 0 after the cycle, got ${state.sampler.timers}`);
	}
}));

// ---- D7: components detected in the orchestrated cycle ----

test('P09-6 (D7): engine cycle detects and validates component archetypes', withPage('/nav-drawer', async ({ page, log }) => {
	// Click the hamburger mid-cycle so the component interaction is observed.
	const cycle = productionCycle(page, log, { options: { observeMs: 1400 } });
	await page.waitForTimeout(300);
	await page.click('#hamburger');
	const { report } = await cycle;
	assert.ok((report.summary.componentsDetected ?? 0) >= 1, `componentsDetected: ${report.summary.componentsDetected} — classes ${(report.classifications ?? []).map(c => c.source).join(',')}`);
}));

// ---- D9: stuck-loading classification from the orchestrated cycle ----

test('P09-7 (D9): stuck-loading classified by engine cycle with network context', withPage('/stuck-loading', async ({ page, log }) => {
	const cycle = productionCycle(page, log, { options: { observeMs: 600, stuckObserveMs: 9000 } });
	await page.waitForTimeout(200);
	await page.click('#load-stuck');
	const { report } = await cycle;
	const stuckFindings = (report.classifications ?? []).filter(c => String(c.details?.defectKind ?? '').startsWith('stuck'));
	assert.ok(stuckFindings.length >= 1, `stuck classifications: ${stuckFindings.length} — ${(report.classifications ?? []).map(c => `${c.source}:${c.details?.defectKind}`).join(', ')}`);
	const stuck = stuckFindings[0];
	assert.ok(stuck.classification !== 'legitimate-wait', 'must not be a legitimate-wait');
	assert.ok(/stuck|no-request|after-failure/.test(String(stuck.details?.defectKind ?? '')), `defectKind: ${stuck.details?.defectKind}`);
}));

// ---- D8: id-less containers still monitored ----

test('P09-8 (D8): id-less container sampled via class/text selector', withPage('/flicker-classless', async ({ page, log }) => {
	const { report } = await productionCycle(page, log, { options: { observeMs: 1200, renderSampleIntervalMs: 100 } });
	const flicker = (report.classifications ?? []).filter(c => c.details?.defectKind === 'flicker');
	assert.ok(flicker.length >= 1, `flicker classifications: ${flicker.length} — ${(report.classifications ?? []).map(c => c.details?.defectKind).join(',')}`);
}));
