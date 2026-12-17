'use strict';
/**
 * Phase 06 §11 unit tests — rendered stacking-context analysis.
 *
 * paintOrderOf / ruleStackingContextConflict / stackingEvidenceNote are
 * pure functions over collected stacks; the browser test exercises the
 * in-page walk on real Chromium (stacking.browser.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { paintOrderOf, ruleStackingContextConflict, stackingEvidenceNote, CONTEXT_RULES, stackingIdOf } from './stacking.js';

const el = (over = {}) => ({
	describes: { tag: 'div', id: over.id ?? '', classes: over.classes ?? [], role: over.role ?? '' },
	contextId: over.contextId ?? 'ctx1',
	z: over.z ?? 'auto',
	domIndex: over.domIndex ?? '0.0',
	position: over.position ?? 'relative',
	rect: over.rect ?? { x: 0, y: 0, width: 100, height: 40 },
});

function mkStack(contexts, elements = []) {
	return { ok: true, contexts, elements, capped: false, rootZ: 'auto' };
}

test('CONTEXT_RULES documents every establishing reason (no raw z-index conclusions)', () => {
	assert.ok(Object.values(CONTEXT_RULES).every(v => typeof v === 'string' && v.length > 0));
	assert.ok(Object.keys(CONTEXT_RULES).length >= 10);
});

test('same context, differing z-index: z decides with cited context reason', () => {
	const a = el({ id: 'layer-a', z: '5', domIndex: '0.1' });
	const b = el({ id: 'layer-b', z: '10', domIndex: '0.2' });
	const stack = mkStack([{ contextId: 'ctx1', parentId: 'root', describes: { tag: 'div', id: 'wrap', classes: [], role: '' }, z: '0', paintRank: 1, domIndex: '0', reason: 'opacity:0.5' }]);
	const order = paintOrderOf(a, b, stack);
	assert.equal(order.basis, 'same-context-z');
	assert.equal(order.top, b);
	assert.match(order.evidence, /participate in context ctx1 \(opacity:0\.5\)/);
});

test('same context, equal z: document order decides (paint order, not raw z-index)', () => {
	const a = el({ id: 'first', z: '1', domIndex: '0.1' });
	const b = el({ id: 'second', z: '1', domIndex: '0.2' });
	const order = paintOrderOf(a, b, mkStack([{ contextId: 'ctx1', parentId: 'root', describes: { tag: 'div', id: '', classes: [], role: '' }, z: '1', paintRank: 1, domIndex: '0', reason: 'transform' }]));
	assert.equal(order.basis, 'same-context-order');
	assert.equal(order.top, b, 'later DOM order paints on top');
});

test('auto z-index stacks as 0: positive z beats it in the same context (no fabricated decision)', () => {
	const a = el({ id: 'auto-layer', z: 'auto', domIndex: '0.5' });
	const b = el({ id: 'z3-layer', z: '3', domIndex: '0.1' });
	const order = paintOrderOf(a, b, mkStack([{ contextId: 'ctx1', parentId: 'root', describes: { tag: 'div', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'position:fixed' }]));
	assert.equal(order.basis, 'same-context-z');
	assert.equal(order.top, b, 'z:3 paints above z:auto (0)');
	assert.match(order.evidence, /z-index orders them within that context/);
});

test('auto z-index is never treated as a number (no fabricated z conclusion)', () => {
	const a = el({ id: 'x', z: 'auto', domIndex: '0.3' });
	const b = el({ id: 'y', z: 'auto', domIndex: '0.4' });
	const order = paintOrderOf(a, b, mkStack([{ contextId: 'ctx1', parentId: 'root', describes: { tag: 'div', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'position:fixed' }]));
	assert.equal(order.basis, 'same-context-order');
	assert.match(order.evidence, /equal\/auto z-index/);
});

test('different contexts defer to the shared parent context (higher z context wins)', () => {
	const ctxA = { contextId: 'ctxA', parentId: 'shared', describes: { tag: 'div', id: 'menu', classes: ['dropdown'], role: '' }, z: '2', paintRank: 2, domIndex: '0.1', reason: 'position:absolute + z-index:2' };
	const ctxB = { contextId: 'ctxB', parentId: 'shared', describes: { tag: 'div', id: 'content', classes: [], role: '' }, z: '50', paintRank: 2, domIndex: '0.2', reason: 'position:relative + z-index:50' };
	const menu = el({ id: 'menu', contextId: 'ctxA', z: '2', domIndex: '0.1.0', classes: ['dropdown'] });
	const content = el({ id: 'content', contextId: 'ctxB', z: '50', domIndex: '0.2.0' });
	const order = paintOrderOf(menu, content, mkStack([
		{ contextId: 'shared', parentId: 'root', describes: { tag: 'div', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'document root' },
		ctxA, ctxB,
	]));
	// z:50 wins — the raw z-index of the MEMBERS (2 vs 50) does not decide;
	// the context-level comparison does. Same winner either way here, but
	// the cited evidence is the context-level comparison.
	assert.equal(order.top, content);
	assert.equal(order.basis, 'sibling-contexts');
	assert.match(order.evidence, /siblings under shared context shared/);
});

test('z-index only orders INSIDE one context: context-level z decides, not member z', () => {
	// #banner establishes a context (position:fixed, z 5). #tooltip lives in
	// a DIFFERENT sibling context with z 1. The banner context wins even
	// though the tooltip's member z is 10 — contexts compare at their own
	// level, member z never crosses contexts.
	const banner = el({ id: 'banner', contextId: 'ctxBanner', z: '5', domIndex: '0.1', position: 'fixed' });
	const tooltip = el({ id: 'tooltip', contextId: 'ctxTooltip', z: '10', domIndex: '0.2', classes: ['tooltip'] });
	const stack = mkStack([
		{ contextId: 'root', parentId: null, describes: { tag: 'html', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'document root' },
		{ contextId: 'ctxBanner', parentId: 'root', describes: { tag: 'div', id: 'banner', classes: [], role: '' }, z: '5', paintRank: 2, domIndex: '0.1', reason: 'position:fixed' },
		{ contextId: 'ctxTooltip', parentId: 'root', describes: { tag: 'div', id: 'tip', classes: [], role: 'tooltip' }, z: '1', paintRank: 2, domIndex: '0.2', reason: 'position:absolute + z-index:1' },
	]);
	const order = paintOrderOf(banner, tooltip, stack);
	assert.equal(order.top, banner, 'the context with the higher z paints above, not the raw member z');
	assert.equal(order.basis, 'sibling-contexts');
});

test('ancestor containment: child with positive z paints above its context establishing ancestor', () => {
	const parent = el({ id: 'modal-backdrop', contextId: 'ctxP', z: 'auto', domIndex: '0.1' });
	const child = el({ id: 'modal-inner', contextId: 'ctxP', z: '2', domIndex: '0.1.0' });
	const stack = mkStack([
		{ contextId: 'ctxP', parentId: 'root', describes: { tag: 'div', id: 'modal-backdrop', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0.1', reason: 'opacity:0.8' },
	]);
	const order = paintOrderOf(parent, child, stack);
	// Same context here (child participates in ctxP) — z decides.
	assert.equal(order.top, child);
	assert.equal(order.basis, 'same-context-z');
});

test('indeterminate when contexts are missing — honest, never fabricated', () => {
	const a = el({ id: 'a', contextId: 'missing' });
	const order = paintOrderOf(a, el({ id: 'b', contextId: 'also-missing' }), mkStack([]));
	assert.equal(order.basis, 'indeterminate');
	assert.equal(order.top, null);
	assert.match(order.evidence, /not collected|inconclusive/);
});

test('ruleStackingContextConflict flags overlay-intent element painted behind ordinary content', () => {
	// A dropdown (intent) positioned but with z auto in the root context,
	// versus positioned content with z:3 — the rendered paint order puts
	// the dropdown BEHIND ordinary content.
	const dropdown = el({ id: 'dd', classes: ['dropdown-menu'], contextId: 'root', z: 'auto', domIndex: '0.2', position: 'relative', rect: { x: 10, y: 10, width: 120, height: 80 } });
	const content = el({ id: 'content-block', contextId: 'root', z: '3', domIndex: '0.1', position: 'relative', rect: { x: 0, y: 0, width: 400, height: 300 } });
	const stack = mkStack([{ contextId: 'root', parentId: null, describes: { tag: 'html', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'document root' }], [content, dropdown]);
	const findings = ruleStackingContextConflict(stack);
	assert.equal(findings.length, 1);
	assert.equal(findings[0].rule, 'stacking-context-conflict');
	assert.equal(findings[0].class, 'Verified Layout Defect');
	assert.match(findings[0].actual, /painted BELOW/);
	assert.match(findings[0].stacking, /document order|z-index/);
	assert.ok(findings[0].evidence.paintOrder);
	assert.ok(findings[0].elements.length === 2);
});

test('ruleStackingContextConflict does NOT flag when the overlay paints on top', () => {
	const dropdown = el({ id: 'dd', classes: ['dropdown-menu'], contextId: 'root', z: '100', domIndex: '0.2', position: 'absolute', rect: { x: 10, y: 10, width: 120, height: 80 } });
	const content = el({ id: 'content-block', contextId: 'root', z: '3', domIndex: '0.1', position: 'relative', rect: { x: 0, y: 0, width: 400, height: 300 } });
	const stack = mkStack([{ contextId: 'root', parentId: null, describes: { tag: 'html', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'document root' }], [content, dropdown]);
	assert.deepEqual(ruleStackingContextConflict(stack), []);
});

test('ruleStackingContextConflict ignores intent-element vs intent-element (overlay vs overlay)', () => {
	const dd = el({ id: 'dd', classes: ['dropdown-menu'], contextId: 'root', z: 'auto', domIndex: '0.3', position: 'relative', rect: { x: 0, y: 0, width: 100, height: 50 } });
	const modal = el({ id: 'modal', classes: ['modal'], contextId: 'root', z: '50', domIndex: '0.1', position: 'fixed', rect: { x: 0, y: 0, width: 800, height: 600 } });
	assert.deepEqual(ruleStackingContextConflict(mkStack([{ contextId: 'root', parentId: null, describes: { tag: 'html', id: '', classes: [], role: '' }, z: 'auto', paintRank: 1, domIndex: '0', reason: 'document root' }], [dd, modal])), []);
});

test('ruleStackingContextConflict is honest on an unavailable stack', () => {
	assert.deepEqual(ruleStackingContextConflict({ ok: false, reason: 'detached' }), []);
});

test('stackingEvidenceNote summarizes contexts with documented reasons', () => {
	const note = stackingEvidenceNote(mkStack([
		{ contextId: 'ctx1', parentId: 'root', reason: 'position:fixed', z: 'auto', paintRank: 1, domIndex: '0.1', describes: { tag: 'div', id: '', classes: [], role: '' } },
		{ contextId: 'ctx2', parentId: 'root', reason: 'opacity:0.9', z: 'auto', paintRank: 1, domIndex: '0.2', describes: { tag: 'div', id: '', classes: [], role: '' } },
	]));
	assert.match(note, /2 stacking contexts/);
	assert.match(note, /position\(1\)/);
	assert.match(note, /opacity\(1\)/);
	assert.equal(stackingEvidenceNote({ ok: false, reason: 'detached' }), 'stacking contexts unavailable: detached');
});

test('stackingIdOf serializes descriptors for evidence strings', () => {
	assert.equal(stackingIdOf({ tag: 'div', id: 'x', classes: ['a', 'b'] }), 'div#x.a.b');
	assert.equal(stackingIdOf(null), 'unknown');
});
