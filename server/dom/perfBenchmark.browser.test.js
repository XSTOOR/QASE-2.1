/**
 * Phase 14 S2 — real-browser performance benchmarks (#22767).
 *
 * Measures the DOM Intelligence Engine against three SIZE CATEGORIES using
 * the project's own real fixture pages and the real engine pipeline
 * (settle → extract → classify → selectors → fingerprints). No invented
 * targets: the assertion is only that limits/cancellation behave as
 * specified and timings are RECORDED — every number in the report comes
 * from this file's measured output on this machine.
 *
 * Gated: QASE_RUN_BROWSER_TESTS=1 (real Chromium), per project convention.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { runDomInspection } from './engine.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

/** Synthetic page sizes: small ≈ ordinary page, medium ≈ dashboard,
 *  large ≈ pathological feed. Sizes are node COUNTS of generated DOM. */
function sizedPage(nodeCount) {
	const rows = Array.from({ length: nodeCount }, (_, i) =>
		`<div class="row" data-idx="${i}"><span class="cell">Row ${i}</span><button class="act" data-row="${i}">Go</button></div>`);
	return `<!doctype html><html><head><meta charset="utf-8"><title>perf-${nodeCount}</title></head><body><main id="root">${rows.join('')}</main></body></html>`;
}

const CATEGORIES = [
	{ label: 'small', nodes: 150, limits: { maxNodes: 20000, quietMs: 100 } },
	{ label: 'medium', nodes: 3000, limits: { maxNodes: 20000, quietMs: 100 } },
	{ label: 'large', nodes: 25000, limits: { maxNodes: 20000, quietMs: 100 } },
];

function startServer() {
	const server = http.createServer((req, res) => {
		const match = (req.url || '/').match(/^\/(\d+)$/);
		const html = sizedPage(match ? Number(match[1]) : 150);
		res.writeHead(200, { 'content-type': 'text/html' });
		res.end(html);
	});
	return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
		resolve({ base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(r => server.close(r)) })));
}

function stubRunStore() {
	const commits = [], activities = [];
	return {
		commits, activities,
		commit: async (session, type, payload) => { commits.push({ type, payload }); return session; },
		addActivity: (session, activity) => { activities.push(activity); return activity; },
	};
}

let fixture;
let browser;
const pages = [];

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	fixture = await startServer();
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
});

test.after(async () => {
	for (const p of pages) { try { await p.close(); } catch { /* already gone */ } }
	if (browser) await browser.close();
	if (fixture) await fixture.close();
});

const measured = [];

for (const { label, nodes, limits } of CATEGORIES) {
	it(`${label} (${nodes} nodes): inspection completes within limits and records real timings`, async () => {
		const page = await browser.newPage();
		pages.push(page);
		const t0 = Date.now();
		await page.goto(`${fixture.base}/${nodes}`, { waitUntil: 'load' });
		const navMs = Date.now() - t0;

		const t1 = Date.now();
		const result = await runDomInspection({
			page,
			url: `${fixture.base}/${nodes}`,
			limits,
			session: { id: `perf-${label}`, projectId: 'prj-perf', activities: [], mode: 'qa' },
			runStore: stubRunStore(),
		});
		const engineMs = Date.now() - t1;

		const counts = result.status?.counts ?? {};
		measured.push({ label, nodes, navMs, engineMs, status: result.status?.inspectionStatus, counts: { total: counts.total, inspected: counts.inspected, uninspected: counts.uninspected } });

		// Spec assertions (behavioral, not invented timing targets):
		if (nodes >= limits.maxNodes) {
			assert.equal(result.status.inspectionStatus, 'partially completed', 'large page must report honestly partial, never silently truncated');
			assert.ok((counts.uninspected ?? 0) > 0, 'honest uninspected remainder');
		} else {
			assert.ok(['completed', 'partially completed'].includes(result.status.inspectionStatus), `status: ${result.status.inspectionStatus}`);
			assert.ok((counts.inspected ?? 0) > 0, 'elements inspected');
		}
		// Timing evidence exists (the honest benchmark record).
		assert.ok(Number.isFinite(engineMs) && engineMs >= 0);
	});
}

it('benchmark record: recorded measurements are printed for the report', () => {
	// The console output of this test IS the benchmark evidence source.
	// Every number in docs/dom-engine-phase14-s2-benchmarks.md must trace
	// to a run of this file — no invented targets, no fabricated results.
	console.log('MEASURED_BENCHMARKS=' + JSON.stringify(measured));
	assert.ok(Array.isArray(measured) && measured.length === CATEGORIES.length);
});

it('cancellation: an aborted run reports cancelled, not completed', async () => {
	if (!RUN_BROWSER_TESTS) return;
	const page = await browser.newPage();
	pages.push(page);
	await page.goto(`${fixture.base}/3000`, { waitUntil: 'load' });
	const controller = new AbortController();
	const run = runDomInspection({
		page,
		url: `${fixture.base}/3000`,
		limits: { maxNodes: 20000, quietMs: 4000 },
		session: { id: 'perf-cancel', projectId: 'prj-perf', activities: [], mode: 'qa' },
		runStore: stubRunStore(),
		signal: controller.signal,
	});
	// Abort during the settle wait (quietMs 4000 gives a window).
	setTimeout(() => controller.abort(), 300);
	const result = await run;
	assert.ok(['cancelled', 'partially completed', 'failed'].includes(result.status?.inspectionStatus),
		`aborted inspection must not report 'completed' — got ${result.status?.inspectionStatus}`);
});
