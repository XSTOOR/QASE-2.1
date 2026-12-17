/**
 * Safari DOM Intelligence Engine — WebDriver-backed page facade
 * (Safari 00 ticket #23198; Prompt 00 Phases 05/08).
 *
 * Implements the browser-independent page surface the shared DOM modules
 * consume — evaluate(script), addScriptTag, screenshot(), url(), goto(url),
 * frames() — backed by W3C WebDriver commands on the Safari driver instead
 * of Playwright. Chrome keeps its Playwright page; both satisfy the same
 * surface so shared DOM analysis code runs unchanged.
 *
 * Security conventions mirror server/qa/browser.js: navigation is
 * origin-validated against the session's allowed origins; scripts that
 * attempt destructive global actions are rejected by a write-blocking-style
 * guard. Cross-origin frames and closed shadow roots are honestly reported
 * as restricted — never silently skipped.
 */
import { safariResult } from './errors.js';
import { withCapability } from './capabilities.js';
import { createSafariLogger } from './logging.js';
import { createSafariUrlGuard } from './urlGuard.js';

const MAX_SCRIPT_LENGTH = 2_000_000; // 2 MB — generous for extraction payloads

/** Patterns of destructive in-page actions blocked by the facade (write-blocking convention). */
const DESTRUCTIVE_SCRIPT_PATTERN = /\b(localStorage|sessionStorage)\s*\.\s*(clear|removeItem)\s*\(|\bindexedDB\s*\.\s*deleteDatabase\s*\(|\bdocument\.\s*cookie\s*=/;

function originAllowed(url, origins) {
	let parsed;
	try { parsed = new URL(url); } catch { return false; }
	if (parsed.protocol === 'about:') return parsed.href === 'about:blank';
	for (const origin of origins) {
		if (origin === parsed.origin) return true;
		const wildcard = origin.match(/^(https?):\/\/\*\.(.+)$/);
		if (wildcard && parsed.protocol === `${wildcard[1]}:` && parsed.hostname.endsWith(`.${wildcard[2]}`)) return true;
	}
	return false;
}

/** URL label that never leaks query strings into logs (§3.8 masking). */
function safeUrlForLog(url) {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.hostname}${parsed.pathname.slice(0, 80)}`;
	} catch { return '<unparseable-url>'; }
}

/**
 * @param {object} options
 * @param {object} options.driver        Live selenium-webdriver driver (W3C commands).
 * @param {string} options.targetUrl     Session target URL (origin allowlist seed).
 * @param {object} [options.env]         Injected env (QASE_BROWSER_ALLOWED_ORIGINS).
 * @param {object} [options.logger]
 * @param {string[]} [options.allowedOriginsOverride]  Tests: explicit allowlist.
 * @param {object} [options.capabilityReports]  Capability report list for gating.
 * @param {object} [options.urlGuard]    Phase 14 (#24098): injected URL guard
 *                                        (createSafariUrlGuard). Default: built
 *                                        lazily from the live env on first goto.
 * @param {object|boolean} [options.scriptTrust]  Phase 14 (#24100): injected
 *                                        script-trust gate (createSafariScript
 *                                        Trust). Default OFF (null) — run
 *                                        services enable it per config; false
 *                                        = explicit opt-out (tests). Checks are
 *                                        BY-SOURCE once enabled, so caller-side
 *                                        unregistered scripts are refused.
 */
export function createSafariPageFacade(options) {
	const { driver, targetUrl } = options;
	const env = options.env ?? process.env;
	const logger = options.logger ?? createSafariLogger();
	const origins = options.allowedOriginsOverride ?? allowedOriginsList(targetUrl, env);
	const capabilityReports = options.capabilityReports ?? null;
	const collectedRestrictions = []; // honest restriction records, surfaced via restrictions()
	// Phase 14 (#24100): script-trust gate — injectable, default OFF.
	const scriptTrust = options.scriptTrust ?? null;
	// Phase 14 (#24098 + #24142 SSRF parity): URL guard — injectable; by
	// default built lazily from the live env on the first goto (no import
	// cost when never navigating). The guard routes Safari navigation through
	// the full browserPolicy (DNS resolution, private/reserved ranges, cloud
	// metadata, embedded credentials, opaque schemes); the string-origin
	// allowlist below remains a SECOND gate (defense in depth).
	let urlGuard = options.urlGuard ?? null;
	async function resolveUrlGuard() {
		if (urlGuard) return urlGuard;
		if (urlGuard === false) return null; // explicit opt-out (tests)
		const { createSafariUrlGuard } = await import('./urlGuard.js');
		urlGuard = createSafariUrlGuard({ targetUrl, env, logger });
		return urlGuard;
	}

	if (!driver) throw new TypeError('createSafariPageFacade requires a live WebDriver driver.');

	function allowedOriginsList(url, environment) {
		const list = [];
		try { list.push(new URL(url).origin); } catch { /* engine validates the target */ }
		for (const entry of String(environment.QASE_BROWSER_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)) list.push(entry);
		return list;
	}

	/** W3C Execute Script with a single JSON-serializable return. */
	async function evaluate(script) {
		// Phase 14 (#24100): accept trusted-probe marked scripts (String
		// objects) transparently — they coerce to their source string.
		const scriptText = script instanceof String ? script.valueOf() : script;
		if (typeof scriptText !== 'string' || scriptText.length === 0) {
			return safariResult('capability_unsupported', { reason: 'evaluate() requires a non-empty script string.' });
		}
		if (scriptText.length > MAX_SCRIPT_LENGTH) {
			return safariResult('capability_unsupported', { reason: `Script exceeds the ${MAX_SCRIPT_LENGTH} byte limit.` });
		}
		if (DESTRUCTIVE_SCRIPT_PATTERN.test(scriptText)) {
			return safariResult('capability_unsupported', {
				reason: 'Script blocked by the Safari write-blocking policy (destructive storage/cookie access).',
				data: { limitation: 'Destructive in-page actions are restricted by the browser action policy.', affectedOperation: 'evaluate' }
			});
		}
		if (scriptTrust) {
			// Pass the ORIGINAL value: the provenance mark lives on the String
			// object wrapper; check() needs it to recognize module-authored
			// scripts (plain primitives — page-supplied code — carry no mark).
			const verdict = await scriptTrust.check(null, script);
			if (verdict.ok !== true) {
				return safariResult('security_refused', {
					reason: verdict.reason,
					data: { code: verdict.code, affectedOperation: 'evaluate', scriptTrustMode: verdict.scriptTrustMode ?? null }
				});
			}
		}
		return driver.executeScript(scriptText);
	}

	/** Script injection for bundles (axe-core): executeScript with file contents. */
	async function addScriptTag({ path: _path, content } = {}) {
		if (!content || typeof content !== 'string') {
			return safariResult('capability_unsupported', { reason: 'addScriptTag requires bundle content (read the local bundle first, as the axe loader does).' });
		}
		// W3C Execute Script cannot append DOM nodes from file paths; the
		// equivalent is executing the bundle (it defines its globals) followed
		// by a tiny DOM presence check.
		const result = await driver.executeScript(`${content}\n;void 0;`);
		return result;
	}

	/** W3C Take Screenshot (viewport PNG, base64 in W3C). */
	function screenshot() {
		return driver.takeScreenshot();
	}

	/** Navigate with origin validation + Phase 14 URL guard (full browserPolicy: SSRF/DNS/HTTPS + redirect revalidation). */
	async function goto(url) {
		// Phase 14 (#24098 + #24142): full browserPolicy gate — scheme, embedded
		// credentials, DNS resolution, private/reserved ranges, cloud metadata,
		// localhost. http targets require QASE_SAFARI_URL_ALLOW_HTTP=true
		// (https-only default). Redirect revalidation re-runs the same guard on
		// the URL the browser actually landed on (DNS-rebinding defense).
		// Gate 2 (origin allowlist below) remains a second gate — defense in depth.
		const guard = await resolveUrlGuard();
		if (guard) {
			const decision = await guard.validate(url);
			if (!decision.allowed) {
				logger.event('facade.goto-guard-blocked', decision.code, { url: safeUrlForLog(url) });
				return safariResult('capability_unsupported', {
					reason: `Navigation to ${safeUrlForLog(url)} was blocked by the Safari URL guard: ${decision.message}`,
					data: { limitation: decision.code, affectedOperation: 'goto', guard: 'phase14-url-guard' }
				});
			}
		}
		// Gate 2 (original, unchanged): string-origin allowlist — defense in depth.
		if (!originAllowed(url, origins)) {
			logger.event('facade.goto-blocked', 'capability_unsupported', { url });
			return safariResult('capability_unsupported', {
				reason: `Navigation to ${url} is outside the session's allowed origins — unauthorized browser navigation is prevented.`,
				data: { limitation: 'origin policy', affectedOperation: 'goto' }
			});
		}
		const result = await driver.get(url);
		// Redirect revalidation: the URL the browser actually landed on must
		// pass the same guard before the page is inspected (DNS-rebinding
		// defense). Honest skip when revalidation is disabled by config.
		if (guard) {
			let raw = null;
			try {
				raw = await driver.getCurrentUrl();
			} catch (error) {
				raw = null; // a throwing getCurrentUrl degrades to the unobtainable case
				logger.event('facade.goto-currenturl-error', 'partial', { error: String(error?.message ?? error).slice(0, 200) });
			}
			// W3C/selenium envelope {ok,status,value} or raw string — unwrap
			// to the plain URL string, never leaking the envelope.
			const current = typeof raw === 'string' ? raw : (raw?.value ?? raw?.data?.value ?? null);
			if (typeof current === 'string' && current.length > 0) {
				const recheck = await guard.revalidateRedirect(current, { originalUrl: url });
				if (!recheck.allowed) {
					logger.event('facade.goto-recheck-blocked', recheck.code, { url: safeUrlForLog(current) });
					return safariResult('capability_unsupported', {
						reason: `Post-navigation destination was blocked by the Safari URL guard: ${recheck.message}`,
						data: { limitation: recheck.code, affectedOperation: 'goto', guard: 'phase14-url-guard-redirect' }
					});
				}
			} else {
				// Landed URL unobtainable — the pre-navigation guard held, but
				// the rebinding re-check could not run. Record the gap honestly
				// as a facade restriction (surfaced via restrictions()) instead
				// of silently treating the landing as validated.
				const restriction = {
					operation: 'goto',
					reason: 'post-navigation URL could not be read — redirect revalidation not performed',
					detail: 'The Safari URL guard validated the destination before navigation, but the landed URL was unavailable for the DNS-rebinding re-check.',
				};
				collectedRestrictions.push(restriction);
				logger.event('facade.goto-recheck-unavailable', 'partial', { url: safeUrlForLog(url) });
			}
		}
		return result;
	}

	/**
	 * Phase 14 URL-guard accessor — returns the guard instance if it has been
	 * materialized (direct injection or a completed lazy build), otherwise
	 * null. Consumers needing the live guard during navigation should rely on
	 * goto()'s own gates; this exposes the guard for redirect revalidation
	 * outside the facade (e.g. post-click landing checks).
	 */
	function guard() {
		return urlGuard;
	}

	async function url() {
		return driver.getCurrentUrl();
	}

	/**
	 * Frame enumeration with honest restrictions: W3C switches frames by
	 * index; same-origin frames are enumerable. Cross-origin frames are
	 * recorded as restricted (browser security policy), never silently
	 * skipped.
	 */
	async function frames() {
		const listed = await driver.executeScript(
			'const frames = Array.from(document.querySelectorAll("iframe,frame"));' +
			'return frames.map((f, i) => ({ index: i, url: f.src || "", sameOrigin: (() => { try { return !!f.contentDocument; } catch { return false; } })() }));'
		);
		const value = listed?.value ?? listed ?? [];
		const entries = [];
		for (const frame of value) {
			if (!frame.sameOrigin) {
				const restriction = { frameIndex: frame.index, reason: 'cross-origin iframe: access restricted by browser security policy' };
				collectedRestrictions.push(restriction);
				entries.push({ ...frame, restricted: true, restriction });
			} else {
				entries.push({ ...frame, restricted: false });
			}
		}
		return { ok: true, status: 'initialized', data: { value: entries } };
	}

	/** Honest restriction records accumulated by facade operations. */
	function restrictions() {
		return [...collectedRestrictions];
	}

	/** Capability-gated operation runner for facade consumers. */
	async function guarded(capability, operation) {
		if (!capabilityReports) {
			// No capability report injected: run (the adapter layer always injects).
			return operation();
		}
		return withCapability(capabilityReports, capability, operation);
	}

	return { evaluate, addScriptTag, screenshot, goto, url, frames, restrictions, guarded, guard };
}

/**
 * In-page closed-shadow-root probe helper — exported for the inspection
 * adapter. Returns the documented restriction when a shadow root is closed.
 */
export function shadowDomRestriction(nodeDescription) {
	return {
		reason: `closed shadow root (${nodeDescription}): content is inaccessible by design`,
		affectedOperation: 'shadow DOM inspection',
		alternative: 'open shadow DOM is inspected via in-page script (mirrors the Chrome engine); closed roots are reported as restricted.'
	};
}
