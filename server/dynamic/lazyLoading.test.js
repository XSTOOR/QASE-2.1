/**
 * Lazy-loading validation tests (SF5, #23277).
 * Unit tests: classifyLazyElement (pure), lazyToClassificationInputs, limits.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_LAZY_LIMITS,
	LAZY_STATUSES,
	classifyLazyElement,
	lazyToClassificationInputs,
} from './lazyLoading.js';

test('classifyLazyElement — loaded image', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: true, src: '/a.png', currentSrc: '/a.png', naturalWidth: 100, naturalHeight: 50, complete: true });
	assert.equal(verdict.status, LAZY_STATUSES.LOADED);
});

test('classifyLazyElement — off-screen with lazy convention is intentionally deferred (never flagged)', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: false, loading: 'lazy', src: null, dataSrc: '/later.png', naturalWidth: 0, complete: false });
	assert.equal(verdict.status, LAZY_STATUSES.INTENTIONALLY_DEFERRED);
});

test('classifyLazyElement — off-screen data-src with no src is deferred', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: false, src: null, dataSrc: '/later.png', naturalWidth: 0, complete: false });
	assert.equal(verdict.status, LAZY_STATUSES.INTENTIONALLY_DEFERRED);
});

test('classifyLazyElement — visible with no src and no convention → not-loading (defect candidate)', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: true, src: null, dataSrc: null, loading: null, srcset: false, naturalWidth: 0, complete: false });
	assert.equal(verdict.status, LAZY_STATUSES.NOT_LOADING);
});

test('classifyLazyElement — visible, complete, naturalWidth 0, has src → broken', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: true, src: '/broken.png', currentSrc: '/broken.png', naturalWidth: 0, complete: true });
	assert.equal(verdict.status, LAZY_STATUSES.BROKEN_ON_APPROACH);
});

test('classifyLazyElement — visible, has src, load in progress → pending (honest, not a finding)', () => {
	const verdict = classifyLazyElement({ tag: 'img', visible: true, src: '/slow.png', currentSrc: '/slow.png', naturalWidth: 0, complete: false });
	assert.equal(verdict.status, LAZY_STATUSES.PENDING);
});

test('classifyLazyElement — null element → skipped', () => {
	assert.equal(classifyLazyElement(null).status, LAZY_STATUSES.SKIPPED);
	assert.equal(classifyLazyElement(undefined).status, LAZY_STATUSES.SKIPPED);
});

test('lazyToClassificationInputs — only defect candidates become inputs', () => {
	const report = {
		elements: [
			{ status: LAZY_STATUSES.NOT_LOADING, reason: 'r1', tag: 'img', id: 'a', selector: '#a' },
			{ status: LAZY_STATUSES.BROKEN_ON_APPROACH, reason: 'r2', tag: 'img', id: 'b', selector: '#b' },
			{ status: LAZY_STATUSES.INTENTIONALLY_DEFERRED, reason: 'r3', tag: 'img' },
			{ status: LAZY_STATUSES.PENDING, reason: 'r4', tag: 'img' },
			{ status: LAZY_STATUSES.LOADED, reason: 'r5', tag: 'img' },
		],
	};
	const inputs = lazyToClassificationInputs(report, { pageUrl: '/x' });
	assert.equal(inputs.length, 2);
	assert.equal(inputs[0].defectKind, 'lazy-content-missing');
	assert.equal(inputs[1].defectKind, 'broken-media');
	assert.equal(inputs[1].source, 'rendering');
	assert.equal(inputs[0].details.pageUrl, '/x');
	assert.deepEqual(lazyToClassificationInputs(null), []);
	assert.deepEqual(lazyToClassificationInputs({}), []);
});

test('DEFAULT_LAZY_LIMITS — bounded', () => {
	assert.ok(DEFAULT_LAZY_LIMITS.maxElements > 0 && DEFAULT_LAZY_LIMITS.maxElements <= 200);
	assert.ok(DEFAULT_LAZY_LIMITS.settleMs > 0 && DEFAULT_LAZY_LIMITS.settleMs <= 3000);
});
