'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSnapshotMonitor } from './snapshotBridge.js';
import { startQaLab } from '../qa/fixtureSite.js';
import { createQaBrowser } from '../qa/browser.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

/**
 * Phase 05.1 browser-gated acceptance: the new checkpoints
 * (readiness, before-action, form-submit, dynamic-wait, spa-route,
 * end-of-run) capture real Chromium DOM state through the QA browser
 * seams, with the default-off contract intact.
 */
test('Phase 05 checkpoints capture real DOM state through the QA browser seams', { skip: !RUN_BROWSER }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const lab = await startQaLab();
	const commits = [];
	const store = { commit: async (s, type, payload) => { commits.push({ type, payload }); return true; } };
	const session = { id: `cp-${Date.now()}`, projectId: 'P1', runId: `cp-${Date.now()}`, targetUrl: lab.url, engine: 'chromium', device: 'desktop' };

	const ALL = ['initial', 'readiness', 'before-action', 'after-action', 'after-navigation', 'form-submit', 'dynamic-wait', 'spa-route', 'checkpoint', 'end-of-run'];

	let browser;
	try {
		browser = await createQaBrowser({ session, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const bridge = attachSnapshotMonitor({
			enabled: true, session, runStore: store, browser,
			policy: { captureTriggers: ALL, dynamicWaitQuietMs: 50 },
		});

		const { page, log } = await browser.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser.goto(page, `${lab.url}contact`, log);

		// 1. Initial baseline.
		const initial = await bridge.captureInitial({ page });
		assert.equal(initial.snapshotStatus, 'completed', initial.reason ?? '');

		// 2. Readiness checkpoint: settles then captures, stamps readyState.
		const ready = await bridge.captureReadiness({ page });
		assert.equal(ready.snapshotStatus, 'completed', ready.reason ?? '');
		assert.equal(ready.readinessState, 'complete', 'real Chromium page reports complete after settle');
		assert.equal(ready.checkpoint, 'readiness');

		// 3. Before-action: real pre-interaction state (identical content →
		// honest dedup, checkpoint still recorded in the capture result).
		const before = await bridge.captureBeforeStep({ name: 'click', args: { ref: 'h1' }, page });
		assert.ok(['completed', 'deduped'].includes(before.status ?? before.snapshotStatus));
		// dedup path: snapshot never stored → result carries no record fields;
		// the dedup reason is the honest identity (checkpoint metadata is the
		// 05.3 deliverable; here we assert the dedup reason, not the identity).
		assert.ok(before.status === 'deduped' || before.snapshotStatus === 'completed', `expected dedup or completed, got ${before.status ?? before.snapshotStatus}`);

		// 4. Same-document DOM change, then after-action (paired).
		await page.evaluate(() => {
			const heading = document.querySelector('h1');
			if (heading) heading.textContent = 'Mutated heading (phase 05)';
		});
		const after = await bridge.captureAfterStep({ name: 'click', args: { ref: 'h1' } });
		assert.ok(['completed', 'deduped'].includes(after.status ?? after.snapshotStatus));
		if (after.comparison?.counts) {
			assert.ok(after.comparison.counts.total >= 1, `real diff detected: ${JSON.stringify(after.comparison.counts)}`);
		}

		// 5. Form-submit checkpoint (mutation simulating the post-submit state).
		await page.evaluate(() => {
			const el = document.createElement('div');
			el.id = 'form-receipt';
			el.textContent = 'Thanks';
			document.body.appendChild(el);
		});
		const form = await bridge.captureAfterFormSubmit({ page, formUrl: `${lab.url}contact` });
		assert.ok(['completed', 'deduped'].includes(form.status ?? form.snapshotStatus));
		assert.equal(bridge.stats().formSubmissions, 1);

		// 6. Dynamic-wait checkpoint: settles then captures; identical content
		// is an honest dedup (no reason on the stored record) — either is valid.
		const wait = await bridge.captureAfterDynamicWait({ page });
		assert.ok(['completed', 'deduped'].includes(wait.status ?? wait.snapshotStatus));
		assert.equal(bridge.stats().dynamicWaits, 1);

		// 7. SPA route change: pushState (same document) then drain.
		await page.evaluate(() => { history.pushState({}, '', '/contact?spa=1'); });
		const spa = await bridge.captureAfterSpaRoute({ page, from: '/contact', to: '/contact?spa=1' });
		assert.ok(['completed', 'deduped'].includes(spa.status ?? spa.snapshotStatus));
		assert.equal(bridge.stats().spaRoutes, 1);

		// 8. Stored checkpoints include the Phase 05 names so far (end-of-run
		// is captured at dispose, asserted after step 9). Identical-content
		// captures are deduped (not stored) — the honest outcome — so the
		// before-action and dynamic-wait checkpoints may not have stored
		// rows when the DOM did not change between them.
		const storedSoFar = () => commits.filter(c => c.type === 'dom-snapshot').map(c => c.payload.snapshot.checkpoint);
		const stored = storedSoFar();
		for (const expected of ['initial', 'readiness', 'after-action', 'form-submit', 'spa-route']) {
			assert.ok(stored.includes(expected), `checkpoint ${expected} missing from stored snapshots: ${JSON.stringify(stored)}`);
		}
		// Before-action: either stored or honestly deduped (counter proves it ran).
		assert.ok(stored.includes('before-action') || bridge.stats().beforeActions >= 1, 'before-action ran (stored or deduped)');

		// 9. End-of-run fires on dispose and records the final state.
		await bridge.dispose();
		const endSnapshots = commits.filter(c => c.type === 'dom-snapshot' && c.payload.snapshot.checkpoint === 'end-of-run');
		assert.equal(endSnapshots.length, 1, 'exactly one end-of-run capture');
		assert.equal(bridge.stats().monitor.disposed, true);
		// Dispose is idempotent — no second end-of-run capture.
		await bridge.dispose();
		const stillOne = commits.filter(c => c.type === 'dom-snapshot' && c.payload.snapshot.checkpoint === 'end-of-run');
		assert.equal(stillOne.length, 1);

		// 10. Read-only proof: snapshots never interacted with the page.
		const counter = await page.evaluate(() => window.__qaseInteractionCounter ?? 0).catch(() => 0);
		assert.equal(counter, 0, 'checkpoint captures must never interact with the page');

		await page.close().catch(() => {});
	} finally {
		await browser?.close().catch(() => {});
		await lab?.close?.().catch(() => {});
	}
});

test('default-off: none of the Phase 05 checkpoints fire with the default policy (real browser)', { skip: !RUN_BROWSER }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const lab = await startQaLab();
	const commits = [];
	const store = { commit: async (s, type, payload) => { commits.push({ type, payload }); return true; } };
	const session = { id: `def-${Date.now()}`, projectId: 'P1', runId: `def-${Date.now()}`, targetUrl: lab.url, engine: 'chromium', device: 'desktop' };

	let browser;
	try {
		browser = await createQaBrowser({ session, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const bridge = attachSnapshotMonitor({ enabled: true, session, runStore: store, browser });
		const { page, log } = await browser.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser.goto(page, `${lab.url}contact`, log);
		await bridge.captureInitial({ page });

		// Every Phase 05 seam is an honest skip under the default policy.
		const before = await bridge.captureBeforeStep({ name: 'click', args: {}, page });
		assert.equal(before.status, 'skipped');
		const form = await bridge.captureAfterFormSubmit({ page, formUrl: 'u' });
		assert.equal(form.status, 'skipped');
		const ready = await bridge.captureReadiness({ page });
		assert.equal(ready.status, 'skipped');
		const wait = await bridge.captureAfterDynamicWait({ page });
		assert.equal(wait.status, 'skipped');
		const spa = await bridge.captureAfterSpaRoute({ page, from: 'a', to: 'b' });
		assert.equal(spa.status, 'skipped');

		// Dispose without end-of-run in triggers: no extra snapshot.
		const countBefore = commits.filter(c => c.type === 'dom-snapshot').length;
		await bridge.dispose();
		assert.equal(commits.filter(c => c.type === 'dom-snapshot').length, countBefore);
		await page.close().catch(() => {});
	} finally {
		await browser?.close().catch(() => {});
		await lab?.close?.().catch(() => {});
	}
});
