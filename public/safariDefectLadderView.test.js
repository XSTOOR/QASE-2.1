/**
 * Tests: Safari defect ladder view (Phase 13 S5, #23584).
 * Fake-DOM harness matching findingReviewView.test.js conventions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	appendSafariDefectLadderSection,
	appendSafariDefectQueueCard,
	ladderStatusLabel,
	allowedTransitions,
	LADDER_TRANSITIONS,
} from './safariDefectLadderView.js';

function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, className: '', textContent: '', value: '', hidden: false,
		append(...items) { this.children.push(...items.map(item => typeof item === 'string' ? { textContent: item, children: [] } : item)); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; },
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

const stampedFinding = () => ({
	id: 'f-1',
	title: 'Login button dead in Safari',
	linkedBugNumber: null,
	safariDefect: { status: 'pending_review', outcome: 'application_defect', category: 'interactive', priority: null, needsManualReview: false },
	safariBugReport: { fieldCount: 24, fields: { severity: 'high', category: 'interactive', browser: 'Safari', expected: 'form submits', actual: 'nothing happens', steps: ['open page', 'click login'] } },
	evidenceManifest: { entries: [{ kind: 'safari-screenshot', status: 'captured', artifactId: 'ART-1' }] },
});

test('S5: labeled ladder statuses map every server state', () => {
	for (const status of ['detected', 'pending_review', 'needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate', 'approved_for_reporting', 'reported_in_qase']) {
		assert.ok(ladderStatusLabel(status).length > 0, `missing label for ${status}`);
	}
});

test('S5: transition mirror matches frozen server rules', () => {
	assert.deepEqual(allowedTransitions('pending_review'), ['needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate']);
	assert.deepEqual(allowedTransitions('reported_in_qase'), []);
	assert.deepEqual(allowedTransitions('rejected_not_a_defect'), []);
	assert.deepEqual(allowedTransitions('approved_for_reporting'), ['reported_in_qase']);
	assert.equal(LADDER_TRANSITIONS.confirmed.length, 2);
});

test('S5: ladder section renders stamp, report, evidence, and a transition form for actor', () => {
	const body = create('div');
	const section = appendSafariDefectLadderSection(body, create, {
		session: { id: 'run-1' },
		finding: stampedFinding(),
		api: async () => ({ ok: true, safariDefect: { status: 'confirmed' } }),
		canAct: true,
		onTransitioned: async () => {},
	});
	assert.ok(section, 'section rendered');
	const all = text(body);
	assert.match(all, /Pending review/);
	assert.match(all, /application_defect/);
	assert.match(all, /24 fields/);
	assert.match(all, /ART-1/);
	assert.match(all, /not assigned \(reviewer sets priority\)/);
	// transition form present with only the allowed next states
	const select = findAll(body, n => n.tagName === 'SELECT')[0];
	assert.ok(select, 'select rendered');
	assert.equal(select.children.length, 4); // pending_review → 4 allowed
});

test('S5: unstamped finding renders nothing (Chrome regression)', () => {
	const body = create('div');
	const out = appendSafariDefectLadderSection(body, create, {
		session: { id: 'run-1' },
		finding: { id: 'f-2', title: 'Chrome layout gap', safariDefect: null },
		api: async () => ({}), canAct: true,
	});
	assert.equal(out, undefined);
	assert.equal(body.children.length, 0);
});

test('S5: read-only role sees no form but sees the state', () => {
	const body = create('div');
	appendSafariDefectLadderSection(body, create, {
		session: { id: 'run-1' },
		finding: stampedFinding(),
		api: async () => ({}),
		canAct: false,
	});
	const all = text(body);
	assert.match(all, /Pending review/);
	assert.match(all, /Read-only/);
	assert.equal(findAll(body, n => n.tagName === 'FORM').length, 0);
});

test('S5: terminal states state that plainly', () => {
	const body = create('div');
	const finding = stampedFinding();
	finding.safariDefect = { status: 'reported_in_qase', outcome: 'application_defect', category: 'interactive' };
	finding.linkedBugNumber = 'BUG-12';
	appendSafariDefectLadderSection(body, create, { session: { id: 'r' }, finding, api: async () => ({}), canAct: true });
	assert.match(text(body), /Terminal ladder state/);
	assert.match(text(body), /BUG-12/);
});

test('S5: transition POST goes to the safari-defects endpoint with reason', async () => {
	const body = create('div');
	let captured = null;
	const api = async (url, init) => { captured = { url, init }; return { ok: true, safariDefect: { status: 'confirmed' } }; };
	let transitioned = 0;
	appendSafariDefectLadderSection(body, create, {
		session: { id: 'run-1' }, finding: stampedFinding(), api, canAct: true,
		onTransitioned: async () => { transitioned++; },
	});
	const form = findAll(body, n => n.tagName === 'FORM')[0];
	const submit = findAll(form, n => n.tagName === 'BUTTON')[0];
	await form.listeners.submit({ preventDefault() {} });
	assert.ok(captured.url.includes('/sessions/run-1/safari-defects/f-1/status'));
	assert.equal(captured.init.method, 'POST');
	assert.ok(transitioned >= 1);
});

test('S5: failed transition surfaces the error inline, never silently', async () => {
	const body = create('div');
	const api = async () => { throw new Error('Cannot transition pending_review → approved_for_reporting.'); };
	appendSafariDefectLadderSection(body, create, { session: { id: 'r' }, finding: stampedFinding(), api, canAct: true, onTransitioned: async () => {} });
	const form = findAll(body, n => n.tagName === 'FORM')[0];
	await form.listeners.submit({ preventDefault() {} });
	const err = findAll(body, n => n.className === 'review-detail-error')[0];
	assert.equal(err.hidden, false);
	assert.match(err.textContent, /Cannot transition/);
});

test('S5: queue card renders counts and rows, empty queue renders nothing', () => {
	const card = create('section');
	appendSafariDefectQueueCard(card, create, { queue: [], total: 0, counts: {} });
	assert.equal(card.children.length, 0);

	const card2 = create('section');
	appendSafariDefectQueueCard(card2, create, {
		queue: [{ findingId: 'f-1', title: 'Login button dead in Safari', severity: 'high', safariDefectStatus: 'pending_review', outcome: 'application_defect', evidenceCaptured: true, linkedBugNumber: null }],
		total: 1,
		counts: { pending_review: 1 },
	});
	const all = text(card2);
	assert.match(all, /Safari defect review \(1\)/);
	assert.match(all, /Pending review 1/);
	assert.match(all, /Login button dead in Safari/);
	assert.match(all, /screenshot evidence/);
});
