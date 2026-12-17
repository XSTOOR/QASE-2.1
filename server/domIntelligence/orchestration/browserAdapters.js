/**
 * Prompt A O3 (#23623): browser-adapter registry for the DOM orchestration layer.
 *
 * Layer 1 (Browser Abstraction) of the prompt's three-layer architecture.
 * The registry maps an execution browser selection to the correct ADAPTER:
 *
 *   - 'chromium' / engine-equivalent 'webkit' / 'firefox' →
 *     playwrightAdapter — the EXISTING Playwright path (browserBridge,
 *     CDP for Chromium where required). Safari engine-equivalent runs keep
 *     the honest engine-equivalent provenance labeling (Phase 13 S3).
 *   - real Safari (QASE_SAFARI_ENABLED + availability READY) →
 *     safariWebDriverAdapter — the EXISTING server/safari/ layer
 *     (SafariDriver/WebDriver, pageFacade, capabilities). NEVER CDP.
 *
 * Contract (shared interfaces, Prompt A §6):
 *   connect / initialize session; capability detection; DOM inspection;
 *   element interaction; navigation; screenshot capture; browser metadata;
 *   session lifecycle (lock, cleanup); execution result collection.
 *
 * The registry itself is small and PURE: adapters are factories injected
 * by the caller (tests inject fakes; production wires the real layers).
 * It never imports browser code — that keeps orchestration logic
 * browser-independent (prompt requirement) and makes the selection
 * testable without a browser.
 */

export const ADAPTER_REGISTRY_VERSION = '1.0.0';

export const ADAPTER_IDS = Object.freeze(['playwright', 'safari-webdriver', 'edge-playwright']);

/**
 * Resolves which adapter a run must execute through.
 *
 * @param {object} selection — the run's browser selection as produced by
 *   browserSupportResolution + Phase 13 realAvailability overlay:
 *   { engine: 'chromium'|'firefox'|'webkit', engineEquivalent?: boolean,
 *     realSafari?: boolean, safariExecutionLevel?: 'real'|'engine-equivalent'|null }
 * @param {object} realSafariAvailability — resolved real-Safari availability
 *   (status 'ready' | honest unavailable states) from
 *   server/safari/realAvailability.js.
 * @returns {object} { adapterId, kind, reason, honest } — kind:
 *   'playwright' | 'safari-webdriver'; never fabricates real Safari.
 */
export function resolveAdapter(selection, realSafariAvailability) {
	const engine = selection?.engine ?? 'chromium';
	if (selection?.realSafari === true || selection?.safariExecutionLevel === 'real') {
		// Explicit real-Safari request: ONLY dispatchable when the
		// availability probe says ready. Otherwise the request is
		// rejected — never silently substituted with engine-equivalent
		// webkit (Phase 13 S2 honesty contract, preserved).
		if (realSafariAvailability?.status === 'ready') {
			return { adapterId: 'safari-webdriver', kind: 'safari-webdriver', reason: 'real Safari requested and WebDriver endpoint available', honest: true };
		}
		return {
			adapterId: null,
			kind: null,
			reason: `real Safari requested but not available (${realSafariAvailability?.status ?? 'unknown'}${realSafariAvailability?.reason ? `: ${realSafariAvailability.reason}` : ''}) — request blocked, no silent engine-equivalent substitution`,
			honest: true,
			blocked: true,
		};
	}
	// Default path: engine dispatch through the existing Playwright layer.
	// webkit engine runs are engine-equivalent Safari, honestly labeled by
	// the caller (Phase 13 provenance) — the adapter does not claim more.
	const engines = new Set(['chromium', 'firefox', 'webkit']);
	if (!engines.has(engine)) {
		return { adapterId: null, kind: null, reason: `unknown engine '${engine}'`, honest: true, blocked: true };
	}
	return {
		adapterId: 'playwright',
		kind: 'playwright',
		engine,
		engineEquivalent: engine === 'webkit' ? true : Boolean(selection?.engineEquivalent),
		reason: engine === 'webkit'
			? 'engine-equivalent WebKit (Safari engine) via Playwright — provenance labels it engine-equivalent, never real Safari'
			: `${engine} via Playwright (CDP for Chromium where required)`,
		honest: true,
	};
}

/**
 * Edge adapter resolution (Edge Prompt 00, ticket #24333).
 *
 * An explicit real-Edge request (realEdge === true) dispatches to the
 * 'edge-playwright' adapter ONLY when the real-Edge availability probe says
 * ready — otherwise the request is BLOCKED with no silent substitution
 * (the same honesty contract as real Safari: never bundled Chromium).
 */
export function resolveEdgeAdapterAdapter(selection, realEdgeAvailability) {
	if (selection?.realEdge !== true) return null; // not an Edge request — caller uses resolveAdapter
	if (realEdgeAvailability?.status === 'ready') {
		return { adapterId: 'edge-playwright', kind: 'edge-playwright', reason: 'real Microsoft Edge requested and available', honest: true };
	}
	return {
		adapterId: null,
		kind: null,
		reason: `real Microsoft Edge requested but not available (${realEdgeAvailability?.status ?? 'unknown'}${realEdgeAvailability?.reason ? `: ${realEdgeAvailability.reason}` : ''}) — request blocked, no silent Chromium substitution`,
		honest: true,
		blocked: true,
	};
}

/**
 * Browser-session lock manager (Prompt A §5): navigation/interaction
 * operations acquire the page-state lock; conflicting operations are
 * rejected with an honest 'locked' error; locks are released on
 * success, failure, timeout AND cancellation (the release is in a
 * finally block — reliable under every outcome).
 */
export function createSessionLockManager({ acquireTimeoutMs = 10000 } = {}) {
	const locks = new Map(); // sessionKey → { holder, since, waiters[] }

	function acquire(sessionKey, holder, { waitMs = acquireTimeoutMs } = {}) {
		const existing = locks.get(sessionKey);
		if (!existing) {
			locks.set(sessionKey, { holder, since: Date.now(), waiters: [] });
			return { ok: true, immediate: true };
		}
		if (existing.holder === holder) {
			return { ok: true, immediate: true, reentrant: true };
		}
		return { ok: false, locked: true, holder: existing.holder, since: existing.since, message: `session '${sessionKey}' is locked by '${existing.holder}' — conflicting browser operation rejected` };
	}

	function release(sessionKey, holder) {
		const existing = locks.get(sessionKey);
		if (!existing) return { ok: true, noop: true };
		if (existing.holder !== holder) return { ok: false, message: `lock on '${sessionKey}' is held by '${existing.holder}', not '${holder}'` };
		locks.delete(sessionKey);
		return { ok: true };
	}

	/** Runs fn under the page-state lock for a session — release in finally. */
	async function withLock(sessionKey, holder, fn) {
		const got = acquire(sessionKey, holder);
		if (!got.ok) throw Object.assign(new Error(got.message), { locked: true, holder: got.holder });
		try {
			return await fn();
		} finally {
			release(sessionKey, holder);
		}
	}

	function status() {
		const out = [];
		for (const [key, l] of locks) out.push({ sessionKey: key, holder: l.holder, since: l.since });
		return out;
	}

	function releaseAll() {
		const n = locks.size;
		locks.clear();
		return { ok: true, released: n };
	}

	return { acquire, release, withLock, status, releaseAll };
}

/**
 * The shared ADAPTER CONTRACT (Prompt A §6 shared interfaces). Every
 * production adapter satisfies this surface; the registry validates it
 * once at registration so a missing interface fails LOUD at startup,
 * never mid-execution.
 */
export const ADAPTER_CONTRACT = Object.freeze([
	'id',            // 'playwright' | 'safari-webdriver'
	'kind',          // same as id today (future: more drivers per kind)
	'capabilities',  // async () => capability map (never throws)
	'initialize',    // async ({sessionKey, selection}) => {ok, session} | honest failure
	'inspect',       // async ({sessionKey, selector}) => DOM inspection data
	'interact',      // async ({sessionKey, action, target}) => result (lock-guarded)
	'navigate',      // async ({sessionKey, url}) => result (lock-guarded)
	'screenshot',    // async ({sessionKey}) => {ok, data|reason}
	'metadata',      // () => browser metadata with honest 'unavailable' markers
	'cleanup',       // async ({sessionKey}) => session + lock teardown
]);

export function validateAdapter(adapter) {
	const issues = [];
	if (!adapter || typeof adapter !== 'object') return { ok: false, issues: ['adapter must be an object'] };
	// 'id' and 'kind' are identity STRING fields; every other contract entry
	// must be a callable interface.
	const methodContract = ADAPTER_CONTRACT.filter(m => m !== 'id' && m !== 'kind');
	for (const method of methodContract) {
		if (typeof adapter[method] !== 'function') issues.push(`adapter '${adapter.id ?? '(unknown)'}' is missing contract method '${method}'`);
	}
	if (typeof adapter.id !== 'string' || !adapter.id) issues.push('adapter must carry a non-empty string id');
	if (typeof adapter.kind !== 'string' || !adapter.kind) issues.push('adapter must carry a non-empty string kind');
	if (adapter.id && !ADAPTER_IDS.includes(adapter.id)) issues.push(`adapter id '${adapter.id}' is not in the registry vocabulary ${ADAPTER_IDS.join(', ')}`);
	return { ok: issues.length === 0, issues };
}

/**
 * The registry itself. registerAdapter(adapter) validates the contract;
 * lookupAdapter(selection, availability) resolves via resolveAdapter and
 * returns the registered adapter instance (or the honest blocked reason).
 */
export function createBrowserAdapterRegistry() {
	const adapters = new Map();
	return {
		version: ADAPTER_REGISTRY_VERSION,
		registerAdapter(adapter) {
			const check = validateAdapter(adapter);
			if (!check.ok) throw new Error(`adapter registration rejected: ${check.issues.join('; ')}`);
			adapters.set(adapter.id, adapter);
			return { ok: true, id: adapter.id };
		},
		listAdapters() { return [...adapters.keys()]; },
		lookupAdapter(selection, realSafariAvailability) {
			const resolved = resolveAdapter(selection, realSafariAvailability);
			if (resolved.blocked) return resolved;
			const adapter = adapters.get(resolved.adapterId);
			if (!adapter) {
				return { ...resolved, adapter: null, available: false, reason: `adapter '${resolved.adapterId}' is not registered on this instance` };
			}
			return { ...resolved, adapter, available: true };
		},
	};
}
