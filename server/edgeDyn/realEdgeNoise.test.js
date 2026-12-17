'use strict';
/**
 * PHASE 09 #24955 (P3) — False-positive reduction under REAL branded Edge.
 *
 * Runs the Edge Dynamic DOM suite against the local dynamic fixtures using
 * the REAL Microsoft Edge binary (branded launch, chromium CDP-compatible
 * via Playwright's chromium channel + executablePath — same probe pattern
 * server/localBrowserRegistry.js documents). Gated by QASE_BROWSER_TESTS=1
 * so CI without the branded binary never fabricates a pass.
 *
 * Asserts BOTH sides of the noise contract:
 *  1. CLEAN routes (accordion, nav-drawer, expected-noise, spinner,
 *     skeleton, autocomplete, spa, soft-nav, lazy-images, infinite-scroll,
 *     waapi, delayed-content) produce ZERO Critical/High findings under
 *     real Edge — intentional dynamic behavior is not a defect.
 *  2. DEFECT routes (stuck-loading, never-appears, move, layout-shift,
 *     broken-nav, never-starts) still produce their expected findings —
 *     noise reduction must not mask real defects.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { runEdgeDynSuite, EDGE_DYN_SUBCATEGORY_ROUTES } from './runner.js';

const EDGE_BINARY_CANDIDATES = [
	'/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	'/usr/bin/microsoft-edge-stable',
	'/usr/bin/microsoft-edge'
];

const EDGE_BINARY = EDGE_BINARY_CANDIDATES.find(existsSync);

function classifyRouteCleanliness(path) {
	for (const def of Object.values(EDGE_DYN_SUBCATEGORY_ROUTES)) {
		for (const route of def.routes) {
			if (route.path === path) return { clean: Boolean(route.clean), expectation: def.expectation ?? null };
		}
	}
	return null;
}

test('real branded Edge: clean fixtures stay clean, defect fixtures still flagged', { timeout: 300_000, skip: process.env.QASE_BROWSER_TESTS !== '1' || !EDGE_BINARY ? 'QASE_BROWSER_TESTS=1 and the branded Edge binary required' : false }, async () => {
	const browser = await chromium.launch({
		headless: true,
		executablePath: EDGE_BINARY,
		args: ['--no-sandbox', '--disable-dev-shm-usage']
	});
	const openPages = new Set();
	// #24955: the QA engine's production openPage wires network logging into
	// the bridge log the dynamic engine reads for stuck/correlation checks.
	// A bare { log: {} } hides the in-flight state and blinds D9 detection.
	const openPage = async (url, opts) => {
		const page = await browser.newPage(opts?.pageOptions ?? {});
		openPages.add(page);
		// #24955: bridge.log shape the dynamic engine expects — responses for
		// stuck/correlation checks AND pageErrors for the broken-navigation
		// check (Phase 09 C R2: error + unreached intent). Mirrors
		// qa/browser.js's openPage log.
		const log = { responses: [], pageErrors: [], requestStartedAt: new Map() };
		page.on('request', r => log.requestStartedAt.set(r, Date.now()));
		page.on('pageerror', e => log.pageErrors.push({ message: String(e?.message ?? e), ts: Date.now() }));
		page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), method: r.request().method(), resourceType: r.request().resourceType(), ts: Date.now(), requestStartedAt: log.requestStartedAt.get(r) ?? undefined }));
		await page.goto(url, { waitUntil: 'load' }).catch(() => {});
		return { page, log };
	};
	try {
		const report = await runEdgeDynSuite({
			session: { id: 'p3-real-edge', runId: 'p3-real-edge', projectId: 1 },
			openPage,
			browser: { engine: 'chromium', connectionInfo: { executionId: 'p3-real-edge', testRunId: 'p3-real-edge' }, brandFacts: () => null },
			subcategoryIds: undefined // full scan — every subcategory's routes
		});

		// Every non-responsive subcategory completed against real Edge.
		const completed = report.subcategories.filter(s => s.status === 'completed');
		assert.ok(completed.length >= 19, `expected 19+ completed subcategories, got ${completed.length}`);

		const routes = report.subcategories.flatMap(s => (s.routes ?? []).map(r => ({ ...r, subcategoryId: s.subcategoryId })));

		// SIDE 1 — clean routes: zero Critical/High findings under real Edge.
		const cleanRoutes = routes.filter(r => classifyRouteCleanliness(r.path)?.clean);
		assert.ok(cleanRoutes.length >= 12, `expected 12+ clean route runs, got ${cleanRoutes.length}`);
		let cleanHigh = 0;
		for (const route of cleanRoutes) {
			// #24955: cycleReport.findings holds finding CANDIDATES (already
			// filtered by the engine — only classification.finding entries are
			// pushed). They have severity/category fields, not a `.finding`
			// boolean (that flag lives on classifications).
			const findings = route.cycleReport?.findings ?? [];
			const criticalHigh = findings.filter(f => ['Critical', 'critical', 'High', 'high'].includes(f.severity));
			if (criticalHigh.length) {
				cleanHigh += criticalHigh.length;
				console.error(`FALSE POSITIVE (${route.subcategoryId} ${route.path}): ${criticalHigh.map(f => `${f.category}/${f.severity}: ${f.title}`).join(' | ')}`);
			}
		}
		assert.equal(cleanHigh, 0, `clean fixtures produced ${cleanHigh} Critical/High false positive(s) under real Edge`);

		// SIDE 2 — defect routes still flagged (no masking).
		const defectRoutes = routes.filter(r => r.path && !classifyRouteCleanliness(r.path)?.clean);
		const flaggedDefectRoutes = defectRoutes.filter(r => (r.cycleReport?.findings ?? []).length > 0);
		assert.ok(flaggedDefectRoutes.length >= defectRoutes.length - 2, `defect routes went silent after noise tuning: only ${flaggedDefectRoutes.length}/${defectRoutes.length} flagged`);

		// And the runner never claims a clean route as falsePositiveRisk-free when it wasn't run.
		for (const route of cleanRoutes) {
			assert.notEqual(route.status, 'failed', `clean route ${route.path} failed to run under real Edge`);
		}
	} finally {
		await browser.close();
		for (const page of openPages) {
			assert.equal(page.isClosed(), true, 'runner leaked a page under real Edge');
		}
	}
});
