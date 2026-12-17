import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	isExpectedDisappearance,
	suppressIfReappeared,
	classifyLazyContent,
	EXPECTED_DISAPPEARANCE_REASONS,
} from './routeChange.js';
import { detectLayoutShift } from './renderingDefects.js';

const NOW = 1_000_000;

test('isExpectedDisappearance: navigation within the window suppresses', () => {
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'div|#old-content|Old view text', goneAt: NOW },
		{ spaNavigations: [{ from: '/home', to: '/results', kind: 'spa-navigation', timestamp: NOW - 500 }], groups: [], windowMs: 2500 },
	);
	assert.equal(verdict.expected, true);
	assert.equal(verdict.reason, 'navigation');
	assert.match(verdict.detail, /\/home → \/results/);
});

test('isExpectedDisappearance: stale navigation (before window) does NOT suppress', () => {
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'div|#content|Some text', goneAt: NOW },
		{ spaNavigations: [{ from: '/home', to: '/results', kind: 'spa-navigation', timestamp: NOW - 60_000 }], groups: [], windowMs: 2500 },
	);
	assert.equal(verdict.expected, false);
});

test('isExpectedDisappearance: closed dialog within window suppresses as modal-close', () => {
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'div|#panel|Panel text', goneAt: NOW },
		{ dialogs: [{ type: 'alert', ts: NOW - 300 }], groups: [], windowMs: 2500 },
	);
	assert.equal(verdict.expected, true);
	assert.equal(verdict.reason, 'modal-close');
});

test('isExpectedDisappearance: modal vocabulary in the fingerprint suppresses', () => {
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'div|#modal-content|Modal body', goneAt: NOW },
		{ groups: [], windowMs: 2500 },
	);
	assert.equal(verdict.expected, true);
	assert.equal(verdict.reason, 'modal-close');
});

test('isExpectedDisappearance: same-role replacement in a group suppresses', () => {
	const groups = [{
		records: [{
			mutationType: 'childList',
			removed: { fingerprint: 'li|#item-1|First item' },
			changed: { fingerprint: 'li|#item-2|Second item' },
		}],
	}];
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'li|#item-1|First item', goneAt: NOW },
		{ groups, windowMs: 2500 },
	);
	assert.equal(verdict.expected, true);
	assert.equal(verdict.reason, 'same-role-replacement');
});

test('isExpectedDisappearance: no evidence → unexpected (honest)', () => {
	const verdict = isExpectedDisappearance(
		{ elementFingerprint: 'div|#plain|Plain content', goneAt: NOW },
		{ groups: [], windowMs: 2500 },
	);
	assert.equal(verdict.expected, false);
	assert.equal(verdict.reason, null);
});

test('EXPECTED_DISAPPEARANCE_REASONS is the closed vocabulary', () => {
	assert.deepEqual([...EXPECTED_DISAPPEARANCE_REASONS], ['modal-close', 'navigation', 'same-role-replacement']);
});

test('suppressIfReappeared: present within the window suppresses', () => {
	assert.equal(suppressIfReappeared({ candidate: { elementFingerprint: 'x' }, presentAtRecheck: true, recheckAt: NOW, goneAt: NOW - 1000, windowMs: 2500 }), true);
});

test('suppressIfReappeared: present but past the window does NOT suppress', () => {
	assert.equal(suppressIfReappeared({ candidate: { elementFingerprint: 'x' }, presentAtRecheck: true, recheckAt: NOW, goneAt: NOW - 10_000, windowMs: 2500 }), false);
});

test('suppressIfReappeared: absent at recheck does not suppress', () => {
	assert.equal(suppressIfReappeared({ candidate: { elementFingerprint: 'x' }, presentAtRecheck: false, recheckAt: NOW, goneAt: NOW - 100, windowMs: 2500 }), false);
});

test('classifyLazyContent: failed response → failed', () => {
	const [record] = classifyLazyContent({ correlations: [{ url: '/api/x', status: 500, classification: 'response-failed', reason: 'boom' }] });
	assert.equal(record.lazyClass, 'failed');
});

test('classifyLazyContent: stuck → pending (surfaced once via the stuck-state path, #24955)', () => {
	const [record] = classifyLazyContent({ correlations: [{ url: '/api/x', status: 200, classification: 'stuck', reason: 'no render' }] });
	// A stuck correlation is the stuck-state path's finding (Stuck Loading
	// Indicator); lazy-content must not duplicate it as lazy-content-missing.
	assert.equal(record.lazyClass, 'pending');
});

test('classifyLazyContent: no-correlation → pending (honest unknown)', () => {
	const [record] = classifyLazyContent({ correlations: [{ url: '/api/x', status: 200, classification: 'no-correlation', reason: 'window too short' }] });
	assert.equal(record.lazyClass, 'pending');
});

test('classifyLazyContent: server-slow → delayed', () => {
	const [record] = classifyLazyContent({ correlations: [{ url: '/api/x', status: 200, classification: 'server-slow', renderLatencyMs: 900, reason: 'slow' }] });
	assert.equal(record.lazyClass, 'delayed');
});

test('classifyLazyContent: partial when similarity below threshold', () => {
	const [record] = classifyLazyContent({
		correlations: [{ url: '/api/x', status: 200, classification: 'correlated', render: { container: 'div|#results|Completely different text here' }, reason: 'ok' }],
		groups: [{ container: 'div|#results|Completely different text here' }],
		expectedVocabulary: { '/api/x': { terms: ['Widget', 'A', 'Widget', 'B'] } },
		thresholds: { similarityThreshold: 0.6 },
	});
	assert.equal(record.lazyClass, 'partial');
	assert.ok(record.similarity < 0.6);
});

test('classifyLazyContent: correlated with matching vocabulary → arrived', () => {
	const [record] = classifyLazyContent({
		correlations: [{ url: '/api/x', status: 200, classification: 'correlated', render: { container: 'div|#results|Widget A Widget B' }, reason: 'ok' }],
		groups: [{ container: 'div|#results|Widget A Widget B' }],
		expectedVocabulary: { '/api/x': { terms: ['Widget', 'A', 'Widget', 'B'] } },
		thresholds: { similarityThreshold: 0.6 },
	});
	assert.equal(record.lazyClass, 'arrived');
});

test('classifyLazyContent: no expected vocabulary → correlated is arrived (never partial by guess)', () => {
	const [record] = classifyLazyContent({
		correlations: [{ url: '/api/x', status: 200, classification: 'correlated', render: null, reason: 'ok' }],
	});
	assert.equal(record.lazyClass, 'arrived');
});

// ---- layout shift scroll disambiguation (R5) ----

const sample = (y, scrollY = 0, visible = true) => ({ visible, rect: { x: 0, y, width: 100, height: 50 }, scrollY, scrollX: 0 });

test('detectLayoutShift: pure scroll movement is NOT a shift', () => {
	const result = detectLayoutShift([sample(500, 0), sample(300, 200), sample(100, 400)]);
	assert.equal(result, null);
});

test('detectLayoutShift: reflow drift larger than scroll IS a shift', () => {
	const result = detectLayoutShift([sample(100, 0), sample(300, 50)]);
	assert.ok(result);
	assert.equal(result.type, 'layout-shift');
	assert.ok(result.driftPx >= 24);
	assert.ok(result.scrollDelta);
});

test('detectLayoutShift: drift without scroll coordinates keeps pre-C behavior', () => {
	const noScroll = (y) => ({ visible: true, rect: { x: 0, y, width: 100, height: 50 } });
	const result = detectLayoutShift([noScroll(100), noScroll(200)]);
	assert.ok(result);
	assert.equal(result.scrollDelta, null);
});

test('detectLayoutShift: scroll in the opposite direction of the drift is still a shift', () => {
	// Element moves down 100px while the document scrolls UP 200px — content
	// moved AND scrolled; not pure scroll-following.
	const result = detectLayoutShift([sample(100, 0), sample(200, -200)]);
	assert.ok(result);
});
