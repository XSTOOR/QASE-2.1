/**
 * Navigation error taxonomy (#24398): classifies page-goto / browser-launch
 * failures into a stable category vocabulary and builds the structured
 * diagnostics record that report.js renders instead of the generic
 * "QASE could not load <url>" sentence. Pure functions — no I/O.
 *
 * Categories:
 *  browser_launch          — engine failed to launch (libs, sandbox, bundle)
 *  display_unavailable     — Xvfb/display missing for headful engines
 *  browser_environment     — host-level env problem (bundle present but broken)
 *  dns_failure             — hostname could not be resolved
 *  ssl_certificate         — TLS/certificate validation failure (never bypassed)
 *  http_error_status       — site responded with an HTTP error status
 *  navigation_timeout      — navigation exceeded the bounded timeout
 *  browser_disconnected    — browser/page died mid-navigation
 *  unexpected_redirect     — final URL differs from target in a blocking way
 *  cross_origin_restricted — frame access restriction blocked inspection
 *  dom_unavailable         — page loaded but DOM not accessible
 *  backend_failure         — QASE-side failure while contacting the engine
 *  unknown                 — anything else (original error preserved verbatim)
 */

export const NAVIGATION_ERROR_CATEGORIES = [
	'browser_launch', 'browser_environment', 'display_unavailable', 'dns_failure',
	'ssl_certificate', 'http_error_status', 'navigation_timeout', 'browser_disconnected',
	'unexpected_redirect', 'cross_origin_restricted', 'dom_unavailable', 'backend_failure', 'unknown'
];

/** Categories worth one bounded retry (transient). */
export const TRANSIENT_CATEGORIES = new Set(['navigation_timeout', 'browser_disconnected', 'dns_failure']);

/** Recommended action text per category — keyed off ACTUAL detected category. */
const RECOMMENDED_ACTIONS = {
	browser_launch: 'The browser engine failed to launch on the QASE host. Check the engine bundle and its system libraries (e.g. WebKit MiniBrowser shared libraries, Xvfb display) and retry the run.',
	browser_environment: 'The browser environment on the QASE host is not healthy. Verify the engine installation (system libraries, display server) before re-running.',
	display_unavailable: 'No display is available for the browser engine. Verify the virtual display (Xvfb) is running on the QASE host.',
	dns_failure: 'The target host could not be resolved from the QASE host. Verify DNS resolution and network connectivity for the target domain.',
	ssl_certificate: 'TLS certificate validation failed for the target site. The certificate is invalid — fix it at the origin; QASE does not bypass certificate validation.',
	http_error_status: 'The target site responded with an HTTP error status. Verify the target site is healthy and reachable.',
	navigation_timeout: 'Navigation exceeded the bounded timeout. Verify the target site responds promptly from the QASE host; if the site is legitimately slow, the navigation timeout can be reviewed after root-cause confirmation.',
	browser_disconnected: 'The browser session was lost during navigation. Re-run the test; if it recurs, check host resources (memory, file descriptors).',
	unexpected_redirect: 'The target redirected to a different final URL. Verify the redirect chain and target the final URL if that is the intended page.',
	cross_origin_restricted: 'Cross-origin restrictions blocked inspection of a frame. The main document was inspected; the restricted frame is reported as a limitation.',
	dom_unavailable: 'The page loaded but the DOM was not accessible for inspection. Verify the target page renders actual content (not a blank shell).',
	backend_failure: 'A QASE backend failure occurred while preparing navigation. Original error preserved — check the server logs.',
	unknown: 'The navigation failed for an unclassified reason. The original error is preserved verbatim in this report; check the server logs for the full stack.'
};

/** Playwright/error-message → category. First match wins. */
const MATCHERS = [
	// Engine launch layer (browserType.launch / engine resolution)
	[/browserType\.launch:.*(?:Target page, context or browser has been closed|Failed to launch)/i, 'browser_launch'],
	[/Executable doesn't exist|browserType\.launch.*(not installed|bundle)/i, 'browser_launch'],
	[/error while loading shared libraries/i, 'browser_launch'],
	[/No display available/i, 'display_unavailable'],
	[/browser.*not installed on this server/i, 'browser_environment'],
	// Navigation layer (page.goto)
	[/net::ERR_NAME_NOT_RESOLVED|ERR_NAME_NOT_RESOLVED|getaddrinfo (?:ENOTFOUND|EAI_AGAIN)/i, 'dns_failure'],
	[/net::ERR_CERT|ERR_CERT_|SSL_ERROR_|SSL error|certificate.*(?:invalid|expired|mismatch|authority|self.?signed)|self.?signed certificate|x509|tls handshake/i, 'ssl_certificate'],
	[/net::ERR_CONNECTION_REFUSED|ERR_CONNECTION_REFUSED|ECONNREFUSED/i, 'http_error_status'],
	[/net::ERR_CONNECTION_RESET|ERR_CONNECTION_RESET|ECONNRESET/i, 'browser_disconnected'],
	[/net::ERR_CONNECTION_TIMED_OUT|ERR_CONNECTION_TIMED_OUT/i, 'navigation_timeout'],
	[/net::ERR_ABORTED|ERR_ABORTED/i, 'unexpected_redirect'],
	[/Timeout \d+ms exceeded|net::ERR_TIMED_OUT/i, 'navigation_timeout'],
	[/Navigation failed because browser has disconnected|Target page, context or browser has been closed|Target closed|Session closed/i, 'browser_disconnected'],
	[/ERR_FAILED/i, 'unknown']
];

/**
 * Classify a navigation/launch error into a category. Accepts an Error-like or
 * a message string; always returns a member of NAVIGATION_ERROR_CATEGORIES.
 */
export function classifyNavigationError(error) {
	const message = String(error?.message ?? error ?? '').trim();
	if (!message) return 'unknown';
	for (const [pattern, category] of MATCHERS) {
		if (pattern.test(message)) return category;
	}
	return 'unknown';
}

/** True when the category justifies one bounded retry. */
export function isTransientCategory(category) {
	return TRANSIENT_CATEGORIES.has(category);
}

/**
 * Build the navigation diagnostics record from actual execution data.
 * All fields optional; the report renders only what exists (legacy-safe).
 */
export function buildNavigationDiagnostics({ targetUrl, browser, browserVersion, executionHost, engine, attemptCount, category, originalError, stage, finalUrl, readiness, navigationTimeoutMs, httpStatus, ts = Date.now() } = {}) {
	const categorySafe = NAVIGATION_ERROR_CATEGORIES.includes(category) ? category : 'unknown';
	return {
		targetUrl,
		browser,
		browserVersion,
		executionHost,
		engine,
		executionStage: stage,
		category: categorySafe,
		originalError: typeof originalError === 'string' ? originalError.slice(0, 2000) : originalError ? String(originalError).slice(0, 2000) : undefined,
		attemptCount,
		finalUrl,
		readiness,
		navigationTimeoutMs,
		httpStatus,
		ts,
		recommendedAction: RECOMMENDED_ACTIONS[categorySafe]
	};
}

/** The structured one-liner for the blocked-run reason (headline). */
export function navigationFailureHeadline(diagnostics) {
	if (!diagnostics?.category) return undefined;
	const where = diagnostics.executionHost ? ` on ${diagnostics.executionHost}` : '';
	const browserLabel = diagnostics.browser ? `${diagnostics.browser}${diagnostics.browserVersion ? ` ${diagnostics.browserVersion}` : ''}` : 'the browser';
	const firstLine = String(diagnostics.originalError ?? '').split('\n')[0].slice(0, 160);
	const detail = firstLine ? `: ${firstLine}` : '';
	const attempts = diagnostics.attemptCount > 1 ? ` (after ${diagnostics.attemptCount} attempts)` : '';
	return `${browserLabel} could not load ${diagnostics.targetUrl ?? 'the target'}${where} — ${diagnostics.category}${detail}${attempts}. ${diagnostics.recommendedAction ?? ''}`.trim();
}
