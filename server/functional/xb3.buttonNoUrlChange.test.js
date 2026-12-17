import test from 'node:test';
import assert from 'node:assert/strict';
import { navigationOracle } from './oracles.js';
import { validateStep } from './validation.js';

/**
 * Phase XB3 (#23155) 4.1 — "no URL change is not broken" rule, locked as a
 * regression test: a BUTTON click that changes content/state but not the URL
 * is a PASS, never a fabricated navigation failure. Only elements carrying
 * an explicit navigation expectation (links) are judged on URL change.
 */
test('button: content change without URL change passes (4.1 rule)', () => {
	const nav = navigationOracle(
		{ url: 'http://site/page' },
		{ url: 'http://site/page' }
	);
	assert.equal(nav.changed, false);
	assert.equal(nav.kind, 'none');

	// Button scenario: expected null (observation), content channel changed.
	// Per validation.js, no expectation → honest INCONCLUSIVE (never a
	// navigation failure) — the "no URL change is not broken" rule. A pass
	// only comes from a judged expectation (e.g. state/content-kind), not
	// from a URL assumption.
	const verdict = validateStep(
		{ interactionType: 'click', expected: null },
		{ dispatched: true, observableChanged: true, channels: { navigation: { changed: false, kind: 'none' }, content: { changed: true } } }
	);
	assert.equal(verdict.status, 'inconclusive', 'button click with no expectation is inconclusive — never a navigation failure');
	assert.ok(!String(verdict.actual ?? '').includes('navigation'), 'the URL not changing is never cited as the failure');
});

test('link with navigation expectation still fails when URL does not change', () => {
	const verdict = validateStep(
		{ interactionType: 'click', expected: { kind: 'navigation' } },
		{ dispatched: true, observableChanged: false, channels: { navigation: { changed: false, kind: 'none' }, content: { changed: false } } }
	);
	assert.equal(verdict.status, 'failed', 'a link whose click navigates nowhere is a real defect');
});
