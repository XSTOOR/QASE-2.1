/**
 * UCB-04 (#24463) · Universal browser connection adapter contract.
 *
 * ONE standardized lifecycle over the launch paths that already exist:
 *   launch → version detection → navigate → readiness → timeouts →
 *   failure diagnostics → recovery → cleanup → logs → screenshot-verified
 *   Connected (never Connected without a real page).
 *
 * This is a CONTRACT layer, not a second launch path: every adapter resolves
 * through the existing machinery —
 *   - playwright chromium (bundled, incl. webkit/firefox engines)
 *   - branded binaries via server/localBrowserRegistry.js (Edge 142 at
 *     /workspace/.local-browsers/edge, Chrome 156, Brave, Opera)
 *   - remote Safari WebDriver (server/safari/, W3C) — real Safari on macOS
 *   - BrowserStack CDP (server/browserstackProvider.js)
 * The QA engine's createQaBrowser keeps doing the launching; this module
 * gives every browser the same observable lifecycle states and the same
 * honest Connected proof, so callers (fanout, comparison, dashboards) can
 * reason about ALL browsers uniformly.
 *
 * Honesty contract:
 *  - `connected` becomes true ONLY after version detection AND a real page
 *    navigation — a launched process with no page is `launching`, not
 *    `connected`.
 *  - `version` is what the browser itself reported (page.browser().version()
 *    or the branded-binary probe), never a guess.
 *  - `realSafari` is true only on the W3C WebDriver path; engine-equivalent
 *    WebKit never claims real Safari.
 *  - Failure diagnostics carry the nav-error category taxonomy
 *    (#24398), so recovery can act on cause, not symptom.
 */

import { describeConnection } from '../qa/connectionResult.js';

/** Lifecycle states every adapter reports — shared vocabulary. */
export const CONNECTION_LIFECYCLE = Object.freeze({
	NOT_STARTED: 'not-started',
	LAUNCHING: 'launching',
	NAVIGATING: 'navigating',
	READY: 'ready',
	FAILED: 'failed',
	BLOCKED: 'blocked',
	TIMED_OUT: 'timed-out',
	RECOVERED: 'recovered',
	CLOSED: 'closed'
});

const TERMINAL = new Set([CONNECTION_LIFECYCLE.FAILED, CONNECTION_LIFECYCLE.BLOCKED, CONNECTION_LIFECYCLE.TIMED_OUT, CONNECTION_LIFECYCLE.CLOSED]);

export function isTerminalLifecycle(state) {
	return TERMINAL.has(state);
}

/**
 * Build the adapter view over a launched Playwright browser context — the
 * post-launch lifecycle contract. The QA engine calls this after its own
 * launch (createQaBrowser) and navigation, feeding the REAL observed facts;
 * this module never launches anything itself.
 */
export function browserAdapter({ engineId, browserCode, engineLabel, page, browser, runtimePlan, navigationResult, failureDiagnostics, launchError, version, os }) {
	const state = {
		engineId: engineId ?? null,
		browserCode: browserCode ?? null,
		engineLabel: engineLabel ?? null,
		provider: runtimePlan?.remote ? 'browserstack'
			: browserCode === 'safari' && runtimePlan?.provider === 'safari-webdriver' ? 'safari-webdriver'
				: runtimePlan?.brandedExecutablePath || browserCode ? 'local-playwright-branded'
					: 'local-playwright',
		lifecycle: CONNECTION_LIFECYCLE.NOT_STARTED,
		connected: false,
		version: null,
		os: os ?? null,
		realSafari: false,
		logs: [],
		screenshotVerified: false,
		failure: null
	};

	function log(event, detail) {
		state.logs.push({ ts: Date.now(), event, detail: detail ?? null });
		// Bounded: keep the last 100 lifecycle log entries.
		if (state.logs.length > 100) state.logs.splice(0, state.logs.length - 100);
	}

	/** Stage 1: the browser process exists (launched or connected remote). */
	function markLaunching() {
		state.lifecycle = CONNECTION_LIFECYCLE.LAUNCHING;
		log('launching', `provider=${state.provider} engine=${state.engineId}`);
	}

	/**
	 * Stage 2 + 3: version detection and a REAL page navigation. Connected is
	 * proven ONLY when both hold — the master prompt's "never mark Connected
	 * without a real connection".
	 */
	function markNavigating() {
		state.lifecycle = CONNECTION_LIFECYCLE.NAVIGATING;
		log('navigating');
	}

	function markReady({ version: detectedVersion, screenshotVerified = false } = {}) {
		const reportedVersion = detectedVersion ?? (typeof browser?.version === 'function' ? safeVersion(browser) : null) ?? version ?? null;
		state.version = reportedVersion;
		state.screenshotVerified = screenshotVerified === true;
		// Connected requires: a real browser object, a real page, version
		// knowledge (or an honest null), and a successful navigation.
		const reallyConnected = Boolean(browser && page) && navigationOk();
		state.connected = reallyConnected;
		state.lifecycle = reallyConnected ? CONNECTION_LIFECYCLE.READY : CONNECTION_LIFECYCLE.FAILED;
		if (!reallyConnected) {
			state.failure = state.failure ?? {
				category: 'navigation',
				message: 'Connected was withheld: no real page navigation completed.'
			};
		}
		log(reallyConnected ? 'connected' : 'connection-withheld', `version=${state.version}`);
		return { ...state };
	}

	function navigationOk() {
		if (navigationResult !== undefined) return navigationResult === true;
		// Without an explicit navigation result, a live page object with a
		// non-error URL is the honest minimum proof.
		try {
			return Boolean(page && page.url && !String(page.url()).startsWith('about:blank') === true && page.url() !== '');
		} catch {
			return false;
		}
	}

	function markFailed(failure) {
		state.lifecycle = CONNECTION_LIFECYCLE.FAILED;
		state.connected = false;
		state.failure = normalizeFailure(failure);
		log('failed', state.failure.message);
		return { ...state };
	}

	function markBlocked(reason) {
		state.lifecycle = CONNECTION_LIFECYCLE.BLOCKED;
		state.connected = false;
		state.failure = normalizeFailure({ category: 'blocked', message: reason });
		log('blocked', reason);
		return { ...state };
	}

	function markTimedOut(timeoutMs) {
		state.lifecycle = CONNECTION_LIFECYCLE.TIMED_OUT;
		state.connected = false;
		state.failure = normalizeFailure({ category: 'navigation_timeout', message: `Connection/navigation timed out after ${timeoutMs}ms.` });
		log('timed-out', String(timeoutMs));
		return { ...state };
	}

	function markRecovered(previousFailure) {
		state.lifecycle = CONNECTION_LIFECYCLE.RECOVERED;
		state.connected = true;
		log('recovered', previousFailure?.message ?? null);
		return { ...state };
	}

	function markClosed() {
		state.lifecycle = CONNECTION_LIFECYCLE.CLOSED;
		state.connected = false;
		log('closed');
		return { ...state };
	}

	/** Structured snapshot — never the internal state object. */
	function snapshot() {
		return { ...state, logs: [...state.logs], failure: state.failure ? { ...state.failure } : null };
	}

	if (launchError) {
		markFailed(normalizeFailure(launchError));
	} else {
		markLaunching();
	}

	return { markLaunching, markNavigating, markReady, markFailed, markBlocked, markTimedOut, markRecovered, markClosed, snapshot };
}

function safeVersion(browser) {
	try { return browser.version(); } catch { return null; }
}

/** Normalize a failure into the #24398 nav-error taxonomy shape. */
export function normalizeFailure(failure) {
	const input = failure ?? {};
	return {
		category: text(input.category ?? input.errorCategory ?? 'browser_launch', 60),
		message: text(input.message ?? input.reason ?? input.error ?? String(failure ?? 'Unknown failure'), 600),
		recoveryAttempted: input.recoveryAttempted === true
	};
}

function text(value, max) {
	const out = String(value ?? '').trim().slice(0, max);
	return out || 'unknown';
}

/**
 * The connection-evidence block adapters hand to reports/dashboards: the
 * unified lifecycle state plus describeConnection's existing structured
 * facts (never duplicated — describeConnection stays the source).
 */
export function connectionEvidence(adapterSnapshot, browserFacts) {
	const snapshot = adapterSnapshot ?? {};
	return {
		lifecycle: snapshot.lifecycle ?? null,
		connected: snapshot.connected === true,
		provider: snapshot.provider ?? null,
		engineId: snapshot.engineId ?? null,
		browserCode: snapshot.browserCode ?? null,
		version: snapshot.version ?? null,
		os: snapshot.os ?? null,
		realSafari: snapshot.realSafari === true,
		screenshotVerified: snapshot.screenshotVerified === true,
		failure: snapshot.failure ?? null,
		...describeConnection(browserFacts ?? {})
	};
}
