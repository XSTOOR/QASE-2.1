'use strict';
/**
 * Phase 06.1 — seven-status detection taxonomy unit tests.
 *
 * Verifies the mapping layer over LAYOUT_CLASS: every status is from the
 * documented vocabulary, Verified Defect requires confirmatory evidence,
 * unknown inputs degrade honestly, human-review statuses pass through, and
 * the status round-trips through the findingCandidate shape.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	LAYOUT_CLASS,
	LAYOUT_DETECTION_STATUS,
	detectionStatusFor,
} from './classify.js';
import { candidate } from '../qa/findings.js';

test('the seven documented statuses are exposed in order', () => {
	assert.deepEqual(LAYOUT_DETECTION_STATUS, [
		'Detected',
		'Potential Issue',
		'Requires Verification',
		'Verified Defect',
		'False Positive',
		'Expected Behavior',
		'Not Reproducible',
	]);
});

test('Verified Layout Defect maps to Verified Defect when evidence confirms', () => {
	const status = detectionStatusFor({ class: LAYOUT_CLASS.VERIFIED_DEFECT, evidence: { hitTest: true } });
	assert.equal(status, 'Verified Defect');
});

test('Verified class WITHOUT confirmatory evidence degrades honestly to Potential Issue', () => {
	const status = detectionStatusFor({ class: LAYOUT_CLASS.VERIFIED_DEFECT, evidence: {} });
	assert.equal(status, 'Potential Issue');
});

test('Potential Layout Defect maps to Potential Issue', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.POTENTIAL_DEFECT }), 'Potential Issue');
});

test('Expected Behavior maps through unchanged', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.EXPECTED_BEHAVIOR }), 'Expected Behavior');
});

test('Informational maps to Detected (observation, no claim)', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.INFORMATIONAL }), 'Detected');
});

test('Inconclusive maps to Requires Verification (insufficient evidence)', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.INCONCLUSIVE }), 'Requires Verification');
});

test('unknown class degrades to Potential Issue, never a fabricated status', () => {
	assert.equal(detectionStatusFor({ class: 'some-future-rule-class' }), 'Potential Issue');
	assert.equal(detectionStatusFor({}), 'Potential Issue');
	assert.equal(detectionStatusFor(null), 'Potential Issue');
});

test('human-review statuses pass through unchanged (never invented, never overwritten)', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.POTENTIAL_DEFECT, detectionStatus: 'False Positive' }), 'False Positive');
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.VERIFIED_DEFECT, evidence: { hitTest: true }, detectionStatus: 'Not Reproducible' }), 'Not Reproducible');
});

test('a status that is not in the vocabulary is ignored (falls back to mapping)', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.POTENTIAL_DEFECT, detectionStatus: 'Definitely Broken' }), 'Potential Issue');
});

test('classification object shape (engine records) maps the same as raw class', () => {
	const finding = { classification: { class: LAYOUT_CLASS.VERIFIED_DEFECT }, evidence: { geometry: true } };
	assert.equal(detectionStatusFor(finding), 'Verified Defect');
});

test('baseline evidence also confirms a Verified Defect status', () => {
	assert.equal(detectionStatusFor({ class: LAYOUT_CLASS.VERIFIED_DEFECT, evidence: { baseline: true } }), 'Verified Defect');
});

test('status round-trips through the findingCandidate shape (data.detectionStatus)', () => {
	const result = candidate({
		source: 'detector',
		detector: 'layout:overlapping-interactive',
		category: 'layout',
		severity: 'high',
		title: 'Buttons overlap',
		data: { rule: 'overlapping-interactive', detectionStatus: 'Verified Defect', classification: 'Verified Layout Defect' },
	});
	assert.ok(result);
	assert.equal(result.data.detectionStatus, 'Verified Defect');
	assert.equal(result.data.classification, 'Verified Layout Defect');
});

test('every mapped status is from the documented vocabulary', () => {
	const all = Object.keys(LAYOUT_CLASS).map(key => LAYOUT_CLASS[key]);
	for (const cls of all) {
		const status = detectionStatusFor({ class: cls, evidence: { hitTest: true } });
		assert.ok(LAYOUT_DETECTION_STATUS.includes(status), `${cls} → ${status} must be documented`);
	}
});
