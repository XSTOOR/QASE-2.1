/**
 * Standardized browser connection result for the DOM Intelligence Engine
 * (Phase 02 · ticket #22409).
 *
 * Produces the orchestrator-facing contract from EXISTING per-run state: the
 * run session, the browser layer's own fields, and the health monitor's
 * snapshot. Sensitive values (cookies, tokens, authorization headers) never
 * enter the structure — error text is passed through the existing sanitizer.
 */

// Kept for documentation of what is treated as sensitive when scrubbing text.
const SENSITIVE_PATTERN = /(authorization|cookie|token|password|secret|api[-_]?key|session[-_]?id\s*[:=])/i;

/**
 * Best-effort scrub of sensitive-looking substrings from free text.
 * Two passes: header-style `key: value` / `key=value` pairs, and
 * `Bearer <token>` schemes — the VALUE is redacted, not just the keyword.
 */
const SECRET_PAIR = /((?:authorization|cookie|token|password|secret|api[-_]?key)[\w-]*\s*[:=]\s*)["']?[A-Za-z0-9._~+/=:-]+/gi;
const BEARER_SCHEME = /\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

export function sanitizeDiagnosticText(text, max = 300) {
	if (!text) return null;
	let value = String(text).split('\n')[0].slice(0, max);
	value = value.replace(BEARER_SCHEME, '$1 [redacted]');
	value = value.replace(SECRET_PAIR, '$1[redacted]');
	return value;
}

/**
 * Phase 09 Edge (#24365): display label for a branded binary's brand code
 * when it genuinely launched. Falls back to the plan's browser label, then
 * null (caller keeps its engine default).
 */
const BRAND_DISPLAY = { chrome: 'Google Chrome', brave: 'Brave', opera: 'Opera', edge: 'Microsoft Edge' };
function browserNameForBrand(brandCode, plan) {
	if (brandCode && BRAND_DISPLAY[brandCode]) return BRAND_DISPLAY[brandCode];
	const label = plan?.browser ?? plan?.label ?? null;
	return label ? String(label) : null;
}

/**
 * Verified capability model — honest by construction. A capability is listed
 * as supported ONLY when the engine + connection method actually provide it
 * here. CDP is Chromium-only (never claimed for Firefox/WebKit); WebDriver
 * BiDi is unsupported on the installed Playwright and is always reported as
 * such with the evidence.
 */
const BIDI_UNSUPPORTED_REASON = 'WebDriver BiDi has no public API surface in Playwright 1.62.0 (no connectBiDi/launchBiDi on BrowserType); CDP is Chromium-only, Playwright engine-neutral APIs are the cross-browser path.';

export function browserCapabilities({ engineId, remote = false }) {
	const chromium = engineId === 'chromium';
	const supported = ['playwright-automation', 'context-isolation', 'viewport-emulation', 'page-lifecycle-events'];
	const unsupported = [];
	if (chromium && !remote) supported.push('cdp-protocol', 'cdp-dom-inspection', 'cdp-dom-snapshot', 'cdp-css', 'cdp-runtime', 'cdp-network', 'cdp-animation');
	if (!chromium) unsupported.push('cdp-protocol (Chromium-only)');
	if (remote) unsupported.push('cdp-protocol (remote connectOverCDP contexts do not support page-level CDP sessions)');
	unsupported.push(`webdriver-bidi (${BIDI_UNSUPPORTED_REASON})`);
	return { supported, unsupported };
}

/**
 * @param {object} browser The createQaBrowser result (has engine, version, plan, connectionInfo pieces).
 * @param {object} [context] { session, executionId?, healthSnapshot?, cdpStatus? }
 */
export function describeConnection(browser, { session, executionId, healthSnapshot, cdpStatus } = {}) {
	if (!browser) throw new TypeError('describeConnection requires the per-run browser object.');
	const engineId = browser.engine;
	const remote = Boolean(browser.plan?.remote);
	const caps = browserCapabilities({ engineId, remote });
	const health = healthSnapshot ?? {};
	// Phase 09 Edge (#24365): brand-honest browserName. A branded binary
	// (Microsoft Edge, Chrome, Brave, Opera) genuinely launched → the brand
	// label. A branded binary that fell back → honest fallback note, never
	// the brand. Otherwise the engine label (legacy behavior). Facts come
	// from the browser object's brandFacts() (real launch outcome) — absent
	// on legacy/fake browsers → plain engine label.
	let browserName = engineId === 'chromium' ? 'Chromium' : engineId === 'firefox' ? 'Firefox' : engineId === 'webkit' ? 'WebKit' : String(engineId ?? 'unknown');
	let browserBrand = null;
	let brandFallback = false;
	const brandFacts = typeof browser.brandFacts === 'function' ? browser.brandFacts() : null;
	const brandedBinary = brandFacts ?? browser.plan?.brandedBinary ?? null;
	if (brandedBinary?.path && brandedBinary.fallbackUsed !== true && engineId === 'chromium') {
		const code = typeof brandedBinary.browserCode === 'string' ? brandedBinary.browserCode.toLowerCase()
			: (typeof browser.plan?.browserCode === 'string' ? browser.plan.browserCode.toLowerCase() : null);
		browserBrand = code ?? 'chromium-brand';
		browserName = browserNameForBrand(browserBrand, browser.plan) ?? browserName;
	} else if (brandedBinary?.path && brandedBinary.fallbackUsed === true) {
		brandFallback = true;
		const code = typeof brandedBinary.browserCode === 'string' ? brandedBinary.browserCode.toLowerCase()
			: (typeof browser.plan?.browserCode === 'string' ? browser.plan.browserCode.toLowerCase() : null);
		browserName = `${browserNameForBrand(code, browser.plan) ?? 'The requested branded browser'} (fallback: bundled Chromium engine — ${String(brandedBinary.error ?? 'the branded binary failed to start').slice(0, 120)})`;
	}
	return {
		version: '1.0.0',
		executionId: executionId ?? null,
		projectId: session?.projectId ?? null,
		testRunId: session?.runId ?? session?.id ?? null,
		sessionId: session?.id ?? null,
		runId: session?.id ?? null,
		browserId: browser.plan?.browserId ?? null,
		browserName,
		browserVersion: typeof browser.version === 'function' ? browser.version() : browser.version ?? null,
		browserEngine: engineId ?? null,
		// Phase 09 Edge (#24365): additive brand facts (null / false when no
		// branded binary ran — legacy shape preserved).
		browserBrand,
		brandFallback,
		contextId: null, // per-context when phases request it; the run-level view has none yet
		pageId: null, // per-page when phases request it
		connectionMethod: engineId === 'chromium' && !remote ? 'cdp' : 'playwright',
		connectionStatus: health.status ?? 'connected',
		supportedCapabilities: caps.supported,
		unsupportedCapabilities: caps.unsupported,
		connectedAt: health.connectedAt ?? null,
		lastHealthCheck: health.lastHealthCheck ?? null,
		lastSuccessfulCommunication: health.lastSuccessfulCommunication ?? null,
		lastResponseTimeMs: health.lastResponseTimeMs ?? null,
		healthPollEnabled: Boolean(health.healthPollEnabled),
		cdpSessionStatus: cdpStatus ?? null,
		errorDetails: sanitizeDiagnosticText(health.errorDetails ?? null)
	};
}
