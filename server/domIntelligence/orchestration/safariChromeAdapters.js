/**
 * Prompt A O3 (#23623): Safari WebDriver browser adapter.
 *
 * Wraps the EXISTING server/safari/ layer (Safari 00 + Phase 13):
 *   - webDriverManager: W3C connection to QASE_SAFARI_WEBDRIVER_URL,
 *     bounded commands, honest environment_not_available /
 *     webdriver_not_available statuses.
 *   - sessionManager: session records with real W3C identity
 *     (browserName/browserVersion/platformName from the endpoint's own
 *     capabilities), single-session lock semantics, dispose cleanup.
 *   - pageFacade: Safari-compatible WebDriver commands + JS execution.
 *   - realAvailability: capability detection (Layer-1 probe).
 *   - capabilities: Safari capability matrix with honest unsupported
 *     markers — NEVER CDP, and unsupported capability is reported as a
 *     capability limitation, never an application defect.
 *
 * The adapter implements the shared ADAPTER_CONTRACT. All injected for
 * tests; production wires the real server/safari/ modules.
 */
import { resolveAdapter, createSessionLockManager, validateAdapter } from './browserAdapters.js';

export const SAFARI_WEBDRIVER_ADAPTER_VERSION = '1.0.0';

/**
 * @param {object} options
 * @param {object} options.safari        The server/safari/ adapter aggregate
 *   (createSafariAdapter() result: initialize/health/…). Injected.
 * @param {object} options.sessionManager createSafariSessionManager() result.
 * @param {object} options.pageFacade     createSafariPageFacade() result.
 * @param {object} options.realAvailability resolveSafariRealAvailability() (probe).
 * @param {object} options.lockManager    Injected lock manager (default: fresh).
 * @param {object} options.logger         Structured logger.
 */
export function createSafariWebDriverAdapter(options = {}) {
	const safari = options.safari;
	const sessionManager = options.sessionManager;
	const pageFacade = options.pageFacade;
	const realAvailability = options.realAvailability ?? null;
	const locks = options.lockManager ?? createSessionLockManager();
	const log = options.logger ?? { event: () => {}, error: () => {} };
	const sessions = new Map(); // sessionKey → session record

	const adapter = {
		id: 'safari-webdriver',
		kind: 'safari-webdriver',
		version: SAFARI_WEBDRIVER_ADAPTER_VERSION,

		/** Capability detection — honest Safari capability map, never CDP. */
		async capabilities() {
			const availability = realAvailability ? await realAvailability() : { status: 'unknown', reason: 'no availability probe injected' };
			return {
				browser: 'safari',
				driver: 'safaridriver (W3C WebDriver)',
				cdp: false, // Safari NEVER CDP — structural, not a capability finding
				availability,
				sessionLocks: locks.status(),
			};
		},

		/** Initialize a shared Safari session for an execution. */
		async initialize({ sessionKey, selection } = {}) {
			const key = sessionKey ?? 'safari-default';
			if (sessions.has(key)) {
				return { ok: true, session: sessions.get(key), reused: true };
			}
			const availability = realAvailability ? await realAvailability() : { status: 'unknown' };
			if (availability.status !== 'ready') {
				return {
					ok: false,
					status: availability.status ?? 'unavailable',
					reason: `real Safari WebDriver not available (${availability.status ?? 'unavailable'}${availability.reason ? `: ${availability.reason}` : ''}) — session not created`,
					honest: true,
				};
			}
			if (!safari?.initialize) {
				return { ok: false, status: 'adapter_incomplete', reason: 'server/safari/ aggregate not injected', honest: true };
			}
			const init = await safari.initialize();
			if (!init?.ok) {
				return { ok: false, status: init?.status ?? 'initialization_failed', reason: init?.reason ?? 'Safari WebDriver initialization failed', honest: true };
			}
			const session = { sessionKey: key, startedAt: Date.now(), provenance: 'real-safari-webdriver', selection: selection ?? null };
			sessions.set(key, session);
			return { ok: true, session, reused: false };
		},

		/** DOM inspection through the Safari layer (pageFacade/inspectionService). */
		async inspect({ sessionKey = 'safari-default', selector } = {}) {
			const session = sessions.get(sessionKey);
			if (!session) return { ok: false, reason: `no Safari session '${sessionKey}' — initialize first`, honest: true };
			if (!pageFacade?.inspect) {
				return { ok: false, reason: 'pageFacade inspection not injected', honest: true, capabilityLimitation: 'DOM inspection unavailable through this adapter configuration' };
			}
			return await pageFacade.inspect(selector);
		},

		/** Element interaction — ALWAYS under the page-state lock. */
		async interact({ sessionKey = 'safari-default', action, target } = {}) {
			const session = sessions.get(sessionKey);
			if (!session) return { ok: false, reason: `no Safari session '${sessionKey}'`, honest: true };
			return locks.withLock(sessionKey, `interact:${action}:${target ?? ''}`, async () => {
				if (!pageFacade?.interact) return { ok: false, reason: 'pageFacade interaction not injected', honest: true };
				return pageFacade.interact(action, target);
			});
		},

		/** Navigation — lock-guarded page-state change. */
		async navigate({ sessionKey = 'safari-default', url } = {}) {
			const session = sessions.get(sessionKey);
			if (!session) return { ok: false, reason: `no Safari session '${sessionKey}'`, honest: true };
			return locks.withLock(sessionKey, `navigate:${url}`, async () => {
				if (!pageFacade?.navigate) return { ok: false, reason: 'pageFacade navigation not injected', honest: true };
				return pageFacade.navigate(url);
			});
		},

		/** Screenshot capture (safaridriver: viewport-only — known honest limit). */
		async screenshot({ sessionKey = 'safari-default' } = {}) {
			const session = sessions.get(sessionKey);
			if (!session) return { ok: false, reason: `no Safari session '${sessionKey}'`, honest: true };
			if (!pageFacade?.screenshot) {
				return { ok: false, reason: 'pageFacade screenshot not injected', honest: true, capabilityLimitation: 'screenshot capture unavailable through this adapter configuration' };
			}
			return pageFacade.screenshot();
		},

		/** Browser metadata with honest unavailable markers (Phase 13 §2.12). */
		metadata() {
			return {
				adapter: 'safari-webdriver',
				browser: 'Safari',
				browserVersion: 'unavailable until session initialize (W3C capabilities from the endpoint)',
				os: 'unavailable until session initialize',
				cdp: false,
				provenance: 'real-safari-webdriver',
			};
		},

		/** Session + lock teardown — runs for success, failure, cancel. */
		async cleanup({ sessionKey } = {}) {
			const released = sessionKey
				? locks.release(sessionKey, undefined) // force-release on teardown
				: locks.releaseAll();
			const session = sessionKey ? sessions.get(sessionKey) : null;
			sessions.delete(sessionKey ?? '');
			let disposal = { ok: true, noop: true };
			if (sessionManager?.dispose && session) {
				disposal = await sessionManager.dispose(session.sessionKey).catch(e => ({ ok: false, error: String(e?.message ?? e).slice(0, 200) }));
			}
			return { ok: true, locksReleased: released, sessionDisposed: disposal };
		},
	};

	const contract = validateAdapter(adapter);
	if (!contract.ok) {
		throw new Error(`Safari WebDriver adapter fails the shared contract: ${contract.issues.join('; ')}`);
	}
	return adapter;
}

/**
 * Chrome/Chromium adapter — delegates to the EXISTING Playwright/CDP path.
 * Exists to prove adapter isolation: Chrome CDP functionality remains in
 * its own adapter, separate from the Safari WebDriver adapter. It is a
 * THIN delegate: the engines already own the real Playwright browser; this
 * adapter exposes the shared contract over that same machinery (or an
 * injected page delegate) — it never reimplements browser control.
 */
export function createChromeBrowserAdapter(options = {}) {
	const locks = options.lockManager ?? createSessionLockManager();
	const pageDelegate = options.pageDelegate ?? null; // engine-provided Playwright page wrapper
	const metadataOverride = options.metadata ?? null;

	const adapter = {
		id: 'playwright',
		kind: 'playwright',

		async capabilities() {
			return {
				browser: 'chromium',
				driver: 'Playwright (CDP where required)',
				cdp: true,
				availability: { status: options.available === false ? 'unavailable' : 'available', reason: options.available === false ? 'no injected page delegate' : null },
			};
		},

		async initialize({ sessionKey = 'chrome-default' } = {}) {
			if (!pageDelegate) return { ok: false, status: 'adapter_incomplete', reason: 'no page delegate injected (engines own the Playwright browser)', honest: true };
			return { ok: true, session: { sessionKey, startedAt: Date.now(), provenance: 'chromium-playwright-cdp' } };
		},

		async inspect({ sessionKey = 'chrome-default', selector } = {}) {
			if (!pageDelegate?.inspect) return { ok: false, reason: 'no page delegate', honest: true };
			return pageDelegate.inspect(selector);
		},

		async interact({ sessionKey = 'chrome-default', action, target } = {}) {
			if (!pageDelegate?.interact) return { ok: false, reason: 'no page delegate', honest: true };
			return locks.withLock(sessionKey, `interact:${action}:${target ?? ''}`, () => pageDelegate.interact(action, target));
		},

		async navigate({ sessionKey = 'chrome-default', url } = {}) {
			if (!pageDelegate?.navigate) return { ok: false, reason: 'no page delegate', honest: true };
			return locks.withLock(sessionKey, `navigate:${url}`, () => pageDelegate.navigate(url));
		},

		async screenshot({ sessionKey = 'chrome-default' } = {}) {
			if (!pageDelegate?.screenshot) return { ok: false, reason: 'no page delegate', honest: true };
			return pageDelegate.screenshot();
		},

		metadata() {
			return metadataOverride ?? {
				adapter: 'playwright',
				browser: 'Chromium (Chrome)',
				browserVersion: 'unavailable until session initialize',
				os: 'unavailable until session initialize',
				cdp: true,
				provenance: 'chromium-playwright-cdp',
			};
		},

		async cleanup({ sessionKey } = {}) {
			if (sessionKey) locks.release(sessionKey, undefined);
			else locks.releaseAll();
			return { ok: true };
		},
	};

	const contract = validateAdapter(adapter);
	if (!contract.ok) {
		throw new Error(`Chrome adapter fails the shared contract: ${contract.issues.join('; ')}`);
	}
	return adapter;
}

export { resolveAdapter };
