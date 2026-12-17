/**
 * Phase 10 SFN1 (#23329) — in-page collector unit tests.
 *
 * Covers: script source shape (idempotent guard, no destructive patterns),
 * drain conversion (responses/failedRequests/pageErrors/security), masking
 * fail-closed, handled-rejection honesty, dedupe, limits, merge caps.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { IN_PAGE_COLLECTOR_SOURCE, isCollectorDrain, inPageEventsToLog, mergeInPageLog } from './inPageCollector.js';

test('collector source is self-contained, idempotent, and non-destructive', () => {
	assert.ok(IN_PAGE_COLLECTOR_SOURCE.includes('window.__qaseNetMon'), 'installs __qaseNetMon');
	assert.ok(IN_PAGE_COLLECTOR_SOURCE.includes('if (window.__qaseNetMon)'), 'idempotent guard');
	// The Safari facade blocks destructive storage/cookie patterns — the
	// collector must pass that guard by construction.
	assert.ok(!/\b(localStorage|sessionStorage)\s*\.\s*(clear|removeItem)\s*\(/.test(IN_PAGE_COLLECTOR_SOURCE));
	assert.ok(!/document\s*\.\s*cookie\s*=/.test(IN_PAGE_COLLECTOR_SOURCE));
	// Never captures bodies.
	assert.ok(!/\.text\(\)|\.json\(\)|\.body\b/.test(IN_PAGE_COLLECTOR_SOURCE.replace(/\.bodySize/g, '')), 'no body access');
});

test('isCollectorDrain validates the drain shape', () => {
	assert.equal(isCollectorDrain(null), false);
	assert.equal(isCollectorDrain({}), false);
	assert.equal(isCollectorDrain({ net: [], errors: [] }), true);
	assert.equal(isCollectorDrain({ net: [], errors: [], security: [], dropped: 1, limitations: [] }), true);
});

test('inPageEventsToLog converts responses with timing stamps', () => {
	const converted = inPageEventsToLog({
		net: [
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/items', method: 'GET', resourceType: 'xhr', startedAt: 1000, durationMs: 220, status: 200, ts: 1220 },
			{ kind: 'net', source: 'resource-timing', url: 'https://app.example/app.css', initiatorType: 'link', resourceType: 'stylesheet', startedAt: 500, durationMs: 80, transferSize: 5000, encodedBodySize: 5000, ts: 580 },
		],
		errors: [], security: [], dropped: 0, limitations: [],
	}, { stepId: 's1' });
	assert.equal(converted.responses.length, 2);
	const xhr = converted.responses[0];
	assert.equal(xhr.status, 200);
	assert.equal(xhr.latencyMs, 220);
	assert.equal(xhr.requestStartedAt, 1000);
	assert.equal(xhr.source, 'in-page');
	assert.equal(converted.responses[1].resourceTiming.transferSize, 5000);
	assert.equal(converted.summary.requests, 1); // resource-timing entry has no status
});

test('failed requests keep abort distinction and are masked', () => {
	const converted = inPageEventsToLog({
		net: [
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/x', method: 'GET', resourceType: 'xhr', startedAt: 1, ts: 5, failed: true, aborted: true, failure: 'AbortError: The operation was aborted' },
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://app.example/api/y?token=SECRETTOKEN123456', method: 'GET', resourceType: 'xhr', startedAt: 2, ts: 6, failed: true, failure: 'TypeError: NetworkError when attempting to fetch resource' },
		],
		errors: [], security: [], dropped: 0, limitations: [],
	});
	assert.equal(converted.failedRequests.length, 2);
	assert.equal(converted.failedRequests[0].aborted, true);
	assert.equal(converted.failedRequests[1].aborted, false);
	assert.ok(!converted.failedRequests[1].url.includes('SECRETTOKEN123456'), 'sensitive query param removed');
	assert.equal(converted.summary.failedRequests, 2);
});

test('runtime errors and unhandled rejections map to pageErrors; handled rejections are honest', () => {
	const converted = inPageEventsToLog({
		net: [],
		errors: [
			{ kind: 'uncaught', message: 'TypeError: x is undefined', ts: 10, source: 'https://app.example/app.js', line: 3, column: 7, stack: 'TypeError: x is undefined\n at f (app.js:3:7)' },
			{ kind: 'rejection', message: 'API failed', ts: 20 },
			{ kind: 'rejection', message: 'recovered later', ts: 30, handled: true },
		],
		security: [], dropped: 0, limitations: [],
	});
	assert.equal(converted.pageErrors.length, 3);
	assert.equal(converted.pageErrors[0].sourceChannel, 'in-page');
	assert.equal(converted.pageErrors[1].rejection, true);
	assert.equal(converted.pageErrors[2].handled, true, 'handled rejection marked, never a defect candidate');
	assert.equal(converted.summary.runtimeExceptions, 1);
	assert.equal(converted.summary.rejections, 1);
	assert.equal(converted.summary.handledRejections, 1);
});

test('security observations: mixed content and CSP/SRI', () => {
	const converted = inPageEventsToLog({
		net: [],
		errors: [],
		security: [
			{ kind: 'mixed-content', url: 'http://insecure.example/logo.png', state: 'loaded', ts: 1 },
			{ kind: 'spv', directive: 'script-src', blockedUrl: 'https://evil.example/x.js', disposition: 'enforce', statusCode: 200, ts: 2 },
		],
		dropped: 0, limitations: [],
	});
	assert.equal(converted.security.length, 2);
	assert.equal(converted.security[0].kind, 'mixed-content');
	assert.equal(converted.security[0].state, 'loaded');
	assert.equal(converted.security[1].kind, 'csp-or-sri-violation');
	assert.equal(converted.security[1].directive, 'script-src');
	assert.equal(converted.summary.securityObservations, 2);
});

test('duplicate net events within one drain dedupe by url+method+second bucket', () => {
	const converted = inPageEventsToLog({
		net: [
			{ kind: 'net', source: 'fetch-instrumentation', url: 'https://a.example/api', method: 'GET', resourceType: 'xhr', startedAt: 1000, durationMs: 50, status: 200, ts: 1050 },
			{ kind: 'net', source: 'resource-timing', url: 'https://a.example/api', initiatorType: 'fetch', resourceType: 'xhr', startedAt: 1010, durationMs: 50, ts: 1060 },
		],
		errors: [], security: [], dropped: 0, limitations: [],
	});
	assert.equal(converted.responses.length, 1, 'fetch + resource-timing views of the same request collapse');
});

test('caps are bounded and drops counted honestly', () => {
	const net = Array.from({ length: 500 }, (_, i) => ({ kind: 'net', source: 'fetch-instrumentation', url: `https://a.example/api/${i}`, method: 'GET', resourceType: 'xhr', startedAt: i, durationMs: 1, status: 200, ts: i }));
	const converted = inPageEventsToLog({ net, errors: [], security: [], dropped: 7, limitations: ['spv-unavailable'] });
	assert.ok(converted.responses.length <= 400, 'responses capped');
	assert.ok(converted.inPage.dropped > 0, 'overflow counted');
	assert.equal(converted.inPage.limitations.length, 1);
});

test('drain shape mismatch returns empty honest log', () => {
	const converted = inPageEventsToLog(null);
	assert.deepEqual(converted.responses, []);
	assert.deepEqual(converted.pageErrors, []);
});

test('mergeInPageLog merges into existing page log within caps without duplicates', () => {
	const log = { console: [], pageErrors: [{ message: 'old', ts: 1 }], failedRequests: [], responses: [{ url: 'https://a.example/one', status: 200, ts: 1 }] };
	const converted = inPageEventsToLog({ net: [
		{ kind: 'net', source: 'fetch-instrumentation', url: 'https://a.example/two', method: 'GET', resourceType: 'xhr', startedAt: 2, durationMs: 5, status: 204, ts: 7 },
	], errors: [{ kind: 'uncaught', message: 'boom', ts: 9 }], security: [{ kind: 'mixed-content', url: 'http://x.example/a.png', state: 'loaded', ts: 8 }], dropped: 0, limitations: [] });
	mergeInPageLog(log, converted);
	assert.equal(log.responses.length, 2);
	assert.equal(log.pageErrors.length, 2);
	assert.equal(log.security.length, 1);
	// Merging the same converted data again must not duplicate.
	mergeInPageLog(log, converted);
	assert.equal(log.responses.length, 2);
	assert.equal(log.pageErrors.length, 2);
});

test('masking is fail-closed on error messages (JWT-shaped token removed)', () => {
	const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
	const converted = inPageEventsToLog({ net: [], errors: [{ kind: 'uncaught', message: `Auth failed for ${jwt}`, ts: 1 }], security: [], dropped: 0, limitations: [] });
	assert.ok(!converted.pageErrors[0].message.includes(jwt), 'JWT removed');
	assert.ok(converted.pageErrors[0].message.includes('••••••••'));
});
