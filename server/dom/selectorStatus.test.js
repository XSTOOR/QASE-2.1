/**
 * Phase 03 (#22428): unit tests for the six-status selector validation
 * vocabulary — status derivation, XPath-count consumption, shadow-selector
 * honesty, and the record-level combined view + summary aggregation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SELECTOR_STATUS, selectorStatus, recordSelectorStatuses, summarizeSelectorStatuses } from './selectorStatus.js';

test('selectorStatus: unique/ambiguous/invalid counts map to the vocabulary', () => {
	assert.deepEqual(selectorStatus({ kind: 'css', selector: '#go', strategy: 'id', matchCount: 1 }),
		{ status: SELECTOR_STATUS.VALID_UNIQUE, verified: true, matchCount: 1 });
	assert.deepEqual(selectorStatus({ kind: 'css', selector: 'p', strategy: 'path', matchCount: 3 }),
		{ status: SELECTOR_STATUS.VALID_MULTIPLE, verified: true, matchCount: 3 });
	assert.deepEqual(selectorStatus({ kind: 'css', selector: 'p', strategy: 'path', matchCount: 0 }),
		{ status: SELECTOR_STATUS.INVALID, verified: true, matchCount: 0 });
});

test('selectorStatus: missing and failed re-queries are not-verified, never invalid', () => {
	assert.deepEqual(selectorStatus({ kind: 'css', selector: 'p', strategy: 'path', matchCount: undefined }),
		{ status: SELECTOR_STATUS.NOT_VERIFIED, verified: false, matchCount: null });
	assert.deepEqual(selectorStatus({ kind: 'css', selector: 'p', strategy: 'path', matchCount: -1 }),
		{ status: SELECTOR_STATUS.NOT_VERIFIED, verified: false, matchCount: null });
});

test('selectorStatus: shadow >>> selectors are unsupported, regardless of counts', () => {
	assert.deepEqual(selectorStatus({ kind: 'css', selector: '#host >>> e12', strategy: 'shadow', matchCount: 1 }),
		{ status: SELECTOR_STATUS.UNSUPPORTED, verified: false, matchCount: null });
	assert.deepEqual(selectorStatus({ kind: 'css', selector: '#host >>> e12', strategy: 'path', matchCount: undefined }),
		{ status: SELECTOR_STATUS.UNSUPPORTED, verified: false, matchCount: null });
});

test('selectorStatus: unique but generated-value selectors are honestly unstable', () => {
	assert.deepEqual(selectorStatus({ kind: 'css', selector: '.css-1q2w3e', strategy: 'path', matchCount: 1 }),
		{ status: SELECTOR_STATUS.UNSTABLE, verified: true, matchCount: 1 });
	assert.equal(selectorStatus({ kind: 'css', selector: 'button[name="go"]', strategy: 'name', matchCount: 1 }).status,
		SELECTOR_STATUS.VALID_UNIQUE);
});

test('recordSelectorStatuses: XPath counts are consumed, combined view takes the best verified status', () => {
	// CSS ambiguous (2 matches), XPath unique — combined must upgrade on the
	// XPath information that was previously collected but discarded.
	const record = { elementId: 'e1', cssSelector: 'div > p:nth-of-type(2)', xpathSelector: '//p[normalize-space(text())="Docs"]' };
	const statuses = recordSelectorStatuses(record, new Map([['e1', { css: 2, xpath: 1 }]], 'path'));
	assert.equal(statuses.css.status, SELECTOR_STATUS.VALID_MULTIPLE);
	assert.equal(statuses.xpath.status, SELECTOR_STATUS.VALID_UNIQUE);
	assert.equal(statuses.combined, SELECTOR_STATUS.VALID_UNIQUE);

	// No XPath stored → xpath entry marked not-verified (absent), CSS decides.
	const noXpath = recordSelectorStatuses({ elementId: 'e2', cssSelector: '#go', xpathSelector: '' }, new Map([['e2', { css: 1 }]]));
	assert.equal(noXpath.xpath.absent, true);
	assert.equal(noXpath.combined, SELECTOR_STATUS.VALID_UNIQUE);

	// Nothing validated → not-verified everywhere.
	const unverified = recordSelectorStatuses({ elementId: 'e3', cssSelector: '#go', xpathSelector: '//*[@id="go"]' }, new Map());
	assert.equal(unverified.combined, SELECTOR_STATUS.NOT_VERIFIED);
});

test('recordSelectorStatuses: unsupported combined when the CSS selector is a shadow path', () => {
	const record = { elementId: 'e1', cssSelector: '#host >>> e12', xpathSelector: '' };
	const statuses = recordSelectorStatuses(record, new Map(), 'shadow');
	assert.equal(statuses.css.status, SELECTOR_STATUS.UNSUPPORTED);
	assert.equal(statuses.combined, SELECTOR_STATUS.UNSUPPORTED);
});

test('summarizeSelectorStatuses: honest aggregation including not-verified', () => {
	const records = [
		{ selectorStatuses: { combined: SELECTOR_STATUS.VALID_UNIQUE } },
		{ selectorStatuses: { combined: SELECTOR_STATUS.VALID_UNIQUE } },
		{ selectorStatuses: { combined: SELECTOR_STATUS.VALID_MULTIPLE } },
		{ selectorStatuses: { combined: SELECTOR_STATUS.UNSUPPORTED } },
		{ selectorStatuses: { combined: SELECTOR_STATUS.NOT_VERIFIED } },
		{}, // no status at all → not-verified (never counted as valid)
	];
	assert.deepEqual(summarizeSelectorStatuses(records), {
		'valid-unique': 2,
		'valid-multiple': 1,
		invalid: 0,
		unstable: 0,
		unsupported: 1,
		'not-verified': 2,
	});
});

test('SELECTOR_STATUS is a frozen six-value vocabulary', () => {
	assert.equal(Object.keys(SELECTOR_STATUS).length, 6);
	assert.throws(() => { SELECTOR_STATUS.VALID_UNIQUE = 'x'; });
});
