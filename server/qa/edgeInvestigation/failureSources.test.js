import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	auditFailureSources, dedupeFailureRecords, INVESTIGATION_SOURCES, FAILURE_CATEGORIES,
} from './failureSources.js';
import { runFailureAudit, probeOrchestrationContract } from './auditRunner.js';

test('failure sources: 20 investigation sources are declared', () => {
	assert.equal(INVESTIGATION_SOURCES.length, 20);
	const keys = new Set(INVESTIGATION_SOURCES.map(s => s.key));
	assert.equal(keys.size, 20, 'source keys unique');
});

test('failure sources: empty input yields honest unavailable notes, zero records, never fabricated failures', () => {
	const { sourceResults, records, summary } = auditFailureSources({});
	assert.equal(records.length, 0);
	assert.equal(summary.totalRecords, 0);
	assert.equal(summary.sourcesChecked, 20);
	assert.ok(summary.sourcesUnavailable > 0);
	for (const sr of sourceResults) {
		if (!sr.available) {
			assert.ok(typeof sr.reason === 'string' && sr.reason.length > 0, 'unavailable sources carry a reason');
			assert.equal(sr.records.length, 0);
		}
	}
});

test('failure sources: PROMPT B E2E gap is recorded as documented gap, not as failures', () => {
	const { sourceResults, records } = auditFailureSources({ edgeE2eReports: [] });
	assert.equal(records.length, 0);
	const e2e = sourceResults.find(sr => sr.sourceKey === 'edge-e2e-reports');
	assert.ok(!e2e.available);
	assert.match(e2e.reason, /not implemented/i);
	assert.match(e2e.reason, /documented gap/i);
});

test('failure sources: E2E report failed/inconclusive/blocked cases become records with full shape', () => {
	const { sourceResults, records } = auditFailureSources({
		edgeE2eReports: [{
			generatedAt: '2026-12-16T10:00:00Z', qaRunId: 'run-1', executionId: 'exec-1', targetUrl: 'https://example.com',
			browser: { name: 'Microsoft Edge', channel: 'stable', version: '131.0.0.0', os: 'linux' },
			testCases: [
				{ id: 'tc-1', name: 'shadow dom traversal', status: 'failed', error: 'boom', expected: 'traverse', actual: 'empty', pageUrl: 'https://example.com/x', evidenceRefs: ['a.png'], timestamp: '2026-12-16T10:01:00Z', phase: 'edge-dom-02' },
				{ id: 'tc-2', name: 'iframe cross origin', status: 'blocked', phase: 'edge-dom-02' },
				{ id: 'tc-3', name: 'passing case', status: 'passed' },
				{ id: 'tc-4', name: 'inconclusive case', status: 'inconclusive' },
			],
		}],
	});
	assert.equal(records.length, 3, 'passed cases excluded');
	const failed = records.find(r => r.relatedTestCaseId === 'tc-1');
	assert.equal(failed.category, 'test-failure');
	assert.equal(failed.phaseOrModule, 'edge-dom-02');
	assert.equal(failed.errorMessage, 'boom');
	assert.equal(failed.browser.name, 'Microsoft Edge');
	assert.equal(failed.relatedRunId, 'run-1');
	assert.ok(failed.fingerprint);
	const blocked = records.find(r => r.relatedTestCaseId === 'tc-2');
	assert.equal(blocked.category, 'blocked-result');
	const inc = records.find(r => r.relatedTestCaseId === 'tc-4');
	assert.equal(inc.category, 'inconclusive-result');
});

test('failure sources: orchestration module Failed/Not Supported/Blocked rows harvested, Passed excluded', () => {
	const { records } = auditFailureSources({
		orchestrationReports: [{
			runId: 'run-2', executionId: 'edge-orch-1', targetUrl: 'https://example.com', generatedAt: '2026-12-16T11:00:00Z',
			moduleResults: [
				{ moduleId: 'EDGE-01', status: 'Passed', summary: 'ok' },
				{ moduleId: 'EDGE-07', status: 'Not Supported', summary: 'no implementation wired' },
				{ moduleId: 'EDGE-03', status: 'Failed', error: 'css parse failed' },
				{ moduleId: 'EDGE-04', status: 'Blocked', error: 'dep failed' },
			],
		}],
	});
	assert.equal(records.length, 3);
	const ns = records.find(r => r.phaseOrModule === 'EDGE-07');
	assert.equal(ns.category, 'module-not-supported');
	const failed = records.find(r => r.phaseOrModule === 'EDGE-03');
	assert.equal(failed.category, 'module-failure');
	assert.equal(failed.errorMessage, 'css parse failed');
	assert.equal(failed.relatedExecutionId, 'edge-orch-1');
});

test('failure sources: orchestration overall Failed without module failures is recorded once', () => {
	const { records } = auditFailureSources({
		orchestrationStates: [{
			executionId: 'edge-orch-2', runId: 'run-3', overallState: 'Failed', error: 'controller rejected', updatedAt: '2026-12-16T12:00:00Z', modules: {},
		}, {
			executionId: 'edge-orch-3', runId: 'run-4', overallState: 'Failed', modules: { 'EDGE-02': { status: 'Failed' } }, updatedAt: '2026-12-16T12:30:00Z',
		}],
	});
	assert.equal(records.length, 1, 'module-level rows are harvested via module reports, not duplicated here');
	assert.equal(records[0].category, 'execution-failure');
	assert.equal(records[0].relatedExecutionId, 'edge-orch-2');
});

test('failure sources: log events — error-level only, with evidence ref', () => {
	const { records } = auditFailureSources({
		browserConnectionLogs: [
			{ level: 'error', message: 'browser launch ECONNREFUSED 127.0.0.1:9222', timestamp: '2026-12-16T09:00:00Z', runId: 'run-5' },
			{ level: 'info', message: 'session started' },
		],
	});
	assert.equal(records.length, 1);
	assert.equal(records[0].sourceKey, 'browser-connection-logs');
	assert.equal(records[0].category, 'browser-connection-failure');
	assert.ok(records[0].evidenceRefs[0].startsWith('log:'));
});

test('failure sources: phase outputs harvest failure rows with phase default', () => {
	const { records } = auditFailureSources({
		phaseOutputs: {
			'dom-inspection-output': [{ failures: [{ message: 'duplicate id', status: 'Failed' }], generatedAt: '2026-12-16T13:00:00Z' }],
		},
	});
	assert.equal(records.length, 1);
	assert.equal(records[0].phaseOrModule, 'edge-dom-02');
	assert.equal(records[0].sourceKey, 'dom-inspection-output');
});

test('failure sources: bug detection findings with failed verification become records', () => {
	const { records } = auditFailureSources({
		bugDetectionReports: [{
			generatedAt: '2026-12-16T14:00:00Z', sessionId: 'sess-1',
			findings: [
				{ id: 'FD-1', verification: { status: 'failed', reason: 'no evidence' }, url: 'https://example.com' },
				{ id: 'FD-2', verification: { status: 'captured' } },
				{ id: 'FD-3', verificationStatus: 'suspected' },
			],
		}],
	});
	assert.equal(records.length, 2);
	assert.ok(records.every(r => ['FD-1', 'FD-3'].includes(r.raw.id)));
});

test('failure sources: evidence storage — unresolvable refs recorded, resolvable skipped', () => {
	const artifactStore = { get: (id) => id === 'ART-OK' ? { id } : null };
	const { records } = auditFailureSources({
		artifactStore,
		artifactRefs: [{ id: 'ART-OK' }, { id: 'ART-MISSING' }],
	});
	assert.equal(records.length, 1);
	assert.equal(records[0].sourceKey, 'evidence-storage');
	assert.match(records[0].actual, /unresolvable/i);
});

test('failure sources: API non-2xx responses recorded, 2xx skipped', () => {
	const { records } = auditFailureSources({
		apiResponses: [
			{ method: 'POST', path: '/api/sessions', statusCode: 422, timestamp: '2026-12-16T15:00:00Z' },
			{ method: 'GET', path: '/api/sessions', statusCode: 200 },
		],
	});
	assert.equal(records.length, 1);
	assert.equal(records[0].sourceKey, 'qase-api-responses');
	assert.match(records[0].description, /422/);
});

test('failure sources: db errors and migration drift recorded under db-errors', () => {
	const { records } = auditFailureSources({
		dbErrors: [{ message: 'relation edge_investigations does not exist', timestamp: '2026-12-16T16:00:00Z' }],
		migrationDrift: [{ description: 'duplicate migration version 85' }],
	});
	assert.equal(records.length, 2);
	assert.ok(records.every(r => r.sourceKey === 'db-errors'));
	assert.equal(records.filter(r => r.category === 'schema-drift').length, 2);
});

test('failure sources: dedupe by fingerprint keeps first occurrence', () => {
	const input = {
		orchestrationReports: [{
			runId: 'r', executionId: 'e', moduleResults: [
				{ moduleId: 'EDGE-03', status: 'Failed', error: 'css parse failed' },
				{ moduleId: 'EDGE-03', status: 'Failed', error: 'css parse failed' },
			],
		}],
	};
	const { records } = auditFailureSources(input);
	assert.equal(records.length, 2);
	const deduped = dedupeFailureRecords(records);
	assert.equal(deduped.length, 1);
});

test('failure sources: oversized raw records are truncated, never silently kept', () => {
	const big = { blob: 'x'.repeat(64 * 1024) };
	const { records } = auditFailureSources({
		orchestrationReports: [{ runId: 'r', executionId: 'e', moduleResults: [{ moduleId: 'EDGE-03', status: 'Failed', error: 'x', raw: big }] }],
	});
	// raw field on the module row is passed through; finishing truncates
	assert.ok(records.length >= 1);
	// Direct unit check of the truncation path: a record whose raw payload
	// exceeds MAX_RAW_BYTES must be replaced by the honest truncated marker.
	const { records: big2 } = auditFailureSources({
		orchestrationReports: [{ runId: 'r', executionId: 'e', moduleResults: [{ moduleId: 'EDGE-04', status: 'Failed', error: 'x', raw: { blob: 'y'.repeat(64 * 1024) } }] }],
	});
	const finished = big2.find(r => r.phaseOrModule === 'EDGE-04');
	assert.equal(finished.raw.truncated, true, 'oversized raw is replaced by truncated marker');
	assert.match(finished.raw.note, /see evidence refs/i);
	assert.ok(JSON.stringify(finished.raw).length < 512, 'truncated marker stays small');
});

test('failure categories vocabulary is frozen and covers symptom space', () => {
	assert.ok(FAILURE_CATEGORIES.includes('data-contract-mismatch'));
	assert.ok(FAILURE_CATEGORIES.includes('documented-gap'), 'gap records use the documented-gap category, never a fabricated failure');
	assert.ok(Object.isFrozen(FAILURE_CATEGORIES));
});

test('audit runner: F-01 live probe — the contract mismatch is FIXED on this tree (C4 #25049)', () => {
	const probe = probeOrchestrationContract();
	assert.equal(probe.defectDetected, false, 'F-01 must no longer be detected after the C4 fix');
	assert.equal(probe.fixed, true, 'the probe must positively recognize the fixed tree (normalizeModuleSelection + conflict rejection)');
	assert.ok(probe.evidence.length >= 3);
	assert.match(probe.evidence.join(' '), /normalizeModuleSelection/);
});

test('audit runner: writes the inventory document with all sections from real inputs only', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'qase-inv-'));
	try {
		const result = runFailureAudit({
			workspacePath: tmp,
			suiteResults: [{ name: 'edgeOrchestration', result: '183 pass / 1 gated skip', note: 'real-Edge smoke passes with gates on (F-01 fixed, C4 #25049)' }],
			write: true,
		});
		assert.ok(result.inventoryPath.endsWith('00-failure-inventory.md'));
		const md = readFileSync(result.inventoryPath, 'utf8');
		assert.match(md, /# PROMPT C · Consolidated Edge Failure Inventory/);
		// F-01 now records the FIXED state with its real-Edge revalidation.
		assert.match(md, /F-01.*FIXED \(C4 #25049, real-Edge revalidated\)/);
		assert.match(md, /## B\. Test-suite baseline/);
		assert.match(md, /## C\. Source availability \(20 sources\)/);
		assert.match(md, /## F\. Documented gaps/);
		assert.match(md, /edgeE2eValidation/);
		assert.match(md, /documented gap, not as fabricated/i);
		assert.match(md, /183 pass/);
		// No fabricated PROMPT B failures
		assert.doesNotMatch(md, /PROMPT B.*failed test cases: \d+/, 'must not claim PROMPT B test-case failures');
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

test('audit runner: write=false returns markdown without touching disk', () => {
	const result = runFailureAudit({ workspacePath: '/workspace', write: false });
	assert.equal(result.inventoryPath, null);
	assert.ok(result.markdown.length > 500);
});

test('audit runner: migration drift detection from real ledger shape', () => {
	const tmp = mkdtempSync(join(tmpdir(), 'qase-led-'));
	try {
		const migrationsDir = join(tmp, 'server/db/migrations');
		mkdirSync(migrationsDir, { recursive: true });
		writeFileSync(join(migrationsDir, '001_a.sql'), '-- a');
		writeFileSync(join(migrationsDir, '002_b.sql'), '-- b');
		const clean = runFailureAudit({ workspacePath: tmp, write: false });
		assert.equal(clean.summary.byCategory['schema-drift'] ?? 0, 0, 'clean ledger produces no drift records');
		writeFileSync(join(migrationsDir, '002_dup.sql'), '-- dup');
		const dirty = runFailureAudit({ workspacePath: tmp, write: false });
		assert.equal(dirty.summary.byCategory['schema-drift'] ?? 0, 1);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});
