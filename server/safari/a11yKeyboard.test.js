/**
 * Phase 07 · ticket #23884 tests — keyboard probe, focus, dialog, navigation.
 * HONESTY: labeled fake drivers/facades recording the W3C action sequence.
 * No Safari behavior claimed; live validation deferred.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Key } from 'selenium-webdriver/lib/input.js';
import {
	runKeyboardTabWalk,
	runEscapeProbe,
	detectKeyboardTrap,
	focusOrderFrom,
	SAFARI_FOCUS_TRACKER_SCRIPT,
	SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT
} from './a11yKeyboard.js';
import { analyzeFocusVisibility, analyzeFocusOrder, analyzeSkipLinks } from './a11yFocus.js';
import { analyzeDialogs, analyzeDialogKeyboardBehavior } from './a11yDialog.js';
import { analyzeNavigationLinks, analyzeMenus, analyzeDropdownKeyboard } from './a11yNavigation.js';

// ---------- labeled fake W3C driver: records real action sequences ----------

function fakeDriver({ failOnKey } = {}) {
	const actions = [];
	return {
		actions,
		// selenium-webdriver Actions call driver.execute(Command) — the Command
		// carries name 'actions' + the wire params (getParameters). Labeled fake
		// mirrors the REAL W3C dispatch path, not a simplified one.
		execute: async (command) => {
			if (failOnKey) throw new Error(failOnKey);
			actions.push({ command: command.getName(), params: JSON.parse(JSON.stringify(command.getParameters() ?? {})) });
			return {};
		}
	};
}

function fakeFacade({ sequence = [] } = {}) {
	const evaluations = [];
	return {
		evaluations,
		evaluate: async (script) => {
			const s = String(script);
			evaluations.push(s);
			if (s.includes('__safariFocusTracker') && s.includes('addEventListener')) {
				return { ok: true, sequence: [], active: { tag: 'body', isBody: true } };
			}
			if (s.includes('__safariFocusTracker')) {
				return { ok: true, sequence: sequence.map(x => ({ ...x })), active: sequence[sequence.length - 1] ?? null };
			}
			// generic scripts (e.g. a dialogStateScript) — return the script's
			// literal shape where the test passes a JSON-bearing one
			if (s.includes('dialogState') || s.trim().startsWith('(() => ({')) {
				try { return eval('(' + s.replace(/^(\s*\(\)\s*=>\s*)/, '') + ')'); } catch { return { ok: true }; }
			}
			return { ok: true };
		}
	};
}

const tabSequence = [
	{ tag: 'button', id: 'b1', name: 'Open menu' },
	{ tag: 'button', id: 'b1', name: 'Open menu' },
	{ tag: 'button', id: 'b1', name: 'Open menu' },
	{ tag: 'button', id: 'b1', name: 'Open menu' }
];

// ---------- S1: keyboard probe emits real W3C key events ----------

test('S1: tab walk dispatches real keyDown/keyUp action sequences (#23884)', async () => {
	const driver = fakeDriver();
	const facade = fakeFacade({ sequence: tabSequence });
	const result = await runKeyboardTabWalk({ driver, facade, tabCount: 4 });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'executed');
	assert.equal(result.source, 'safari-keyboard');
	assert.equal(result.keyEvents.length, 4);
	// each key event produced a W3C actions command with a real key input source
	const performActions = driver.actions.filter(a => a.command === 'actions');
	assert.ok(performActions.length >= 4, 'real W3C action calls dispatched');
	for (const call of performActions) {
		const inputSource = call.params?.actions ?? [];
		assert.ok(inputSource.length > 0, 'key input source present');
		// keyDown/keyUp pair, never attribute mutation
		const types = JSON.stringify(call.params);
		assert.ok(types.includes('keyDown') && types.includes('keyUp'));
		assert.ok(!types.includes('setAttribute') && !types.includes('.focus()'));
	}
	// the key value must be the real TAB unicode key
	const firstAction = performActions[0].params.actions[0].actions;
	assert.ok(firstAction.some(a => a.value === Key.TAB), 'real TAB key value dispatched');
});

test('S1: focus tracker attach/read/cleanup through the facade (#23884)', async () => {
	const facade = fakeFacade({ sequence: tabSequence });
	const result = await runKeyboardTabWalk({ driver: fakeDriver(), facade, tabCount: 2 });
	assert.ok(facade.evaluations.some(s => s.includes('focusin')), 'tracker attached via evaluate');
	assert.ok(facade.evaluations.some(s => s.includes('removeEventListener')), 'tracker cleaned up');
	assert.equal(result.sequence.length, 4);
});

test('S1: no driver → honest not-executed, never simulated (#23884)', async () => {
	const result = await runKeyboardTabWalk({ driver: null, facade: fakeFacade(), tabCount: 3 });
	assert.equal(result.ok, false);
	assert.equal(result.status, 'webdriver_not_available');
	assert.match(result.reason, /Not Executed/);
	assert.equal(result.keyEvents, undefined);
});

test('S1: Escape probe dispatches a real Escape key (#23884)', async () => {
	const driver = fakeDriver();
	const facade = fakeFacade();
	const result = await runEscapeProbe({ driver, facade, dialogStateScript: '(() => ({ open: false }))()' });
	assert.equal(result.ok, true);
	assert.equal(result.source, 'safari-keyboard');
	const wire = driver.actions.map(a => JSON.stringify(a.params?.actions ?? [])).join('');
	assert.ok(wire.includes(JSON.stringify(Key.ESCAPE).slice(1, -1)), 'real ESCAPE key value dispatched');
	assert.deepEqual(result.dialogState, { open: false });
});

// ---------- S4/S1: trap detection from the recorded sequence ----------

test('S1: keyboard trap detected from unchanged activeElement (#23884)', () => {
	const result = detectKeyboardTrap(tabSequence);
	assert.equal(result.trap, true);
	assert.equal(result.wraparound, false);
	assert.equal(result.maxUnchangedRun, 4);
});

test('S1: wraparound is NOT a trap (#23884)', () => {
	const cycling = [
		{ tag: 'a', id: 'a1', name: 'Home' },
		{ tag: 'a', id: 'a2', name: 'About' },
		{ tag: 'a', id: 'a3', name: 'Docs' },
		{ tag: 'a', id: 'a1', name: 'Home' }
	];
	const result = detectKeyboardTrap(cycling);
	assert.equal(result.trap, false, 'focus cycling back to start is normal wraparound');
});

test('S1: focus order extracted from real evidence (#23884)', () => {
	const order = focusOrderFrom([
		{ tag: 'a', id: 'a1', name: 'Home' },
		{ tag: 'a', id: 'a2', name: 'About' },
		{ tag: 'a', id: 'a2', name: 'About' },
		null
	]);
	assert.equal(order.length, 2);
	assert.equal(order[0].name, 'Home');
});

// ---------- S2: focus visibility verdicts ----------

function focusRec(id, overrides = {}) {
	return {
		elementId: id,
		parentElementId: null,
		childElementIds: [],
		tagName: 'button',
		text: 'Go',
		directText: 'Go',
		attributes: {},
		visibilityState: 'visible',
		state: {},
		computed: {},
		focusStyles: {},
		interactionState: { visible: true, hidden: false, disabled: false },
		accessibleNameParts: { text: 'Go', directText: 'Go' },
		...overrides
	};
}

test('S2: outline:none → missing-indicator finding (#23884)', () => {
	const mapped = { domRecords: [focusRec('b1', { focusStyles: { focusOutlineWidth: '0px', focusOutlineStyle: 'none', focusOutlineColor: 'rgb(0,0,0)', focusBoxShadow: 'none' } })] };
	const result = analyzeFocusVisibility(mapped);
	assert.equal(result.summary.withoutIndicator, 1);
	assert.ok(result.findings.some(f => f.rule === 'focus.indicator_missing'));
	const finding = result.findings.find(f => f.rule === 'focus.indicator_missing');
	assert.equal(finding.classification, 'potential_violation');
	assert.ok(finding.wcag.includes('2.4.7'));
});

test('S2: visible :focus-visible outline → pass, no finding (#23884)', () => {
	const mapped = { domRecords: [focusRec('b2', { focusStyles: { focusOutlineWidth: '0px', focusOutlineStyle: 'none', focusBoxShadow: 'none', focusVisibleOutlineWidth: '2px', focusVisibleOutlineStyle: 'solid', focusVisibleOutlineColor: 'rgb(0,95,204)' } })] };
	const result = analyzeFocusVisibility(mapped);
	assert.equal(result.summary.withIndicator, 1);
	assert.equal(result.findings.length, 0);
});

test('S2: visibility and order are separate checks; order Blocked without evidence (#23884)', () => {
	const mapped = { domRecords: [] };
	const visibility = analyzeFocusVisibility(mapped);
	const order = analyzeFocusOrder(mapped, null);
	assert.equal(visibility.check, 'focus-visibility');
	assert.equal(order.check, 'focus-order');
	assert.equal(order.status, 'blocked');
	assert.match(order.issues[0], /Not Executed/);
});

test('S2: skip link missing when nav exists (#23884)', () => {
	const records = [
		focusRec('n', { tagName: 'nav', text: '', childElementIds: [] }),
		focusRec('l', { tagName: 'a', attributes: { href: '#section' }, text: 'Docs' })
	];
	const result = analyzeSkipLinks({ domRecords: records });
	assert.ok(result.findings.some(f => f.rule === 'focus.skip_link_missing'));
});

test('S2: skip link present → no finding (#23884)', () => {
	const records = [
		focusRec('s', { tagName: 'a', attributes: { href: '#main' }, text: 'Skip to main content' }),
		focusRec('m', { tagName: 'main', attributes: { id: 'main' } })
	];
	const result = analyzeSkipLinks({ domRecords: records });
	assert.equal(result.findings.length, 0);
});

// ---------- S3: dialog analysis ----------

test('S3: unnamed dialog + focus escape from keyboard evidence (#23884)', () => {
	const records = [
		focusRec('d', { tagName: 'div', attributes: { role: 'dialog' }, text: 'Confirm', childElementIds: ['close'] }),
		focusRec('close', { parentElementId: 'd', tagName: 'button', text: 'Close' }),
		focusRec('bg', { tagName: 'button', text: 'Background action' })
	];
	const dialogsResult = analyzeDialogs({ domRecords: records });
	assert.ok(dialogsResult.findings.some(f => f.rule === 'dialog.name_missing'), 'unnamed dialog flagged');
	assert.ok(dialogsResult.findings.every(f => f.rule !== 'dialog.close_control_missing'), 'close control found');

	// keyboard evidence showing focus escaping the dialog
	const evidence = { ok: true, sequence: [
		{ tag: 'button', id: 'close', name: 'Close' },
		{ tag: 'button', id: 'bg', name: 'Background action' }
	], keyEvents: [{ key: 'Tab' }] };
	const behavior = analyzeDialogKeyboardBehavior([records[0]], evidence, null);
	assert.equal(behavior.status, 'executed');
	assert.equal(behavior.source, 'safari-keyboard');
});

test('S3: dialog keyboard behavior Blocked without evidence (#23884)', () => {
	const result = analyzeDialogKeyboardBehavior([], null, null);
	assert.equal(result.status, 'blocked');
	assert.match(result.issues[0], /Not Executed/);
});

test('S3: Escape ineffective → violation from real key evidence (#23884)', () => {
	const escape = { ok: true, dialogState: { open: true } };
	const behavior = analyzeDialogKeyboardBehavior([], { ok: true, sequence: [], keyEvents: [] }, escape);
	assert.ok(behavior.findings.some(f => f.rule === 'dialog.escape_ineffective'));
	const finding = behavior.findings.find(f => f.rule === 'dialog.escape_ineffective');
	assert.deepEqual(finding.data.sources, ['safari-keyboard']);
	assert.equal(finding.classification, 'potential_violation');
});

test('S3: modal without inert background flagged (#23884)', () => {
	const records = [
		focusRec('d', { tagName: 'div', attributes: { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Confirm' }, childElementIds: [] }),
		focusRec('bg', { tagName: 'button', text: 'Background action' })
	];
	const result = analyzeDialogs({ domRecords: records });
	assert.ok(result.findings.some(f => f.rule === 'dialog.background_interactive_active'));
});

// ---------- navigation ----------

test('NAV: empty link flagged, ambiguous duplicate labels advisory (#23884)', () => {
	const records = [
		focusRec('l1', { tagName: 'a', attributes: { href: '/a' }, text: 'Read more' }),
		focusRec('l2', { tagName: 'a', attributes: { href: '/b' }, text: 'Read more' }),
		focusRec('l3', { tagName: 'a', attributes: { href: '/c' }, text: '' })
	];
	const result = analyzeNavigationLinks({ domRecords: records });
	assert.ok(result.findings.some(f => f.rule === 'navigation.link_name_missing'), 'empty link flagged');
	assert.ok(result.findings.some(f => f.rule === 'navigation.link_name_ambiguous'), 'ambiguous labels flagged');
});

test('NAV: menu button without aria-expanded flagged (#23884)', () => {
	const records = [focusRec('mb', { attributes: { 'aria-haspopup': 'menu' }, text: 'Actions' })];
	const result = analyzeMenus({ domRecords: records });
	assert.ok(result.findings.some(f => f.rule === 'navigation.menu_button_state_missing'));
});

test('NAV: plain link list with role=menu gets over-ARIA advisory, not violation (#23884)', () => {
	const records = [
		focusRec('menu', { tagName: 'div', attributes: { role: 'menu' }, childElementIds: ['i1'] }),
		focusRec('i1', { parentElementId: 'menu', tagName: 'a', attributes: { href: '/x' }, text: 'Item 1' })
	];
	const result = analyzeMenus({ domRecords: records });
	const finding = result.findings.find(f => f.rule === 'navigation.menu_pattern_forced');
	assert.ok(finding, 'forced menu pattern flagged');
	assert.equal(finding.classification, 'best_practice');
});

test('NAV: dropdown keyboard Blocked without real evidence (#23884)', () => {
	const result = analyzeDropdownKeyboard(null);
	assert.equal(result.status, 'blocked');
	assert.match(result.issues[0], /Not Executed/);
});

// ---------- tracker script is read-only ----------

test('tracker script: read-only conventions (#23884)', () => {
	assert.ok(SAFARI_FOCUS_TRACKER_SCRIPT.includes('addEventListener'));
	assert.ok(SAFARI_FOCUS_TRACKER_CLEANUP_SCRIPT.includes('removeEventListener'));
	for (const forbidden of ['setAttribute', 'removeChild', 'localStorage', 'document.cookie']) {
		assert.ok(!SAFARI_FOCUS_TRACKER_SCRIPT.includes(forbidden), `tracker must not contain "${forbidden}"`);
	}
});
