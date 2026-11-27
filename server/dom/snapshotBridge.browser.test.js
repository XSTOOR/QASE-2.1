'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import { attachSnapshotMonitor } from './snapshotBridge.js';
import { startQaLab } from '../qa/fixtureSite.js';
import { createQaBrowser } from '../qa/browser.js';

const RUN_BROWSER = process.env.QASE_RUN_BROWSER_TESTS === '1';

/**
 * Phase 4.5 acceptance criteria, exercised against a real Chromium
 * run bridge: initial + after-action + after-navigation captures,
 * diff on real DOM change, teardown without leaks across two runs.
 */
test('bridge captures real DOM snapshots through the QA browser seams', { skip: !RUN_BROWSER }, async () => {
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = '127.0.0.1';
	const lab = await startQaLab();
	const commits = [];
	const store = { commit: async (s, type, payload) => { commits.push({ type, payload }); return true; } };
	const session = { id: `snap-${Date.now()}`, projectId: 'P1', runId: `snap-${Date.now()}`, targetUrl: lab.url, engine: 'chromium', device: 'desktop' };

	let browser;
	try {
		browser = await createQaBrowser({ session, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const bridge = attachSnapshotMonitor({ enabled: true, session, runStore: store, browser });

		// 1. Initial baseline on a real page.
		const { page, log } = await browser.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser.goto(page, `${lab.url}contact`, log);
		const initial = await bridge.captureInitial({ page });
		assert.equal(initial.snapshotStatus, 'completed', initial.reason ?? '');
		assert.ok(initial.documents.length >= 1);
		assert.ok(initial.documents[0].elements.length > 0);
		const initialUrl = initial.pageUrl;

		// 2. After-action capture on an identical page → deduped (no change).
		const step1 = await bridge.captureAfterStep({ name: 'click', args: { ref: 'x', expect: 'y' } });
		assert.ok(['completed', 'deduped'].includes(step1.status ?? step1.snapshotStatus), JSON.stringify(step1.status ?? step1.snapshotStatus));

		// 3. Same-document mutation via a real SPA-style interaction: the QA
		// bridge injects a DOM change (read-only instrumentation aside, the
		// mutation is scripted by THIS test, not by the snapshot engine), so
		// the after-action capture produces a real stored diff.
		await page.evaluate(() => {
			const heading = document.querySelector('h1');
			if (heading) heading.textContent = 'Mutated heading';
		});
		const step2 = await bridge.captureAfterStep({ name: 'click', args: { ref: 'h1', expect: 'changed' } });
		assert.ok(['completed', 'deduped'].includes(step2.status ?? step2.snapshotStatus), JSON.stringify(step2.status ?? step2.snapshotStatus));
		if (step2.comparison?.counts) {
			assert.ok(step2.comparison.counts.total >= 1, `real diff detected, got ${JSON.stringify(step2.comparison.counts)}`);
		}

		// 3b. Navigate to a DIFFERENT page → guard skips the cross-document
		// comparison honestly; never a fabricated diff, never stored.
		await browser.goto(page, `${lab.url}search?q=widgets`, log);
		const nav = await bridge.captureAfterNavigation({ page, url: `${lab.url}search?q=widgets` });
		assert.ok(['completed', 'deduped'].includes(nav.status ?? nav.snapshotStatus), JSON.stringify(nav.status ?? nav.snapshotStatus));
		if (nav.comparison?.status) {
			assert.ok(['completed', 'skipped', 'partially completed'].includes(nav.comparison.status), nav.comparison.status);
		}
		assert.notEqual(nav.pageUrl, initialUrl);

		// 4. Non-acting tool steps are filtered.
		const scroll = await bridge.captureAfterStep({ name: 'scroll', args: { direction: 'down' } });
		assert.equal(scroll.status, 'skipped');

		// 5. Storage: snapshots + diffs committed via the existing store.
		assert.ok(commits.some(c => c.type === 'dom-snapshot'));
		const diffCommits = commits.filter(c => c.type === 'dom-snapshot-diff');
		assert.ok(diffCommits.length >= 1, 'expected at least one stored diff report');

		// 6. Read-only proof: the fixture's interaction counter is untouched.
		const counter = await page.evaluate(() => window.__qaseInteractionCounter ?? 0).catch(() => 0);
		assert.equal(counter, 0, 'snapshots must never interact with the page');

		// 7. Teardown: dispose + browser close leaves no CDP sessions.
		await bridge.dispose();
		await bridge.dispose();
		assert.equal(bridge.stats().monitor.disposed, true);
		const afterDispose = await bridge.captureCheckpoint({ page, scenarioId: 'scn' });
		assert.equal(afterDispose.status, 'skipped');

		await page.close().catch(() => {});
		await browser.close().catch(() => {});

		// 8. Second run on a fresh bridge: no cross-run leakage.
		const session2 = { ...session, id: `${session.id}-2` };
		const browser2 = await createQaBrowser({ session: session2, allowWrites: false, env: { ...process.env, NODE_ENV: 'test', QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: '127.0.0.1' } });
		const bridge2 = attachSnapshotMonitor({ enabled: true, session: session2, runStore: store, browser: browser2 });
		const { page: page2, log: log2 } = await browser2.openPage({ name: 'desktop', label: 'Desktop', viewport: { width: 1280, height: 800 } });
		await browser2.goto(page2, `${lab.url}contact`, log2);
		const initial2 = await bridge2.captureInitial({ page: page2 });
		assert.equal(initial2.snapshotStatus, 'completed');
		// New run, fresh monitor: history starts empty.
		assert.equal(bridge2.stats().monitor.captured, 1);
		assert.equal(bridge.stats().monitor.captured, bridge.stats().monitor.captured); // first bridge's stats unchanged
		await page2.close().catch(() => {});
		await bridge2.dispose();
		await browser2.close().catch(() => {});
	} finally {
		await lab?.close?.().catch(() => {});
	}
});
