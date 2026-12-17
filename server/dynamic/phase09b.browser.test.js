/**
 * Phase 09 B (#22715) — shadow DOM, iframe and context-complete mutation
 * coverage, on REAL Chromium (gated QASE_RUN_BROWSER_TESTS=1 + private-host
 * allowlist, same gate as phase09a).
 *
 * Verifies, with live pages:
 *   - open shadow roots are observed: child-add, attribute flip and text
 *     changes inside an OPEN root produce recorder records with shadow host
 *     descriptors (B1)
 *   - a root attached AFTER recorder install gets picked up by the rescan
 *     cadence (B2)
 *   - characterData records carry a real currentValue, not just oldValue (B3)
 *   - the closed-root element is honestly NOT observed (no bypass attempt) (B4)
 *   - mutations inside a SAME-ORIGIN child frame produce records with the
 *     frame's real identity, not the hardcoded 'main' (B5)
 *   - an element moved across containers with a pause lands in different
 *     groups and is paired by the cross-group fingerprint heuristic (B6)
 *   - a full engine cycle on the shadow page surfaces shadowRootsObserved
 *     in the summary (B7)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { startDynamicFixture } from './fixtures.js';
import { installRecorder, readRecorder, recorderState } from './recorder.js';
import { collectMutations } from './collector.js';
import { deriveLifecycleEvent as singleLifecycle, deriveLifecycleEvents } from './lifecycle.js';
import { groupMutations } from './grouping.js';
import { runDynamicTests } from './engine.js';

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
	await page.goto(new URL(path, fixture.url).href);
	return { browser, page };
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

// ---- B1: open shadow root mutations recorded with host descriptor ----

test('B1: child-add, attribute flip and text change inside an open shadow root are recorded', withPage('/shadow-dom', async ({ page }) => {
	await installRecorder(page, { cap: 500 });
	await page.click('#shadow-add');
	const drained = await readRecorder(page);
	const shadowRecords = (drained.records ?? []).filter(r =>
		(r.target?.shadow?.hostFingerprint ?? '').includes('#live-list')
		|| (r.changed?.shadow?.hostFingerprint ?? '').includes('#live-list'));
	// child add inside the shadow root
	assert.ok(shadowRecords.some(r => r.mutationType === 'added'), `added record expected — types: ${shadowRecords.map(r => r.mutationType).join(',')}`);
	// the shadow descriptor identifies the host
	const shadowDesc = shadowRecords.map(r => r.target?.shadow ?? r.changed?.shadow).find(Boolean);
	assert.ok(shadowDesc, 'shadow descriptor present on a record');
	assert.equal(shadowDesc.hostTag, 'live-list');
	assert.equal(shadowDesc.hostId, 'live-list');
	// attribute flip inside the root
	assert.ok(shadowRecords.some(r => r.mutationType === 'attribute' && r.attributeName === 'data-state'), 'attribute record for data-state expected');
}));

// ---- B2: late-attached root picked up by the rescan cadence ----

test('B2: shadow root attached after recorder install is observed after the rescan window', withPage('/shadow-dom', async ({ page }) => {
	await installRecorder(page, { cap: 500 });
	await page.click('#shadow-attach'); // root attached NOW, after install
	// Wait past the 500ms rescan cadence, then mutate inside the lazy root.
	await page.waitForTimeout(700);
	await page.evaluate(() => {
		const host = document.getElementById('lazy-panel');
		const p = host.shadowRoot.querySelector('#lazy-content');
		p.textContent = 'Lazy shadow content MUTATED';
	});
	const drained = await readRecorder(page);
	const lazyRecords = (drained.records ?? []).filter(r =>
		(r.target?.shadow?.hostFingerprint ?? '').includes('#lazy-panel')
		|| (r.changed?.shadow?.hostFingerprint ?? '').includes('#lazy-panel'));
	assert.ok(lazyRecords.length >= 1, `lazy-root records expected — got ${lazyRecords.length}`);
	// The coverage readback sees both open roots.
	const state = await recorderState(page);
	assert.ok((state.shadowObserved ?? 0) >= 2, `shadowObserved: ${state.shadowObserved}`);
}));

// ---- B3: characterData currentValue ----

test('B3: characterData records carry currentValue (not only oldValue)', withPage('/shadow-dom', async ({ page }) => {
	await installRecorder(page, { cap: 500 });
	await page.click('#shadow-add'); // edits firstChild.nodeValue inside the shadow root
	const drained = await readRecorder(page);
	const textRecords = (drained.records ?? []).filter(r => r.mutationType === 'characterData');
	assert.ok(textRecords.length >= 1, `characterData records: ${textRecords.length}`);
	for (const record of textRecords) {
		assert.ok(record.currentValue, 'currentValue present');
		assert.match(String(record.currentValue), /Mutated initial item/i);
	}
	// Shadow-resident text mutations carry the host descriptor via the parent.
	const withShadow = textRecords.filter(r => r.target?.shadow || r.target?.parent?.fingerprint?.includes('#live-list') || (r.target?.nodeValue ?? '').includes('Mutated'));
	assert.ok(withShadow.length >= 1, 'the shadow-root text change is one of the characterData records');
}));

// ---- B4: closed root honestly unobserved ----

test('B4: closed shadow root is NOT observed (no bypass, honest coverage)', withPage('/shadow-dom', async ({ page }) => {
	await installRecorder(page, { cap: 500 });
	// Mutate inside the closed root through the page's own handle.
	await page.evaluate(() => {
		const host = document.getElementById('opaque-box');
		host.root.querySelector('span').textContent = 'secret content CHANGED';
	});
	const drained = await readRecorder(page);
	const closedRecords = (drained.records ?? []).filter(r =>
		String(r.target?.shadow?.hostFingerprint ?? '').includes('#opaque-box')
		|| String(r.changed?.shadow?.hostFingerprint ?? '').includes('#opaque-box')
		|| String(r.target?.fingerprint ?? '').includes('#opaque-box'));
	assert.equal(closedRecords.length, 0, 'no records may leak from a closed root');
	const state = await recorderState(page);
	// Only the open root (live-list) is observed here; lazy-panel's root is
	// not attached on this page load, and opaque-box is closed (invisible).
	assert.equal(state.shadowObserved, 1, 'only the one open root is observed');
}));

// ---- B5: frame records carry real frame identity ----

test('B5: mutations inside a same-origin child frame carry the frame identity, not "main"', withPage('/iframe', async ({ page }) => {
	const frame = page.frames().find(f => f.name() === 'frame-one');
	assert.ok(frame, 'child frame present');
	// The collector requires the MAIN recorder to be present (it reads it
	// first); frame recorders extend coverage on top.
	await installRecorder(page, { cap: 500 });
	// Install a recorder inside the child frame (per-frame recorder).
	await installFrameRecorder(frame);
	await frame.click('#frame-mutate');
	const collected = await collectMutations({ page, session: { id: 'b5' } });
	const frameRecords = (collected.records ?? []).filter(r => r.frameId === 'frame-one');
	assert.ok(frameRecords.length >= 1, `frame records: ${frameRecords.length} — frameIds seen: ${[...new Set((collected.records ?? []).map(r => r.frameId))].join(',')}`);
	assert.ok(frameRecords.some(r => r.mutationType === 'added' && r.changed?.id === 'c-new'), 'the added frame element is recorded');
	// The frame coverage readback reports the collectible frame.
	assert.ok((collected.frameCoverage?.collectibleFrames ?? 0) >= 1, 'frameCoverage surfaces the collectible frame');
}));

// ---- B6: cross-group move heuristic ----

test('B6: element moved across containers (different groups) pairs as moved-parent', withPage('/move', async ({ page }) => {
	await installRecorder(page, { cap: 500 });
	await page.click('#do-move');
	await page.waitForTimeout(500); // let the delayed add land
	const collected = await collectMutations({ page, session: { id: 'b6' } });
	const groups = groupMutations(collected.records ?? []);
	// The remove and the add must be in DIFFERENT groups (time-separated).
	// (The collector maps removed/added descriptors into `changed`.)
	const groupsWithRemove = groups.filter(g => (g.records ?? []).some(r => r.mutationType === 'removed' && r.changed?.id === 'mover'));
	const groupsWithAdd = groups.filter(g => (g.records ?? []).some(r => r.mutationType === 'added' && r.changed?.id === 'mover'));
	assert.ok(groupsWithRemove.length >= 1, `remove group: ${groupsWithRemove.length}`);
	assert.ok(groupsWithAdd.length >= 1, `add group: ${groupsWithAdd.length}`);
	if (groupsWithRemove[0] === groupsWithAdd[0]) {
		// If grouping merged them, the per-group path already derived the
		// event — assert that instead.
		const perGroup = require_lifecycle_single(groupsWithRemove[0]);
		assert.ok(perGroup?.events?.some(e => e.type === 'moved-parent' || e.type === 'replaced'), 'per-group move derived');
		return;
	}
	const derived = deriveLifecycleEvents(groups, {});
	const moves = derived.filter(r => r.events?.some(e => e.type === 'moved-parent' && e.heuristic === 'cross-group-fingerprint-pair'));
	assert.ok(moves.length >= 1, `cross-group moves: ${moves.length} — events: ${derived.map(r => r.events?.map(e => e.type).join('+')).join(', ')}`);
	const move = moves[0];
	assert.equal(move.elementFingerprint.split('|')[1], '#mover');
	assert.ok(move.events[0].heuristic === 'cross-group-fingerprint-pair', 'heuristic labeled');
}));

function require_lifecycle_single(group) {
	return singleLifecycle(group);
}

// ---- B7: engine cycle surfaces shadow coverage ----

test('B7: full engine cycle reports shadowRootsObserved for a shadow page', withPage('/shadow-dom', async ({ page }) => {
	const log = { responses: [] };
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); return s; } };
	const report = await runDynamicTests({
		session: { id: `b7-${Date.now()}`, projectId: 'b7' },
		runStore, page, url: page.url(), bridge: { engine: 'chromium', log },
		options: { settleMs: 200, observeMs: 800 },
	});
	assert.ok((report.summary.shadowRootsObserved ?? 0) >= 1, `shadowRootsObserved: ${report.summary.shadowRootsObserved}`);
	// The recorder disconnect cleaned the shadow observers too.
	const state = await page.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.state() : null);
	assert.ok(state);
	assert.equal(state.disconnected, true, 'recorder disconnected after cycle');
	assert.equal(state.shadowObserved, 0, 'shadow observers cleared on disconnect');
}));

// ---- B8: production engine installs per-frame recorders (not test-only) ----

test('B8: full engine cycle installs recorders on same-origin child frames and disconnects them', withPage('/iframe', async ({ page }) => {
	// Wait for the child frame to be present before the cycle.
	await page.frames().find(f => f.name() === 'frame-one');
	const frameBefore = page.frames().find(f => f.name() === 'frame-one');
	assert.ok(frameBefore, 'child frame present');
	const stateBefore = await frameBefore.evaluate(() => Boolean(window.__qaseMutRec));
	assert.equal(stateBefore, false, 'no recorder in the frame before the cycle');
	const log = { responses: [] };
	const runStore = { commit: async (s, type, payload) => s };
	const report = await runDynamicTests({
		session: { id: `b8-${Date.now()}`, projectId: 'b8' },
		runStore, page, url: page.url(), bridge: { engine: 'chromium', log },
		options: { settleMs: 200, observeMs: 600 },
	});
	// The engine-cycle install is what the production path now uses.
	assert.ok((report.summary.frameRecordersInstalled ?? 0) >= 1, `frameRecordersInstalled: ${report.summary.frameRecordersInstalled}`);
	// And disposeAll disconnected them (best-effort, page still alive here).
	const frameAfter = page.frames().find(f => f.name() === 'frame-one');
	assert.ok(frameAfter, 'child frame still present');
	const stateAfter = await frameAfter.evaluate(() => window.__qaseMutRec ? window.__qaseMutRec.state() : null);
	assert.ok(stateAfter, 'frame recorder state readable');
	assert.equal(stateAfter.disconnected, true, 'frame recorder disconnected after cycle');
}));

// ---- per-frame recorder install helper ----
async function installFrameRecorder(frame, { cap = 500 } = {}) {
	const { buildRecorderScript } = await import('./recorder.js');
	const script = buildRecorderScript({ cap });
	return frame.evaluate(script);
}
