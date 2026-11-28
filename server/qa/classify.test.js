/**
 * Phase 11 B (#21821) unit tests: classification rules matrix + severity floors.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyFinding, severityFloor, CONFIDENCE_CLASSES } from './classify.js';

const base = { detector: 'page.text_overlap', category: 'layout', severity: 'medium', confidence: 0.8, title: 'Prices overlap', url: 'https://app.test/pricing', actual: 'Two prices overlap.' };

test('all six classes exist and classifyFinding always returns one', () => {
	assert.equal(CONFIDENCE_CLASSES.length, 6);
	for (const finding of [
		{ ...base, verification: { probability: 0.9, by: 'jev' } },
		{ ...base, verification: { probability: 0.5, by: 'jev' } },
		{ ...base, verification: { probability: 0.2, by: 'jev' } },
		{ ...base, category: 'seo' },
		{ ...base }
	]) {
		const result = classifyFinding(finding, {});
		assert.ok(CONFIDENCE_CLASSES.includes(result.confidenceClass));
		assert.ok(result.severityRationale);
		assert.ok(result.severityRationale.businessImpact.length > 0);
		assert.ok(['none', 'partial', 'full', 'unknown'].includes(result.severityRationale.workaround));
		assert.ok(['reproduced', 'intermittent', 'once'].includes(result.severityRationale.reproducibility));
		assert.equal(result.processingStatus, 'completed');
	}
});

test('high verifier probability with clean environment → verified_defect', () => {
	const result = classifyFinding({ ...base, verification: { probability: 0.9, by: 'jev', reason: 'clear overlap' } }, { targetReachable: true });
	assert.equal(result.confidenceClass, 'verified_defect');
});

test('a 4xx/5xx on the base URL or unreachable target → environment_issue, never verified_defect', () => {
	const unreachable = classifyFinding({ ...base, verification: { probability: 0.95, by: 'jev' } }, { targetReachable: false });
	assert.equal(unreachable.confidenceClass, 'environment_issue');
	const serverError = classifyFinding({ ...base, verification: { probability: 0.95, by: 'jev' } }, { baseHttpStatus: 503 });
	assert.equal(serverError.confidenceClass, 'environment_issue');
	const notFound = classifyFinding({ ...base, verification: { probability: 0.95, by: 'jev' } }, { baseHttpStatus: 404 });
	assert.equal(notFound.confidenceClass, 'environment_issue');
	// a healthy 200 base: no environment signal
	const healthy = classifyFinding({ ...base, verification: { probability: 0.95, by: 'jev' } }, { baseHttpStatus: 200, targetReachable: true });
	assert.equal(healthy.confidenceClass, 'verified_defect');
	const envDetector = classifyFinding({ ...base, detector: 'page.unreachable', verification: { probability: 0.95, by: 'jev' } }, {});
	assert.equal(envDetector.confidenceClass, 'environment_issue');
});

test('weak verifier probability → inconclusive / potential_defect band', () => {
	const weak = classifyFinding({ ...base, verification: { probability: 0.25, by: 'jev' } }, {});
	assert.equal(weak.confidenceClass, 'inconclusive');
	const mid = classifyFinding({ ...base, verification: { probability: 0.5, by: 'jev' } }, {});
	assert.equal(mid.confidenceClass, 'potential_defect');
});

test('no verifier: high confidence + ≥2 evidence refs or reproduction → verified_defect, else potential_defect', () => {
	const strong = classifyFinding({ ...base, confidence: 0.9, evidenceRefs: [{ id: 'net-1' }, { id: 'console-1' }] }, {});
	assert.equal(strong.confidenceClass, 'verified_defect');
	const reproduced = classifyFinding({ ...base, confidence: 0.9 }, { viewports: 2 });
	assert.equal(reproduced.confidenceClass, 'verified_defect');
	const plain = classifyFinding({ ...base, confidence: 0.6 }, {});
	assert.equal(plain.confidenceClass, 'potential_defect');
});

test('info severity or advisory category → informational', () => {
	const info = classifyFinding({ ...base, severity: 'info' }, {});
	assert.equal(info.confidenceClass, 'informational');
	const seo = classifyFinding({ ...base, category: 'seo' }, {});
	assert.equal(seo.confidenceClass, 'informational');
});

test('explicit expected-behavior marker → expected_behavior', () => {
	const expected = classifyFinding({ ...base, data: { expectedBehavior: true } }, {});
	assert.equal(expected.confidenceClass, 'expected_behavior');
});

test('severityRationale describes impact, not the error type', () => {
	const result = classifyFinding({ ...base, severity: 'critical' }, {});
	assert.ok(result.severityRationale.businessImpact.includes('Blocks'));
	assert.ok(result.severityRationale.userImpact.includes('stopped'));
	assert.ok(result.severityRationale.affectedWorkflows.length <= 120);
	// The reason cites the actual decision inputs.
	assert.ok(result.severityRationale.reason.includes('detector confidence'));
});

test('severity floor: verified defect, no/partial workaround, core category', () => {
	assert.equal(severityFloor({ confidenceClass: 'verified_defect', workaround: 'none', category: 'forms' }), 'high');
	assert.equal(severityFloor({ confidenceClass: 'verified_defect', workaround: 'partial', category: 'navigation' }), 'medium');
	assert.equal(severityFloor({ confidenceClass: 'verified_defect', workaround: 'full', category: 'forms' }), undefined);
	assert.equal(severityFloor({ confidenceClass: 'potential_defect', workaround: 'none', category: 'forms' }), undefined);
	assert.equal(severityFloor({ confidenceClass: 'verified_defect', workaround: 'none', category: 'seo' }), undefined);
});

test('classification is pure: the input finding is never mutated', () => {
	const finding = { ...base, verification: { probability: 0.9, by: 'jev' } };
	const before = JSON.stringify(finding);
	classifyFinding(finding, {});
	assert.equal(JSON.stringify(finding), before);
});
