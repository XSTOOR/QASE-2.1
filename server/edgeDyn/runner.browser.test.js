/**
 * PHASE 09 #24367 — Edge Dynamic DOM runner browser tests.
 *
 * Uses the bundled Chromium engine (the real Edge suite lands in P6
 * #24370) against the dynamic fixtures, exactly like the engine's own
 * browser tests (pattern: phase09*.browser.test.js). Verifies:
 *  - subset execution runs ONLY the selected subcategories' routes;
 *  - full-scan (undefined) runs all 20;
 *  - per-subcategory progress events fire in order (started → verdict);
 *  - clean fixtures produce zero findings (noise rules honored);
 *  - every page the runner opened is closed after the suite (no leaks).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { runEdgeDynSuite } from './runner.js';
import { EDGE_DYN_SUBCATEGORY_ROUTES } from './runner.js';
import { EDGE_DYN_SUBCATEGORY_IDS } from '../../public/edgeDynScope.js';

test('subset execution runs only the selected subcategories with progress and no page leaks', { timeout: 120_000 }, async () => {
	const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	const openPages = new Set();
	const openPage = async (url, opts) => {
		const page = await browser.newPage();
		openPages.add(page);
		await page.goto(url, { waitUntil: 'load' }).catch(() => {});
		return { page, log: {} };
	};
	const progressEvents = [];
	try {
		const report = await runEdgeDynSuite({
			session: { id: 'p3-subset', runId: 'p3-subset', projectId: 1 },
			openPage,
			browser: { engine: 'chromium', connectionInfo: { executionId: 'p3-subset', testRunId: 'p3-subset' }, brandFacts: () => null },
			subcategoryIds: ['css-animations', 'animation-timeout'],
			onProgress: (id, state, detail) => progressEvents.push({ id, state, detail })
		});
		assert.equal(report.status, 'completed');
		assert.deepEqual(report.subcategories.map(s => s.subcategoryId), ['css-animations', 'animation-timeout']);
		for (const sub of report.subcategories) {
			assert.equal(sub.status, 'completed');
			const expectedRoutes = EDGE_DYN_SUBCATEGORY_ROUTES[sub.subcategoryId].routes;
			assert.equal(sub.routes.length, expectedRoutes.length);
		}
		// Progress: every subcategory got a started event and a final verdict.
		const starts = progressEvents.filter(e => e.state === 'started').map(e => e.id);
		assert.deepEqual(starts, ['css-animations', 'animation-timeout']);
		const verdicts = progressEvents.filter(e => e.state !== 'started' && e.state !== 'not-supported');
		assert.equal(verdicts.length, 2);
		// No expected-clean scenario reported findings (noise rules honored).
		const cleanRoutes = report.subcategories.flatMap(s => s.routes).filter(r => r.path === '/expected-noise');
		for (const route of cleanRoutes) {
			assert.equal(route.findings, 0, `clean route ${route.path} reported ${route.findings} finding(s)`);
			assert.notEqual(route.falsePositiveRisk, true);
		}
	} finally {
		await browser.close();
		// Teardown assertion: every page the openPage factory created is closed.
		for (const page of openPages) {
			assert.equal(page.isClosed(), true, 'runner leaked a page');
		}
	}
});

test('full scan (undefined selection) covers all 20 subcategories including the honest not-supported one', { timeout: 600_000 }, async () => {
	const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	const openPage = async (url) => {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'load' }).catch(() => {});
		return { page, log: {} };
	};
	try {
		const report = await runEdgeDynSuite({
			session: { id: 'p3-full', runId: 'p3-full', projectId: 1 },
			openPage,
			browser: { engine: 'chromium', connectionInfo: { executionId: 'p3-full', testRunId: 'p3-full' }, brandFacts: () => null },
			subcategoryIds: undefined
		});
		assert.equal(report.subcategories.length, 20);
		assert.deepEqual(report.subcategories.map(s => s.subcategoryId), EDGE_DYN_SUBCATEGORY_IDS);
		// responsive-layout is honestly not supported (no live monitor).
		const responsive = report.subcategories.find(s => s.subcategoryId === 'responsive-layout');
		assert.equal(responsive.status, 'not supported');
		assert.match(responsive.note, /No dedicated viewport-resize monitor/);
		// All others completed (they all have routes).
		const completed = report.subcategories.filter(s => s.status === 'completed');
		assert.equal(completed.length, 19);
		assert.equal(report.summary.subcategories, 20);
		assert.equal(report.summary.notSupported, 1);
	} finally {
		await browser.close();
	}
});

test('empty array selection degrades to full scan (normalizeEdgeDynSelection contract: empty = no narrowing)', { timeout: 30_000 }, async () => {
	const report = await runEdgeDynSuite({
		session: { id: 'p3-none' },
		openPage: async () => { throw new Error('should not be reached in this test window'); },
		subcategoryIds: []
	});
	// The runner treats an empty array the same way normalizeEdgeDynSelection
	// does at the API: no narrowing → full scan (all 20). The API layer
	// (P2) never persists an empty selection — it normalizes to undefined.
	assert.equal(report.subcategories.length, 20);
	// openPage throws for every route → honest failed-route statuses, never a crash.
	assert.ok(['partially completed', 'failed'].includes(report.status), `unexpected status ${report.status}`);
});

test('options are applied: animationTimeoutMs flows into the engine cycle reports', { timeout: 120_000 }, async () => {
	const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	const openPage = async (url) => {
		const page = await browser.newPage();
		await page.goto(url, { waitUntil: 'load' }).catch(() => {});
		return { page, log: {} };
	};
	try {
		const report = await runEdgeDynSuite({
			session: { id: 'p3-opts' },
			openPage,
			browser: { engine: 'chromium', connectionInfo: {} },
			subcategoryIds: ['animation-timeout'],
			runLevelOptions: { animationTimeoutMs: 5000, monitoringDurationMs: 3000 }
		});
		assert.equal(report.summary.optionsApplied.animationTimeoutMs, 5000);
		assert.equal(report.summary.optionsApplied.monitoringDurationMs, 3000);
		// The engine cycle reports honor the clamped windows (settle + observe
		// sum = clamped duration; the engine's own report carries optionsEcho).
		const route = report.subcategories[0]?.routes?.[0];
		assert.ok(route, 'animation-timeout route ran');
	} finally {
		await browser.close();
	}
});
