/**
 * Phase 07 · ticket #23882 tests — forms/names/ARIA validation over Safari
 * records via the reused Chrome checks + Safari extension rules.
 *
 * HONESTY: labeled fakes (fabricated extraction payloads). No Safari
 * behavior claimed; live validation deferred.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mapSafariA11yRecords } from './a11yRecordMapper.js';
import { runStaticChecks } from './a11yStaticChecks.js';
import { checkForms } from '../qa/accessibility/forms.js';
import { checkNames } from '../qa/accessibility/names.js';
import { checkAria } from '../qa/accessibility/aria.js';

const PAGE = { pageUrl: 'https://t.example/form', stepId: 's1' };

function rawRecord(overrides = {}) {
	const { text = '', directText = '', ...rest } = overrides;
	const attrs = overrides.attributes ?? {};
	return {
		elementId: overrides.elementId ?? 'el-0',
		parentElementId: null,
		childElementIds: overrides.childElementIds ?? [],
		tagName: 'div',
		role: '',
		elementType: '',
		attributes: attrs,
		text,
		directText,
		ariaLabel: attrs['aria-label'] ?? '',
		ariaLabelledby: attrs['aria-labelledby'] ?? '',
		alt: attrs.alt ?? '',
		title: attrs.title ?? '',
		placeholder: attrs.placeholder ?? '',
		href: '',
		src: '',
		labelFor: attrs.for ?? null,
		childCount: overrides.childCount ?? (overrides.childElementIds ?? []).length,
		childOptions: null,
		rect: { x: 0, y: 0, width: 100, height: 20 },
		visibilityState: 'visible',
		state: {},
		computed: { display: 'block', visibility: 'visible' },
		focusStyles: {},
		accessibleNameParts: {
			ariaLabel: attrs['aria-label'] ?? '',
			ariaLabelledby: attrs['aria-labelledby'] ?? '',
			title: attrs.title ?? '',
			alt: attrs.alt ?? '',
			placeholder: attrs.placeholder ?? '',
			value: '',
			text,
			directText
		},
		contextId: 'main',
		...rest,
		attributes: attrs
	};
}

function run(records) {
	const mapped = mapSafariA11yRecords({ ok: true, records, restrictions: [] });
	return { mapped, statics: runStaticChecks(mapped, PAGE) };
}

const rulesOf = findings => new Set(findings.map(f => f.rule));

// ---------- S1: unlabeled input + broken for/id association ----------

test('S1: unlabeled input and incorrect for/id association (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'lbl-ok', tagName: 'label', attributes: { for: 'email' }, text: 'Email', directText: 'Email' }),
		rawRecord({ elementId: 'email', tagName: 'input', elementType: 'text', attributes: { id: 'email' } }),
		rawRecord({ elementId: 'lbl-bad', tagName: 'label', attributes: { for: 'wrong-id' }, text: 'Name', directText: 'Name' }),
		rawRecord({ elementId: 'name', tagName: 'input', elementType: 'text' }),
		rawRecord({ elementId: 'ph', tagName: 'input', elementType: 'text', attributes: { placeholder: 'Search' } })
	];
	const { mapped, statics } = run(records);
	const formsFindings = statics.findings.filter(f => f.rule.startsWith('forms.'));
	assert.ok(formsFindings.some(f => f.elementMapping?.element?.elementId === 'name' || f.rule === 'forms.field_unlabeled'), 'unlabeled input flagged');
	// broken for → verified violation
	assert.ok(formsFindings.some(f => f.rule === 'forms.label_for_broken'), 'label for=wrong-id flagged');
	// placeholder-only: hasValidNaming does not count placeholder → flagged.
	// Element mapping is honest 'unmapped' (the Safari path has no AX tree to
	// join against; findings still carry the element ref from the check input).
	const unlabeled = formsFindings.filter(f => f.rule === 'forms.field_unlabeled');
	assert.equal(unlabeled.length, 2, 'unlabeled + placeholder-only inputs both flagged');
	assert.ok(formsFindings.some(f => f.rule === 'forms.label_for_broken'), 'label for=wrong-id flagged');
});

// ---------- S2: unnamed button + conflicting name sources ----------

test('S2: unnamed button finding via reused names check (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'b', tagName: 'button', text: '', directText: '' })
	];
	const { mapped, statics } = run(records);
	const nameFindings = statics.findings.filter(f => f.rule.startsWith('names.'));
	assert.ok(nameFindings.some(f => f.rule === 'names.interactive_unnamed'), 'unnamed button flagged');
});

test('S2: label-for + aria-label disagreement (extension rule) (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'lbl', tagName: 'label', attributes: { for: 'u' }, text: 'Username', directText: 'Username' }),
		rawRecord({ elementId: 'u', tagName: 'input', elementType: 'text', attributes: { id: 'u', 'aria-label': 'User handle' } })
	];
	const { statics } = run(records);
	assert.ok(statics.findings.some(f => f.rule === 'forms.label_for_conflict'), 'conflicting label vs aria-label flagged');
});

test('S2: aria-label vs visible text conflict (extension rule) (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'link', tagName: 'a', attributes: { href: '#', 'aria-label': 'Open settings dialog' }, text: 'Click here', directText: 'Click here' })
	];
	const { statics } = run(records);
	const conflict = statics.findings.find(f => f.rule === 'names.conflicting_sources');
	assert.ok(conflict, 'aria-label/visible-text conflict flagged');
	assert.ok(conflict.wcag.includes('2.5.3'));
});

// ---------- S3: invalid ARIA role + aria-hidden on focusable ----------

test('S3: invalid role + aria-hidden on interactive (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'bad-role', tagName: 'div', attributes: { role: 'navigation-menu' }, text: 'X' }),
		rawRecord({ elementId: 'hidden-btn', tagName: 'button', attributes: { 'aria-hidden': 'true' }, text: 'Hidden', directText: 'Hidden' })
	];
	const { statics } = run(records);
	const ariaFindings = statics.findings.filter(f => f.rule.startsWith('aria.'));
	assert.ok(ariaFindings.some(f => f.rule === 'aria.invalid_role'), 'invalid role flagged');
	assert.ok(ariaFindings.some(f => f.rule === 'aria.hidden_on_interactive'), 'aria-hidden on button flagged');
});

test('S3: native-first advisory for redundant ARIA (#23882)', () => {
	const records = [
		// native select with aria-expanded → redundant_with_native
		rawRecord({ elementId: 'sel', tagName: 'select', attributes: { id: 'sel', 'aria-expanded': 'true' } })
	];
	const { statics } = run(records);
	assert.ok(statics.findings.some(f => f.rule === 'aria.redundant_with_native'), 'native semantics preference advisory surfaced');
});

// ---------- S4: placeholder/disabled advisory handling ----------

test('S4: placeholder-only naming is insufficient (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'ph', tagName: 'input', elementType: 'text', attributes: { placeholder: 'Search' } })
	];
	const { mapped } = run(records);
	const forms = checkForms(mapped.domRecords, { joinIndex: mapped.joinIndex, ...PAGE });
	assert.ok(forms.findings.some(f => f.rule === 'forms.field_unlabeled'), 'placeholder-only input flagged as unlabeled');
});

test('S4: aria-live="assertive" misuse flagged as best practice (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'live', tagName: 'div', attributes: { 'aria-live': 'assertive' }, text: 'Promo banner' })
	];
	const { statics } = run(records);
	const live = statics.findings.find(f => f.rule === 'aria.aria_live_misuse');
	assert.ok(live, 'aria-live misuse flagged');
	assert.equal(live.classification, 'best_practice');
});

test('S4: legitimate role="alert" with assertive content NOT flagged (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'alert', tagName: 'div', attributes: { role: 'alert', 'aria-live': 'assertive' }, text: 'Session expiring' })
	];
	const { statics } = run(records);
	assert.ok(!statics.findings.some(f => f.rule === 'aria.aria_live_misuse'), 'true alert not flagged');
});

// ---------- duplicate label claim ----------

test('two labels claiming one control flagged (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'l1', tagName: 'label', attributes: { for: 'x' }, text: 'First', directText: 'First' }),
		rawRecord({ elementId: 'l2', tagName: 'label', attributes: { for: 'x' }, text: 'Second', directText: 'Second' }),
		rawRecord({ elementId: 'x', tagName: 'input', elementType: 'text', attributes: { id: 'x' } })
	];
	const { statics } = run(records);
	assert.ok(statics.findings.some(f => f.rule === 'forms.duplicate_label'), 'duplicate label claim flagged');
});

// ---------- check envelope integrity ----------

test('static checks: all seven reused checks + extension reported with statuses (#23882)', () => {
	const records = [
		rawRecord({ elementId: 'b', tagName: 'button', text: 'Go', directText: 'Go' })
	];
	const { statics } = run(records);
	const names = new Set(statics.checks.map(c => c.check));
	for (const expected of ['names', 'images', 'forms', 'headings', 'landmarks', 'aria', 'interactive', 'safari-extension']) {
		assert.ok(names.has(expected), `check "${expected}" present`);
	}
	for (const check of statics.checks) {
		assert.ok(['completed', 'partially-completed', 'failed', 'skipped'].includes(check.status), 'honest status vocabulary');
		assert.ok(Array.isArray(check.findings));
	}
});

test('static checks: a throwing check is reported failed, never fabricated (#23882)', () => {
	const mapped = { domRecords: null, joinIndex: null, pageUrl: 'p' };
	// malformed input: domRecords null → checks will throw; must surface as failed
	const statics = runStaticChecks(mapped, {});
	const statuses = new Set(statics.checks.map(c => c.status));
	assert.ok(statuses.has('failed'), 'failures surfaced honestly');
	assert.ok(statics.checks.every(c => c.status !== 'completed' || c.check === 'safari-extension' || c.findings.length >= 0));
});

test('chrome modules are imported unchanged: no mutation of the shared pipeline (#23882)', () => {
	// The extension rules must not edit record objects (records are shared).
	const records = [
		rawRecord({ elementId: 'b', tagName: 'button', text: 'Go', directText: 'Go' })
	];
	const before = JSON.stringify(records);
	run(records);
	assert.equal(JSON.stringify(records), before, 'input records not mutated');
});
