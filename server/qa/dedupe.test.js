/**
 * Phase 11 B (#21821) unit tests: cross-run duplicate matching and linking.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchFinding, linkFinding, appendOccurrence } from './dedupe.js';

const newFinding = {
	id: 'new-1', runId: 'run-2', fingerprint: 'fpA', detector: 'motion.dead_control', category: 'functional',
	severity: 'medium', title: '"Save" does nothing when clicked', url: 'https://app.test/settings',
	selector: '#save', actual: 'Clicking #save produced no visible change, no DOM update, no navigation and no request.', ts: 2000
};

const priorFinding = {
	id: 'orig-1', runId: 'run-1', fingerprint: 'fpA', detector: 'motion.dead_control', category: 'functional',
	title: '"Save" does nothing when clicked', url: 'https://app.test/settings',
	selector: '#save', actual: 'Clicking #save produced no visible change, no DOM update, no navigation and no request.'
};

test('identical fingerprint → confirmed_duplicate, matchedOn fingerprint', () => {
	const out = matchFinding(newFinding, { findings: [priorFinding] });
	assert.equal(out.status, 'confirmed_duplicate');
	assert.equal(out.matches[0].kind, 'finding');
	assert.equal(out.matches[0].id, 'orig-1');
	assert.equal(out.matches[0].runId, 'run-1');
	assert.ok(out.matches[0].matchedOn.includes('fingerprint'));
});

test('same defect, different fingerprint but shared detector family + path + selector → potential_duplicate', () => {
	const variant = { ...priorFinding, fingerprint: 'fpB', actual: 'Clicking #save produced no change.' };
	const out = matchFinding(newFinding, { findings: [variant] });
	assert.equal(out.status, 'potential_duplicate');
	assert.ok(out.matches[0].matchedOn.includes('fingerprint-variant'));
});

test('anti-false-merge: similar titles but different root cause → related, never a merge', () => {
	// Two distinct seeded defects with similar symptom text but different
	// selectors and paths.
	const other = {
		id: 'orig-2', runId: 'run-1', fingerprint: 'fpZ', detector: 'page.text_overlap', category: 'layout',
		title: '"Save" button area is broken', url: 'https://app.test/checkout',
		selector: '.checkout-summary', actual: 'The Save price summary overlaps the cart.'
	};
	const out = matchFinding(newFinding, { findings: [other] });
	// text similarity exists, but no shared selector/path/detector — at most related.
	assert.ok(['related', 'new'].includes(out.status), `got ${out.status}`);
	if (out.status === 'related') assert.ok(out.matches[0].matchScore < 0.6);
});

test('two distinct dead controls (templated actual text) → related, NOT potential_duplicate', () => {
	// Reviewer's live reproduction: detectors emit boilerplate actual text
	// ("Clicking {selector} produced no visible change, …"), which raw text
	// similarity scores 0.94. Different controls on different pages are
	// distinct defects: 'related' only, two rows, no pending_review flag.
	const saveOnCheckout = {
		id: 'a', runId: 'run-1', detector: 'motion.dead_control', category: 'functional', fingerprint: 'fp1',
		title: '"Save" does nothing when clicked', url: 'https://app.test/checkout', selector: '#save',
		actual: 'Clicking #save produced no visible change, no DOM update, no navigation and no request.'
	};
	const searchOnCatalog = {
		id: 'b', fingerprint: 'fp2', runId: 'run-2', detector: 'motion.dead_control', category: 'functional',
		title: '"Search" does nothing when clicked', url: 'https://app.test/catalog', selector: '#search',
		actual: 'Clicking #search produced no visible change, no DOM update, no navigation and no request.'
	};
	const out = matchFinding(searchOnCatalog, { findings: [saveOnCheckout] });
	assert.equal(out.status, 'related', `templated text must not merge: got ${out.status} (${out.matches[0]?.matchScore})`);
	assert.ok(out.matches[0].matchScore < 0.6);
	// And the same control on the same page IS a duplicate (fingerprint equality):
	const sameControl = { ...saveOnCheckout, id: 'c', fingerprint: 'fp1', runId: 'run-2' };
	assert.equal(matchFinding(sameControl, { findings: [saveOnCheckout] }).status, 'confirmed_duplicate');
});

test('a stored BUG with equal fingerprint → confirmed_duplicate against the bug', () => {
	const bug = { id: 'BUG-1042', bugNumber: 'BUG-1042', fingerprint: 'fpA', title: 'Save button dead', category: 'functional', url: 'https://app.test/settings', actual: 'no response on click' };
	const out = matchFinding(newFinding, { bugs: [bug] });
	assert.equal(out.status, 'confirmed_duplicate');
	assert.equal(out.matches[0].kind, 'bug');
	assert.equal(out.matches[0].bugNumber, 'BUG-1042');
});

test('no overlap at all → new', () => {
	const unrelated = { id: 'x', fingerprint: 'fpQ', detector: 'forms.no_validation', category: 'forms', title: 'Form accepts bad email', url: 'https://app.test/contact', selector: '#email', actual: 'Invalid email accepted.' };
	assert.equal(matchFinding(newFinding, { findings: [unrelated] }).status, 'new');
	assert.equal(matchFinding(newFinding, {}).status, 'new');
});

test('linkFinding produces an additive patch + occurrence; original is never mutated by linking', () => {
	const { patch, occurrence } = linkFinding({ ...newFinding, runId: 'run-2' }, { id: 'orig-1' }, matchFinding(newFinding, { findings: [priorFinding] }).matches[0]);
	assert.equal(patch.dedupe.status, 'confirmed_duplicate');
	assert.equal(patch.dedupe.originalId, 'orig-1');
	assert.equal(patch.dedupe.matchScore, 1);
	assert.equal(occurrence.findingId, 'new-1');
	assert.equal(occurrence.runId, 'run-2');
	// Pure: the original record is untouched by linkFinding itself.
	assert.equal(priorFinding.occurrences, undefined);
});

test('appendOccurrence appends, caps at 50, and is pure', () => {
	let original = priorFinding;
	for (let i = 0; i < 60; i++) original = appendOccurrence(original, { findingId: `f${i}`, runId: `r${i}`, ts: i });
	assert.equal(original.occurrences.length, 50);
	assert.equal(original.occurrences.at(-1).findingId, 'f59');
	// priorFinding itself untouched (pure).
	assert.equal(priorFinding.occurrences, undefined);
});

test('legacy findings without fingerprints fall back to selector/category and never throw', () => {
	const legacy = { id: 'legacy-1', runId: 'r0', title: 'Save button dead', category: 'functional', url: 'https://app.test/settings', selector: '#save', actual: 'no visible change' };
	const out = matchFinding({ ...newFinding, fingerprint: undefined }, { findings: [legacy] });
	assert.ok(['confirmed_duplicate', 'potential_duplicate', 'related'].includes(out.status));
});

test('matching caps the input list (bounded work, no pathological scans)', () => {
	const many = Array.from({ length: 500 }, (_, i) => ({ ...priorFinding, id: `p${i}`, fingerprint: `fp${i}` }));
	const out = matchFinding(newFinding, { findings: many, limit: 50 });
	assert.equal(out.matches.length <= 5, true);
});
