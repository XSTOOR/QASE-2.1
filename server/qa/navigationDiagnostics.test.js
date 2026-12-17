import test from 'node:test';
import assert from 'node:assert/strict';
import {
	NAVIGATION_ERROR_CATEGORIES, TRANSIENT_CATEGORIES,
	classifyNavigationError, isTransientCategory,
	buildNavigationDiagnostics, navigationFailureHeadline
} from './navigationDiagnostics.js';

// ---- classifier: representative error strings per category ----

test('classifies WebKit shared-library launch failure as browser_launch', () => {
	const err = new Error('browserType.launch: Target page, context or browser has been closed\nBrowser logs:\nMiniBrowser: error while loading shared libraries: libgstreamer-1.0.so.0');
	assert.equal(classifyNavigationError(err), 'browser_launch');
});

test('classifies missing bundle as browser_launch', () => {
	assert.equal(classifyNavigationError(new Error("Executable doesn't exist at /path/webkit")), 'browser_launch');
});

test('classifies engine-availability message as browser_environment', () => {
	assert.equal(classifyNavigationError(new Error('The WebKit browser bundle is not installed on this server. Run: npx playwright install webkit')), 'browser_environment');
});

test('classifies display failure as display_unavailable', () => {
	assert.equal(classifyNavigationError(new Error('No display available for the WebKit (Safari engine) browser.')), 'display_unavailable');
});

test('classifies DNS failures as dns_failure', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_NAME_NOT_RESOLVED at https://nope.invalid')), 'dns_failure');
	assert.equal(classifyNavigationError(new Error('getaddrinfo ENOTFOUND nope.invalid')), 'dns_failure');
});

test('classifies certificate failures as ssl_certificate', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_CERT_AUTHORITY_INVALID at https://self-signed.example')), 'ssl_certificate');
	assert.equal(classifyNavigationError(new Error('SSL_ERROR_BAD_CERT_DOMAIN')), 'ssl_certificate');
});

test('classifies connection refused as http_error_status', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_CONNECTION_REFUSED at http://localhost:9999')), 'http_error_status');
});

test('classifies timeouts as navigation_timeout', () => {
	assert.equal(classifyNavigationError(new Error('Timeout 30000ms exceeded.')), 'navigation_timeout');
	assert.equal(classifyNavigationError(new Error('net::ERR_CONNECTION_TIMED_OUT')), 'navigation_timeout');
});

test('classifies browser disconnection as browser_disconnected', () => {
	assert.equal(classifyNavigationError(new Error('Navigation failed because browser has disconnected the given page')), 'browser_disconnected');
	assert.equal(classifyNavigationError(new Error('Target closed')), 'browser_disconnected');
});

test('classifies redirect abort as unexpected_redirect', () => {
	assert.equal(classifyNavigationError(new Error('net::ERR_ABORTED by redirect')), 'unexpected_redirect');
});

test('unclassifiable falls back to unknown, never throws', () => {
	assert.equal(classifyNavigationError(new Error('weird failure')), 'unknown');
	assert.equal(classifyNavigationError(undefined), 'unknown');
	assert.equal(classifyNavigationError(''), 'unknown');
	assert.equal(classifyNavigationError(null), 'unknown');
});

// ---- transient policy ----

test('only transient categories are retryable', () => {
	for (const category of ['navigation_timeout', 'browser_disconnected', 'dns_failure']) {
		assert.equal(isTransientCategory(category), true, category);
	}
	for (const category of ['ssl_certificate', 'browser_launch', 'display_unavailable', 'http_error_status', 'unknown']) {
		assert.equal(isTransientCategory(category), false, category);
	}
});

test('every category has a recommended action', () => {
	for (const category of NAVIGATION_ERROR_CATEGORIES) {
		const d = buildNavigationDiagnostics({ category, originalError: 'x' });
		assert.equal(typeof d.recommendedAction, 'string', `missing action for ${category}`);
		assert.ok(d.recommendedAction.length > 20, `suspiciously short action for ${category}`);
	}
});

test('ssl_certificate recommended action states no bypass', () => {
	const d = buildNavigationDiagnostics({ category: 'ssl_certificate', originalError: 'net::ERR_CERT_AUTHORITY_INVALID' });
	assert.match(d.recommendedAction, /does not bypass certificate validation/i);
});

// ---- diagnostics record ----

test('buildNavigationDiagnostics sanitizes invalid category and clamps error', () => {
	const d = buildNavigationDiagnostics({ category: 'made_up', originalError: 'x'.repeat(5000), targetUrl: 'https://example.com', attemptCount: 2 });
	assert.equal(d.category, 'unknown');
	assert.equal(d.originalError.length, 2000);
	assert.equal(d.attemptCount, 2);
	assert.equal(d.ts > 0, true);
});

test('buildNavigationDiagnostics passes through real fields', () => {
	const d = buildNavigationDiagnostics({
		targetUrl: 'https://drytis.com/', browser: 'Safari', browserVersion: '26.5',
		executionHost: 'QASE host', engine: 'webkit', attemptCount: 3,
		category: 'browser_launch', originalError: 'browserType.launch: Target page, context or browser has been closed',
		stage: 'Navigation', finalUrl: undefined, readiness: undefined, navigationTimeoutMs: 30000
	});
	assert.equal(d.category, 'browser_launch');
	assert.equal(d.browser, 'Safari');
	assert.equal(d.engine, 'webkit');
	assert.equal(d.navigationTimeoutMs, 30000);
	assert.equal(d.finalUrl, undefined);
});

// ---- headline ----

test('headline includes browser, url, category, original error and attempts', () => {
	const d = buildNavigationDiagnostics({
		targetUrl: 'https://drytis.com/', browser: 'Safari', browserVersion: '26.5', executionHost: 'the QASE host',
		category: 'browser_launch', originalError: 'browserType.launch: Target page, context or browser has been closed\nmore lines',
		attemptCount: 3
	});
	const line = navigationFailureHeadline(d);
	assert.match(line, /Safari 26\.5 could not load https:\/\/drytis\.com\/ on the QASE host — browser_launch/);
	assert.match(line, /Target page, context or browser has been closed/);
	assert.match(line, /after 3 attempts/);
});

test('headline returns undefined without category (legacy-safe)', () => {
	assert.equal(navigationFailureHeadline(undefined), undefined);
	assert.equal(navigationFailureHeadline({}), undefined);
});

test('headline handles missing optional fields gracefully', () => {
	const line = navigationFailureHeadline(buildNavigationDiagnostics({ category: 'dns_failure' }));
	assert.match(line, /dns_failure/);
	assert.ok(line.length < 600);
});
