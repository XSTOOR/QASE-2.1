import assert from 'node:assert/strict';
import test from 'node:test';
import { notebookFinding } from './businessOutcomeCase.js';

const session = { id: 'run-1', targetUrl: 'http://127.0.0.1:4010/notes' };
const records = [
	{ id: 'receipt', step: 'receipt', artifactId: 'ART-RECEIPT' },
	{ id: 'saved-list', step: 'afterSave', artifactId: 'ART-SAVED' },
	{ id: 'reloaded-list', step: 'afterReload', artifactId: 'ART-RELOADED' }
];

function failedCase(step, reason) {
	return {
		id: 'case:TC-1',
		state: 'failed',
		businessOutcome: { records, decision: {
			identity: { runId: session.id, attemptId: 'attempt-1' },
			verdict: 'failed', step, reason,
			expected: 'One matching row.', observed: 'The observed list differed.',
			evidenceIds: step === 'afterSave' ? ['receipt', 'saved-list'] : ['receipt', 'saved-list', 'reloaded-list']
		} }
	};
}

test('BO-001 findings link the receipt and the list that established each failure', () => {
	for (const [step, reason, artifactId, label] of [
		['afterSave', 'missing_after_save', 'ART-SAVED', 'View saved list evidence'],
		['afterSave', 'label_mismatch', 'ART-SAVED', 'View saved list evidence'],
		['afterReload', 'duplicate_row', 'ART-RELOADED', 'View reload evidence'],
		['afterReload', 'missing_after_refresh', 'ART-RELOADED', 'View reload evidence']
	]) {
		const result = failedCase(step, reason);
		const finding = notebookFinding(session, result, 100);
		assert.equal(finding.id, 'attempt-1');
		assert.deepEqual(finding.scenarioIds, [result.id]);
		assert.equal(finding.artifactId, artifactId);
		assert.deepEqual(finding.evidenceRefs.map(ref => [ref.artifactId, ref.ref]), [
			['ART-RECEIPT', 'View save receipt'],
			[artifactId, label]
		]);
	}
});

test('BO-001 findings require a verified failure with the linked receipt and list proof', () => {
	for (const state of ['passed', 'blocked', 'inconclusive']) {
		const result = failedCase('afterReload', 'missing_after_refresh');
		result.state = state;
		result.businessOutcome.decision.verdict = state;
		assert.equal(notebookFinding(session, result, 100), undefined);
	}
	const unlinked = failedCase('afterReload', 'missing_after_refresh');
	unlinked.businessOutcome.decision.evidenceIds.pop();
	assert.equal(notebookFinding(session, unlinked, 100), undefined);
});
