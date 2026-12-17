/**
 * Phase 7 (#25221) — consolidated end-to-end matrix for the a11y
 * full-analysis feature. One file walks the whole pipeline with REAL
 * services (createLocalApplicationServices + createSession, real express
 * app + real HTTP, real persistence to a temp directory) — no store mocks.
 *
 * Matrix steps:
 *  M1  QA-executor channel: session.a11yScans stash → GET /a11y-analysis
 *  M2  Bridge (SQA) channel: session.accessibilityAnalysis stash → API
 *  M3  scanId dedupe across executor + bridge channels
 *  M4  report .md gains the a11y section in QA/SQA/Founder modes; absent
 *      stashes → no section (byte-stable)
 *  M5  reportPdf HTML builds with the a11y section for all three bodies
 *  M6  qa_findings routing: bridge candidates → phaseOutputsFromSession
 *  M7  restart/disk round-trip: stashes survive a service restart
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createA11yAnalysisRoutes, a11yScansFromSession } from '../a11yAnalysisApi.js';
import { buildA11ySectionMarkdown, buildA11ySectionHtml, a11yReportRecords } from './reportSection.js';
import { buildReportMarkdown } from '../report.js';
import { buildSqaMarkdown } from '../sqa/report.js';
import { buildFounderMarkdown } from '../founder/report.js';
import { buildReportHtml } from '../reportPdf.js';
import { phaseOutputsFromSession } from '../domIntelligence/bugDetection.js';

function findingRow(scanId, rule, severity = 'high') {
	return {
		findingId: `${scanId}-${rule}`, scanId, rule,
		classification: 'violation', severity,
		wcag: [{ version: '2.1', sc: '1.1.1', level: 'A', title: 'Non-text Content' }],
		element: { tag: 'IMG', role: 'img', accessibleName: '', cssSelector: 'img.hero', domFingerprint: 'f-1' },
		evidence: { evidence: 'img.hero has no alt attribute', title: `Image missing alt (${rule})` },
		severityReason: 'high-impact for screen reader users',
	};
}

function executorScan(scanId = 'scan-ex-1') {
	return {
		scanId, url: 'https://example.com/pricing', stepId: 'step-2',
		scanStatus: 'completed', axeVersion: null, ruleTags: ['wcag2a', 'best-practice'],
		counts: { verifiedViolations: 1, potentialViolations: 0 }, comparison: {},
		reasons: [], durationMs: 1250, timestamp: '2026-12-17T00:00:00.000Z',
		findings: [findingRow(scanId, 'img.alt_missing')],
		report: { violations: null },
	};
}

const BRIDGE_CANDIDATE = {
	source: 'a11y', detector: 'a11y.img.alt_missing', category: 'accessibility',
	severity: 'high', confidence: 0.85, title: 'Image missing alt attribute',
	url: 'https://example.test/', selector: 'img.hero',
	data: { key: 'fp-e2e-1', ignoreSelector: true, ruleId: 'img.alt_missing' },
};

/** Bridge stash shape as commitReport writes it (Phases 3-4). */
function bridgeStash(scanId = 'scan-bridge-1') {
	return {
		scanId, status: 'completed', url: 'https://example.com/',
		ruleTags: ['wcag2aa'], durationMs: 400, timestamp: '2026-12-17T01:00:00.000Z',
		reasons: [], findings: [BRIDGE_CANDIDATE],
	};
}

const silentLogger = { event() {}, debug() {}, warn() {}, error() {} };

async function createMatrixServices() {
	const { createLocalApplicationServices } = await import('../localServices.js');
	const dataDir = mkdtempSync(join(tmpdir(), 'qase-a11y-e2e-'));
	const services = await createLocalApplicationServices({ config: { dataDir }, logger: silentLogger });
	return { services, dataDir };
}

/** Real a11y-analysis route over real services. */
async function startRoute(services, repository = null) {
	const app = express();
	app.use(express.json({ limit: '512kb' }));
	const onError = (request, response, error, status = 500) => {
		response.status(status).json({ error: String(error?.message ?? 'internal error') });
	};
	createA11yAnalysisRoutes({ services, repository, onError })(app);
	const server = app.listen(0);
	await new Promise(resolve => server.once('listening', resolve));
	return { server, port: server.address().port };
}

/** Drive the REAL onA11yScan hook wiring from qa/engine.js against a real
 * session object (same shape: bounded stash + best-effort commit). */
async function driveExecutorScan(session, runStore, scan = executorScan()) {
	const MAX_SESSION_A11Y_SCANS = 100;
	const onA11yScan = (payload) => {
		try {
			if (!Array.isArray(session.a11yScans)) session.a11yScans = [];
			session.a11yScans.push(payload);
			if (session.a11yScans.length > MAX_SESSION_A11Y_SCANS) {
				session.a11yScans.splice(0, session.a11yScans.length - MAX_SESSION_A11Y_SCANS);
			}
			void runStore.commit(session, 'accessibility-analysis', payload).catch(() => {});
		} catch { /* best effort */ }
	};
	onA11yScan(scan);
	await new Promise(resolve => setTimeout(resolve, 50)); // bus + persistence settle
	return scan;
}

test('#25221 M1+M3: executor channel — real store stash, real route, scanId dedupe', async () => {
	const { services, dataDir } = await createMatrixServices();
	try {
		const { createSession } = await import('../store.js');
		const session = await createSession({ targetUrl: 'https://example.com/', mode: 'qa' });
		await driveExecutorScan(session, services.runs);
		// Session stash is the local-mode store of record…
		assert.equal(session.a11yScans.length, 1);
		assert.equal(session.a11yScans[0].scanId, 'scan-ex-1');
		// …and commit() never fabricated activity rows (Phase 4 invariant).
		assert.equal(session.activities.filter(a => a.type === 'accessibility-analysis').length, 0);

		const { server, port } = await startRoute(services);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/a11y-analysis`);
			assert.equal(response.status, 200);
			const body = await response.json();
			assert.equal(body.scans.length, 1);
			assert.equal(body.scans[0].scanId, 'scan-ex-1');
			assert.equal(body.scans[0].pageUrl, 'https://example.com/pricing');
			assert.equal(body.scans[0].scanStatus, 'completed');
			assert.equal(body.scans[0].noConformanceClaim, true);
			assert.equal(body.scans[0].findings.length, 1);
			assert.equal(body.scans[0].findings[0].rule, 'img.alt_missing');
			// M3: bridge stash with the SAME scanId must not double-count.
			session.accessibilityAnalysis = bridgeStash('scan-ex-1');
			const deduped = a11yScansFromSession(session);
			assert.equal(deduped.length, 1, 'same scanId via both channels surfaces once');
			const records = a11yReportRecords(session);
			assert.equal(records.length, 1, 'report records dedupe by scanId too');
		} finally {
			server.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

test('#25221 M2: bridge channel — SQA stash surfaces via the API fallback chain', async () => {
	const { services, dataDir } = await createMatrixServices();
	try {
		const { createSession } = await import('../store.js');
		const session = await createSession({ targetUrl: 'https://example.com/', mode: 'sqa' });
		session.accessibilityAnalysis = bridgeStash();
		await new Promise(resolve => setTimeout(resolve, 50));

		const { server, port } = await startRoute(services);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/a11y-analysis`);
			assert.equal(response.status, 200);
			const body = await response.json();
			assert.equal(body.scans.length, 1);
			assert.equal(body.scans[0].scanId, 'scan-bridge-1');
			assert.equal(body.scans[0].scanStatus, 'completed');
			// Candidate-shaped findings surface with rule + severity.
			assert.equal(body.scans[0].findings.length, 1);
			assert.equal(body.scans[0].findings[0].rule, 'img.alt_missing');
		} finally {
			server.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});

function qaSession(stashes = {}) {
	return { mode: 'qa', id: 'run-e2e', targetUrl: 'https://example.com/',
		createdAt: Date.now(), updatedAt: Date.now(),
		report: { verdict: 'pass', summary: 'ok', ts: Date.now() }, findings: [], todos: [], ...stashes };
}

function sqaSession(stashes = {}) {
	return {
		mode: 'sqa', id: 'run-e2e-s', targetUrl: 'https://example.com/',
		createdAt: Date.now(), updatedAt: Date.now(),
		sqa: {
			product: { name: 'Widget', subcategory: 'tool', category: 'web', summary: 's', audience: { description: 'adults' }, regions: [], dataHandled: [], evidence: [] },
			frameworks: [], requirements: [], evidence: [], limitations: [],
		},
		report: { ts: Date.now(), verdict: 'pass', verdictLabel: 'Pass', summary: 'ok', priorities: [], frameworks: [], counts: {}, gaps: [], notCovered: [], disclaimer: 'd', targetUrl: 'https://example.com/' },
		...stashes,
	};
}

function founderSession(stashes = {}) {
	return {
		mode: 'founder', id: 'run-e2e-f', targetUrl: 'https://example.com/',
		createdAt: Date.now(), updatedAt: Date.now(),
		founder: {
			report: { readiness: 60, verdictLabel: 'Promising', summary: 'ok', priorities: [], lenses: [], recommendations: [], keep: [], disclaimer: 'd', notCovered: [], ts: Date.now() },
			state: {},
		},
		...stashes,
	};
}

test('#25221 M4: .md report sections in all three modes + byte-stability', () => {
	// QA mode: executor stash → section present, findings rows rendered.
	const qaWith = buildReportMarkdown(qaSession({ a11yScans: [executorScan()] }));
	assert.match(qaWith, /## Accessibility/);
	assert.match(qaWith, /img\.alt_missing/);
	// SQA mode: bridge stash → section appended.
	const sqaWith = buildSqaMarkdown(sqaSession({ accessibilityAnalysis: bridgeStash() }));
	assert.match(sqaWith, /## Accessibility/);
	assert.match(sqaWith, /scan-bridge-1/);
	// Founder mode: bridge stash → section appended.
	const founderWith = buildFounderMarkdown(founderSession({ accessibilityAnalysis: bridgeStash() }));
	assert.match(founderWith, /## Accessibility/);
	// Byte-stability: no stashes → no section in ANY mode.
	assert.ok(!buildReportMarkdown(qaSession()).includes('## Accessibility'));
	assert.ok(!buildSqaMarkdown(sqaSession()).includes('## Accessibility'));
	assert.ok(!buildFounderMarkdown(founderSession()).includes('## Accessibility'));
});

test('#25221 M5: reportPdf HTML builds with the a11y section for all three bodies', () => {
	// QA body (report.js-shaped session).
	const qaHtml = buildReportHtml(qaSession({ a11yScans: [executorScan()] }), 'qa');
	assert.match(qaHtml, /<h2>Accessibility<\/h2>/);
	// SQA + Founder bodies.
	const sqaHtml = buildReportHtml(sqaSession({ accessibilityAnalysis: bridgeStash() }), 'sqa');
	assert.match(sqaHtml, /<h2>Accessibility<\/h2>/);
	const founderHtml = buildReportHtml(founderSession({ accessibilityAnalysis: bridgeStash() }), 'founder');
	assert.match(founderHtml, /<h2>Accessibility<\/h2>/);
	// Hostile finding text: tags are STRIPPED by clean() before escaping
	// (bug-section contract) — the payload text never reaches HTML raw.
	const hostile = executorScan('scan-xss');
	hostile.findings[0].evidence.evidence = '<script>alert(1)</script> after';
	const html = buildA11ySectionHtml({ a11yScans: [hostile] });
	assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag never reaches html');
	assert.match(html, /alert\(1\) after/, 'payload text survives sanitization');
	// Unstamped → no section in the PDF HTML either.
	assert.ok(!buildReportHtml(qaSession(), 'qa').includes('<h2>Accessibility</h2>'));
});

test('#25221 M6: bridge candidates route to the findings publish path', () => {
	const session = sqaSession();
	session.accessibilityAnalysis = { status: 'completed', url: 'https://example.test/', findings: [BRIDGE_CANDIDATE] };
	session.domIntelPhaseReports = { a11y: [{ url: 'https://example.test/', status: 'completed', findings: 1, candidates: [BRIDGE_CANDIDATE] }] };
	const outputs = phaseOutputsFromSession({ session, bridges: {}, reports: session.domIntelPhaseReports });
	const sources = new Set(outputs.map(output => output.source));
	assert.ok(sources.has('a11y-engine'), 'dead-key channel live');
	assert.ok(sources.has('a11y-bridge'), 'bridge channel live');
	const bridge = outputs.find(output => output.source === 'a11y-bridge');
	assert.equal(bridge.findings.length, 1);
	assert.equal(bridge.findings[0].data.key, 'fp-e2e-1');
});

test('#25221 M7: restart/disk round-trip — stashes survive a fresh service instance', async () => {
	const { services, dataDir } = await createMatrixServices();
	try {
		const { createSession } = await import('../store.js');
		const session = await createSession({ targetUrl: 'https://example.com/', mode: 'qa' });
		await driveExecutorScan(session, services.runs);
		session.accessibilityAnalysis = bridgeStash();
		await new Promise(resolve => setTimeout(resolve, 80));

		// Fresh services over the SAME data dir = post-restart state.
		const { createLocalApplicationServices: reopen } = await import('../localServices.js');
		const services2 = await reopen({ config: { dataDir }, logger: silentLogger });
		const reloaded = await services2.runs.get(session.id);
		assert.ok(reloaded, 'session reloaded from disk');
		assert.equal(reloaded.a11yScans.length, 1, 'executor stash survived restart');
		assert.equal(reloaded.a11yScans[0].scanId, 'scan-ex-1');
		assert.equal(reloaded.accessibilityAnalysis.scanId, 'scan-bridge-1', 'bridge stash survived restart');
		// And the API still serves both after the restart.
		const { server, port } = await startRoute(services2);
		try {
			const response = await fetch(`http://127.0.0.1:${port}/api/sessions/${session.id}/a11y-analysis`);
			assert.equal(response.status, 200);
			const body = await response.json();
			assert.equal(body.scans.length, 2, 'executor + bridge scans both served');
			assert.deepEqual(body.scans.map(scan => scan.scanId).sort(),
				['scan-bridge-1', 'scan-ex-1']);
		} finally {
			server.close();
		}
	} finally {
		rmSync(dataDir, { recursive: true, force: true });
	}
});
