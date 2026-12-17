import test from 'node:test';
import assert from 'node:assert/strict';
import { appendDomCompareCard } from '../public/domCompareView.js';

function stubCreate() {
	const create = (tag, className, text) => {
		const el = {
			tagName: tag, className: className ?? '', textContent: text ?? '',
			children: [], scope: undefined, colSpan: undefined,
			append(...nodes) { for (const n of nodes) this.children.push(n); },
			appendChild(child) { this.children.push(child); return child; }
		};
		return el;
	};
	return create;
}

const collectText = el => {
	let out = el.textContent ?? '';
	for (const child of el.children ?? []) out += ' ' + collectText(child);
	return out;
};

test('renders nothing without comparison data (workspace byte-identical)', () => {
	const card = { children: [], append(...n) { this.children.push(...n); } };
	appendDomCompareCard(card, stubCreate(), undefined);
	assert.equal(card.children.length, 0);
});

test('renders the honest reason when not comparable', () => {
	const card = { children: [], append(...n) { this.children.push(...n); } };
	appendDomCompareCard(card, stubCreate(), { comparable: false, reason: 'No earlier run of the same target recorded DOM module results.' });
	const text = collectText(card);
	assert.match(text, /DOM module comparison/);
	assert.match(text, /No earlier run/);
});

test('renders the comparison table with transitions and deltas', () => {
	const card = { children: [], append(...n) { this.children.push(...n); } };
	appendDomCompareCard(card, stubCreate(), {
		comparable: true,
		currentRun: { id: 'r1' }, previousRun: { id: 'r2' },
		modules: [
			{ moduleId: 'snapshot', statusBefore: 'completed', statusAfter: 'completed', transition: 'unchanged', checks: { passed: 2, failed: 1 }, findings: 1 },
			{ moduleId: 'layout', statusBefore: 'absent', statusAfter: 'completed', transition: 'new', checks: { passed: null, failed: null }, findings: null }
		]
	});
	const text = collectText(card);
	assert.match(text, /r2/);
	assert.match(text, /r1/);
	assert.match(text, /snapshot/);
	assert.match(text, /completed → completed/);
	assert.match(text, /pass \+2/);
	assert.match(text, /—/);
});

test('reason rows only appear for non-unchanged transitions', () => {
	const card = { children: [], append(...n) { this.children.push(...n); } };
	appendDomCompareCard(card, stubCreate(), {
		comparable: true,
		currentRun: { id: 'r1' }, previousRun: { id: 'r2' },
		modules: [
			{ moduleId: 'a', statusBefore: 'completed', statusAfter: 'failed', transition: 'changed', checks: {}, findings: 0, reasonAfter: 'element count exceeded cap' },
			{ moduleId: 'b', statusBefore: 'completed', statusAfter: 'completed', transition: 'unchanged', checks: {}, findings: 0, reasonAfter: 'should not render' }
		]
	});
	const text = collectText(card);
	assert.match(text, /element count exceeded cap/);
	assert.ok(!text.includes('should not render'));
});
