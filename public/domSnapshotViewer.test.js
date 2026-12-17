/**
 * Tests: DOM snapshot detail viewer (Phase 13 S6, #23585).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	appendDomSnapshotViewer,
	isInteractiveElement,
	childrenIndex,
} from './domSnapshotViewer.js';

function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, className: '', textContent: '', hidden: false,
		append(...items) { this.children.push(...items.map(item => typeof item === 'string' ? { textContent: item, children: [] } : item)); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
	});
	return { createElement: make };
}
const doc = fakeDocument();
const create = (tag, className, text) => {
	const node = doc.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined && text !== null && text !== '') node.textContent = String(text);
	return node;
};
const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

const payload = () => ({
	nodeCount: 6,
	counts: { documents: 1, elements: 5, discovered: 6 },
	limitHit: false,
	documents: [{
		frameId: 'main',
		title: 'Login page',
		elements: [
			{ nodeIndex: 0, parentIndex: null, nodeName: 'html', attributes: {}, textValue: null },
			{ nodeIndex: 1, parentIndex: 0, nodeName: 'body', attributes: { class: 'page' }, textValue: null },
			{ nodeIndex: 2, parentIndex: 1, nodeName: 'button', attributes: { id: 'login-btn', class: 'btn primary', type: 'submit' }, textValue: 'Log in', bounds: { x: 10, y: 20, width: 120, height: 40 }, styles: { display: 'block' } },
			{ nodeIndex: 3, parentIndex: 1, nodeName: 'input', attributes: { name: 'email', type: 'email' }, textValue: null },
			{ nodeIndex: 4, parentIndex: 1, nodeName: 'div', attributes: { 'shadow-root': 'open' }, textValue: null },
		],
	}],
});

test('S6: interactive detection covers tags, roles, onclick', () => {
	assert.equal(isInteractiveElement({ nodeName: 'button', attributes: {} }), true);
	assert.equal(isInteractiveElement({ nodeName: 'input', attributes: { type: 'text' } }), true);
	assert.equal(isInteractiveElement({ nodeName: 'div', attributes: { role: 'button' } }), true);
	assert.equal(isInteractiveElement({ nodeName: 'div', attributes: { onclick: 'go()' } }), true);
	assert.equal(isInteractiveElement({ nodeName: 'span', attributes: {} }), false);
});

test('S6: childrenIndex maps parentIndex to child node indices', () => {
	const elements = payload().documents[0].elements;
	const childMap = childrenIndex(elements);
	assert.deepEqual(childMap.get(1), [2, 3, 4]);
	assert.equal(childMap.has(4), false);
});

test('S6: viewer renders hierarchy, interactive flags, shadow host, styles, bounds', () => {
	const card = create('section');
	appendDomSnapshotViewer(card, create, payload(), { summary: { snapshotId: 'DS-1', capturedAt: 1700000000000 } });
	const all = text(card);
	assert.match(all, /DOM snapshot viewer/);
	assert.match(all, /Login page/);
	assert.match(all, /#login-btn/);
	assert.match(all, /5 elements decoded/);
	const interactive = findAll(card, n => n.dataset?.interactive === 'true');
	assert.ok(interactive.length >= 2, 'button and input flagged interactive');
	const shadowHost = findAll(card, n => n.dataset?.shadowHost === 'true');
	assert.equal(shadowHost.length, 1);
	assert.match(all, /shadow host/);
	assert.match(all, /display: block/);
	// closed-shadow honesty note present
	assert.match(all, /Closed shadow roots and cross-origin frame contents are not inspectable/);
});

test('S6: iframe documents carry the cross-origin honesty note', () => {
	const framed = payload();
	framed.documents.push({ frameId: 'frame-abcdef123456', title: 'embed', elements: [{ nodeIndex: 0, parentIndex: null, nodeName: 'html', attributes: {} }] });
	const card = create('section');
	appendDomSnapshotViewer(card, create, framed, { summary: null });
	const all = text(card);
	assert.match(all, /frame frame-abcdef/);
	assert.match(all, /cross-origin frame contents may be limited/);
});

test('S6: limitHit surfaces as partial-tree note, never silently', () => {
	const limited = payload();
	limited.limitHit = true;
	const card = create('section');
	appendDomSnapshotViewer(card, create, limited, { summary: null });
	assert.match(text(card), /node limit hit — tree is partial/);
});

test('S6: no payload → renders nothing', () => {
	const card = create('section');
	const out = appendDomSnapshotViewer(card, create, null);
	assert.equal(out, undefined);
	assert.equal(card.children.length, 0);
});
