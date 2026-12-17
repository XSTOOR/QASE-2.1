/**
 * Phase 1.3 (#24788/#24789) — result field mapping regression.
 * Covers the navigation-finding field contract in BOTH UI surfaces:
 *
 *  1. QA workspace findings card (qaEvidenceView.js): link label, expected
 *     destination, actual destination, observed heading and check ids
 *     (scenarioIds) rendered from the structured data.
 *  2. Backward compatibility: a legacy finding with none of the new
 *     structured fields renders exactly as before (no navigation line,
 *     no check line, no crash).
 *  3. Direct unit coverage of the mapping helpers for edge shapes
 *     (partial link triples, merged multi-scenario findings).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createQaEvidenceWorkspace, navigationContextOfFinding, checkIdsOfFinding } from './qaEvidenceView.js';

class El {
	constructor(tag, className) {
		this.tag = tag; this.className = className ?? ''; this.children = [];
		this.attrs = {}; this.handlers = {}; this.dataset = {};
		this.style = {};
		this.classList = { add: () => {}, remove: () => {}, toggle: () => {} };
	}
	append(...nodes) { for (const n of nodes) this.children.push(n); }
	replaceChildren(...nodes) { this.children = [...nodes]; }
	removeAttribute() {}
	focus() {}
	scrollIntoView() {}
	setAttribute(k, v) { this.attrs[k] = v; }
	addEventListener(type, handler) { (this.handlers[type] ??= []).push(handler); }
	get textContent() { return this.children.map(c => c.textContent ?? '').join(''); }
	set textContent(v) { this.children = [{ textContent: String(v) }]; }
	get ownerDocument() { return { createElement: (tag, cls) => new El(tag, cls) }; }
}

function collectText(el, out = []) {
	out.push(el.textContent ?? '');
	for (const child of el.children ?? []) if (child instanceof El) collectText(child, out);
	return out;
}

/** Manoj's sample navigation finding — the Phase 1.3 reference record. */
const sampleNavigationFinding = {
	id: 'f-nav-1', engine: 'chromium', severity: 'high', status: 'open', category: 'navigation',
	url: 'https://site.test/about', artifactId: 'ART-NAV-1', title: 'Contact Us link lands on About',
	actual: 'The "Contact Us" navigation link navigated to /about instead of /contact.',
	scenarioIds: ['scen-contact-link'],
	data: {
		link: {
			source: 'https://site.test/',
			href: '/contact',
			destination: 'https://site.test/about',
			status: 200,
			heading: 'About Us'
		},
		linkLabel: 'Contact Us'
	}
};

function renderWorkspace(findings) {
	const session = { id: 'run-nav-1', mode: 'qa', status: 'done', hybrid: { version: 2 }, findings };
	const served = { findings, dismissed: [] };
	const api = async (path) => (path.endsWith('/qa-evidence') ? served : {});
	const plan = new El('div'); const report = new El('div');
	const workspace = createQaEvidenceWorkspace({ api, plan, report });
	workspace.update(session, false);
	return collectText(report).join(' ');
}

test('1.3 findings card maps Manoj\u2019s navigation finding: label, destinations, heading, check id', () => {
	const text = renderWorkspace([sampleNavigationFinding]);
	assert.match(text, /Contact Us/, 'link label rendered');
	assert.match(text, /Expected destination: \/contact/, 'expected destination mapped');
	assert.match(text, /Actual destination: https:\/\/site\.test\/about/, 'actual destination mapped');
	assert.match(text, /Observed heading: About Us/, 'observed heading mapped');
	assert.match(text, /Check: scen-contact-link/, 'check id (scenario) traceable on the card');
	assert.match(text, /ART-NAV-1|Screenshot/, 'screenshot reference present on the card');
});

test('1.3 backward compatibility: legacy finding without navigation fields renders unchanged and crashes nothing', () => {
	const legacyFinding = {
		id: 'f-legacy-1', engine: 'chromium', severity: 'medium', status: 'open', category: 'functional',
		url: 'https://site.test/cart', title: 'Old-style finding', actual: 'Button does nothing.'
		// NO data.link, NO scenarioIds, NO artifactId — pre-1.3 shape.
	};
	const text = renderWorkspace([legacyFinding]);
	assert.match(text, /Old-style finding/);
	assert.doesNotMatch(text, /Expected destination/);
	assert.doesNotMatch(text, /Actual destination/);
	assert.doesNotMatch(text, /Observed heading/);
	assert.doesNotMatch(text, /Check:/);
});

test('1.3 helper: partial link triple maps only the fields that exist', () => {
	const partial = navigationContextOfFinding({
		data: { link: { source: null, href: '/contact', destination: '/about' } }
	});
	assert.deepEqual(partial.map(item => item.key), ['expectedDestination', 'actualDestination']);
	assert.equal(navigationContextOfFinding({}).length, 0);
	assert.equal(navigationContextOfFinding({ data: { link: null } }).length, 0);
	assert.equal(navigationContextOfFinding(null).length, 0);
});

test('1.3 helper: link label prefers accessibleName, then data.linkLabel, then link.label', () => {
	assert.equal(navigationContextOfFinding({
		element: { accessibleName: 'Contact us' },
		data: { link: { href: '/contact' } }
	})[0].value, 'Contact us');
	assert.equal(navigationContextOfFinding({
		data: { linkLabel: 'Contact', link: { href: '/contact' } }
	})[0].value, 'Contact');
	assert.equal(navigationContextOfFinding({
		data: { link: { label: 'Reach us', href: '/contact' } }
	})[0].value, 'Reach us');
});

test('1.3 helper: check ids come from scenarioIds array, single scenarioId, or none', () => {
	assert.deepEqual(checkIdsOfFinding({ scenarioIds: ['a', 'b', 'c'] }), ['a', 'b', 'c']);
	assert.deepEqual(checkIdsOfFinding({ scenarioId: 'solo' }), ['solo']);
	assert.deepEqual(checkIdsOfFinding({}), []);
	// merged finding carrying more than 8 links: rendered list is capped
	assert.equal(checkIdsOfFinding({ scenarioIds: Array.from({ length: 12 }, (_, i) => `s${i}`) }).length, 8);
});

test('1.3 helper: observed heading also reads the flat data fallbacks', () => {
	assert.equal(navigationContextOfFinding({ data: { link: { href: '/x' }, heading: 'Pricing' } })
		.find(item => item.key === 'observedHeading')?.value, 'Pricing');
	assert.equal(navigationContextOfFinding({ data: { link: { href: '/x' }, observedHeading: 'FAQ' } })
		.find(item => item.key === 'observedHeading')?.value, 'FAQ');
});

/** The /qa-evidence endpoint forwards a WHITELISTED projection: navigation,
 *  heading, checkIds — not the raw finding. This is the shape the findings
 *  card actually receives for completed runs. */
const servedProjection = {
	id: 'f-nav-1', severity: 'high', status: 'open', category: 'navigation',
	url: 'https://site.test/about', artifactId: 'ART-NAV-1', title: 'Contact Us link lands on About',
	navigation: { source: 'https://site.test/', href: '/contact', destination: 'https://site.test/about', label: 'Contact Us' },
	heading: 'About Us',
	checkIds: ['scen-contact-link']
};

test('1.3 served projection: findings card maps the qa-evidence endpoint fields', () => {
	const text = renderWorkspace([servedProjection]);
	assert.match(text, /Contact Us/);
	assert.match(text, /Expected destination: \/contact/);
	assert.match(text, /Actual destination: https:\/\/site\.test\/about/);
	assert.match(text, /Observed heading: About Us/);
	assert.match(text, /Check: scen-contact-link/);
});

test('1.3 served projection: helpers read navigation/checkIds/heading directly', () => {
	assert.deepEqual(navigationContextOfFinding(servedProjection).map(item => item.key),
		['linkLabel', 'expectedDestination', 'actualDestination', 'observedHeading']);
	assert.deepEqual(checkIdsOfFinding(servedProjection), ['scen-contact-link']);
	// a projection without checkIds falls back to scenarioIds
	assert.deepEqual(checkIdsOfFinding({ ...servedProjection, checkIds: undefined, scenarioIds: ['scen-b'] }), ['scen-b']);
	// legacy served projection (pre-1.3 endpoint output): nothing renders
	assert.equal(navigationContextOfFinding({ id: 'x', title: 'legacy' }).length, 0);
	assert.deepEqual(checkIdsOfFinding({ id: 'x', title: 'legacy' }), []);
});
