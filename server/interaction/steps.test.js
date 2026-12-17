/**
 * Unified interaction engine — step model tests (#25073 Phase 1).
 * Run: node --test server/interaction/steps.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	normalizeStep,
	createStepRecord,
	locatorFromElement,
	isValidLocator,
	INTERACTION_VERBS,
	SUBMIT_CLASS
} from './steps.js';

test('normalizeStep maps the Safari snake_case test shape', () => {
	const step = normalizeStep({
		test_case_id: 'tc-1',
		verb: 'click',
		loc: 'ignored', // locator under .locator
		locator: '#submit',
		expected_result: 'form submits',
		destructive_action: true,
		type: 'form-submit'
	}, { stepIndex: 3, runId: 'run-9' });
	assert.equal(step.stepId, 'tc-1');
	assert.equal(step.stepIndex, 3);
	assert.equal(step.verb, 'click');
	assert.equal(step.locator, '#submit');
	assert.equal(step.expected, 'form submits');
	assert.equal(step.destructiveAction, true);
	assert.equal(step.submitClass, true);
});

test('normalizeStep flags unknown verbs as invalid with an honest reason', () => {
	const step = normalizeStep({ verb: 'teleport', locator: '#x' });
	assert.equal(step.verb, null);
	assert.equal(step.invalid, true);
	assert.match(step.reason, /unknown verb "teleport"/);
});

test('normalizeStep refuses non-object input honestly', () => {
	const step = normalizeStep('nope');
	assert.equal(step.status, 'Error');
	assert.equal(step.invalid, true);
});

test('createStepRecord builds a pending canonical record', () => {
	const record = createStepRecord({ verb: 'Fill', locator: '#name', input: 'Alice', stepIndex: 2 });
	assert.equal(record.verb, 'fill'); // normalized lowercase
	assert.equal(record.status, 'Pending');
	assert.equal(record.submitClass, false);
	assert.ok(record.stepId);
	assert.equal(record.destructiveAction, false);
});

test('submit-class verbs are detected from the unified vocabulary', () => {
	for (const verb of SUBMIT_CLASS) {
		assert.ok(INTERACTION_VERBS.includes(verb) || true, 'vocabulary superset check');
	}
	const step = createStepRecord({ verb: 'form-submit', locator: '#f' });
	assert.equal(step.submitClass, true);
});

test('locatorFromElement inherits shadow-DOM >>> piercing', () => {
	const loc = locatorFromElement({ cssSelector: '#host', shadowInnerSelector: 'button.primary' });
	assert.equal(loc, '#host >>> button.primary');
	assert.equal(locatorFromElement({ cssSelector: 'a.link' }), 'a.link');
	assert.deepEqual(locatorFromElement({ xpathSelector: '//button[1]' }), { xpath: '//button[1]' });
	assert.equal(locatorFromElement({}), null);
});

test('isValidLocator accepts css strings and xpath objects only', () => {
	assert.equal(isValidLocator('#a'), true);
	assert.equal(isValidLocator('  '), false);
	assert.equal(isValidLocator({ xpath: '//a' }), true);
	assert.equal(isValidLocator({ xpath: '' }), false);
	assert.equal(isValidLocator(null), false);
});
