import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RULE_TO_CRITERIA, SC_LEVELS, parseAxeTag, wcagFor, crossCheckWcag, criteriaFromAxeTags, mapWcagCriteria, NO_CONFORMANCE_CLAIM, WCAG_PRINCIPLES } from './wcag.js';
import { severityFor, classifyFor, CLASSES, priorityOf } from './classify.js';

// ---------------------------------------------------------------------------
// wcag.js — table integrity
// ---------------------------------------------------------------------------

test('wcag: every curated criterion cites a real SC with consistent metadata', () => {
	const levels = new Set(['A', 'AA', 'AAA']);
	const principles = new Set(['perceivable', 'operable', 'understandable', 'robust']);
	for (const [rule, criteria] of Object.entries(RULE_TO_CRITERIA)) {
		for (const c of criteria) {
			const known = SC_LEVELS[c.sc];
			assert.ok(known, `${rule} cites SC ${c.sc} missing from SC_LEVELS — no invented refs`);
			assert.equal(c.title, known.title);
			assert.equal(c.level, known.level);
			assert.ok(levels.has(known.level));
			assert.ok(principles.has(known.principle));
			assert.ok(['2.0', '2.1', '2.2'].includes(c.version));
		}
	}
});

test('wcag: principles are the four official ones', () => {
	assert.deepEqual(WCAG_PRINCIPLES.map(p => p.name), ['perceivable', 'operable', 'understandable', 'robust']);
});

test('wcag: spot checks match published WCAG (no invented metadata)', () => {
	assert.equal(SC_LEVELS['2.1.2'].title, 'No Keyboard Trap');
	assert.equal(SC_LEVELS['2.1.2'].level, 'A');
	assert.equal(SC_LEVELS['2.1.2'].principle, 'operable');
	assert.equal(SC_LEVELS['2.4.1'].title, 'Bypass Blocks');
	assert.equal(SC_LEVELS['2.4.7'].title, 'Focus Visible');
	assert.equal(SC_LEVELS['2.4.7'].level, 'AA');
	assert.equal(SC_LEVELS['4.1.2'].title, 'Name, Role, Value');
	assert.equal(SC_LEVELS['1.1.1'].title, 'Non-text Content');
});

test('wcag: known criterion SCs are not marked unknown', () => {
	const { wcag, notes } = criteriaFromAxeTags(['wcag412', 'wcag2a']);
	assert.equal(wcag.length, 1);
	assert.equal(wcag[0].sc, '4.1.2');
	assert.equal(wcag[0].level, 'A');
	assert.equal(wcag[0].title, 'Name, Role, Value');
	assert.equal(notes.length, 0);
});

test('wcag: unknown SC-shaped tags are kept and reported, never guessed', () => {
	const { wcag, notes } = criteriaFromAxeTags(['wcag999']);
	assert.equal(wcag.length, 1);
	assert.equal(wcag[0].sc, '9.9.9');
	assert.equal(wcag[0].level, null);
	assert.equal(notes.length, 1);
	assert.ok(notes[0].includes('not in QASE\'s curated catalog'));
});

test('wcag: best-practice rules carry empty criteria (no invented mapping)', () => {
	assert.deepEqual(RULE_TO_CRITERIA['names.duplicate_ambiguous'], []);
	assert.deepEqual(RULE_TO_CRITERIA['aria.redundant_with_native'], []);
	assert.deepEqual(RULE_TO_CRITERIA['headings.section_without_heading'], []);
	assert.deepEqual(RULE_TO_CRITERIA['landmarks.incorrectly_nested'], []);
});

test('wcag: mapWcagCriteria deep-copies (curated table never mutated)', () => {
	const [mapped] = mapWcagCriteria([{ rule: 'keyboard.trap', data: { ruleId: 'keyboard.trap' } }]);
	assert.equal(mapped.wcag[0].sc, '2.1.2');
	mapped.wcag[0].sc = '9.9.9';
	assert.equal(RULE_TO_CRITERIA['keyboard.trap'][0].sc, '2.1.2');
});

test('wcag: unmapped rule gets empty wcag + honest note', () => {
	const [mapped] = mapWcagCriteria([{ rule: 'totally.unknown_rule', data: { ruleId: 'totally.unknown_rule' } }]);
	assert.deepEqual(mapped.wcag, []);
	assert.match(mapped.data.wcagNote, /no curated WCAG mapping/);
});

// ---------------------------------------------------------------------------
// wcag.js — axe tag parsing
// ---------------------------------------------------------------------------

test('wcag: parseAxeTag parses version tags (no SC)', () => {
	const t = parseAxeTag('wcag2a');
	assert.equal(t.version, '2.0');
	assert.equal(t.sc, null);
	assert.equal(t.level, 'A');
	assert.equal(parseAxeTag('wcag21aa').version, '2.1');
	assert.equal(parseAxeTag('wcag21aa').level, 'AA');
	assert.equal(parseAxeTag('wcag22aa').version, '2.2');
	assert.equal(parseAxeTag('wcag2aaa').level, 'AAA');
});

test('wcag: parseAxeTag parses criterion tags (digits only — level not encoded)', () => {
	assert.equal(parseAxeTag('wcag412').sc, '4.1.2');
	assert.equal(parseAxeTag('wcag412').level, null);
	assert.equal(parseAxeTag('wcag1412').sc, '1.4.12');
	assert.equal(parseAxeTag('wcag111').sc, '1.1.1');
});

test('wcag: parseAxeTag rejects non-WCAG tags', () => {
	assert.equal(parseAxeTag('best-practice'), null);
	assert.equal(parseAxeTag('experimental'), null);
	assert.equal(parseAxeTag('section508'), null);
	assert.equal(parseAxeTag('cat.name-role-value'), null);
	assert.equal(parseAxeTag(''), null);
	assert.equal(parseAxeTag(null), null);
});

// ---------------------------------------------------------------------------
// wcag.js — wcagFor / crossCheck (back-compat API)
// ---------------------------------------------------------------------------

test('wcagFor: custom rule returns curated criteria', () => {
	const out = wcagFor({ rule: 'keyboard.trap', data: { ruleId: 'keyboard.trap' } });
	assert.equal(out.wcag.length, 1);
	assert.equal(out.wcag[0].sc, '2.1.2');
	assert.equal(out.note, undefined);
});

test('wcagFor: unknown rule returns empty + honest note', () => {
	const out = wcagFor({ rule: 'names.duplicate_ambiguous', data: { ruleId: 'names.duplicate_ambiguous' } });
	assert.equal(out.wcag.length, 0);
	assert.ok(out.note.includes('no curated WCAG mapping'));
});

test('crossCheckWcag: notes for uncovered axe tags; version tags never note', () => {
	const findings = [
		{ rule: 'names.button_unnamed', data: { ruleId: 'names.button_unnamed', axeTags: ['wcag2a', 'wcag247'] } }
	];
	const { wcag, notes } = crossCheckWcag(findings);
	assert.ok(wcag.some(c => c.sc === '4.1.2' && c.source === 'curated'));
	assert.ok(wcag.some(c => c.sc === '2.4.7' && c.source === 'axe-tag'));
	assert.ok(notes.some(n => n.includes('wcag247')), JSON.stringify(notes));
	assert.ok(notes.every(n => !n.includes('wcag2a ')), 'version-only tag must not produce a note');
});

test('crossCheckWcag: unmapped custom rule produces a note, no criteria', () => {
	const { wcag, notes } = crossCheckWcag([{ rule: 'landmarks.incorrectly_nested', data: { ruleId: 'landmarks.incorrectly_nested' } }]);
	assert.equal(wcag.length, 0);
	assert.ok(notes[0].includes('no curated WCAG mapping'));
});

test('wcag: NO_CONFORMANCE_CLAIM exists so reports cannot claim conformance', () => {
	assert.match(NO_CONFORMANCE_CLAIM.disclaimer, /NOT a certification/);
});

// ---------------------------------------------------------------------------
// classify.js (single-finding back-compat API)
// ---------------------------------------------------------------------------

test('classify: severity floor for keyboard.trap is critical', () => {
	const s = severityFor({ rule: 'keyboard.trap', classification: 'verified_violation', data: { ruleId: 'keyboard.trap', sources: ['playwright'] } });
	assert.equal(s, 'critical');
});

test('classify: axe impact can RAISE severity but never LOWER it', () => {
	const s1 = severityFor({ rule: 'forms.field_unlabeled', classification: 'potential_violation', data: { ruleId: 'forms.field_unlabeled', sources: ['axe'], axeImpact: 'minor', axeStatus: 'violation' } });
	assert.equal(s1, 'high');
	const s2 = severityFor({ rule: 'images.alt_missing', classification: 'potential_violation', data: { ruleId: 'images.alt_missing', sources: ['axe'], axeImpact: 'critical', axeStatus: 'violation' } });
	assert.equal(s2, 'critical');
	const s3 = severityFor({ rule: 'images.alt_missing', classification: 'potential_violation', data: { ruleId: 'images.alt_missing', sources: ['custom'] } });
	assert.equal(s3, 'medium');
});

test('classify: best_practice/informational/inconclusive are capped at medium', () => {
	const s = severityFor({ rule: 'landmarks.no_main', classification: 'best_practice', severity: 'critical', data: { ruleId: 'landmarks.no_main', sources: ['custom'] } });
	assert.equal(s, 'medium');
	const s2 = severityFor({ rule: 'names.duplicate_ambiguous', classification: 'informational', data: { ruleId: 'names.duplicate_ambiguous', sources: ['custom'] } });
	assert.equal(s2, 'low');
	const s3 = severityFor({ rule: 'axe.color-contrast', classification: 'inconclusive', severity: 'low', data: { ruleId: 'axe.color-contrast', sources: ['axe'], axeStatus: 'incomplete' } });
	assert.equal(s3, 'low');
});

test('classify: classifyFor honors the five classes and defaults safely', () => {
	for (const c of CLASSES) {
		// classifyFindings re-derives; the back-compat wrapper routes through
		// it, so the enum membership is the contract here.
		assert.ok(['verified_violation', 'potential_violation', 'best_practice', 'informational', 'inconclusive'].includes(c));
	}
	assert.equal(classifyFor({ data: { sources: ['axe'], axeStatus: 'violation' } }), 'potential_violation');
	assert.equal(classifyFor({ data: { sources: ['axe'], axeStatus: 'incomplete' } }), 'inconclusive');
});

test('classify: priority ordering critical < high < medium < low', () => {
	assert.ok(priorityOf('critical') < priorityOf('high'));
	assert.ok(priorityOf('high') < priorityOf('medium'));
	assert.ok(priorityOf('medium') < priorityOf('low'));
});
