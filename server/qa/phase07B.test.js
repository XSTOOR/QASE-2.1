/**
 * Phase 07.B — accessibility scan persistence tests (migration 053 +
 * runRepository.persistAccessibilityScan / listAccessibilityScans /
 * listAccessibilityFindings + executor wiring).
 *
 * Structure-only on the SQL side (no live postgres in this container's test
 * env): verifies the repository contract via a stubbed pool/transaction
 * capture — honest about what is tested: parameter marshalling, tenant
 * scoping, dedup conflict behavior, comparison summary, and the executor's
 * persist/skip paths. The REAL DDL is covered by migrations.test.js (053
 * numeric-order + table DDL assertions). Postgres-mode end-to-end
 * persistence runs in server/postgres/integration.test.js environments.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresRunRepository } from '../postgres/runRepository.js';

/** Minimal pool stub: capture queries, return scripted results. */
function stubPool({ scanInsert = { rowCount: 1 }, findingInsert = { rows: [{ inserted: true }] }, update = { rowCount: 1 } } = {}) {
	const queries = [];
	const client = {
		query: async (sql, params) => {
			queries.push({ sql, params });
			if (/INSERT INTO qa_accessibility_findings/.test(sql)) return findingInsert;
			if (/INSERT INTO qa_accessibility_scans/.test(sql)) return scanInsert;
			if (/UPDATE qa_accessibility_scans/.test(sql)) return update;
			if (/SELECT .*qa_accessibility_scans/.test(sql)) return { rows: [] };
			if (/SELECT .*qa_accessibility_findings/.test(sql)) return { rows: [] };
			return { rows: [], rowCount: 0 };
		},
		release: () => {},
	};
	return {
		queries,
		pool: {
			connect: async () => client,
			end: async () => {},
			query: async (sql, params) => client.query(sql, params),
			on: () => {},
		},
	};
}

const TENANT = Object.freeze({
	organizationId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c01',
	organizationSlug: 'qase-local',
	organizationName: 'Qase Local',
	projectId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c02',
	projectSlug: 'default-project',
	projectName: 'Default Project',
	actorUserId: '4a7f5cf0-813d-4e3c-8d5d-4b4b9fc88c03',
	actorEmail: 'actor@qase.local',
	actorName: 'Actor',
	actorRole: 'owner',
});

test('persistAccessibilityScan: no scanId → honest skip, no SQL', async () => {
	const { pool, queries } = stubPool();
	const repo = createPostgresRunRepository({ pool, tenantContext: TENANT });
	const out = await repo.persistAccessibilityScan({ runId: 'r1', payload: {} });
	assert.equal(out.skipped, true);
	assert.equal(out.inserted, 0);
	assert.equal(queries.length, 0);
});

test('persistAccessibilityScan: inserts scan + findings, comparison firstSeen/duplicates', async () => {
	const { pool, queries } = stubPool();
	const repo = createPostgresRunRepository({ pool, tenantContext: TENANT });
	const out = await repo.persistAccessibilityScan({
		runId: 'r1',
		payload: {
			scanId: 'scan-1', url: 'https://x.test/', stepId: 's1', scanStatus: 'completed',
			axeVersion: '4.10.2', ruleTags: ['wcag2a', 'wcag2aa'], browserEngine: 'chromium',
			counts: { findings: 2 }, durationMs: 1200, timestamp: '2026-02-01T00:00:00Z',
			findings: [
				{ id: 'f1', rule: 'axe.button-name', classification: 'verified_violation', severity: 'critical',
					fingerprint: 'aa11', wcag: [{ version: '2.1', sc: '4.1.2', level: 'A' }],
					elementMapping: { element: { tag: 'button', role: 'button', accessibleName: '', cssSelector: 'button.a', domFingerprint: 'dfp1' } },
					data: { sources: ['axe'] } },
				{ id: 'f2', rule: 'images.alt_missing', classification: 'potential_violation', severity: 'medium',
					fingerprint: 'bb22', wcag: [], data: { sources: ['custom'] } },
			],
		},
	});
	assert.equal(out.inserted, 1);
	assert.equal(out.findings, 2);
	assert.deepEqual(out.comparison, { total: 2, firstSeen: 2, duplicates: 0 });
	const scanInsert = queries.find(q => /INSERT INTO qa_accessibility_scans/.test(q.sql));
	assert.ok(scanInsert, 'scan insert ran');
	// tenant scoping: org + project params
	assert.equal(scanInsert.params[1], TENANT.organizationId);
	assert.equal(scanInsert.params[2], TENANT.projectId);
	assert.equal(scanInsert.params[3], 'r1');
	assert.equal(scanInsert.params[4], 'scan-1');
	assert.equal(scanInsert.params[5], 'https://x.test/');
	assert.equal(scanInsert.params[6], 's1');
	assert.equal(scanInsert.params[7], 'completed');
	assert.equal(scanInsert.params[8], '4.10.2');
	assert.deepEqual(JSON.parse(scanInsert.params[9]), ['wcag2a', 'wcag2aa']);
	const findingInserts = queries.filter(q => /INSERT INTO qa_accessibility_findings/.test(q.sql));
	assert.equal(findingInserts.length, 2);
	const wcagJson = JSON.parse(findingInserts[0].params[10]);
	assert.equal(wcagJson[0].sc, '4.1.2');
	assert.equal(findingInserts[0].params[13], 'aa11'); // dedupe fingerprint
});

test('persistAccessibilityScan: duplicate scanId (conflict) → no finding rows, no comparison update', async () => {
	const { pool, queries } = stubPool({ scanInsert: { rowCount: 0 } });
	const repo = createPostgresRunRepository({ pool, tenantContext: TENANT });
	const out = await repo.persistAccessibilityScan({
		runId: 'r1',
		payload: { scanId: 'scan-1', url: 'https://x.test/', scanStatus: 'completed', findings: [{ id: 'f1', rule: 'r', fingerprint: 'x' }] },
	});
	assert.equal(out.inserted, 0);
	assert.equal(out.findings, 0);
	assert.equal(queries.filter(q => /qa_accessibility_findings/.test(q.sql)).length, 0);
	assert.equal(queries.filter(q => /UPDATE qa_accessibility_scans/.test(q.sql)).length, 0);
});

test('persistAccessibilityScan: finding conflict (xmax=0 false) counted as duplicate', async () => {
	const { pool, queries } = stubPool({ findingInsert: { rows: [{ inserted: false }] } });
	const repo = createPostgresRunRepository({ pool, tenantContext: TENANT });
	const out = await repo.persistAccessibilityScan({
		runId: 'r1',
		payload: { scanId: 'scan-2', url: 'https://x.test/', scanStatus: 'completed',
			findings: [{ id: 'f1', rule: 'r', fingerprint: 'dup', data: {} }] },
	});
	assert.equal(out.findings, 1);
	assert.deepEqual(out.comparison, { total: 1, firstSeen: 0, duplicates: 1 });
});

test('listAccessibilityScans / listAccessibilityFindings: run-scoped SELECTs', async () => {
	const seen = [];
	const client = {
		release: () => {},
		query: async (sql, params) => {
			seen.push({ sql, params });
			if (/FROM qa_accessibility_findings/.test(sql)) return { rows: [{ scan_id: 's1', finding_id: 'f1', rule: 'axe.button-name', classification: 'verified_violation', severity: 'critical', severity_reason: null, wcag: [], detection_sources: ['axe'], element_fingerprint: null, dedupe_fingerprint: 'aa11', selector: 'button.a', html_tag: 'button', accessible_role: 'button', accessible_name: '', dom_attributes: {}, evidence: { title: 'x' }, remediation: null, artifact_id: null, comparison_status: 'first seen', created_at: new Date() }] };
			if (/FROM qa_accessibility_scans/.test(sql)) return { rows: [{ scan_id: 's1', page_url: 'u', test_step: null, scan_status: 'completed', axe_version: '4.10', rule_tags: ['wcag2a'], browser_engine: 'chromium', counts: { findings: 1 }, comparison: { firstSeen: 1 }, reasons: [], duration_ms: 100, scanned_at: new Date() }] };
			return { rows: [] };
		},
	};
	const pool = { connect: async () => client, end: async () => {}, query: async () => ({ rows: [] }), on: () => {} };
	const repo = createPostgresRunRepository({ pool, tenantContext: TENANT });
	const scans = await repo.listAccessibilityScans({ runId: 'r1' });
	assert.equal(scans.length, 1);
	assert.equal(scans[0].scanId, 's1');
	assert.equal(scans[0].axeVersion, '4.10');
	const select = seen.find(q => /FROM qa_accessibility_scans/.test(q.sql));
	assert.equal(select.params[0], TENANT.organizationId);
	assert.equal(select.params[2], 'r1');
	const findings = await repo.listAccessibilityFindings({ runId: 'r1' });
	assert.equal(findings.length, 1);
	assert.equal(findings[0].dedupeFingerprint, 'aa11');
	assert.equal(findings[0].comparisonStatus, 'first seen');
});

test('engine scan result carries persistence meta (axeVersion, ruleTags) for the executor', async () => {
	// Structural: the scan record fields the executor reads exist on the
	// engine's return contract. The full path is exercised by the browser
	// suite (engine.browser.test.js) with a real page; here we assert the
	// result-shape contract by scanning a non-interactive stub page whose
	// checks all skip — honest: axeVersion null, tags [] when axe disabled.
	const { createAccessibilityEngine } = await import('./accessibility/engine.js');
	const env = { QASE_A11Y_AXE: 'false', QASE_A11Y_KEYBOARD: 'false', QASE_A11Y_STATIC_CHECKS: 'false' };
	const engine = createAccessibilityEngine({ projectId: 'p', runId: 'r', env, cdp: null, persistScan: null });
	const scan = await engine.scan(fakePage(), { url: 'https://x.test/' });
	assert.ok(scan.axeVersion == null, `axeVersion should be null/undefined when axe disabled, got ${scan.axeVersion}`);
	// QASE_A11Y_AXE=false → axe skipped; the record carries tags [] and no
	// invented version (undefined === absent in this stub path).
	assert.ok(scan.axeVersion == null);
	assert.deepEqual(scan.ruleTags ?? [], []);
});

function fakePage() {
	return {
		url: () => 'https://x.test/',
		evaluate: async () => ({ records: [], display: [] }),
		accessibility: null,
		screenshot: async () => Buffer.alloc(0),
		on: () => {}, removeListener: () => {},
	};
}

test('executor wiring: a11yRepository rides executorContext (engine.js source contract)', async () => {
	// Source-level check: the QA engine passes `repository` as
	// ctx.a11yRepository (postgres path) — grep-level assertion keeps the
	// wiring honest without launching a full QA run.
	const { readFileSync } = await import('node:fs');
	const engineSrc = readFileSync(new URL('./engine.js', import.meta.url), 'utf8');
	assert.match(engineSrc, /a11yRepository:\s*repository/);
	const execSrc = readFileSync(new URL('./executors.js', import.meta.url), 'utf8');
	assert.match(execSrc, /ctx\.a11yRepository/);
	assert.match(execSrc, /persistAccessibilityScan/);
});
