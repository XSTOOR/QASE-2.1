/**
 * Classification & severity tests (Phase 6, Ticket 5 — Req 15 + §3).
 * Dedicated suite covering the classify.js decision table, including the
 * branches the engine path exercises and the previously untested
 * more-severe-provisional path.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyFindings, classifyFor, severityFor, priorityOf, CLASSES, SEVERITIES } from './classify.js';

const finding = (over = {}) => ({
	rule: 'images.alt_missing',
	severity: 'medium',
	data: { sources: ['custom'], ruleId: 'images.alt_missing' },
	...over
});

test('classify: the five classes and four severities are exported', () => {
	assert.deepEqual(CLASSES, ['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive']);
	assert.deepEqual(SEVERITIES, ['critical', 'high', 'medium', 'low']);
});

test('classify: custom defect default is potential_violation', () => {
	const [out] = classifyFindings([finding()]);
	assert.equal(out.classification, 'potential_violation');
	assert.equal(out.severity, 'medium'); // reasoned floor for alt_missing
});

test('classify: axe violation is always potential_violation (axe cannot judge context)', () => {
	const [out] = classifyFindings([finding({ rule: 'axe.button-name', data: { sources: ['axe'], ruleId: 'axe.button-name', axeStatus: 'violations' } })]);
	assert.equal(out.classification, 'potential_violation');
});

test('classify: axe incomplete is inconclusive', () => {
	const [out] = classifyFindings([finding({ rule: 'axe.color-contrast', data: { sources: ['axe'], ruleId: 'axe.color-contrast', axeStatus: 'incomplete' } })]);
	assert.equal(out.classification, 'inconclusive');
});

test('classify: verified_violation requires playwright interaction on an interaction-verifiable rule', () => {
	const [out] = classifyFindings([finding({ rule: 'keyboard.trap', data: { sources: ['playwright'], ruleId: 'keyboard.trap' } })]);
	assert.equal(out.classification, 'verified_violation');
	assert.equal(out.severity, 'critical');
});

test('classify: a static source claiming a verifiable rule is downgraded to potential', () => {
	const [out] = classifyFindings([finding({ rule: 'keyboard.trap', data: { sources: ['custom'], ruleId: 'keyboard.trap' } })]);
	assert.equal(out.classification, 'potential_violation');
});

test('classify: advisory rules are informational', () => {
	const [out] = classifyFindings([finding({ rule: 'headings.level_jump', data: { sources: ['custom'], ruleId: 'headings.level_jump' } })]);
	assert.equal(out.classification, 'informational');
});

test('classify: best-practice rules are best_practice', () => {
	const [out] = classifyFindings([finding({ rule: 'landmarks.no_main', data: { sources: ['custom'], ruleId: 'landmarks.no_main' } })]);
	assert.equal(out.classification, 'best_practice');
});

test('classify: advisory classes cap severity at medium (never critical/high)', () => {
	const [out] = classifyFindings([finding({ rule: 'headings.level_jump', severity: 'critical', data: { sources: ['custom'], ruleId: 'headings.level_jump' } })]);
	assert.equal(out.severity, 'medium');
});

test('classify: a MORE-severe provisional severity is kept, never silently downgraded', () => {
	const [out] = classifyFindings([finding({ rule: 'images.alt_missing', severity: 'critical', data: { sources: ['custom'], ruleId: 'images.alt_missing' } })]);
	assert.equal(out.severity, 'critical');
	assert.match(out.severityReason, /Provisional critical kept/);
});

test('classify: a LESS-severe provisional loses to the reasoned floor', () => {
	const [out] = classifyFindings([finding({ rule: 'forms.field_unlabeled', severity: 'low', data: { sources: ['custom'], ruleId: 'forms.field_unlabeled' } })]);
	assert.equal(out.severity, 'high'); // reasoned floor
});

test('classify: axe impact can RAISE severity but never LOWER it', () => {
	const raised = classifyFindings([finding({ rule: 'axe.color-contrast', severity: 'medium', data: { sources: ['axe'], ruleId: 'axe.color-contrast', axeImpact: 'serious', axeStatus: 'violations' } })])[0];
	assert.equal(raised.severity, 'high');
	const kept = classifyFindings([finding({ rule: 'axe.color-contrast', severity: 'high', data: { sources: ['axe'], ruleId: 'axe.color-contrast', axeImpact: 'minor', axeStatus: 'violations' } })])[0];
	assert.equal(kept.severity, 'high');
});

test('classify: unmapped defect rules default to medium severity with an honest reason', () => {
	const [out] = classifyFindings([finding({ rule: 'custom.future_rule', data: { sources: ['custom'], ruleId: 'custom.future_rule' } })]);
	assert.equal(out.severity, 'medium');
	assert.match(out.severityReason, /not in the impact table/);
});

test('classify: severityReason is present for every finding', () => {
	for (const rule of ['images.alt_missing', 'keyboard.trap', 'axe.label', 'headings.level_jump']) {
		const [out] = classifyFindings([finding({ rule, data: { sources: ['axe', 'custom', 'playwright'], ruleId: rule, axeStatus: 'violations' } })]);
		assert.ok(typeof out.severityReason === 'string' && out.severityReason.length > 0, `${rule} needs a severityReason`);
	}
});

test('classify: priorityOf orders critical < high < medium < low', () => {
	assert.ok(priorityOf('critical') < priorityOf('high'));
	assert.ok(priorityOf('high') < priorityOf('medium'));
	assert.ok(priorityOf('medium') < priorityOf('low'));
	assert.equal(priorityOf('bogus'), 4);
});

test('classify: single-finding wrappers (classifyFor/severityFor) agree with the list API', () => {
	const f = finding({ rule: 'keyboard.trap', data: { sources: ['playwright'], ruleId: 'keyboard.trap' } });
	assert.equal(classifyFor(f), 'verified_violation');
	assert.equal(severityFor(f), 'critical');
});

test('classify: keyboard.trap severity floor is critical (the review regression case)', () => {
	const [out] = classifyFindings([finding({ rule: 'keyboard.trap', severity: 'low', data: { sources: ['playwright'], ruleId: 'keyboard.trap' } })]);
	assert.equal(out.severity, 'critical');
});
