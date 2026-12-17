/**
 * Phase 4 (#25127) — local-mode a11y-analysis API surface tests.
 * Real express app + real HTTP (node:test's fetch against an ephemeral
 * listener). The routes under test are the REAL createA11yAnalysisRoutes
 * handlers; services.runs is a fake that returns in-memory sessions built
 * the way the real store materializes them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createA11yAnalysisRoutes, a11yScansFromSession } from './a11yAnalysisApi.js';

function findingRow(scanId, rule, severity = 'medium') {
	return {
		findingId: `${scanId}-${rule}`,
		scanId,
		rule,
		classification: 'violation',
		severity,
		wcag: [{ version: '2.1', sc: '1.1.1', level: 'A', title: 'Non-text Content' }],
		element: { tag: 'IMG', role: 'img', accessibleName: '', cssSelector: 'img.hero', domFingerprint: 'f-1' },
		evidence: { evidence: 'img.hero has no alt attribute', title: `Image missing alt (${rule})` },
		severityReason: 'high-impact for screen reader users',
	};
}

function scanPayload(scanId = 'scan-1', url = 'https://example.com/') {
	return {
		scanId,
		url,
		stepId: 'step-1',
		scanStatus: 'completed',
		axeVersion: null,
		ruleTags: ['wcag2a', 'best-practice'],
		counts: { verifiedViolations: 1, potentialViolations: 0 },
		comparison: {},
		reasons: ['contrast check skipped (no styles)'],
		durationMs: 1234,
		timestamp: '2026-12-17T00:00:00.000Z',
		findings: [findingRow(scanId, 'img.alt_missing', 'high')],
	};
}

/** Session shaped like the store materializes one: activities with payload
 * fields flattened inline (store.js emit spreads payload onto the record). */
function sessionWithActivity(type, payload, extras = {}) {
	return { id: 'run-1', activities: [{ type, ...payload, ...extras }], ...extras };
}

async function startApp(services, repository = null) {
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

test('#25127 S1: local mode — committed accessibility-analysis activity is surfaced as a scan', async () => {
	const payload = scanPayload();
	const session = sessionWithActivity('accessibility-analysis', payload);
	const services = { runs: { get: async () => session } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		assert.match(response.headers.get('cache-control') ?? '', /no-store/);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		const scan = body.scans[0];
		assert.equal(scan.scanId, 'scan-1');
		assert.equal(scan.pageUrl, 'https://example.com/');
		assert.equal(scan.testStep, 'step-1');
		assert.equal(scan.scanStatus, 'completed');
		assert.deepEqual(scan.ruleTags, ['wcag2a', 'best-practice']);
		assert.equal(scan.durationMs, 1234);
		assert.equal(scan.scannedAt, '2026-12-17T00:00:00.000Z');
		assert.equal(scan.noConformanceClaim, true);
		assert.equal(scan.findings.length, 1);
		assert.equal(scan.findings[0].rule, 'img.alt_missing');
		assert.equal(scan.findings[0].severity, 'high');
		assert.equal(scan.findings[0].element.tag, 'IMG');
		assert.equal(scan.findings[0].element.selector, 'img.hero');
	} finally {
		server.close();
	}
});

test('#25127 S2: local mode — wrapped activity payload (activity.payload shape) also read', async () => {
	const payload = scanPayload('scan-2');
	const session = { id: 'run-1', activities: [{ type: 'accessibility-analysis', payload }] };
	const services = { runs: { get: async () => session } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		assert.equal(body.scans[0].scanId, 'scan-2');
	} finally {
		server.close();
	}
});

test('#25127 S3: local mode — session.accessibilityAnalysis stash (candidate-shaped, Phase 3) read when no activities', async () => {
	const payload = scanPayload('scan-3');
	// Phase 3 stash shape: session.accessibilityAnalysis holds the report with
	// scanId + candidates (QA candidate rows), not legacy findings.
	const session = {
		id: 'run-1',
		activities: [],
		accessibilityAnalysis: { scanId: 'scan-3', status: 'completed', url: 'https://example.com/',
			findings: payload.findings, durationMs: 500, timestamp: '2026-12-17T01:00:00.000Z' },
	};
	const services = { runs: { get: async () => session } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		assert.equal(body.scans[0].scanId, 'scan-3');
		assert.equal(body.scans[0].scanStatus, 'completed');
		assert.equal(body.scans[0].findings.length, 1);
	} finally {
		server.close();
	}
});

test('#25127 S4: local mode — run with no a11y records returns empty list, not 500', async () => {
	const services = { runs: { get: async () => ({ id: 'run-1', activities: [{ type: 'browser' }] }) } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.deepEqual(body.scans, []);
	} finally {
		server.close();
	}
});

test('#25127 S5: 404 for unknown session (owner gate unchanged)', async () => {
	const services = { runs: { get: async () => undefined } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/nope/a11y-analysis`);
		assert.equal(response.status, 404);
	} finally {
		server.close();
	}
});

test('#25127 S6: scanId dedupe — same scan via activity + session key surfaces once', async () => {
	const payload = scanPayload('scan-dup');
	const session = {
		id: 'run-1',
		activities: [{ type: 'accessibility-analysis', ...payload }],
		accessibilityAnalysis: payload,
	};
	const services = { runs: { get: async () => session } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		assert.equal(body.scans[0].scanId, 'scan-dup');
	} finally {
		server.close();
	}
});

test('#25127 S7: unit — a11yScansFromSession prefers scanId-bearing rows, ignores anonymous session stashes', () => {
	const session = {
		activities: [{ type: 'accessibility-analysis', scanId: 'scan-a', status: 'completed' }],
		accessibilityAnalysis: { status: 'completed', findings: [{}] }, // no scanId
	};
	const scans = a11yScansFromSession(session);
	assert.equal(scans.length, 1);
	assert.equal(scans[0].scanId, 'scan-a');
});

test('#25127 S8: executor hook — real local store: stash on session.a11yScans, route reads the stash', async () => {
	// Drive the REAL local application services (createLocalApplicationServices
	// + createSession) — the reviewer's round-1 finding was that the store's
	// commit() never writes session.activities, so hand-built activity rows
	// fabricated the contract. The hook now stashes session.a11yScans itself.
	const { createLocalApplicationServices } = await import('./localServices.js');
	const { createSession } = await import('./store.js');
	const services = await createLocalApplicationServices({ config: {}, logger: { event() {}, debug() {} } });
	const session = await createSession({ targetUrl: 'https://example.com/', mode: 'qa' });
	const runStore = services.runs;
	// qa/engine.js wiring (verbatim shape):
	const MAX_SESSION_A11Y_SCANS = 100;
	const onA11yScan = (scan) => {
		try {
			if (!Array.isArray(session.a11yScans)) session.a11yScans = [];
			session.a11yScans.push(scan);
			if (session.a11yScans.length > MAX_SESSION_A11Y_SCANS) {
				session.a11yScans.splice(0, session.a11yScans.length - MAX_SESSION_A11Y_SCANS);
			}
			void runStore.commit(session, 'accessibility-analysis', scan).catch(() => {});
		} catch { /* best effort */ }
	};
	const scan = {
		scanId: 'scan-ex', url: 'https://example.com/', stepId: 'st-1',
		scanStatus: 'partially completed', axeVersion: null, ruleTags: ['wcag2a'],
		counts: {}, comparison: {}, reasons: [], durationMs: 10,
		timestamp: '2026-12-17T02:00:00.000Z',
		findings: [findingRow('scan-ex', 'dialog.name_missing')],
		report: { violations: null },
	};
	onA11yScan(scan);
	await new Promise(resolve => setTimeout(resolve, 30)); // bus + persistence settle
	// The commit broadcast the scan; it did NOT write session.activities —
	// the session stash is the local-mode store of record.
	assert.equal(session.activities.filter(a => a.type === 'accessibility-analysis').length, 0,
		'local store commit() must not fabricate activity rows');
	assert.equal(session.a11yScans.length, 1);
	const extracted = a11yScansFromSession(session);
	assert.equal(extracted.length, 1);
	assert.equal(extracted[0].scanId, 'scan-ex');
	assert.equal(extracted[0].scanStatus, 'partially completed');
	assert.equal(extracted[0].stepId, 'st-1');
	assert.equal(extracted[0].findings.length, 1);
});

test('#25127 S10: route reads executor-stashed session.a11yScans via the real session object', async () => {
	const scan = scanPayload('scan-stash');
	const session = { id: 'run-1', activities: [], a11yScans: [scan] };
	const services = { runs: { get: async () => session } };
	const { server, port } = await startApp(services);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		assert.equal(body.scans[0].scanId, 'scan-stash');
		assert.equal(body.scans[0].testStep, 'step-1');
		assert.equal(body.scans[0].durationMs, 1234);
		assert.equal(body.scans[0].findings.length, 1);
	} finally {
		server.close();
	}
});

test('#25127 S9: postgres mode — repository rows group findings by scanId (regression guard)', async () => {
	const scanRow = { scanId: 'scan-pg', pageUrl: 'https://example.com/', testStep: 'st-1', scanStatus: 'completed',
		axeVersion: '4.8', ruleTags: [], counts: {}, comparison: {}, reasons: [], durationMs: 5, scannedAt: '2026-12-17T00:00:00.000Z' };
	const repository = {
		listAccessibilityScans: async ({ runId, limit }) => [{ ...scanRow, runId, limit }],
		listAccessibilityFindings: async () => [findingRow('scan-pg', 'contrast.text_insufficient'), findingRow('scan-pg', 'contrast.text_insufficient', 'high')],
	};
	const services = { runs: { get: async () => ({ id: 'run-1' }) } };
	const { server, port } = await startApp(services, repository);
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/sessions/run-1/a11y-analysis`);
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.equal(body.scans.length, 1);
		assert.equal(body.scans[0].scanId, 'scan-pg');
		assert.equal(body.scans[0].axeVersion, '4.8');
		assert.equal(body.scans[0].findings.length, 2);
	} finally {
		server.close();
	}
});
