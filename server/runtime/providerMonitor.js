/**
 * Safari Network & Runtime Validation Engine — provider abstraction and
 * monitor lifecycle (Phase 10 SFN2, ticket #23330).
 *
 * ONE monitor, combinable providers, honest visibility:
 *
 *   createNetworkRuntimeMonitor({ session, providers, ... })
 *
 * Provider interface (every provider is optional, every capability gap is
 * reported, never hidden):
 *
 *   {
 *     id: string,                      // stable provider id ('in-page', 'browser-layer', ...)
 *     capabilities: { requests, runtimeErrors, security, performance } // 'full' | 'partial' | 'none' | 'unavailable'
 *     init(context)                    // optional async
 *     attach(target)                   // wire up (page or facade)
 *     drain()                          // → drained event batches (provider-shaped)
 *     status()                         // → { state, notes[] }
 *     health()                         // → { ok, details } — never throws
 *     dispose()                        // best-effort cleanup, never throws
 *   }
 *
 * The monitor:
 *   - dedupes events ACROSS providers (url + method + second bucket)
 *   - records coverage honestly (per-capability provider counts)
 *   - isolates provider failures (one provider failing never kills others;
 *     failures become limitations, never throw into the run loop)
 *   - drains all providers once per capture cycle and returns a merged,
 *     already-converted log shape for the existing runtime engine.
 */
import { installInPageCollector, drainInPageCollector, inPageCollectorState, disposeInPageCollector, installInPageCollectorViaFacade, drainInPageCollectorViaFacade, disposeInPageCollectorViaFacade, inPageEventsToLog, mergeInPageLog } from './inPageCollector.js';

const MONITOR_VERSION = '1.0.0';

/** Monitor states (honest lifecycle, mirrors monitoringSession vocabulary). */
export const MONITOR_STATES = Object.freeze({
	PENDING: 'pending',
	MONITORING: 'monitoring',
	COMPLETED: 'completed',
	FAILED: 'failed',
	DISPOSED: 'disposed',
});

/**
 * Layer 1 provider — the in-page collector (Playwright page path).
 * Runs on every engine including real WebKit (Safari engine).
 */
export function createInPageProvider() {
	let installed = false;
	const notes = [];
	return {
		id: 'in-page',
		capabilities: { requests: 'full', runtimeErrors: 'full', security: 'partial', performance: 'full' },
		// Coverage note: request/response BODIES are never captured; CSP/SRI
		// only where SecurityPolicyViolationEvent is exposed; blocked mixed
		// content is not directly observable in-page (only loaded is).
		async attach(page) {
			const result = await installInPageCollector(page);
			// The in-page script returns { installed: false, already: true }
			// when the init script beat us to the document — that is an
			// installed state (|| not ??).
			installed = Boolean(result?.installed || result?.already);
			for (const limitation of result?.limitations ?? []) notes.push(String(limitation));
			if (result?.already) notes.push('already installed (init script)');
			return result;
		},
		async drain(page) {
			if (!installed) return null;
			return drainInPageCollector(page);
		},
		async state(page) { return inPageCollectorState(page); },
		async dispose(page) {
			installed = false;
			return disposeInPageCollector(page);
		},
		status: () => ({ state: installed ? 'monitoring' : 'pending', notes }),
		health: async (page) => {
			try {
				const state = await inPageCollectorState(page);
				return { ok: Boolean(state?.installed), details: state ?? { installed: false } };
			} catch (error) {
				return { ok: false, details: { error: String(error?.message ?? error).slice(0, 120) } };
			}
		},
	};
}

/**
 * Layer 1 provider — Safari WebDriver path (pageFacade / executeScript).
 * Same collector, W3C transport; capability report comes from the facade.
 */
export function createInPageFacadeProvider() {
	let installed = false;
	const notes = [];
	return {
		id: 'in-page-webdriver',
		capabilities: { requests: 'full', runtimeErrors: 'full', security: 'partial', performance: 'full' },
		async attach(facade) {
			const result = await installInPageCollectorViaFacade(facade);
			installed = Boolean(result?.installed ?? result?.already);
			for (const limitation of result?.limitations ?? []) notes.push(String(limitation));
			if (result?.capability_unsupported) notes.push('facade rejected the collector script');
			return result;
		},
		async drain(facade) {
			if (!installed) return null;
			return drainInPageCollectorViaFacade(facade);
		},
		async dispose(facade) {
			installed = false;
			return disposeInPageCollectorViaFacade(facade);
		},
		status: () => ({ state: installed ? 'monitoring' : 'pending', notes }),
		health: () => ({ ok: installed, details: { installed } }),
	};
}

/**
 * Layer 3 provider — the existing browser-layer page log (console/pageerror/
 * request/response events captured by server/qa/browser.js + the QA live
 * monitor). No new instrumentation; the log IS the telemetry.
 */
export function createBrowserLogProvider({ log }) {
	return {
		id: 'browser-layer',
		capabilities: { requests: 'partial', runtimeErrors: 'partial', security: 'partial', performance: 'partial' },
		// Partial honestly: no requestStartedAt stamps in this layer (the
		// in-page provider is the timing authority), console deduping lives
		// upstream.
		attach() { /* the log is already attached by the browser layer */ },
		drain() {
			if (!log) return null;
			return {
				browserLog: log,
				// Raw log arrays are consumed in place by the runtime engine;
				// the monitor's merged view adds in-page events on top.
				summary: { requests: (log.responses ?? []).length, failedRequests: (log.failedRequests ?? []).length, runtimeExceptions: (log.pageErrors ?? []).length },
			};
		},
		dispose() { return { disposed: true, reason: 'log owner is the browser layer' }; },
		status: () => ({ state: log ? 'monitoring' : 'pending', notes: log ? [] : ['no page log attached'] }),
		health: () => ({ ok: Boolean(log), details: { responses: log?.responses?.length ?? 0 } }),
	};
}

/**
 * Layer 2 slot — approved proxy monitoring. NOT implemented: no authorized
 * proxy infrastructure exists in this deployment. The slot documents itself
 * honestly so reports say "unavailable (no approved proxy)" rather than
 * silently omitting the layer.
 */
export function createProxyProviderPlaceholder() {
	return {
		id: 'proxy',
		capabilities: { requests: 'unavailable', runtimeErrors: 'none', security: 'none', performance: 'unavailable' },
		attach() { return { unavailable: true, reason: 'No approved proxy monitoring infrastructure is configured (authorized environments only).' }; },
		drain() { return null; },
		dispose() { return { disposed: true, reason: 'unavailable by design' }; },
		status: () => ({ state: 'pending', notes: ['unavailable: no approved proxy in this deployment'] }),
		health: () => ({ ok: false, details: { unavailable: true, reason: 'No approved proxy monitoring infrastructure is configured.' } }),
	};
}

const PROVIDER_ARRAY = providers => (Array.isArray(providers) ? providers : []).filter(Boolean);

/**
 * Creates the combined monitor. Attach once per page; drain once per capture
 * cycle; dispose at teardown. Provider failures are isolated.
 *
 * @param {object} options
 * @param {object[]} options.providers   Provider instances (see above).
 * @param {object} [options.limits]      { maxEvents 2000 }
 */
export function createNetworkRuntimeMonitor({ providers, limits = {} } = {}) {
	const list = PROVIDER_ARRAY(providers);
	const maxEvents = Number.isFinite(limits.maxEvents) && limits.maxEvents > 0 ? limits.maxEvents : 2000;
	const state = { state: MONITOR_STATES.PENDING, cycles: 0, limitations: [], providerErrors: {}, coverage: {} };

	function note(reason) {
		if (!state.limitations.includes(reason) && state.limitations.length < 50) state.limitations.push(String(reason).slice(0, 200));
	}
	function providerFailed(providerId, error) {
		const message = String(error?.message ?? error).slice(0, 200);
		state.providerErrors[providerId] = (state.providerErrors[providerId] ?? 0) + 1;
		note(`provider "${providerId}" failed: ${message}`);
	}

	/** Registers every provider's declared coverage honestly. */
	function refreshCoverage() {
		state.coverage = {};
		for (const capability of ['requests', 'runtimeErrors', 'security', 'performance']) {
			const entries = list.map(p => ({ provider: p.id, level: p.capabilities?.[capability] ?? 'none' }));
			const levels = entries.map(e => e.level);
			state.coverage[capability] = {
				// Honest aggregate: the best level any provider actually
				// delivers ('full' beats 'partial'); 'unavailable' providers
				// remain visible per-provider and never inflate the aggregate.
				aggregate: levels.includes('full') ? 'full'
					: levels.includes('partial') ? 'partial'
					: levels.includes('unavailable') ? 'unavailable'
					: 'none',
				providers: entries,
				// Unavailable slots are surfaced alongside so reports can say
				// "requests: full (in-page) — proxy layer unavailable".
				unavailableProviders: entries.filter(e => e.level === 'unavailable').map(e => e.provider),
			};
		}
	}
	refreshCoverage();

	async function init(context = {}) {
		state.state = MONITOR_STATES.PENDING;
		for (const provider of list) {
			if (typeof provider.init !== 'function') continue;
			try { await provider.init(context); }
			catch (error) { providerFailed(provider.id, error); }
		}
		return { providers: list.length, coverage: state.coverage };
	}

	async function attach(target) {
		for (const provider of list) {
			try {
				await provider.attach?.(target);
				if (provider.status) { for (const n of provider.status().notes ?? []) note(`${provider.id}: ${n}`); }
			} catch (error) { providerFailed(provider.id, error); }
		}
		state.state = MONITOR_STATES.MONITORING;
		return { attached: list.length, coverage: state.coverage, limitations: [...state.limitations] };
	}

	/**
	 * Drains every provider, converts + merges into ONE log shape, deduped
	 * across providers. Returns null when nothing produced events.
	 */
	async function drain(target, { stepId = null } = {}) {
		if (state.state === MONITOR_STATES.DISPOSED) return null;
		let produced = false;
		const merged = { console: [], pageErrors: [], failedRequests: [], responses: [], security: [], inPage: { source: 'monitor', dropped: 0, limitations: [] }, summary: {} };
		// Cross-provider dedupe keys: the same request can be seen by the
		// in-page collector AND (as a raw event) by another provider — one
		// record per (url, method, startedAt second bucket).
		const seenNet = new Set();
		const netKey = e => `${e.url}|${e.method ?? 'GET'}|${Math.floor((e.requestStartedAt ?? e.ts ?? 0) / 1000)}`;
		for (const provider of list) {
			let drained = null;
			try { drained = await provider.drain?.(target); }
			catch (error) { providerFailed(provider.id, error); continue; }
			if (!drained) continue;
			produced = true;
			if (drained.net || drained.errors || drained.security) {
				// In-page collector shape → convert with masking, then merge.
				// Cross-provider net dedupe happens BEFORE conversion so both
				// responses and failedRequests collapse correctly.
				const filtered = {
					...drained,
					net: (drained.net ?? []).filter(e => {
						const key = netKey(e);
						if (seenNet.has(key)) return false;
						seenNet.add(key);
						return true;
					}),
				};
				const converted = inPageEventsToLog(filtered, { stepId });
				merged.inPage.dropped += converted.inPage?.dropped ?? 0;
				merged.inPage.limitations.push(...(converted.inPage?.limitations ?? []));
				mergeInPageLog(merged, converted, { maxPerList: Math.floor(maxEvents / 4) + 1 });
				for (const [key, value] of Object.entries(converted.summary ?? {})) merged.summary[key] = (merged.summary[key] ?? 0) + value;
			} else if (drained.browserLog) {
				// Layer 3: merge raw log arrays (already masked upstream by
				// the QA live monitor's policy; length caps preserved).
				const log = drained.browserLog;
				for (const response of (log.responses ?? []).slice(0, maxEvents)) {
					const key = netKey(response);
					if (seenNet.has(key) && response.requestStartedAt == null) continue; // already covered by an in-page record with timing
					seenNet.add(key);
					if (!merged.responses.some(r => r.url === response.url && r.ts === response.ts && r.status === response.status)) merged.responses.push(response);
				}
				for (const failed of (log.failedRequests ?? []).slice(0, maxEvents)) { if (!merged.failedRequests.some(f => f.url === failed.url && f.ts === failed.ts)) merged.failedRequests.push(failed); }
				for (const error of (log.pageErrors ?? []).slice(0, maxEvents)) { if (!merged.pageErrors.some(e => e.message === error.message && e.ts === error.ts)) merged.pageErrors.push(error); }
				for (const entry of (log.console ?? []).slice(0, maxEvents)) merged.console.push(entry);
			}
		}
		// Hard cap with honest drop counting.
		if (merged.responses.length > maxEvents) { merged.inPage.dropped += merged.responses.length - maxEvents; merged.responses.length = maxEvents; }
		if (merged.failedRequests.length > Math.floor(maxEvents / 2) + 1) { merged.inPage.dropped += merged.failedRequests.length - Math.floor(maxEvents / 2) - 1; merged.failedRequests.length = Math.floor(maxEvents / 2) + 1; }
		state.cycles += 1;
		if (Object.keys(state.providerErrors).length && state.state !== MONITOR_STATES.FAILED) { /* isolated: stay monitoring, limitations carry the failure */ }
		return produced ? merged : null;
	}

	/** Health snapshot — every provider, never throws. */
	async function health(target = null) {
		const providers = {};
		for (const provider of list) {
			try { providers[provider.id] = await provider.health?.(target) ?? { ok: true, details: { note: 'no health hook' } }; }
			catch (error) { providers[provider.id] = { ok: false, details: { error: String(error?.message ?? error).slice(0, 120) } }; }
		}
		return { ok: Object.values(providers).every(h => h?.ok !== false) || Object.keys(providers).length === 0, providers, coverage: state.coverage };
	}

	async function dispose(target = null) {
		for (const provider of list) {
			try { await provider.dispose?.(target); }
			catch (error) { providerFailed(provider.id, error); }
		}
		state.state = MONITOR_STATES.DISPOSED;
		return { state: state.state, cycles: state.cycles, limitations: [...state.limitations], providerErrors: { ...state.providerErrors } };
	}

	function status() {
		return { version: MONITOR_VERSION, state: state.state, cycles: state.cycles, providers: list.map(p => p.id), coverage: state.coverage, limitations: [...state.limitations], providerErrors: { ...state.providerErrors } };
	}

	return { version: MONITOR_VERSION, init, attach, drain, health, dispose, status };
}
