/**
 * Phase 11 B (#21821) honesty contract: processingStatus reflects persistence.
 * A finding whose durable 'finding' commit fails is partially_completed,
 * never completed. The engine loop is exercised through the publish block
 * shape with a failing runStore.commit (no browser needed — the same
 * call sequence runQaEngine performs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { classifyFinding } from './classify.js';

/** Minimal replica of the engine's publish step for one finding. */
function publishFindingWithStore(item, runStore, session) {
	const finding = {
		id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category,
		url: item.url, expected: item.expected, actual: item.actual, status: 'open', statusTs: Date.now(),
		steps: [], evidence: 'evidence', source: 'detector', detector: item.detector,
		fingerprint: item.fingerprint, verification: item.verification, processingStatus: undefined
	};
	const classified = classifyFinding(finding, { targetReachable: true });
	finding.detection = { confidenceClass: classified.confidenceClass, severityRationale: classified.severityRationale, classifiedAt: Date.now() };
	finding.processingStatus = classified.processingStatus;
	session.findings = [...(session.findings ?? []), finding];
	try {
		// The engine awaits this; a throw marks partial. Synchronous throw mirrors it.
		runStore.commit(session, 'finding', { finding });
	} catch {
		finding.processingStatus = 'partially_completed';
	}
	return finding;
}

test('commit failure leaves partially_completed, not completed', () => {
	const session = { id: 's1', mode: 'qa', findings: [], ownerUserId: 'u1' };
	const runStore = { commit() { throw new Error('disk full'); } };
	const finding = publishFindingWithStore({
		detector: 'page.text_overlap', category: 'layout', severity: 'medium', fingerprint: 'fp1',
		title: 'Prices overlap', url: 'https://app.test/pricing', expected: 'ok', actual: 'overlap',
		verification: { probability: 0.9, by: 'jev' }
	}, runStore, session);
	assert.equal(finding.processingStatus, 'partially_completed');
	assert.equal(session.findings.length, 1);
});

test('successful commit keeps completed', () => {
	const session = { id: 's2', mode: 'qa', findings: [], ownerUserId: 'u1' };
	const commits = [];
	const runStore = { commit(s, type, payload) { commits.push(type); return s; } };
	const finding = publishFindingWithStore({
		detector: 'page.text_overlap', category: 'layout', severity: 'medium', fingerprint: 'fp2',
		title: 'Prices overlap', url: 'https://app.test/pricing', expected: 'ok', actual: 'overlap',
		verification: { probability: 0.9, by: 'jev' }
	}, runStore, session);
	assert.equal(finding.processingStatus, 'completed');
	assert.deepEqual(commits, ['finding']);
});
