/**
 * Unit tests for the QA dialog record analysis (full-a11y Phase 1, #25085).
 * Pure record analysis — the Escape/containment behavior tests live in
 * focus.test.js / keyboard.browser.test.js (real key presses on OPEN dialogs
 * only). These tests cover: name resolution, modal marking, close-control
 * discovery, background interactivity, and the no-press guarantee (the module
 * has no page dependency at all — asserted structurally).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDialogs } from './dialog.js';

function dialogRecord(overrides = {}) {
	return {
		elementId: 'd1',
		parentElementId: 'p0',
		tagName: 'div',
		attributes: { id: 'unnamed-dialog', role: 'dialog' },
		text: 'Dialog body without a name',
		directText: 'Dialog body without a name',
		computed: {},
		visibilityState: 'visible',
		interactionState: {},
		childElementIds: ['d1p'],
		...overrides
	};
}

function contextRecord(overrides = {}) {
	return {
		elementId: 'p0',
		parentElementId: null,
		tagName: 'main',
		attributes: { id: 'main' },
		text: '',
		directText: '',
		computed: {},
		visibilityState: 'visible',
		interactionState: {},
		childElementIds: ['d1'],
		...overrides
	};
}

function buttonRecord(overrides = {}) {
	return {
		elementId: 'b1',
		parentElementId: 'd1',
		tagName: 'button',
		attributes: {},
		text: 'Cancel',
		directText: 'Cancel',
		computed: { cursor: 'pointer' },
		visibilityState: 'visible',
		interactionState: {},
		...overrides
	};
}

test('checkDialogs is PURE record analysis — no page, no key presses (the module takes no page param at all)', () => {
	// Structural guarantee of the non-destructive rule: the check signature
	// only accepts records + joinIndex/pageUrl/stepId. This test documents it:
	// calling with records only must work with NO page argument.
	const result = checkDialogs([contextRecord(), dialogRecord()], { pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.check, 'dialogs');
	assert.equal(result.status, 'completed');
});

test('unnamed dialog → dialog.name_missing', () => {
	const result = checkDialogs([contextRecord(), dialogRecord()], { pageUrl: 'https://x/p', stepId: 's1' });
	const name = result.findings.find(f => f.rule === 'dialog.name_missing');
	assert.ok(name, `expected name_missing, got ${result.findings.map(f => f.rule).join(',')}`);
	assert.equal(name.detector, 'a11y.dialog.name_missing');
	assert.equal(name.source, 'a11y');
	assert.equal(result.summary.dialogs, 1);
	assert.equal(result.summary.named, 0);
});

test('non-modal dialog → dialog.modal_state_unmarked (best practice)', () => {
	const result = checkDialogs([contextRecord(), dialogRecord()], { pageUrl: 'https://x/p', stepId: 's1' });
	const modal = result.findings.find(f => f.rule === 'dialog.modal_state_unmarked');
	assert.ok(modal);
	assert.equal(modal.classification, 'best_practice');
});

test('dialog without a close control → dialog.close_control_missing', () => {
	const para = { elementId: 'd1p', parentElementId: 'd1', tagName: 'p', attributes: {}, text: 'Dialog body without a name', directText: 'Dialog body without a name', computed: {}, visibilityState: 'visible', interactionState: {} };
	const result = checkDialogs([contextRecord(), dialogRecord(), para], { pageUrl: 'https://x/p', stepId: 's1' });
	const close = result.findings.find(f => f.rule === 'dialog.close_control_missing');
	assert.ok(close, `expected close_control_missing, got ${result.findings.map(f => f.rule).join(',')}`);
});

test('aria-modal=true dialog with active background controls → dialog.background_interactive_active', () => {
	const dialog = dialogRecord({ attributes: { id: 'named-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Confirm deletion' }, childElementIds: ['modal-close'] });
	const close = buttonRecord({ elementId: 'modal-close', attributes: { id: 'modal-close', 'aria-label': 'Close' }, text: 'X', directText: 'X' });
	// A background link that stays active outside the modal.
	const bgLink = { elementId: 'bg1', parentElementId: 'p0', tagName: 'a', attributes: { href: '#a' }, text: 'About', directText: 'About', computed: {}, visibilityState: 'visible', interactionState: {} };
	const result = checkDialogs([contextRecord(), dialog, close, bgLink], { pageUrl: 'https://x/p', stepId: 's1' });
	const background = result.findings.find(f => f.rule === 'dialog.background_interactive_active');
	assert.ok(background, `expected background_interactive_active, got ${result.findings.map(f => f.rule).join(',')}`);
	assert.equal(result.summary.modal, 1);
	assert.equal(result.summary.named, 1);
	// The close control is found → no close_control_missing finding.
	assert.ok(!result.findings.some(f => f.rule === 'dialog.close_control_missing'));
	assert.equal(result.summary.withCloseControl, 1);
	// Named + modal-marked → no name/modal findings for THIS dialog.
	assert.ok(!result.findings.some(f => f.rule === 'dialog.name_missing'));
	assert.ok(!result.findings.some(f => f.rule === 'dialog.modal_state_unmarked'));
});

test('native <dialog open> counts as modal and name_missing fires without aria-label', () => {
	const dialog = dialogRecord({ tagName: 'dialog', attributes: { id: 'native-dialog', open: '' }, childElementIds: [] });
	const result = checkDialogs([contextRecord(), dialog], { pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.summary.modal, 1);
	assert.ok(result.findings.some(f => f.rule === 'dialog.name_missing'));
	assert.ok(result.findings.some(f => f.rule === 'dialog.close_control_missing'));
});

test('aria-labelledby pointing at the heading names the dialog (refs must resolve)', () => {
	const heading = { elementId: 'h9', parentElementId: 'd1', tagName: 'h2', attributes: { id: 'dlg-title' }, text: 'Delete this note?', directText: 'Delete this note?', computed: {}, visibilityState: 'visible', interactionState: {} };
	const dialog = dialogRecord({ attributes: { id: 'titled-dialog', role: 'dialog', 'aria-labelledby': 'dlg-title', 'aria-modal': 'true' }, childElementIds: ['h9'] });
	const result = checkDialogs([contextRecord(), dialog, heading], { pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.summary.named, 1, 'labelled-by reference resolves to a name');
	assert.ok(!result.findings.some(f => f.rule === 'dialog.name_missing'));
});

test('hidden dialogs are never flagged', () => {
	const dialog = dialogRecord({ visibilityState: 'hidden', interactionState: { hidden: true }, computed: { display: 'none' }, attributes: { id: 'h', role: 'dialog', 'aria-hidden': 'true' } });
	const result = checkDialogs([contextRecord(), dialog], { pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.summary.dialogs, 0, `dialog count — got ${result.summary.dialogs}`);
	assert.equal(result.findings.length, 0);
	assert.ok(result.issues.some(i => i.includes('hidden')), 'hidden dialogs are recorded as skipped');
});

test('no dialogs on the page → completed with zero summary', () => {
	const result = checkDialogs([contextRecord()], { pageUrl: 'https://x/p', stepId: 's1' });
	assert.equal(result.status, 'completed');
	assert.equal(result.summary.dialogs, 0);
	assert.deepEqual(result.findings, []);
});
