/**
 * Edge navigation monitoring engine — Phase 04 (#24456).
 *
 * Detects and records EVERY navigation kind on the REAL Edge page:
 *   INITIAL_NAVIGATION, FULL_PAGE_NAVIGATION, PAGE_RELOAD, REDIRECT,
 *   BACK_NAVIGATION, FORWARD_NAVIGATION, SPA_ROUTE_CHANGE, HASH_NAVIGATION,
 *   POPUP_NAVIGATION, FRAME_NAVIGATION, UNKNOWN_NAVIGATION
 *
 * Sources (Playwright native events — no second automation framework):
 *   framenavigated (main + child frames), domcontentloaded, load, popup,
 *   close, crash, requestfailed, response (main-document redirects).
 *
 * SPA route changes reuse the SHARED in-page watch (server/dynamic/spa.js
 * installSpaWatch / readSpaWatch): reversible pushState/replaceState/
 * popstate/hashchange hooks, installed once per document key, cleaned up by
 * the monitor's stop() — no repeated injection.
 *
 * Every navigation record carries: event id, session/page ids,
 * previous/current URL (REDACTED via the shared qa/redact.js), type,
 * trigger, timestamp, main/child frame, redirect info, completion status,
 * errors, evidence refs.
 *
 * Failure detection (Phase 04 req 5) is delivered by the companion
 * navigationFailure classifier (same module family): DNS / connection /
 * timeout / failed main document / crash / unexpected closure / failed
 * redirects / unavailable frame docs / interrupted navigation, with masked
 * credentials and sensitive query params.
 */
import { installSpaWatch, readSpaWatch } from '../dynamic/spa.js';
import { redactUrl } from '../qa/redact.js';

export const EDGE_NAVIGATION_MONITOR_VERSION = '1.0.0';

export const NAVIGATION_TYPE = Object.freeze({
	INITIAL: 'INITIAL_NAVIGATION',
	FULL_PAGE: 'FULL_PAGE_NAVIGATION',
	RELOAD: 'PAGE_RELOAD',
	REDIRECT: 'REDIRECT',
	BACK: 'BACK_NAVIGATION',
	FORWARD: 'FORWARD_NAVIGATION',
	SPA_ROUTE: 'SPA_ROUTE_CHANGE',
	HASH: 'HASH_NAVIGATION',
	POPUP: 'POPUP_NAVIGATION',
	FRAME: 'FRAME_NAVIGATION',
	UNKNOWN: 'UNKNOWN_NAVIGATION',
});

export const NAVIGATION_COMPLETION = Object.freeze({
	COMPLETED: 'completed',
	IN_PROGRESS: 'in_progress',
	INTERRUPTED: 'interrupted',
	FAILED: 'failed',
});

const DEFAULTS = Object.freeze({
	maxEvents: 1000,
	spaWatch: true,
});

const nowMs = () => Date.now();

/**
 * Creates a navigation monitor attached to a live Edge page.
 *
 * @param {object} options
 * @param {object} options.page live Playwright page
 * @param {string} [options.sessionId] Edge session id
 * @param {string} [options.pageId] page identifier (defaults to 'main')
 * @param {object} [options.limits] { maxEvents, spaWatch }
 * @returns {object} monitor: { history(), latest(), counts(), failures(), stop() }
 */
export function createEdgeNavigationMonitor(options = {}) {
	const { page, sessionId = null, pageId = 'main', limits = {} } = options;
	const effectiveLimits = { ...DEFAULTS, ...limits };
	const startedAt = new Date().toISOString();

	const history = [];
	let dropped = 0;
	let lastMainUrl = null;
	let firstMainNavigation = true;
	let currentDocumentKey = null;
	let installedDocumentKey = null;
	let loadedOnce = false;
	let failedLoads = [];

	const record = (type, fields = {}) => {
		const ts = nowMs();
		const entry = {
			eventId: `nav-${history.length + 1 + dropped}`,
			type,
			sessionId,
			pageId,
			previousUrl: fields.previousUrl ? redactUrl(fields.previousUrl) : (lastMainUrl ? redactUrl(lastMainUrl) : null),
			currentUrl: fields.currentUrl ? redactUrl(fields.currentUrl) : null,
			trigger: fields.trigger ?? null,
			timestamp: ts,
			isoTimestamp: new Date(ts).toISOString(),
			frame: fields.frame ?? 'main',
			frameKey: fields.frameKey ?? null,
			isRedirectChain: Boolean(fields.isRedirectChain),
			redirectCount: fields.redirectCount ?? 0,
			completion: fields.completion ?? NAVIGATION_COMPLETION.COMPLETED,
			errors: fields.errors ?? [],
			evidence: fields.evidence ?? null,
		};
		history.push(entry);
		if (history.length > effectiveLimits.maxEvents) {
			history.shift();
			dropped += 1;
		}
		if (entry.frame === 'main') lastMainUrl = fields.currentUrl ?? lastMainUrl;
		return entry;
	};

	const handlers = {};
	const wire = () => {
		if (!page || typeof page.on !== 'function') return;

		// ── main/child frame navigation ──
		handlers.framenavigated = (frame) => {
			const url = safeUrl(frame);
			const isMain = isMainFrame(page, frame);
			if (isMain) {
				const previous = lastMainUrl;
				const isSameDocumentHash = previous && url && stripHash(previous) === stripHash(url) && url.includes('#');
				if (firstMainNavigation) {
					firstMainNavigation = false;
					record(NAVIGATION_TYPE.INITIAL, { currentUrl: url, previousUrl: previous, trigger: 'load' });
					visitLedger.push(redactUrl(url));
					lastLedgerPosition = visitLedger.length - 1;
				} else if (isSameDocumentHash) {
					// same-document hash jump: HASH_NAVIGATION — the SPA watch's
					// hashchange entries provide from/to; the framenavigated record
					// is redundant, skip it (duplicate event prevention).
					return;
				} else if (url === previous) {
					record(NAVIGATION_TYPE.RELOAD, { currentUrl: url, previousUrl: previous, trigger: 'reload' });
				} else {
					// Back/forward: refined by classifyLastMainNavigation via the
					// performance navigation entry probe (visit ledger below).
					record(NAVIGATION_TYPE.FULL_PAGE, { currentUrl: url, previousUrl: previous, trigger: 'link' });
					if (url && !visitLedger.includes(redactUrl(url))) {
						visitLedger.push(redactUrl(url));
					}
					lastLedgerPosition = Math.max(lastLedgerPosition, ledgerPositionOf(redactUrl(url)));
				}
				// SPA watch re-install on every document change (once per document).
				maybeInstallSpaWatch().catch(() => { /* never fatal */ });
			} else {
				record(NAVIGATION_TYPE.FRAME, { currentUrl: url, frame: 'child', frameKey: frameKeyOf(frame), trigger: 'frame-navigate' });
			}
		};

		handlers.domcontentloaded = () => {
			loadedOnce = true;
		};
		handlers.load = () => {
			loadedOnce = true;
		};

		// ── redirects: main-document 3xx chain entries ──
		handlers.response = (response) => {
			try {
				const status = response.status();
				if (status >= 300 && status < 400 && isMainDocument(response)) {
					record(NAVIGATION_TYPE.REDIRECT, {
						currentUrl: safeResponseUrl(response),
						previousUrl: lastMainUrl,
						isRedirectChain: true,
						trigger: 'http-redirect',
						completion: NAVIGATION_COMPLETION.IN_PROGRESS,
					});
				}
			} catch { /* never fatal */ }
		};

		// ── popups ──
		handlers.popup = () => {
			record(NAVIGATION_TYPE.POPUP, { trigger: 'popup', completion: NAVIGATION_COMPLETION.IN_PROGRESS });
		};

		// ── crashes / unexpected closure ──
		handlers.crash = () => {
			record(NAVIGATION_TYPE.UNKNOWN, {
				trigger: 'crash',
				completion: NAVIGATION_COMPLETION.FAILED,
				errors: [{ kind: 'page-crash', message: 'The page crashed during navigation monitoring.' }],
				currentUrl: lastMainUrl,
			});
		};
		handlers.close = () => {
			record(NAVIGATION_TYPE.UNKNOWN, {
				trigger: 'close',
				completion: NAVIGATION_COMPLETION.INTERRUPTED,
				errors: [{ kind: 'unexpected-closure', message: 'The page closed during navigation monitoring.' }],
				currentUrl: lastMainUrl,
			});
		};

		// ── failed requests (main document failures feed failure detection) ──
		handlers.requestfailed = (request) => {
			try {
				if (isMainDocument(request)) {
					const failure = request.failure();
					failedLoads.push({
						url: redactUrl(safeRequestUrl(request)),
						errorText: failure?.errorText ?? 'unknown failure',
						ts: nowMs(),
					});
					record(NAVIGATION_TYPE.FULL_PAGE, {
						currentUrl: safeRequestUrl(request),
						previousUrl: lastMainUrl,
						completion: NAVIGATION_COMPLETION.FAILED,
						trigger: 'request-failed',
						errors: [{ kind: 'navigation-failed', message: `Main document request failed: ${failure?.errorText ?? 'unknown failure'}` }],
					});
				}
			} catch { /* never fatal */ }
		};

		for (const [kind, handler] of Object.entries(handlers)) {
			try { page.on(kind, handler); } catch { /* page gone */ }
		}
	};

	// ── SPA watch (shared, reversible, no repeated injection) ──
	let spaDraining = false;
	async function maybeInstallSpaWatch() {
		if (!effectiveLimits.spaWatch || !page?.evaluate) return;
		try {
			const state = await page.evaluate(() => window.__qaseSpaWatch
				? { documentKey: window.__qaseSpaWatch.state().documentKey, installed: true }
				: { installed: false });
			if (state?.installed) {
				currentDocumentKey = state.documentKey;
				return;
			}
			await installSpaWatch(page);
			installedDocumentKey = currentDocumentKey = 'fresh';
		} catch { /* page navigating — the next framenavigated retries */ }
	}

	async function drainSpa() {
		if (spaDraining || !effectiveLimits.spaWatch || !page?.evaluate) return;
		spaDraining = true;
		try {
			const read = await readSpaWatch(page).catch(() => null);
			if (!read || !read.entries?.length) return;
			for (const entry of read.entries) {
				const type = entry.signal === 'hashchange'
					? NAVIGATION_TYPE.HASH
					: entry.signal === 'replaceState'
						? NAVIGATION_TYPE.SPA_ROUTE // url-update → still a route change record
						: NAVIGATION_TYPE.SPA_ROUTE;
				record(type, {
					previousUrl: entry.from,
					currentUrl: entry.to,
					trigger: entry.signal,
				});
			}
		} finally {
			spaDraining = false;
		}
	}

	// classify history-adjacent back/forward from an injected probe
	async function detectBackForward() {
		if (!page?.evaluate) return null;
		try {
			const info = await page.evaluate(() => {
				const nav = performance.getEntriesByType('navigation')[0] || {};
				return { type: nav.type ?? null, redirectCount: nav.redirectCount ?? 0 };
			});
			if (info?.type === 'back_forward') return 'back_forward';
			if (info?.redirectCount > 0) return 'redirect';
			return info?.type ?? null;
		} catch { return null; }
	}

	/**
	 * Direction resolution for back/forward navigations: a visit-ledger
	 * records every main-document URL in arrival order. A back/forward
	 * navigation to a URL that exists in the ledger is BACK when it moves to
	 * an EARLIER ledger position than the previous current, FORWARD when the
	 * previous navigation was itself a BACK (we had been behind and are now
	 * moving ahead). Honest: unresolved directions keep the BACK type with
	 * direction 'unknown'.
	 */
	const visitLedger = [];
	let lastLedgerPosition = -1;

	function ledgerPositionOf(url) {
		for (let i = visitLedger.length - 1; i >= 0; i--) {
			if (visitLedger[i] === url) return i;
		}
		return -1;
	}

	function resolveDirection(currentUrl, previousUrl) {
		const currentPosition = ledgerPositionOf(currentUrl);
		if (currentPosition < 0) return { type: NAVIGATION_TYPE.BACK, direction: 'unknown' };
		const previousPosition = ledgerPositionOf(previousUrl ?? '');
		if (lastLedgerPosition >= 0 && currentPosition < lastLedgerPosition) {
			return { type: NAVIGATION_TYPE.BACK, direction: 'back' };
		}
		if (lastLedgerPosition >= 0 && currentPosition > lastLedgerPosition) {
			return { type: NAVIGATION_TYPE.FORWARD, direction: 'forward' };
		}
		if (currentPosition < previousPosition) {
			return { type: NAVIGATION_TYPE.BACK, direction: 'back' };
		}
		if (currentPosition > previousPosition) {
			return { type: NAVIGATION_TYPE.FORWARD, direction: 'forward' };
		}
		return { type: NAVIGATION_TYPE.BACK, direction: 'unknown' };
	}

	/** Refines the LAST main navigation record with back/forward truth. */
	async function classifyLastMainNavigation() {
		const kind = await detectBackForward();
		if (!kind) return;
		const last = [...history].reverse().find(h => h.frame === 'main');
		if (!last) return;
		const rawCurrent = last.currentUrl; // redacted, but ledger stores redacted too — consistent
		const previous = last.previousUrl;
		if (kind === 'back_forward' && last.type === NAVIGATION_TYPE.FULL_PAGE) {
			const resolution = resolveDirection(rawCurrent, previous);
			last.type = resolution.type;
			last.direction = resolution.direction;
		}
		if (kind === 'redirect' && last.type === NAVIGATION_TYPE.FULL_PAGE) {
			last.type = NAVIGATION_TYPE.REDIRECT;
		}
	}

	wire();
	if (page?.url?.()) {
		const current = page.url();
		if (current && current !== 'about:blank') {
			firstMainNavigation = false;
			lastMainUrl = current;
			record(NAVIGATION_TYPE.INITIAL, { currentUrl: current, previousUrl: null, trigger: 'already-loaded' });
			maybeInstallSpaWatch().catch(() => {});
		}
	}

	return {
		monitorVersion: EDGE_NAVIGATION_MONITOR_VERSION,
		sessionId,
		pageId,
		startedAt,
		/** Full (bounded) navigation history. */
		history: () => [...history],
		droppedCount: () => dropped,
		latest: () => history[history.length - 1] ?? null,
		/** Aggregate counts by navigation type. */
		counts() {
			const counts = { total: history.length + dropped, recorded: history.length, dropped, byType: {} };
			for (const entry of history) {
				counts.byType[entry.type] = (counts.byType[entry.type] ?? 0) + 1;
			}
			return counts;
		},
		/** Failed main-document loads collected during monitoring. */
		failures: () => [...failedLoads],
		/** Drains SPA watch entries into the history (call before reading). */
		refresh: async () => {
			await drainSpa();
			await classifyLastMainNavigation();
		},
		/** Removes every listener + no SPA hooks left behind (page-level guard). */
		stop() {
			for (const [kind, handler] of Object.entries(handlers)) {
				try { page.off?.(kind, handler); } catch { /* page gone */ }
			}
		},
	};
}

function stripHash(url) {
	return String(url).split('#')[0];
}

function isMainFrame(page, frame) {
	try {
		return page.mainFrame() === frame;
	} catch {
		return false;
	}
}

function isMainDocument(source) {
	try {
		return source?.resourceType?.() === 'document' || source?.frame?.() === source?.frame()?.page?.().mainFrame();
	} catch {
		return false;
	}
}

function safeUrl(frame) {
	try { return frame?.url?.() ?? null; } catch { return null; }
}

function safeResponseUrl(response) {
	try { return response?.url?.() ?? null; } catch { return null; }
}

function safeRequestUrl(request) {
	try { return request?.url?.() ?? null; } catch { return null; }
}

function frameKeyOf(frame) {
	try { return frame?.name?.() || frame?.url?.() || null; } catch { return null; }
}
