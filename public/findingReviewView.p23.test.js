/**
 * Phase 2.3 (#24826) — finding DETAIL field mapping for NAVIGATION-ENGINE
 * findings (the real engine shape — no data.link; data.checkId,
 * expectedDestination, actualDestination, observedHeading, evidenceRefs
 * with the ART- artifact id, finding.artifactId null). renderDetail must
 * surface the Navigation section from the engine fields and the
 * Traceability screenshot from evidenceRefs[].id so the link resolves.
 * Follows the Phase 1.3 El fake-DOM pattern (findingReviewView.p13.test.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFindingReviewView } from './findingReviewView.js';

function fakeDocument() {
	const make = tag => ({
		tagName: tag.toUpperCase(), children: [], dataset: {}, attributes: {}, listeners: {}, style: {}, className: '', textContent: '', value: '', hidden: false,
		classList: { toggle() {} },
		append(...items) { this.children.push(...items.map(item => typeof item === 'string' ? { textContent: item, children: [] } : item)); },
		replaceChildren(...items) { this.children = []; this.append(...items); },
		setAttribute(name, value) { this.attributes[name] = value; },
		addEventListener(type, listener) { this.listeners[type] = listener; },
		close() { this.attributes.closed = 'true'; },
		showModal() { this.attributes.open = 'true'; }
	});
	return { createElement: tag => make(tag) };
}

const text = node => [node.textContent, ...(node.children ?? []).map(text)].filter(Boolean).join(' ');
const findAll = (node, predicate, out = []) => {
	if (node && predicate(node)) out.push(node);
	for (const child of node?.children ?? []) findAll(child, predicate, out);
	return out;
};

function makeElements(doc) {
	const el = name => doc.createElement('div');
	return {
		list: el('list'), empty: el('empty'), count: el('count'), refresh: el('refresh'),
		categoryFilter: el('cat'), severityFilter: el('sev'), confidenceFilter: el('conf'), runFilter: el('run'),
		detailDialog: el('dialog'), detailBody: el('body'), detailActions: el('actions'),
		confirmDialog: el('dialog'), confirmForm: el('form'), confirmTitle: el('h2'),
		confirmMeta: el('p'), confirmInputTitle: el('input'), confirmInputSeverity: el('select'),
		confirmInputPriority: el('select'), confirmInputDefectCategory: el('input'),
		confirmInputReason: el('textarea'), confirmError: el('p'),
		confirmCancel: el('button'), analyzeAction: true,
		role: () => 'developer'
	};
}

const queueRow = (overrides = {}) => ({
	id: 'f-nav3', runId: 'd0be9061', runTitle: 'Navigation run', title: '"Contact" link navigates to the wrong destination',
	severity: 'high', category: 'navigation', url: 'http://lab.test/navlab', ts: Date.now() - 60_000,
	confidenceClass: 'verified_defect', processingStatus: 'pending_review', potentialDuplicates: [],
	...overrides
});

/** The real engine finding as the detail API returns it (session d0be9061 shape). */
const engineFindingPayload = {
	finding: {
		id: 'f-nav3', severity: 'high', category: 'navigation', url: 'http://lab.test/navlab',
		title: '"Contact" link navigates to the wrong destination (/about instead of /contact)',
		detector: 'navigation.destination_mismatch',
		processingStatus: 'pending_review', linkedBugNumber: null,
		expected: '/contact',
		actual: 'The application navigated to /about instead of the expected /contact destination. The resulting page displayed the heading `About us`.',
		steps: ['Open the site', 'Click the "Contact" link'],
		artifactId: null, // navigation findings: the artifact id lives in evidenceRefs
		scenarioIds: ['navigation_checks:/navlab|/'],
		data: {
			checkId: 'NAV-003', module: 'Navigation Testing', failureType: 'destination_mismatch',
			expectedDestination: 'http://lab.test/contact', actualDestination: 'http://lab.test/about',
			observedHeading: 'About us',
			comparison: { reason: 'path', expectedPath: '/contact', actualPath: '/about' },
			evidenceRefs: [{ type: 'screenshot', id: 'ART-88C9ACF6', ref: 'NAV-003-failure.png' }]
		},
		evidenceRefs: [{ type: 'screenshot', id: 'ART-88C9ACF6', ref: 'NAV-003-failure.png', matchedOn: ['NAV-003'] }]
	},
	session: { id: 'd0be9061', title: 'Navigation run' },
	aggregate: { runId: 'd0be9061', runTitle: 'Navigation run', dedupe: { matches: [] } }
};

function openDetailWith(payload) {
	const doc = fakeDocument();
	const elements = makeElements(doc);
	const view = createFindingReviewView({
		documentRef: doc, elements,
		api: async () => payload,
		toast: () => {}, fail: error => { throw error; }, openRun: () => {}, navigatorRef: {}
	});
	return { view, elements };
}

test('#24826 engine finding renders the Navigation section from data (no data.link)', async () => {
	const { view, elements } = openDetailWith(engineFindingPayload);
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Navigation/);
	assert.match(detailText, /Expected destination/);
	assert.match(detailText, /http:\/\/lab\.test\/contact/);
	assert.match(detailText, /Actual destination/);
	assert.match(detailText, /http:\/\/lab\.test\/about/);
	assert.match(detailText, /Observed heading/);
	assert.match(detailText, /About us/);
});

test('#24826 engine finding traceability: run id, NAV check id, screenshot resolved from evidenceRefs', async () => {
	const { view, elements } = openDetailWith(engineFindingPayload);
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Traceability/);
	assert.match(detailText, /Run ID/);
	assert.match(detailText, /d0be9061/);
	assert.match(detailText, /NAV-003/, 'engine check id present');
	assert.match(detailText, /Screenshot/);
	// the artifact id resolves from evidenceRefs[].id, NOT artifactId (null)
	const artifactLinks = findAll(elements.detailBody, item => item.tagName === 'A' && String(item.href || '').endsWith('/artifacts/ART-88C9ACF6'));
	assert.equal(artifactLinks.length, 1, 'screenshot link points at the artifact endpoint with the ART- id');
	assert.equal(artifactLinks[0].href, '/api/sessions/d0be9061/artifacts/ART-88C9ACF6');
});

test('#24826 engine finding with no screenshot evidence renders the sections without a broken link', async () => {
	const payload = { ...engineFindingPayload, finding: { ...engineFindingPayload.finding, evidenceRefs: [], data: { ...engineFindingPayload.finding.data, evidenceRefs: [] } } };
	const { view, elements } = openDetailWith(payload);
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Expected destination/);
	assert.ok(!/artifacts\/null/.test(text(elements.detailBody)), 'never links to a null artifact');
});
