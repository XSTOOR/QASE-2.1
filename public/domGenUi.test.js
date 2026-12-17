/**
 * Phase 11 (#22677): testCaseView integration — warning rendering + the
 * approve flow payload (demoted expectations blocked, risk acknowledgement
 * required for High/Destructive). Uses the repo's fake-DOM pattern.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestCaseView } from './testCaseView.js';
import { environmentPatch, matchesSearch } from './testCaseView.js';

function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, style: {}, className: '', textContent: '', value: '', hidden: false, disabled: false, checked: false, type: '',
		append(...items) { this.children.push(...items.map(item => typeof item === 'string' ? { textContent: item, children: [] } : item)); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; },
		prepend(child) { this.children.unshift(child); },
	});
	return { createElement: make, body: make('body') };
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

function makeView(cases, doc) {
	// testCaseView renders with the global document — inject the fake.
	globalThis.document = doc;
	const calls = { api: [] };
	const elements = {
		dialog: doc.createElement('dialog'), navButton: null, list: doc.createElement('tbody'),
		search: null, source: null, form: null, formTitle: null, formDescription: null,
		formExpected: null, formSteps: null, formTags: null, deviceChips: null, addDeviceBtn: null,
		submitBtn: null, formCancel: null, closeButton: null, editorSummary: null,
	};
	const view = createTestCaseView({
		api: async (path, options) => {
			calls.api.push({ path, options });
			if (path.startsWith('/test-cases?')) return { testCases: cases };
			if (path === '/environments?active=true&limit=1000') return { environments: [] };
			if (path === '/sessions?limit=100') return [];
			return {};
		},
		toast: () => {}, fail: error => { throw error; }, elements,
	});
	return { view, calls, elements };
}

const gen = (overrides = {}) => ({
	reviewStatus: 'Pending Review', expectationSource: 'observed', version: 3,
	confidence: { class: 'Medium', score: 0.66, rationale: ['Expectation source "observed" (weight 0.80 of 0.30).'] },
	risk: { level: 'Low', requiresApproval: false }, priority: 'medium', method: 'deterministic fallback',
	...overrides,
});

test('generated case details render warnings, confidence, rationale from persisted fields', async () => {
	const doc = fakeDocument();
	const risky = {
		caseNumber: 'TC-0100', title: 'Delete the account permanently', source: 'auto', sourceRunId: 'r1',
		expected: 'The account is deleted.', steps: ['Navigate', 'Click delete'],
		tags: ['auto', 'dom'], environmentIds: [],
		sourceUrl: 'https://app.test/settings',
		generation: gen({ risk: { level: 'Destructive', requiresApproval: true }, reviewForced: true, duplicate: { kind: 'Likely Duplicate', matches: ['TC-0007'] } }),
	};
	const { view, elements } = makeView([risky], doc);
	await view.refresh();
	const rowText = text(elements.list);
	assert.ok(rowText.includes('Delete the account permanently'));
	assert.ok(findAll(elements.list, n => String(n.className).includes('tc-gen-warnings')).length >= 1, 'warning block rendered');
	assert.ok(rowText.includes('Likely duplicate of TC-0007'));
	assert.ok(rowText.includes('Destructive risk'));
	assert.ok(rowText.includes('Medium confidence (0.66)'), 'confidence line from pipeline fields');
	assert.ok(rowText.includes('Confidence rationale'), 'rationale details rendered');
});

test('approve flow: High/Destructive risk requires the acknowledgement checkbox before sending riskApproval', async () => {
	const doc = fakeDocument();
	const risky = {
		caseNumber: 'TC-0200', title: 'Delete the account permanently', source: 'auto', sourceRunId: 'r1',
		expected: 'The account is deleted.', steps: ['Navigate', 'Click delete'], tags: [], environmentIds: [],
		generation: gen({ risk: { level: 'Destructive', requiresApproval: true } }),
	};
	const { view, calls, elements } = makeView([risky], doc);
	await view.refresh();
	// The approve button + risk ack checkbox are both present.
	const buttons = findAll(elements.list, n => n.textContent === 'Approve for execution');
	assert.equal(buttons.length, 1);
	const ack = findAll(elements.list, n => n.type === 'checkbox')[0];
	assert.ok(ack, 'risk acknowledgement checkbox rendered');
	assert.equal(buttons[0].disabled, true, 'approve disabled until acked');
	// Acknowledge → the button enables and the payload carries riskApproval.
	ack.checked = true;
	ack.listeners.change?.();
	assert.equal(buttons[0].disabled, false);
	await buttons[0].onclick?.();
	const review = calls.api.find(c => c.path.includes('/review'));
	assert.ok(review, 'review request sent');
	const body = JSON.parse(review.options.body);
	assert.deepEqual(body, { decision: 'approve', version: 3, riskApproval: true });
});

test('approve flow: demoted expectation is blocked at the UI (no request, honest reason)', async () => {
	const doc = fakeDocument();
	const demoted = {
		caseNumber: 'TC-0300', title: 'Asserted requirement case', source: 'auto', sourceRunId: 'r1',
		expected: 'Asserted requirement.', steps: ['Navigate'], tags: [], environmentIds: [],
		generation: gen({ expectationDemoted: true }),
	};
	const { view, calls, elements } = makeView([demoted], doc);
	await view.refresh();
	const buttons = findAll(elements.list, n => n.textContent === 'Approve for execution');
	assert.equal(buttons.length, 1);
	assert.equal(buttons[0].disabled, true);
	assert.ok(String(buttons[0].title).includes('demoted'), 'title carries the honest reason');
	assert.equal(calls.api.filter(c => c.path.includes('/review')).length, 0, 'no review request can be sent');
});

test('plain generated case: approve sends the standard payload without riskApproval', async () => {
	const doc = fakeDocument();
	const plain = {
		caseNumber: 'TC-0400', title: 'Full name accepts 40 characters', source: 'auto', sourceRunId: 'r1',
		expected: 'The input accepts 40 characters.', steps: ['Navigate', 'Type'], tags: [], environmentIds: [],
		generation: gen({}),
	};
	const { view, calls, elements } = makeView([plain], doc);
	await view.refresh();
	const buttons = findAll(elements.list, n => n.textContent === 'Approve for execution');
	assert.equal(buttons.length, 1);
	assert.equal(buttons[0].disabled, false);
	await buttons[0].onclick?.();
	const review = calls.api.find(c => c.path.includes('/review'));
	const body = JSON.parse(review.options.body);
	assert.deepEqual(body, { decision: 'approve', version: 3 });
});
