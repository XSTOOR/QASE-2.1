/**
 * Phase 10N · #24359 — Evidence capture + individual rerun.
 *
 * Evidence: screenshots ONLY for confirmed issues where visually relevant,
 * stored through the existing artifactStore (.qase/artifacts/<runId>/,
 * ART- ids). Never fabricated; no screenshots for background requests that
 * add no value; the issue records gain an honest screenshotRef (artifact id)
 * or an explicit 'not captured' note.
 *
 * Rerun: re-execute ONE subcategory against the recorded target URL on a
 * REAL new Edge page, or investigate an individual request (GET replay via
 * the page context — never replaying sensitive payloads). The rerun result
 * is recorded as a new monitoring cycle linked to the original issue.
 */
import { randomUUID } from 'node:crypto';

/**
 * Decide whether an issue warrants a screenshot (visually relevant only).
 * Background request failures (trackers, beacons, subresource noise) gain
 * nothing from a screenshot of the page; user-visible page context does.
 */
export function isVisuallyRelevant(issue) {
	if (!issue || typeof issue !== 'object') return false;
	const category = issue.category ?? '';
	// Page-level/user-visible failures.
	const visual = [
		'http-5xx-response', 'http-4xx-response', 'navigation-failure', 'network-connection-failure',
		'page-crash', 'mixed-content', 'javascript-resource-failure', 'css-resource-failure',
		'image-resource-failure', 'font-resource-failure', 'uncaught-js-exception', 'console-error',
	];
	// Background-only request failures (websockets, sse, api, perf) are NOT
	// visually relevant by themselves — the page state adds no evidence.
	const backgroundOnly = [
		'websocket-connection-failure', 'streaming-failure', 'api-response-failure',
		'api-performance-issue', 'slow-resource-loading', 'duplicate-network-request',
		'request-timeout', 'failed-http-request', 'unhandled-promise-rejection',
		'cors-failure', 'browser-runtime-failure',
	];
	if (backgroundOnly.includes(category)) return false;
	return visual.includes(category);
}

/**
 * Capture evidence for confirmed issues. Requires a LIVE page (the cycle's
 * page still open at classification time); when the page is gone or the
 * capture fails, the issue keeps an honest 'not captured' note — never a
 * fabricated reference.
 *
 * @param {Array} issues - classified issue records (mutated: screenshotRef)
 * @param {object} capture - { page, artifactStore, session, browser? }
 * @returns {Promise<{captured: number, skipped: number, reason: string}>}
 */
export async function captureIssueEvidence(issues = [], capture = {}) {
	const { page, artifactStore, session, browser } = capture;
	let captured = 0;
	let skipped = 0;
	if (!page || !artifactStore || !session) {
		for (const issue of issues) issue.evidenceNote = 'screenshot not captured (no live page / artifact store at classification time)';
		return { captured: 0, skipped: issues.length, reason: 'no live page or artifact store' };
	}
	for (const issue of issues) {
		if (!isVisuallyRelevant(issue)) {
			issue.evidenceNote = issue.evidenceNote ?? 'screenshot not captured (not visually relevant for this issue category)';
			skipped++;
			continue;
		}
		try {
			// Reuse the browser's marked screenshot when available (same
			// visual evidence path as every other QASE phase).
			const bytes = browser?.markedScreenshot
				? await browser.markedScreenshot(page)
				: await page.screenshot({ type: 'jpeg', quality: 55 });
			const saved = await artifactStore.save(session, {
				type: 'screenshot',
				fileName: `network-runtime-issue-${issue.fingerprint}.jpg`,
				bytes,
				label: `Network & Runtime issue evidence (${issue.category})`,
			});
			issue.screenshotRef = saved?.artifactId ?? null;
			issue.evidenceNote = issue.screenshotRef ? undefined : 'screenshot not captured (artifact store rejected the capture)';
			captured += issue.screenshotRef ? 1 : 0;
		} catch {
			issue.evidenceNote = 'screenshot not captured (capture failed)';
			skipped++;
		}
	}
	return { captured, skipped, reason: captured || skipped ? null : 'no issues' };
}

/** Sensitive query-param check — a rerun URL must be sanitized-safe.
 *  ALWAYS strips the query: rerun replay never carries ANY parameters
 *  (clean or sensitive) — a rerun validates the endpoint, not the session. */
function isAbsoluteHttpUrl(url) {
	return /^https?:\/\//i.test(url) && URL.canParse(url);
}

export function sanitizeRerunUrl(url, pageOrigin) {
	if (typeof url !== 'string' || !url) return { ok: false, reason: 'no URL recorded' };
	// No fallback origin: a non-absolute recorded URL must never silently resolve
	// against a synthetic host. Only pageOrigin (a real page the run visited) is
	// trusted for relative resolution.
	const relative = !isAbsoluteHttpUrl(url);
	if (relative && !isAbsoluteHttpUrl(pageOrigin ?? '')) {
		return { ok: false, reason: 'recorded URL is not absolute and no page origin recorded' };
	}
	let parsed;
	try { parsed = relative ? new URL(url, pageOrigin) : new URL(url); }
	catch { return { ok: false, reason: 'recorded URL is not parseable' }; }
	const hadSensitive = parsed.search.length > 0;
	parsed.search = '';
	return { ok: true, url: parsed.origin + parsed.pathname, sanitized: hadSensitive };
}

/**
 * Normalize a rerun request: { mode: 'subcategory' | 'request' }.
 *   subcategory → { mode, subcategory, targetUrl }
 *   request     → { mode, method, requestUrl } (GET/HEAD only — never
 *                 replaying POST/PUT/PATCH payloads with sensitive bodies)
 */
export function normalizeRerunRequest(raw = {}) {
	if (!raw || typeof raw !== 'object') return { valid: false, error: 'rerun request must be an object' };
	if (raw.mode === 'subcategory') {
		const subcategory = String(raw.subcategory ?? '');
		if (!/^[a-z0-9-]+$/.test(subcategory)) return { valid: false, error: 'invalid subcategory id' };
		let targetUrl;
		try { targetUrl = new URL(String(raw.targetUrl ?? '')).href; }
		catch { return { valid: false, error: 'subcategory rerun requires a valid absolute targetUrl' }; }
		return { valid: true, mode: 'subcategory', subcategory, targetUrl };
	}
	if (raw.mode === 'request') {
		const method = String(raw.method ?? 'GET').toUpperCase();
		if (!['GET', 'HEAD'].includes(method)) return { valid: false, error: 'individual request rerun supports GET/HEAD only (never replays payload-bearing methods)' };
		const check = sanitizeRerunUrl(raw.requestUrl, null);
		if (!check.ok) return { valid: false, error: `requestUrl unusable: ${check.reason}` };
		return { valid: true, mode: 'request', method, requestUrl: check.url, sanitized: check.sanitized };
	}
	return { valid: false, error: 'mode must be "subcategory" or "request"' };
}

/**
 * Link a rerun result to its originating issue: appends the new cycle to the
 * session's networkRuntime cycle stash with a rerunOf reference. The result
 * is ALWAYS a new monitoring cycle (never overwrites the original).
 */
export function recordRerunCycle(session, { request, report }) {
	if (!session || typeof session !== 'object') return null;
	const cycle = {
		...report,
		rerunId: randomUUID(),
		rerunOf: {
			mode: request.mode,
			...(request.mode === 'subcategory' ? { subcategory: request.subcategory, targetUrl: request.targetUrl } : { method: request.method, requestUrl: request.requestUrl }),
			requestedAt: new Date().toISOString(),
		},
	};
	session.domIntelPhaseReports ??= {};
	session.domIntelPhaseReports.networkRuntime ??= [];
	session.domIntelPhaseReports.networkRuntime.push(cycle);
	return cycle;
}
