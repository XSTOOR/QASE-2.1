import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkFocusIndicators, analyzeFocusSequenceForDialogs, checkModalFocusContainment } from './focus.js';

/** Fake page: focus() succeeds by element INDEX, computed styles scripted per index. */
function fakePage(styles) {
	let current = 0;
	return {
		evaluate: async (fn, arg) => {
			const src = String(fn);
			if (src.includes('els[i]')) { current = arg; return true; }
			if (src.includes('querySelectorAll')) {
				return styles.map((s, i) => ({ tag: s.tag, id: s.id, name: '', index: i }));
			}
			if (src.includes('activeElement')) {
				return styles[current];
			}
			return undefined;
		}
	};
}

const STYLE = {
	outline: { tag: 'button', id: 'ok', outlineStyle: 'solid', outlineWidth: '2px', outlineColor: 'rgb(0, 122, 255)', boxShadow: 'none' },
	hidden: { tag: 'a', id: 'ghost', outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'rgba(0, 0, 0, 0)', boxShadow: 'none' }
};

test('focus indicators: element with visible outline NOT flagged', async () => {
	const page = fakePage([STYLE.outline]);
	const result = await checkFocusIndicators(page, { pageUrl: 'u' });
	assert.equal(result.status, 'completed');
	assert.equal(result.findings.length, 0);
});

test('focus indicators: outline:none element flagged with computed-style evidence', async () => {
	const page = fakePage([STYLE.hidden]);
	const result = await checkFocusIndicators(page, { pageUrl: 'u' });
	const f = result.findings[0];
	assert.ok(f, 'invisible focus must be flagged');
	assert.equal(f.rule, 'focus.indicator_missing');
	assert.equal(f.classification, 'potential_violation');
	assert.ok(f.actual.includes('outline: none'));
	assert.equal(f.data.sources[0], 'playwright');
});

test('focus indicators: box-shadow counts as a visible indicator', async () => {
	const page = fakePage([{ tag: 'button', id: 'shadow', outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'rgba(0, 0, 0, 0)', boxShadow: '0 0 0 3px rgba(21, 156, 229, 0.4)' }]);
	const result = await checkFocusIndicators(page, { pageUrl: 'u' });
	assert.equal(result.findings.length, 0);
});

test('focus indicators: id-less elements probed by position (2nd link ≠ 1st link)', async () => {
	// Two same-tag candidates; the FIRST has a visible outline, the SECOND
	// does not. Index-addressed probing must flag exactly the second one.
	const page = fakePage([
		{ tag: 'a', id: 'a-ok', outlineStyle: 'solid', outlineWidth: '2px', outlineColor: 'rgb(1, 2, 3)', boxShadow: 'none' },
		{ tag: 'a', id: null, outlineStyle: 'none', outlineWidth: '0px', outlineColor: 'rgba(0, 0, 0, 0)', boxShadow: 'none' }
	]);
	const result = await checkFocusIndicators(page, { pageUrl: 'u' });
	assert.equal(result.findings.length, 1);
	assert.equal(result.findings[0].data.tag, 'a');
	assert.equal(result.findings[0].data.id, null);
});

test('focus indicators: evaluate failure is an honest failed status', async () => {
	const page = { evaluate: async () => { throw new Error('frame detached'); } };
	const result = await checkFocusIndicators(page, { pageUrl: 'u' });
	assert.equal(result.status, 'failed');
	assert.ok(result.issues[0].reason.includes('frame detached'));
});

test('dialog focus analysis: no dialog in sequence → no claims (honest)', () => {
	const stops = [
		{ digest: { tag: 'button', id: 'b1' } },
		{ digest: { tag: 'a', id: 'l1' } },
		{ digest: { tag: 'input', id: 'i1' } }
	];
	assert.equal(analyzeFocusSequenceForDialogs(stops, {}).length, 0);
});

test('dialog focus analysis: dialog focus entered and contained → no defect claim from passive data', () => {
	const stops = [
		{ digest: { tag: 'button', id: 'open' } },
		{ digest: { tag: 'div', id: 'dlg', role: 'dialog' } },
		{ digest: { tag: 'button', id: 'confirm', role: 'dialog' } }
	];
	assert.equal(analyzeFocusSequenceForDialogs(stops, {}).length, 0);
});

test('modal containment: no dialog open → honest skipped status, no findings', async () => {
	const page = {
		evaluate: async (fn) => { if (String(fn).includes('querySelectorAll')) return null; },
		keyboard: { press: async () => {} },
		waitForTimeout: async () => {}
	};
	const result = await checkModalFocusContainment(page, { pageUrl: 'u' });
	assert.equal(result.status, 'skipped');
	assert.equal(result.findings.length, 0);
	assert.ok(result.issues[0].reason.includes('no dialog'));
});

test('modal containment: focus stays inside dialog → completed, no findings', async () => {
	// Phase 07.C: the dialog now also gets the Escape probe. Stub models a
	// well-built modal: focus contained during the Tab walk, Escape closes
	// it, and focus lands on a real element afterwards.
	const page = {
		evaluate: async (fn, ...args) => {
			const src = String(fn);
			if (src.includes('querySelectorAll')) {
				return { selector: '#dlg', tag: 'div', id: 'dlg', role: 'dialog', label: 'Confirm', rect: { x: 0, y: 0, w: 300, h: 200 } };
			}
			if (src.includes('dlg && dlg.contains') || src.includes('contains(document.activeElement)')) return true; // focus inside
			if (src.includes('dlg.tagName')) return false; // dialog closed by Escape
			if (src.includes('document.activeElement;') || src.includes('document.activeElement===')) {
				return { body: false, url: 'u', tag: 'button', id: 'opener' }; // focus restored
			}
			return undefined;
		},
		keyboard: { press: async () => {} },
		waitForTimeout: async () => {}
	};
	const result = await checkModalFocusContainment(page, { pageUrl: 'u' });
	assert.equal(result.status, 'completed');
	assert.equal(result.findings.length, 0);
});

test('modal containment: focus escapes dialog → verified_violation, high', async () => {
	const page = {
		evaluate: async (fn) => {
			const src = String(fn);
			if (src.includes('querySelectorAll')) {
				return { selector: '#dlg', tag: 'div', id: 'dlg', role: 'dialog', label: 'Confirm', rect: { x: 0, y: 0, w: 300, h: 200 } };
			}
			if (src.includes('contains(document.activeElement)')) return false; // focus escapes
			return undefined;
		},
		keyboard: { press: async () => {} },
		waitForTimeout: async () => {}
	};
	const result = await checkModalFocusContainment(page, { pageUrl: 'u' });
	const f = result.findings[0];
	assert.ok(f, 'escape must be flagged');
	assert.equal(f.rule, 'focus.modal_escape');
	assert.equal(f.classification, 'verified_violation');
	assert.equal(f.severity, 'high');
	assert.ok(f.description.includes('2.4.3'));
});

test('modal containment: evaluate failure → honest failed status', async () => {
	const page = {
		evaluate: async () => { throw new Error('detached'); },
		keyboard: { press: async () => {} },
		waitForTimeout: async () => {}
	};
	const result = await checkModalFocusContainment(page, { pageUrl: 'u' });
	assert.equal(result.status, 'failed');
	assert.ok(result.issues[0].reason.includes('detached'));
});

test('modal containment: Tab press failure → honest partially-completed', async () => {
	let calls = 0;
	const page = {
		evaluate: async (fn) => {
			if (String(fn).includes('querySelectorAll')) {
				return { selector: '#dlg', tag: 'div', id: 'dlg', role: 'dialog', label: 'C', rect: {} };
			}
			if (String(fn).includes('contains(document.activeElement)')) return true;
			return undefined;
		},
		keyboard: { press: async () => { if (++calls > 2) throw new Error('key blocked'); } },
		waitForTimeout: async () => {}
	};
	const result = await checkModalFocusContainment(page, { pageUrl: 'u' });
	assert.equal(result.status, 'partially-completed');
	assert.ok(result.issues[0].reason.includes('Tab press'));
});
