/**
 * Navigation animation testing unit tests (SF3, #23275).
 * Pure functions: selectNavigationComponents, navToClassificationInput.
 * Browser-driven lifecycle tests live in navigationAnimation.webkit.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	NAV_ARCHETYPE_IDS,
	NAV_STATUSES,
	DEFAULT_NAV_LIMITS,
	selectNavigationComponents,
	navToClassificationInput,
} from './navigationAnimation.js';

test('selectNavigationComponents — nav archetypes selected from inspection records', () => {
	const elements = [
		{ elementId: 'e1', tagName: 'nav', attributes: { class: 'main-nav', role: 'navigation' }, cssSelector: 'nav.main-nav' },
		{ elementId: 'e2', tagName: 'button', attributes: { class: 'hamburger', 'aria-expanded': 'false' }, cssSelector: 'button.hamburger' },
		{ elementId: 'e3', tagName: 'div', attributes: { role: 'tablist', class: 'tabs' }, cssSelector: 'div.tabs' },
		{ elementId: 'e4', tagName: 'nav', attributes: { class: 'breadcrumbs' }, cssSelector: 'nav.breadcrumbs' },
		{ elementId: 'e5', tagName: 'div', attributes: { class: 'footer' }, cssSelector: 'div.footer' },
	];
	const selected = selectNavigationComponents(elements);
	const kinds = selected.map(s => s.navKind);
	assert.ok(kinds.includes('menu') || kinds.includes('responsive-nav'), `nav/hamburger should be selected: ${kinds.join(',')}`);
	assert.ok(kinds.includes('tab'), 'tablist should be selected');
	assert.ok(kinds.includes('breadcrumb'), 'breadcrumb pattern should be selected');
	assert.ok(!kinds.includes(undefined), 'no undefined kinds');
	// Non-nav element never selected.
	for (const s of selected) assert.notEqual(s.element.elementId, 'e5');
});

test('selectNavigationComponents — respects maxComponents bound', () => {
	const elements = Array.from({ length: 20 }, (_, i) => ({ elementId: `e${i}`, tagName: 'div', attributes: { class: 'tabs' }, cssSelector: `div.tabs${i}` }));
	const selected = selectNavigationComponents(elements, { maxComponents: 3 });
	assert.equal(selected.length, 3);
});

test('selectNavigationComponents — empty/absent inputs', () => {
	assert.deepEqual(selectNavigationComponents(null), []);
	assert.deepEqual(selectNavigationComponents([]), []);
	assert.deepEqual(selectNavigationComponents('nope'), []);
});

test('navToClassificationInput — statuses map to the existing taxonomy', () => {
	const neverOpened = navToClassificationInput({ status: NAV_STATUSES.NEVER_OPENED, reason: 'r', navKind: 'menu' });
	assert.equal(neverOpened.source, 'component');
	assert.equal(neverOpened.defectKind, 'never-opened');

	const stuck = navToClassificationInput({ status: NAV_STATUSES.STUCK_HALFWAY, reason: 'r' });
	assert.equal(stuck.defectKind, 'stuck-halfway');

	const neverClosed = navToClassificationInput({ status: NAV_STATUSES.NEVER_CLOSED, reason: 'r' });
	assert.equal(neverClosed.defectKind, 'never-closed');

	const overlap = navToClassificationInput({ status: NAV_STATUSES.OVERLAP_DETECTED, reason: 'r' });
	assert.equal(overlap.source, 'rendering');
	assert.equal(overlap.defectKind, 'nav-overlap');

	const mismatch = navToClassificationInput({ status: NAV_STATUSES.DESTINATION_MISMATCH, reason: 'r', href: '/x' });
	assert.equal(mismatch.source, 'spa');
	assert.equal(mismatch.defectKind, 'broken-navigation');

	const verified = navToClassificationInput({ status: NAV_STATUSES.DESTINATION_VERIFIED, reason: 'r' });
	assert.equal(verified.source, 'mutation');
	assert.equal(verified.expected, true);

	// Pass/skip/unverified statuses → null (never a finding).
	assert.equal(navToClassificationInput({ status: NAV_STATUSES.OPENED_IN_TIME, reason: 'ok' }), null);
	assert.equal(navToClassificationInput({ status: NAV_STATUSES.SKIPPED, reason: 's' }), null);
	assert.equal(navToClassificationInput({ status: NAV_STATUSES.DESTINATION_UNVERIFIED, reason: 'u' }), null);
	assert.equal(navToClassificationInput(null), null);
	assert.equal(navToClassificationInput({}), null);
});

test('NAV_ARCHETYPE_IDS — nav subset only, breadcrumb/sticky detected by pattern', () => {
	assert.ok(NAV_ARCHETYPE_IDS.includes('menu'));
	assert.ok(NAV_ARCHETYPE_IDS.includes('responsive-nav'));
	assert.ok(!NAV_ARCHETYPE_IDS.includes('modal'));
	assert.ok(!NAV_ARCHETYPE_IDS.includes('tooltip'));
});

test('DEFAULT_NAV_LIMITS — bounded, sane', () => {
	assert.ok(DEFAULT_NAV_LIMITS.openWithinMs > 0 && DEFAULT_NAV_LIMITS.openWithinMs <= 5000);
	assert.ok(DEFAULT_NAV_LIMITS.maxSamples > 0 && DEFAULT_NAV_LIMITS.maxSamples <= 60);
	assert.ok(DEFAULT_NAV_LIMITS.maxComponents > 0 && DEFAULT_NAV_LIMITS.maxComponents <= 25);
});
