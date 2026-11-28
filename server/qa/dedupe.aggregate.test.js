/**
 * Phase 11 B (#21821): aggregate-level dedupe (store.js) — two runs with the
 * same defect collapse into one row with occurrences; GET /api/findings shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregateSessionFindings } from '../store.js';

const originalRun = {
	id: 'run-1', mode: 'qa', title: 'First run', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test',
	findings: [{
		id: 'f-orig', title: '"Save" does nothing when clicked', severity: 'medium', category: 'functional',
		url: 'https://app.test/settings', status: 'open', fingerprint: 'fpA', ts: 1000,
		expected: 'a', actual: 'b', steps: [], evidence: 'e',
		occurrences: [{ findingId: 'f-dup', runId: 'run-2', ts: 2000 }],
		detection: { confidenceClass: 'verified_defect' }
	}]
};

const duplicateRun = {
	id: 'run-2', mode: 'qa', title: 'Second run', status: 'done', ownerUserId: 'u1', targetUrl: 'https://app.test',
	findings: [{
		id: 'f-dup', title: '"Save" does nothing when clicked', severity: 'medium', category: 'functional',
		url: 'https://app.test/settings', status: 'open', fingerprint: 'fpA', ts: 2000,
		expected: 'a', actual: 'b', steps: [], evidence: 'e',
		dedupe: { status: 'confirmed_duplicate', originalId: 'f-orig', matchedOn: ['fingerprint'], matchScore: 1, linkedAt: 2001 }
	}]
};

test('confirmed duplicate collapses into the original; counted once, occurrences surfaced', () => {
	const rows = aggregateSessionFindings([originalRun, duplicateRun], { ownerUserId: 'u1' });
	const saveRows = rows.filter(row => row.title.includes('Save'));
	assert.equal(saveRows.length, 1, `expected 1 row, got ${saveRows.length}`);
	assert.equal(saveRows[0].id, 'f-orig');
	assert.ok(saveRows[0].occurrences >= 2, `expected occurrences ≥2, got ${saveRows[0].occurrences}`);
	assert.deepEqual(saveRows[0].runIds, ['run-1', 'run-2']);
	// new fields are surfaced for the UI
	assert.equal(saveRows[0].fingerprint, 'fpA');
	assert.equal(saveRows[0].detection.confidenceClass, 'verified_defect');
});

test('dedupe off → both rows returned (legacy behavior preserved)', () => {
	const rows = aggregateSessionFindings([originalRun, duplicateRun], { ownerUserId: 'u1', dedupe: false });
	assert.equal(rows.filter(row => row.title.includes('Save')).length, 2);
});

test('potential duplicates do NOT collapse (never auto-merged)', () => {
	const potential = {
		...duplicateRun, id: 'run-3',
		findings: [{ ...duplicateRun.findings[0], id: 'f-pot', dedupe: { status: 'potential_duplicate', originalId: 'f-orig', matchScore: 0.7 } }]
	};
	const rows = aggregateSessionFindings([originalRun, potential], { ownerUserId: 'u1' });
	assert.equal(rows.filter(row => row.title.includes('Save')).length, 2);
});

test('runId filter keeps working with dedupe on (single-run views unchanged)', () => {
	const rows = aggregateSessionFindings([originalRun, duplicateRun], { ownerUserId: 'u1', runId: 'run-2' });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'f-dup');
});

test('legacy rows without dedupe metadata aggregate identically to before', () => {
	const legacy = {
		id: 'run-9', mode: 'qa', title: 'old', status: 'done', ownerUserId: 'u1', targetUrl: 'https://x.test',
		findings: [{ id: 'f-old', title: 'old defect', severity: 'low', category: 'seo', url: 'https://x.test/', status: 'fixed', statusTs: 5, statusNote: 'n', expected: 'a', actual: 'b', steps: [], evidence: 'e', ts: 10 }]
	};
	const rows = aggregateSessionFindings([legacy], { ownerUserId: 'u1' });
	assert.equal(rows.length, 1);
	assert.equal(rows[0].occurrences, undefined);
});
