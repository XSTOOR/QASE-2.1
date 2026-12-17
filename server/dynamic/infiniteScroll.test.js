/**
 * Infinite scroll validation tests (SF4, #23276).
 * Unit: scrollToClassificationInput + limits. Browser lifecycle on real
 * WebKit lives in infiniteScroll.webkit.browser.test.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_SCROLL_LIMITS,
	SCROLL_STATUSES,
	scrollToClassificationInput,
} from './infiniteScroll.js';

test('DEFAULT_SCROLL_LIMITS — bounded loop', () => {
	assert.ok(DEFAULT_SCROLL_LIMITS.maxIterations > 0 && DEFAULT_SCROLL_LIMITS.maxIterations <= 10);
	assert.ok(DEFAULT_SCROLL_LIMITS.settleMs > 0 && DEFAULT_SCROLL_LIMITS.settleMs <= 3000);
});

test('scrollToClassificationInput — loading loop maps to stuck-loading', () => {
	const input = scrollToClassificationInput({ status: SCROLL_STATUSES.LOADING_LOOP, reason: 'r', cycles: [] });
	assert.equal(input.defectKind, 'stuck-loading');
	assert.equal(input.source, 'network');
});

test('scrollToClassificationInput — ended early maps to lazy-content-missing', () => {
	const input = scrollToClassificationInput({ status: SCROLL_STATUSES.ENDED_EARLY, reason: 'r' });
	assert.equal(input.defectKind, 'lazy-content-missing');
});

test('scrollToClassificationInput — more content is an expected change, never a finding', () => {
	const input = scrollToClassificationInput({ status: SCROLL_STATUSES.MORE_CONTENT_LOADED, reason: 'r', cycles: [{}] });
	assert.equal(input.source, 'mutation');
	assert.equal(input.expected, true);
	assert.equal(input.defectKind, undefined);
});

test('scrollToClassificationInput — no-more/duplicate/skipped → null (honest)', () => {
	assert.equal(scrollToClassificationInput({ status: SCROLL_STATUSES.NO_MORE_CONTENT, reason: 'r' }), null);
	assert.equal(scrollToClassificationInput({ status: SCROLL_STATUSES.DUPLICATE_CONTENT, reason: 'r' }), null);
	assert.equal(scrollToClassificationInput({ status: SCROLL_STATUSES.SKIPPED, reason: 'r' }), null);
	assert.equal(scrollToClassificationInput(null), null);
	assert.equal(scrollToClassificationInput({}), null);
});

test('scrollToClassificationInput — context carried', () => {
	const input = scrollToClassificationInput({ status: SCROLL_STATUSES.LOADING_LOOP, reason: 'r' }, { pageUrl: '/feed', runId: 'run-9' });
	assert.equal(input.details.pageUrl, '/feed');
	assert.equal(input.details.runId, 'run-9');
});
