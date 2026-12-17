/**
 * #24506 — Navigation check engine: unit tests for destination
 * normalization/comparison and finding construction. The browser-execution
 * path is covered by navigationEngine.browser.test.js (Phase 4).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	OUTCOMES,
	normalizeDestination,
	compareDestinations,
	navigationFinding,
	navigationPass
} from './navigationEngine.js';

const BASE = 'https://lab.test';

test('normalizeDestination strips trailing slash and records hash/query distinctly', () => {
	const n = normalizeDestination(`${BASE}/contact/`, { baseUrl: BASE });
	assert.equal(n.pathname, '/contact');
	assert.equal(n.hash, null);
	const withHash = normalizeDestination(`${BASE}/contact#form`, { baseUrl: BASE });
	assert.equal(withHash.pathname, '/contact');
	assert.equal(withHash.hash, '#form');
});

test('normalizeDestination resolves relative paths against the base URL', () => {
	const n = normalizeDestination('/contact', { baseUrl: BASE });
	assert.equal(n.pathname, '/contact');
	assert.equal(n.origin, BASE);
	assert.equal(normalizeDestination('about', { baseUrl: `${BASE}/navlab/` }).pathname, '/navlab/about');
});

test('normalizeDestination returns null for unparsable input, never throws', () => {
	assert.equal(normalizeDestination(null, { baseUrl: BASE }), null);
	assert.equal(normalizeDestination('', { baseUrl: BASE }), null);
	// no base and no parsable absolute → null
	assert.equal(normalizeDestination('/contact'), null);
});

test('compareDestinations: same-origin path differences are mismatches', () => {
	const result = compareDestinations('/contact', `${BASE}/about`, { baseUrl: BASE });
	assert.equal(result.match, false);
	assert.equal(result.reason, 'path-difference');
	assert.equal(result.expectedPath, '/contact');
	assert.equal(result.actualPath, '/about');
});

test('compareDestinations: trailing slash tolerated', () => {
	const result = compareDestinations('/contact', `${BASE}/contact/`, { baseUrl: BASE });
	assert.equal(result.match, true);
});

test('compareDestinations: hash-only difference passes when expected has no hash', () => {
	const result = compareDestinations('/contact', `${BASE}/contact#form`, { baseUrl: BASE });
	assert.equal(result.match, true, 'hash ignored when the expected value has none');
});

test('compareDestinations: hash difference FAILS when the expected value carries a hash', () => {
	const result = compareDestinations('/contact#form', `${BASE}/contact#other`, { baseUrl: BASE });
	assert.equal(result.match, false);
	assert.equal(result.reason, 'hash-difference');
});

test('compareDestinations: query string ignored when the expected value has none', () => {
	const result = compareDestinations('/contact', `${BASE}/contact?utm=nav`, { baseUrl: BASE });
	assert.equal(result.match, true);
});

test('compareDestinations: cross-origin mismatch uses the full URL', () => {
	const result = compareDestinations(`${BASE}/contact`, 'https://elsewhere.test/contact', { baseUrl: BASE });
	assert.equal(result.match, false);
	assert.equal(result.reason, 'path-difference');
	assert.equal(result.expectedPath, `${BASE}/contact`);
	assert.equal(result.actualPath, 'https://elsewhere.test/contact');
});

test('compareDestinations: unparsable expected is a mismatch with reason recorded', () => {
	const result = compareDestinations(null, `${BASE}/contact`, { baseUrl: BASE });
	assert.equal(result.match, false);
	assert.equal(result.reason, 'unparsable-expected');
});

test('compareDestinations: nested path differences are preserved, not collapsed', () => {
	assert.equal(compareDestinations('/products/1', `${BASE}/products/2`, { baseUrl: BASE }).match, false);
	assert.equal(compareDestinations('/products/1', `${BASE}/products/1/details`, { baseUrl: BASE }).match, false);
	assert.equal(compareDestinations('/', `${BASE}/contact`, { baseUrl: BASE }).match, false);
	assert.equal(compareDestinations('/', BASE, { baseUrl: BASE }).match, true);
});

test('navigationFinding: full diagnostic shape through the candidate pipeline', () => {
	const finding = navigationFinding({
		checkId: 'NAV-001',
		label: 'Contact',
		expectedDestination: '/contact',
		actualDestination: `${BASE}/about`,
		observedHeading: 'About us',
		comparison: compareDestinations('/contact', `${BASE}/about`, { baseUrl: BASE }),
		selector: 'header > nav > a:nth-of-type(2)',
		url: `${BASE}/navlab`,
		pageTitle: 'About us',
		evidence: [{ type: 'screenshot', id: 'ART-00000001', ref: 'NAV-001-failure.png' }],
		engine: 'chromium'
	});
	assert.equal(finding.detector, 'navigation.destination_mismatch');
	assert.equal(finding.category, 'navigation');
	assert.equal(finding.severity, 'high');
	assert.equal(finding.expected, '/contact');
	assert.match(finding.actual, /navigated to \/about/);
	assert.match(finding.actual, /About us/);
	assert.equal(finding.data.checkId, 'NAV-001');
	assert.equal(finding.data.module, 'Navigation Testing');
	assert.equal(finding.data.failureType, 'Incorrect Navigation / Destination Mismatch');
	assert.equal(finding.data.expectedDestination, '/contact');
	assert.equal(finding.data.actualDestination, `${BASE}/about`);
	assert.equal(finding.data.observedHeading, 'About us');
	assert.equal(finding.data.evidenceRefs[0].ref, 'NAV-001-failure.png');
	assert.deepEqual(finding.evidenceRefs[0].matchedOn, ['NAV-001']);
	assert.ok(finding.steps.length >= 3);
	assert.match(finding.steps[1], /Contact/);
	// The candidate contract holds (no thrown validation error).
	assert.equal(typeof finding.fingerprint, 'string');
	assert.ok(finding.fingerprint.length >= 24);
});

test('navigationFinding: evidence array may be empty (finding still valid)', () => {
	const finding = navigationFinding({
		checkId: 'NAV-002',
		label: 'Docs',
		expectedDestination: '/docs',
		actualDestination: `${BASE}/blog`,
		observedHeading: null,
		comparison: compareDestinations('/docs', `${BASE}/blog`, { baseUrl: BASE }),
		selector: 'nav a',
		url: BASE
	});
	assert.equal(finding.data.checkId, 'NAV-002');
	assert.equal(finding.data.observedHeading, null);
	assert.equal(finding.data.evidenceRefs.length, 0);
	assert.doesNotMatch(finding.actual, /About us/);
});

test('navigationPass: PASSED record shape, no finding attached', () => {
	const pass = navigationPass({
		checkId: 'NAV-003',
		label: 'Contact',
		expectedDestination: '/contact',
		actualDestination: `${BASE}/contact`,
		observedHeading: 'Contact us',
		url: BASE,
		selector: 'nav a:nth-of-type(2)'
	});
	assert.equal(pass.status, 'PASSED');
	assert.equal(pass.checkId, 'NAV-003');
	assert.equal(pass.observedHeading, 'Contact us');
	assert.equal(pass.finding, undefined);
});

test('OUTCOMES ladder separates blocked and no-navigation from mismatch', () => {
	assert.equal(OUTCOMES.MISMATCH, 'destination_mismatch');
	assert.notEqual(OUTCOMES.BLOCKED, OUTCOMES.MISMATCH);
	assert.notEqual(OUTCOMES.NO_NAVIGATION, OUTCOMES.MISMATCH);
	assert.notEqual(OUTCOMES.ERROR, OUTCOMES.MISMATCH);
});
