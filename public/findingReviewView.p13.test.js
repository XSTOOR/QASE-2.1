/**
 * Phase 1.3 (#24788/#24789) — finding DETAIL field mapping regression.
 * renderDetail must surface, from the existing GET /sessions/:id/findings/:fid
 * payload: the structured navigation triple (data.link), the traceability
 * rows (run id, check ids via scenarioIds, screenshot artifactId) — and
 * must keep rendering legacy findings without any of those fields
 * unchanged.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFindingReviewView, canReview } from './findingReviewView.js';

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
	id: 'f-nav-1', runId: 'run-nav-1', runTitle: 'Navigation sweep', title: 'Contact Us link lands on About',
	severity: 'high', category: 'navigation', url: 'https://site.test/about', ts: Date.now() - 60_000,
	confidenceClass: 'verified_defect', processingStatus: 'pending_review', potentialDuplicates: [],
	...overrides
});

/** Manoj's sample finding as the detail API returns it. */
const navigationDetailPayload = {
	finding: {
		id: 'f-nav-1', severity: 'high', category: 'navigation', url: 'https://site.test/about',
		title: 'Contact Us link lands on About', detector: 'crawl.link_mismatch',
		processingStatus: 'pending_review', linkedBugNumber: null,
		detection: { confidenceClass: 'verified_defect' },
		expected: 'The Contact Us link navigates to /contact.',
		actual: 'The Contact Us link navigated to /about; the page heading reads About Us.',
		steps: ['Open the site', 'Click the Contact Us link'],
		artifactId: 'ART-NAV-1',
		scenarioIds: ['scen-contact-link'],
		element: { tag: 'a', accessibleName: 'Contact Us', selector: 'header a[href="/contact"]' },
		data: {
			link: { source: 'https://site.test/', href: '/contact', destination: 'https://site.test/about', status: 200, heading: 'About Us' }
		}
	},
	session: { id: 'run-nav-1', title: 'Navigation sweep' },
	aggregate: { runId: 'run-nav-1', runTitle: 'Navigation sweep', dedupe: { matches: [] } }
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

test('1.3 detail renders the navigation triple: link label, expected + actual destination, observed heading', async () => {
	const { view, elements } = openDetailWith(navigationDetailPayload);
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Navigation/);
	assert.match(detailText, /Contact Us/);
	assert.match(detailText, /Expected destination/);
	assert.match(detailText, /\/contact/);
	assert.match(detailText, /Actual destination/);
	assert.match(detailText, /https:\/\/site\.test\/about/);
	assert.match(detailText, /Observed heading/);
	assert.match(detailText, /About Us/);
});

test('1.3 detail traceability: run id, check id and screenshot artifact reference', async () => {
	const { view, elements } = openDetailWith(navigationDetailPayload);
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Traceability/);
	assert.match(detailText, /Run ID/);
	assert.match(detailText, /run-nav-1/);
	assert.match(detailText, /Check ID/);
	assert.match(detailText, /scen-contact-link/);
	assert.match(detailText, /Screenshot/);
	assert.match(detailText, /ART-NAV-1/);
	// the screenshot row links into the existing artifact viewer
	const artifactLinks = findAll(elements.detailBody, item => item.tagName === 'A' && String(item.href || '').endsWith('/artifacts/ART-NAV-1'));
	assert.equal(artifactLinks.length, 1, 'artifact link points at the run\u2019s artifact endpoint');
	assert.equal(artifactLinks[0].href, '/api/sessions/run-nav-1/artifacts/ART-NAV-1');
});

test('1.3 detail: multiple check ids (merged finding) list every scenario', async () => {
	const { view, elements } = openDetailWith({
		...navigationDetailPayload,
		finding: { ...navigationDetailPayload.finding, scenarioIds: ['scen-contact-link', 'scen-header-links'] }
	});
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Check IDs/);
	assert.match(detailText, /scen-contact-link, scen-header-links/);
});

test('1.3 detail backward compatibility: legacy finding without navigation/traceability fields renders unchanged', async () => {
	const { view, elements } = openDetailWith({
		finding: {
			id: 'f-legacy-1', severity: 'medium', category: 'functional', url: 'https://shop.test/cart',
			title: 'Legacy finding', detector: 'functional', processingStatus: 'pending_review',
			linkedBugNumber: null, detection: { confidenceClass: 'potential_defect' },
			steps: ['Open the cart'], expected: 'Cart is saved', actual: 'Nothing happens'
			// NO data.link, NO scenarioIds, NO artifactId — pre-1.3 shape.
		},
		session: { id: 'run-legacy-1', title: 'Legacy run' },
		aggregate: null
	});
	await view.openDetail(queueRow({ id: 'f-legacy-1', runId: 'run-legacy-1', title: 'Legacy finding' }));
	const detailText = text(elements.detailBody);
	assert.equal(elements.detailDialog.attributes.open, 'true', 'dialog opened');
	assert.match(detailText, /Reproduction/);
	assert.match(detailText, /Cart is saved/);
	assert.doesNotMatch(detailText, /Navigation/);
	// Run ID traceability is always available (it comes from the session),
	// but no Check ID row and no Screenshot row for the legacy finding.
	assert.doesNotMatch(detailText, /Check ID/);
	assert.doesNotMatch(detailText, /Screenshot/);
});

test('1.3 detail: partial link triple renders only the present fields', async () => {
	const { view, elements } = openDetailWith({
		...navigationDetailPayload,
		finding: {
			...navigationDetailPayload.finding,
			data: { link: { href: '/contact', destination: '/about' } } // no heading, no label
		}
	});
	await view.openDetail(queueRow());
	const detailText = text(elements.detailBody);
	assert.match(detailText, /Expected destination/);
	assert.match(detailText, /Actual destination/);
	assert.doesNotMatch(detailText, /Observed heading/);
	// the link label falls back to the element's accessible name
	assert.match(detailText, /Contact Us/);
});
