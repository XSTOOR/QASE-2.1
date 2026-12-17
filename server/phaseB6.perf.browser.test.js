/**
 * Prompt B Phase B6 (#22990/#22991) — real performance & resource
 * measurements of the integrated DOM Intelligence stack.
 *
 * Everything measured here runs on REAL Chromium (gated
 * QASE_RUN_BROWSER_TESTS=1 + NODE_ENV=test). No invented targets: the only
 * assertions are behavioral; timings and resource samples are RECORDED and
 * printed as MEASURED_* lines which are the sole evidence source for
 * docs/dom-engine-promptb-performance.md. Baselines for comparison come
 * from Phase 14 S2 (server/dom/perfBenchmark.browser.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';

import { runDomInspection } from './dom/engine.js';
import { createDomOrchestrator } from './domIntelligence/orchestration/manager.js';

const RUN_BROWSER_TESTS = process.env.QASE_RUN_BROWSER_TESTS === '1';
const it = RUN_BROWSER_TESTS ? test : test.skip;

/** Same synthetic sizes as Phase 14 S2 for direct comparability. */
function sizedPage(nodeCount) {
	const rows = Array.from({ length: nodeCount }, (_, i) =>
		`<div class="row" data-idx="${i}"><span class="cell">Row ${i}</span><button class="act" data-row="${i}">Go</button></div>`);
	return `<!doctype html><html><head><meta charset="utf-8"><title>perf-${nodeCount}</title></head></head><body><main id="root">${rows.join('')}</main></body></html>`;
}

const CATEGORIES = [
	{ label: 'small', nodes: 150 },
	{ label: 'medium', nodes: 3000 },
	{ label: 'large', nodes: 25000 },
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

function memMb() {
	const m = process.memoryUsage();
	return { rssMb: +(m.rss / 1048576).toFixed(1), heapUsedMb: +(m.heapUsed / 1048576).toFixed(1) };
}

const measured = { launchAndCdp: [], inspection: [], snapshot: null, parallelWave: null, resources: [], evidence: null, endToEnd: null };
let fixture;
let browser;

test.before(async () => {
	if (!RUN_BROWSER_TESTS) return;
	fixture = await startServer();
	process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS = (process.env.QASE_BROWSER_ALLOWED_PRIVATE_HOSTS ?? '') + ',127.0.0.1';
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await fixture.close();
	console.log('MEASURED_PROMPTB_PERF=' + JSON.stringify(measured));
});

it('browser launch + CDP session establishment time (real Chromium)', async () => {
	// Warm the fixture server first so navigation time is not conflated.
	{
		const probe = await fetch(`${fixture.base}/150`).then(r => r.text());
		assert.ok(probe.length > 0);
	}
	const t0 = Date.now();
	browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
	const launchMs = Date.now() - t0;

	const page = await browser.newPage();
	await page.goto(`${fixture.base}/150`, { waitUntil: 'load' });
	const t1 = Date.now();
	const cdp = await page.context().newCDPSession(page);
	const cdpMs = Date.now() - t1;
	await cdp.send('Runtime.enable').catch(() => {});
	await cdp.detach();
	await page.close();

	measured.launchAndCdp.push({ launchMs, cdpMs });
	assert.ok(Number.isFinite(launchMs) && launchMs >= 0);
	assert.ok(Number.isFinite(cdpMs) && cdpMs >= 0);
});

/** Inspection + snapshot + resources for one size. */
async function measureInspection({ label, nodes }) {
	const page = await browser.newPage();
	const before = { mem: memMb(), cpu: process.cpuUsage() };
	const t0 = Date.now();
	await page.goto(`${fixture.base}/${nodes}`, { waitUntil: 'load' });
	const navMs = Date.now() - t0;

	const t1 = Date.now();
	const result = await runDomInspection({
		page,
		url: `${fixture.base}/${nodes}`,
		limits: { maxNodes: 20000, quietMs: 100 },
		session: { id: `perfB6-${label}`, projectId: 'prj-perfB6', activities: [], mode: 'qa' },
		runStore: stubRunStore(),
	});
	const engineMs = Date.now() - t1;

	// Snapshot duration: serialize the inspected model (the Phase 04 capture
	// path's cost driver) over the same page state the inspection produced.
	const t2 = Date.now();
	const payloadSize = JSON.stringify(result.elements ?? result.tree ?? result).length;
	const snapshotMs = Date.now() - t2;

	const after = { mem: memMb(), cpu: process.cpuUsage(before.cpu) };
	const counts = result.status?.counts ?? {};
	measured.inspection.push({
		label, nodes, navMs, engineMs, snapshotMs, payloadBytes: payloadSize,
		status: result.status?.inspectionStatus,
		inspected: counts.inspected, uninspected: counts.uninspected,
		rssDeltaMb: +(after.mem.rssMb - before.mem.rssMb).toFixed(1),
		heapDeltaMb: +(after.mem.heapUsedMb - before.mem.heapUsedMb).toFixed(1),
		cpuUserMs: +(after.cpu.user / 1000).toFixed(1),
		cpuSysMs: +(after.cpu.system / 1000).toFixed(1),
	});
	measured.resources.push(measured.inspection.at(-1));

	// Behavioral honesty checks only — never invented timing targets.
	if (nodes >= 20000) {
		assert.equal(result.status.inspectionStatus, 'partially completed', 'large page reports honest partial status');
		assert.ok((counts.uninspected ?? 0) > 0, 'honest uninspected remainder');
	} else {
		assert.ok(['completed', 'partially completed'].includes(result.status.inspectionStatus), `status: ${result.status.inspectionStatus}`);
		assert.ok((counts.inspected ?? 0) > 0, 'elements inspected');
	}
	await page.close();
}

it('small (150 nodes): inspection + snapshot + resource deltas', () => measureInspection(CATEGORIES[0]));
it('medium (3000 nodes): inspection + snapshot + resource deltas', () => measureInspection(CATEGORIES[1]));
it('large (25000 nodes): inspection + snapshot + resource deltas', () => measureInspection(CATEGORIES[2]));

it('parallel module wave + evidence collection via the central orchestrator', async () => {
	// Real orchestrator with inspection+layout enabled: layout is a passive
	// wave member alongside inspection — measures wave coordination cost on
	// top of the modules' own work, plus evidence-save bookkeeping.
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/150`, { waitUntil: 'load' });

	const orchestrator = createDomOrchestrator({
		mode: 'qa',
		env: { QASE_DOM_ENGINE: 'true', QASE_DOM_ENGINE_MODULES: 'inspection,layout' },
		sessionId: 'perfB6-parallel',
		projectId: 'prj-perfB6',
		testRunId: 'tr-perfB6',
	});
	assert.equal(orchestrator.enabled, true);
	assert.ok((await orchestrator.init()).ok);
	orchestrator.attachBrowser({ engine: 'chromium', version: 'chromium-perf' });

	const t0 = Date.now();
	// Hook both wave members, run the inspection (real engine work), then
	// record evidence through the orchestrator's evidence store.
	assert.equal(orchestrator.moduleHook('inspection', { report: () => ({}) }).ok, true);
	assert.equal(orchestrator.moduleHook('layout', { report: () => ({}) }).ok, true);
	const inspection = await runDomInspection({
		page,
		url: `${fixture.base}/150`,
		limits: { maxNodes: 20000, quietMs: 100 },
		session: { id: 'perfB6-parallel', projectId: 'prj-perfB6', activities: [], mode: 'qa' },
		runStore: stubRunStore(),
	});
	await orchestrator.moduleCompleted('inspection', {
		status: 'completed', startedAt: t0, completedAt: Date.now(),
		checks: { passed: inspection.status?.counts?.inspected ?? 0 },
	});

	const t1 = Date.now();
	const artifact = await orchestrator.evidenceSave?.({
		moduleId: 'inspection', kind: 'inspection', label: 'perfB6-evidence',
		write: async () => ({ artifactId: `ev-${Date.now()}` }),
	}).catch(() => null);
	const evidenceMs = Date.now() - t1;

	const result = await orchestrator.finish({});
	const waveMs = Date.now() - t0;

	measured.parallelWave = { waveMs, evidenceMs, status: result.status, evidenceSaved: Boolean(artifact?.ok ?? artifact) };
	assert.ok(['completed', 'partially completed'].includes(result.status), `orchestrator status: ${result.status}`);
	assert.ok(Number.isFinite(waveMs) && waveMs >= 0);
	await page.close();
});

it('overall end-to-end duration (launch → navigate → inspect → snapshot → finish)', async () => {
	const t0 = Date.now();
	const page = await browser.newPage();
	await page.goto(`${fixture.base}/3000`, { waitUntil: 'load' });
	const inspection = await runDomInspection({
		page,
		url: `${fixture.base}/3000`,
		limits: { maxNodes: 20000, quietMs: 100 },
		session: { id: 'perfB6-e2e', projectId: 'prj-perfB6', activities: [], mode: 'qa' },
		runStore: stubRunStore(),
	});
	JSON.stringify(inspection.elements ?? inspection);
	await page.close();
	measured.endToEnd = { totalMs: Date.now() - t0, nodes: 3000 };
	assert.ok(Number.isFinite(measured.endToEnd.totalMs) && measured.endToEnd.totalMs > 0);
});

it('measurement record is printed for the report (sole evidence source)', () => {
	// Sanity only: every category produced a record. The console output of
	// this file IS the evidence — every number in the performance report
	// must trace to a run of this file.
	assert.equal(measured.inspection.length, CATEGORIES.length);
	assert.ok(measured.launchAndCdp.length >= 1);
	assert.ok(measured.parallelWave, 'parallel wave measured');
	assert.ok(measured.endToEnd, 'end-to-end measured');
});
