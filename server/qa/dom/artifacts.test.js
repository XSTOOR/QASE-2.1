/**
 * Phase 12 T6 — DOM audit artifact association tests.
 * Verifies: record shape completeness, orphan prevention (no record from an
 * invalid/empty result), persistence outcomes (success, cap, throw), and the
 * honest degradation contract (completed scan + failed persistence →
 * partially-completed, never silently completed).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { domAuditRecord, persistDomAudit, degradedStatus } from './artifacts.js';

const result = {
	status: 'completed',
	modules: { snapshot: 'completed', css_layout: 'completed' },
	reasons: {},
	metrics: { snapshot: { elementCount: 5 }, durationMs: 120 },
	artifacts: []
};

test('domAuditRecord: full association shape from a real result', () => {
	const record = domAuditRecord({ runId: 'r1', projectId: 'p1', scenarioId: 's1', url: 'https://x/p1', result });
	assert.equal(record.kind, 'dom-engine-audit');
	assert.equal(record.runId, 'r1');
	assert.equal(record.projectId, 'p1');
	assert.equal(record.scenarioId, 's1');
	assert.equal(record.url, 'https://x/p1');
	assert.deepEqual(record.moduleIds, ['snapshot', 'css_layout']);
	assert.equal(record.status, 'completed');
	assert.deepEqual(record.modules, result.modules);
	assert.equal(record.durationMs, 120);
	assert.ok(record.recordedAt, 'timestamp present');
});

test('domAuditRecord: orphan prevention — invalid results persist nothing', () => {
	assert.equal(domAuditRecord({ runId: 'r', projectId: '', scenarioId: 's', url: 'u', result: null }), null, 'null result');
	assert.equal(domAuditRecord({ runId: 'r', projectId: '', scenarioId: 's', url: 'u', result: {} }), null, 'no module statuses');
	assert.equal(domAuditRecord({ runId: 'r', projectId: '', scenarioId: 's', url: 'u', result: { modules: [] } }), null, 'array modules (invalid)');
	assert.equal(domAuditRecord({ runId: 'r', projectId: '', scenarioId: 's', url: 'u', result: { modules: {}, status: 'skipped' } }), null, 'empty module set (skipped run) — nothing to persist, not noise');
});

test('persistDomAudit: success returns the artifact id', async () => {
	const saved = [];
	const ctx = { saveArtifact: async (text, fileName) => { saved.push({ text, fileName }); return 'A9'; } };
	const record = domAuditRecord({ runId: 'r1', projectId: 'p1', scenarioId: 's 1', url: 'u', result });
	const outcome = await persistDomAudit(ctx, record, 's 1');
	assert.equal(outcome.artifactId, 'A9');
	assert.ok(!outcome.error);
	assert.equal(saved[0].fileName, 'dom-engine-s_1.json', 'scenario id sanitized in the file name');
	assert.equal(JSON.parse(saved[0].text).kind, 'dom-engine-audit');
});

test('persistDomAudit: cap (null artifactId) and throw are honest errors', async () => {
	const record = domAuditRecord({ runId: 'r', projectId: '', scenarioId: 's', url: 'u', result });
	const capped = await persistDomAudit({ saveArtifact: async () => null }, record, 's');
	assert.ok(!capped.artifactId);
	assert.ok(/artifact limit/.test(capped.error), capped.error);
	const threw = await persistDomAudit({ saveArtifact: async () => { throw new Error('disk full'); } }, record, 's');
	assert.ok(!threw.artifactId);
	assert.ok(/disk full/.test(threw.error), threw.error);
	const noChannel = await persistDomAudit({}, record, 's');
	assert.ok(/no artifact channel/.test(noChannel.error));
	const noRecord = await persistDomAudit({ saveArtifact: async () => 'x' }, null, 's');
	assert.ok(/no record to persist/.test(noRecord.error), noRecord.error);
});

test('degradedStatus: completed scan + failed persistence → partially-completed, never silently completed', () => {
	const d = degradedStatus(result, { error: 'the run\'s artifact limit is full' });
	assert.equal(d.status, 'partially-completed');
	assert.ok(/artifact limit/.test(d.reason));
	// Success: status unchanged.
	assert.equal(degradedStatus(result, { artifactId: 'A' }).status, 'completed');
	// Already-partial runs stay honest — persistence failure is appended, no upgrade.
	const partial = degradedStatus({ status: 'partially-completed' }, { error: 'cap' });
	assert.equal(partial.status, 'partially-completed');
	// Failed stays failed; skipped stays skipped.
	assert.equal(degradedStatus({ status: 'failed' }, { error: 'x' }).status, 'failed');
	assert.equal(degradedStatus({ status: 'skipped' }, { skipped: true }).status, 'skipped');
	// Missing result is never 'completed'.
	assert.equal(degradedStatus(null, {}).status, 'failed');
});
