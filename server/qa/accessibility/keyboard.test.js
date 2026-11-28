import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runKeyboardWalk, runActivationChecks } from './keyboard.js';

/** Fake page that walks a scripted focus sequence on each Tab press. */
function fakePage({ sequence, inventory = [] }) {
	let i = 0;
	return {
		keyboard: {
			press: async (key) => {
				if (key === 'Tab') { i = Math.min(i + 1, sequence.length - 1); }
				else if (key === 'Shift+Tab') { i = Math.max(i - 1, 0); }
			}
		},
		evaluate: async (fn) => {
			const src = String(fn);
			if (src.includes('document.activeElement')) {
				const d = sequence[i] ?? { body: true };
				return typeof d === 'function' ? d() : d;
			}
			return inventory;
		},
		waitForTimeout: async () => {}
	};
}

test('keyboard walk: healthy page, no findings, focus sequence recorded', async () => {
	const seq = [
		{ tag: 'button', id: 'b1', name: 'Save', role: null, href: null, focusable: true, rect: {} },
		{ tag: 'a', id: 'l1', name: 'Home', role: null, href: '/', focusable: true, rect: {} },
		{ body: true }
	];
	const result = await runKeyboardWalk(fakePage({ sequence: seq, inventory: [
		{ tag: 'button', id: 'b1', role: null, name: 'Save', cursor: 'default', semantics: [] },
		{ tag: 'a', id: 'l1', role: null, name: 'Home', cursor: 'pointer', semantics: ['link'] }
	] }), { pageUrl: 'u' });
	assert.equal(result.status, 'completed');
	assert.equal(result.findings.length, 0);
	assert.ok(result.evidence.stops.length >= 2);
});

test('keyboard walk: trap detected (same element 3+ consecutive presses)', async () => {
	const stuck = { tag: 'input', id: 'trap', name: 'Phone', role: null, href: null, focusable: true, rect: {} };
	const result = await runKeyboardWalk(fakePage({ sequence: [stuck, stuck, stuck, stuck, stuck] }), { pageUrl: 'u' });
	const trap = result.findings.find(f => f.rule === 'keyboard.trap');
	assert.ok(trap, 'trap finding must exist');
	assert.equal(trap.classification, 'verified_violation');
	assert.equal(trap.severity, 'critical');
	assert.ok(trap.evidence.includes('input#trap'));
});

test('keyboard walk: visible interactive element never focused is flagged', async () => {
	const seq = [
		{ tag: 'button', id: 'b1', name: 'Save', role: null, href: null, focusable: true, rect: {} },
		{ body: true },
		{ body: true }
	];
	const result = await runKeyboardWalk(fakePage({
		sequence: seq,
		inventory: [
			{ tag: 'button', id: 'b1', role: null, name: 'Save', cursor: 'default', semantics: [] },
			{ tag: 'div', id: 'c1', role: 'button', name: 'Buy now', cursor: 'pointer', semantics: [] }
		]
	}), { pageUrl: 'u' });
	const noFocus = result.findings.find(f => f.rule === 'keyboard.no_focus' && f.data.id === 'c1');
	assert.ok(noFocus, 'unfocusable div[role=button] must be flagged');
	assert.equal(noFocus.severity, 'high');
});

test('keyboard walk: hidden elements are not required to be focusable', async () => {
	const seq = [{ tag: 'button', id: 'b1', name: 'Save', role: null, href: null, focusable: true, rect: {} }];
	const result = await runKeyboardWalk(fakePage({
		sequence: seq,
		inventory: [{ tag: 'button', id: 'b1', role: null, name: 'Save', cursor: 'default', semantics: [] }]
	}), { pageUrl: 'u' });
	assert.equal(result.findings.filter(f => f.rule === 'keyboard.no_focus').length, 0);
});

test('keyboard walk: evaluate failure is honest partial status', async () => {
	const page = {
		keyboard: { press: async () => {} },
		evaluate: async () => { throw new Error('page navigated during walk'); }
	};
	const result = await runKeyboardWalk(page, { pageUrl: 'u' });
	assert.equal(result.status, 'partially-completed');
	assert.ok(result.issues.some(i => i.reason.includes('page navigated')));
});

test('activation: destructive controls are skipped and recorded', async () => {
	const page = fakePage({
		sequence: [{ tag: 'button', id: 'x', name: '', role: null, href: null, focusable: true, rect: {} }],
		inventory: [
			{ tag: 'button', id: 'pay', role: null, name: 'Submit payment', cursor: 'default', semantics: ['submit'] },
			{ tag: 'a', id: 'del', role: null, name: 'Delete account', cursor: 'pointer', semantics: ['link'] }
		]
	});
	const result = await runActivationChecks(page, { pageUrl: 'u' });
	assert.equal(result.status, 'completed');
	assert.equal(result.evidence.tested.length, 0, 'no destructive control may be activated');
	assert.equal(result.evidence.skipped.length, 2);
	assert.ok(result.evidence.skipped.every(s => s.reason === 'skipped-destructive'));
});

test('activation: non-destructive controls are tested (bounded to 3)', async () => {
	const page = fakePage({
		sequence: [{ tag: 'button', id: 'x', name: '', role: null, href: null, focusable: true, rect: {} }],
		inventory: Array.from({ length: 6 }, (_, i) => ({ tag: 'button', id: `t${i}`, role: null, name: `Toggle ${i}`, cursor: 'default', semantics: [] }))
	});
	const result = await runActivationChecks(page, { pageUrl: 'u' });
	assert.equal(result.evidence.tested.length, 3);
});

test('activation: evaluate failure honest status', async () => {
	const page = {
		keyboard: { press: async () => {} },
		evaluate: async () => { throw new Error('detached frame'); }
	};
	const result = await runActivationChecks(page, { pageUrl: 'u' });
	assert.equal(result.status, 'failed');
	assert.ok(result.issues[0].reason.includes('detached frame'));
});
