/**
 * Phase 14 central orchestration — production adapter-registry wiring
 * (ticket #24237, restores wiped #24229).
 *
 * The registry (browserAdapters.js) and the Safari WebDriver adapter
 * (safariChromeAdapters.js) existed as libraries but NOTHING outside tests
 * ever instantiated them: on a live instance no adapter was registered, so
 * safari-dom-14's "adapter registration in the orchestrator browser-adapter
 * registry" could not be claimed as verified.
 *
 * This module is the missing PRODUCTION wiring. It:
 *   - builds the adapter registry,
 *   - registers the Safari WebDriver adapter backed by the REAL
 *     server/safari/ layer (aggregate + sessionManager + pageFacade +
 *     realAvailability probe — W3C WebDriver, never CDP),
 *   - registers the Playwright (Chrome engine path) adapter as the default
 *     engine adapter used by QA/SQA/Founder runs (the engine itself
 *     launches the browser; the adapter records the shared session
 *     contract — attach/dispose/locks — used by the orchestrator),
 *   - exposes resolve(selection) with LIVE real-Safari availability so the
 *     honest blocked reasons (environment_not_available /
 *     webdriver_not_available) surface exactly as the Safari statuses
 *     vocabulary defines them.
 *
 * Reuse rules honored: no new orchestration service, no duplicate
 * registries, Chrome behavior unchanged (the playwright adapter resolves
 * exactly as before; nothing in the QA engine path is altered).
 *
 * Honest-status rules honored: resolve() NEVER fabricates real Safari —
 * when QASE_SAFARI_WEBDRIVER_URL is unconfigured (this Linux host) the
 * result is the honest blocked record from resolveAdapter + the real
 * availability probe, and engine-equivalent execution stays on the
 * playwright adapter, reported separately.
 */
import { createBrowserAdapterRegistry, resolveAdapter } from './browserAdapters.js';
import { createSafariWebDriverAdapter } from './safariChromeAdapters.js';

export const ADAPTER_WIRING_VERSION = '1.0.0';

/**
 * Sync probe factory over server/safari/realAvailability.js: the probe is
 * async (bounded connectivity check) but CREATING it is sync, so app.js
 * can wire the registry without top-level await.
 * @param {object} [options] { env }
 */
export function createSafariRealAvailabilityProbe({ env = process.env } = {}) {
	let mod = null;
	return async () => {
		try {
			mod ??= await import('../../safari/realAvailability.js');
			return await mod.resolveSafariRealAvailability({ env });
		} catch (error) {
			return { status: 'webdriver_not_available', reason: `real availability probe failed: ${error?.message ?? error}` };
		}
	};
}

/** Lazy imports resolved once per instance (kept out of module load path). */
let wiringCache = null;

/**
 * Build the production adapter wiring.
 *
 * @param {object} options
 * @param {object} options.env            Environment (default process.env).
 * @param {object} options.logger         Structured logger {event,error}.
 * @param {object} options.safariAggregate server/safari/ createSafariAdapter() result
 *                                        (injected; lazily created when absent).
 * @param {object} options.safariSessionManager createSafariSessionManager() result.
 * @param {object} options.safariPageFacade   createSafariPageFacade factory result.
 * @param {Function} options.realAvailabilityProbe async () => availability record
 *                                        (injected; defaults to server/safari/realAvailability).
 * @param {object} options.playwrightAdapter  Optional injected engine adapter
 *                                        (default: the minimal playwright contract below).
 */
export function createAdapterWiring(options = {}) {
	const env = options.env ?? process.env;
	const log = options.logger ?? { event: () => {}, error: () => {} };

	const registry = createBrowserAdapterRegistry();
	const registrations = [];

	// — Playwright (Chrome/engine) adapter: default engine path —
	// The QA/SQA/Founder engines already own browser launch through
	// Playwright; this adapter records that contract so the orchestrator
	// can sequence modules against a KNOWN engine session without
	// launching a second browser (manager.js attachBrowser does the same
	// for the legacy path). Chrome behavior is unchanged.
	// The engine-owned session is DELEGATED: inspect/interact/navigate/
	// screenshot forward to the attached engine browser when one is
	// registered via attachEngineSession, and report the honest
	// 'engine session not attached' record otherwise (never fabricated).
	const engineSession = { browser: null };
	function engineGuard(operation, fn) {
		return async (input = {}) => {
			const browser = engineSession.browser;
			if (!browser) {
				return { ok: false, honest: true, reason: `engine session not attached (${operation}) — the QA engine attaches its own browser before module waves execute` };
			}
			return fn(browser, input);
		};
	}
	const playwrightAdapter = options.playwrightAdapter ?? {
		id: 'playwright',
		kind: 'playwright',
		version: '1.0.0',
		async capabilities() {
			return { browser: 'chromium (engine-launched)', driver: 'playwright', cdp: false, note: 'engine-owned session; adapter records the shared-session contract' };
		},
		async initialize() { return { ok: true, kind: 'engine-owned', note: 'browser lifecycle owned by the QA engine (attachBrowser)' }; },
		inspect: engineGuard('inspect', (browser, { selector } = {}) => browser.domInspect?.(selector) ?? { ok: false, honest: true, reason: 'engine browser does not expose domInspect' }),
		interact: engineGuard('interact', (browser, { action, target } = {}) => browser.domInteract?.(action, target) ?? { ok: false, honest: true, reason: 'engine browser does not expose domInteract' }),
		navigate: engineGuard('navigate', (browser, { url } = {}) => browser.domNavigate?.(url) ?? { ok: false, honest: true, reason: 'engine browser does not expose domNavigate' }),
		screenshot: engineGuard('screenshot', (browser) => browser.domScreenshot?.() ?? { ok: false, honest: true, reason: 'engine browser does not expose domScreenshot' }),
		metadata() {
			const browser = engineSession.browser;
			return {
				browser: browser?.version ? `chromium ${browser.version}` : 'chromium (engine-launched)',
				attached: Boolean(browser),
				note: 'engine-owned session; metadata reflects the attached engine browser when present'
			};
		},
		async cleanup() { engineSession.browser = null; return { ok: true, kind: 'engine-owned' }; }
	};
	/** Engine integration seam: the QA engine attaches its live browser. */
	function attachEngineSession(browser) { engineSession.browser = browser ?? null; }
	const registeredPlaywright = registry.registerAdapter(playwrightAdapter);
	registrations.push({ adapterId: 'playwright', ok: registeredPlaywright?.ok ?? true, kind: playwrightAdapter.kind });

	// — Safari WebDriver adapter over the REAL server/safari/ layer —
	let safariAggregate = options.safariAggregate ?? null;
	let sessionManager = options.safariSessionManager ?? null;
	let pageFacadeFactory = options.safariPageFacade ?? null;
	let availabilityProbe = options.realAvailabilityProbe ?? null;

	if (!safariAggregate || !sessionManager || !availabilityProbe) {
		// Injection incomplete: the wiring still registers the Safari
		// adapter, but resolution uses the env-derived honest probe below
		// (getAdapterWiring() fills the real pieces when this constructor
		// is called through the singleton path).
		log.event?.('adapter-wiring', 'partial-injection', {
			hasAggregate: Boolean(safariAggregate),
			hasSessionManager: Boolean(sessionManager),
			hasAvailabilityProbe: Boolean(availabilityProbe)
		});
	}

	// Build Safari adapter with whatever real pieces are available; the
	// adapter itself gates on live availability and reports honest
	// statuses when the endpoint is unconfigured.
	const realAvailability = async () => {
		if (availabilityProbe) {
			try { return await availabilityProbe(); } catch (error) { return { status: 'webdriver_not_available', reason: `availability probe failed: ${error?.message ?? error}` }; }
		}
		// Inline honest fallback: derive from env + OS (same contract as
		// server/safari/realAvailability.js, self-contained here so the
		// wiring never imports server/safari eagerly).
		const endpoint = env.QASE_SAFARI_WEBDRIVER_URL ?? null;
		const platform = process.platform;
		if (endpoint) return { status: 'unknown', reason: 'endpoint configured; probe not injected — connectivity unverified', endpoint: true };
		if (platform !== 'darwin') return { status: 'environment_not_available', reason: `host platform '${platform}' cannot run safaridriver (requires macOS); QASE_SAFARI_WEBDRIVER_URL unconfigured`, endpoint: false };
		return { status: 'webdriver_not_available', reason: 'safaridriver endpoint not configured (QASE_SAFARI_WEBDRIVER_URL empty) on a macOS-capable host', endpoint: false };
	};

	const safariAdapter = createSafariWebDriverAdapter({
		safari: safariAggregate,
		sessionManager,
		pageFacade: pageFacadeFactory,
		realAvailability,
		logger: log
	});
	const registeredSafari = registry.registerAdapter(safariAdapter);
	registrations.push({ adapterId: 'safari-webdriver', ok: registeredSafari?.ok ?? true, kind: 'safari-webdriver' });

	/**
	 * Resolve an adapter for a selection against LIVE availability.
	 * Returns the honest record — including blocked reasons — unchanged
	 * from resolveAdapter(); never fabricates a real-Safari session.
	 */
	async function resolve(selection) {
		const availability = await realAvailability();
		const resolved = resolveAdapter(selection, availability);
		if (resolved.blocked || !resolved.adapterId) {
			return { ...resolved, resolvedAvailability: availability };
		}
		const adapter = registry.listAdapters().includes(resolved.adapterId)
			? registry.lookupAdapter(
				{ ...selection, ...(resolved.adapterId === 'safari-webdriver' ? { realSafari: true } : {}) },
				{ status: 'ready' }
			) : null;
		return { ...resolved, resolvedAvailability: availability, adapter: adapter?.adapter ?? null };
	}

	return {
		version: ADAPTER_WIRING_VERSION,
		registry,
		registrations,
		attachEngineSession,
		/** liveAdapter status for the status surface */
		async status() {
			const availability = await realAvailability();
			return {
				version: ADAPTER_WIRING_VERSION,
				registeredAdapters: registrations.map(r => r.adapterId),
				safariAvailability: availability,
				defaultEngineAdapter: 'playwright',
				note: 'Chrome/engine runs use the playwright adapter (engine-owned session). Real Safari resolves only when QASE_SAFARI_WEBDRIVER_URL is configured and reachable; engine-equivalent WebKit execution is reported separately from real Safari.'
			};
		},
		resolve
	};
}

/** Async singleton with real server/safari/ pieces resolved (see getAdapterWiring). */

/**
 * Singleton accessor: one wiring per process (cached; tests may reset by
 * passing options — they construct their own instance directly).
 */
export async function getAdapterWiring(options = {}) {
	if (wiringCache && !options.refresh) return wiringCache;
	// Resolve the REAL server/safari pieces here (async, once).
	let safariAggregate = options.safariAggregate ?? null;
	let sessionManager = options.safariSessionManager ?? null;
	let availabilityProbe = options.realAvailabilityProbe ?? null;
	try {
		const mod = await import('../safari/adapter.js');
		const availabilityMod = await import('../safari/realAvailability.js');
		if (!safariAggregate) safariAggregate = mod.createSafariAdapter({ env: options.env ?? process.env });
		if (!availabilityProbe) {
			availabilityProbe = async () => {
				const availability = typeof availabilityMod.resolveSafariRealAvailability === 'function'
					? await availabilityMod.resolveSafariRealAvailability(options.env ?? process.env)
					: availabilityMod.default ?? { status: 'webdriver_not_available', reason: 'realAvailability module shape unexpected' };
				return availability;
			};
		}
	} catch (error) {
		// Honest degradation: register the adapter with the env-derived
		// probe; resolution still never fabricates real Safari.
		options.logger?.error?.('adapter-wiring', 'safari-layer-unavailable', String(error?.message ?? error));
	}
	if (!sessionManager) {
		try {
			const sessionMod = await import('../safari/sessionManager.js');
			const driverMod = await import('../safari/webDriverManager.js');
			const loggingMod = await import('../safari/logging.js');
			const logger = loggingMod.createSafariLogger?.() ?? { event: () => {}, error: () => {} };
			const webDriverManager = driverMod.createSafariWebDriverManager({ env: options.env ?? process.env, logger });
			sessionManager = sessionMod.createSafariSessionManager({ webDriverManager, logger });
		} catch (error) {
			options.logger?.error?.('adapter-wiring', 'session-manager-unavailable', String(error?.message ?? error));
		}
	}
	wiringCache = createAdapterWiring({ ...options, safariAggregate, sessionManager, availabilityProbe });
	return wiringCache;
}
