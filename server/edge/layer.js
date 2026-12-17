/**
 * Edge DOM Intelligence Engine — composed layer (PHASE 02, ticket #24437).
 *
 * One factory that composes the Phase 02 components into the surface the
 * /api/edge routes (and the phase controller integration) consume:
 *
 *   adapter (#24333/#24433)  → launch, single live browser
 *   sessionManager (#24434)  → isolated sessions, metadata, lifecycle
 *   sessionHealth (#24435)   → HEALTHY/DEGRADED/... verdicts per session
 *   cdpSession (#24436)      → capability-aware CDP per session
 *   availability (#24433)    → honest availability verdict
 *   channels (#24433)        → channel discovery
 *   diagnostics (#24435)     → categorized structured logging
 *   retry (#24435)           → bounded retry on connect
 *
 * The layer NEVER auto-launches: connect() is the only launch path and it
 * runs through the bounded retry with an honest permanent-failure
 * short-circuit. status() is launch-free (executable-tier evidence only).
 */
import { resolveEdgeConnectionConfig } from './connectionConfig.js';
import { createEdgeAdapter } from './adapter.js';
import { createEdgeSessionManager } from './sessionManager.js';
import { createEdgeDiagnostics } from './diagnostics.js';
import { createEdgeRetry } from './retry.js';
import { detectEdgeAvailability, mergeAvailabilityLayers } from './availability.js';
import { discoverEdgeChannels } from './channels.js';
import { createEdgeSessionHealthMonitor } from './sessionHealth.js';
import { createEdgeCdpSessionService } from './cdpSession.js';
import { localBrowserEntry } from '../localBrowserRegistry.js';
import { createEdgeLaunchResolver } from './launchResolver.js';
import { runEdgePhase4Inspection } from './phase4Inspection.js';
import { createEdgeMutationRecorder } from './mutationRecorder.js';
import { createEdgeSnapshotService } from './snapshotService.js';
import { createEdgeSnapshotStorage } from './snapshotStorage.js';
import { runEdgePhase6LayoutInspection } from './phase6Inspection.js';
import { runEdgePhase7A11yInspection } from './phase7Inspection.js';

export const EDGE_LAYER_VERSION = '1.0.0';

/**
 * Synchronous wrapper: the async createEdgeLayer() is materialized lazily on
 * first use (app.js wiring is synchronous). connect/status/… await the same
 * underlying layer instance — never a second one.
 */
export function createEdgeLayerFacade(options = {}) {
	let layerPromise = null;
	function layer() {
		if (!layerPromise) layerPromise = createEdgeLayer(options);
		return layerPromise;
	}
	const wrap = (method) => async (...args) => (await layer())[method](...args);
	return {
		version: EDGE_LAYER_VERSION,
		status: wrap('status'),
		connect: wrap('connect'),
		disconnect: wrap('disconnect'),
		closeSession: wrap('closeSession'),
		sessions: wrap('sessions'),
		session: wrap('session'),
		createSession: wrap('createSession'),
		health: wrap('health'),
		healthAll: wrap('healthAll'),
		channels: wrap('channels'),
		capabilities: wrap('capabilities'),
		attachCdp: wrap('attachCdp'),
		cdpFor: wrap('cdpFor'),
		mutationRecorderFor: wrap('mutationRecorderFor'),
		runPhase4Inspection: wrap('runPhase4Inspection'),
		runPhase5Snapshot: wrap('runPhase5Snapshot'),
		runPhase6LayoutInspection: wrap('runPhase6LayoutInspection'),
		runPhase7A11yInspection: wrap('runPhase7A11yInspection'),
		snapshotStorage: wrap('snapshotStorage'),
		pageForSession: wrap('pageForSession'),
		/** Direct access (awaited) for tests/wiring that need the real layer. */
		ready: layer,
		/** Session manager (awaited) — the Phase 03 inspection service composes
		 *  over it; resolves lazily with the layer. */
		sessionManager: async () => (await layer())?.sessionManager ?? null,
	};
}

/**
 * @param {object} [options]
 * @param {object} [options.env] process-style env (default process.env).
 * @param {object} [options.logger] operational logger (component 'edge' default).
 * @param {() => Promise<object|null>} [options.registryEntry] local-browser-registry accessor (default real).
 * @param {object} [options.playwright] {chromium} (default: real playwright import).
 */
export async function createEdgeLayer(options = {}) {
	const env = options.env ?? process.env;
	const diagnostics = createEdgeDiagnostics({ logger: options.logger });
	const config = resolveEdgeConnectionConfig(env);
	const registryEntry = options.registryEntry ?? (() => localBrowserEntry('edge'));
	const chromium = options.playwright?.chromium ?? (await import('playwright')).chromium;

	const launchResolver = createEdgeLaunchResolver({
		configResolver: () => resolveEdgeConnectionConfig(env),
		channelLauncher: ({ channel, headless, args }) => chromium.launch({ channel, headless, args, timeout: config.launchTimeoutMs }),
		executableLauncher: ({ executablePath, headless, args }) => chromium.launch({ executablePath, headless, args, timeout: config.launchTimeoutMs }),
		registryEntry,
		logger: options.logger,
	});

	const adapter = createEdgeAdapter({ env, logger: options.logger, launchResolver });
	const sessionManager = createEdgeSessionManager({ adapter, logger: options.logger });
	const retry = createEdgeRetry({ retryMax: config.retryMax, backoffMs: config.retryBackoffMs, diagnostics });

	// Live CDP services per session id (created lazily on demand).
	const cdpServices = new Map();
	// Live mutation recorders per session id (Phase 05 #24480; released with
	// the session, mirroring the CDP release path — no orphan listeners).
	const mutationRecorders = new Map();
	// Live snapshot services per session id (Phase 05 #24482; sequence +
	// lineage stay stable per session; released with the session).
	const snapshotServices = new Map();

	/** Launch-free status (availability + sessions + adapter snapshot). */
	async function status() {
		const registry = await safeRegistry();
		const availability = await detectEdgeAvailability({
			config,
			registryEntry: registry !== undefined ? () => registry : undefined,
			canExecute: options.canExecute,
			...(options.launchProbe ? { launchProbe: options.launchProbe } : {}),
		});
		const adapterInfo = adapter.connectionInfo();
		const merged = mergeAvailabilityLayers({
			executable: availability,
			launch: adapterInfo.status === 'ready_for_next_phase' ? { status: 'AVAILABLE', evidenceTier: 'connection_established', version: adapterInfo.version } : null,
			connection: adapterInfo.status === 'ready_for_next_phase' ? { connected: true, version: adapterInfo.version } : null,
		});
		return {
			code: 'EDGE_STATUS',
			layerVersion: EDGE_LAYER_VERSION,
			enabled: config.enabled,
			configValidation: { invalid: config.invalid, clamped: config.clamped },
			channel: config.channel,
			headless: adapterInfo.headless,
			browser: {
				name: 'Microsoft Edge',
				version: merged.version ?? availability.version ?? null,
				channel: adapterInfo.strategy === 'playwright-channel' ? config.channel : 'stable',
				executablePath: availability.executablePath,
				status: merged.status,
				evidenceTier: merged.evidenceTier,
				...(merged.reason ? { reason: merged.reason } : {}),
				nextAction: merged.nextAction ?? null,
			},
			connection: {
				status: adapterInfo.status,
				strategy: adapterInfo.strategy,
				version: adapterInfo.version,
			},
			sessions: {
				active: sessionManager.liveCount(),
				max: adapterInfo.maxConcurrent,
				list: sessionManager.list().map(record => ({
					sessionId: record.sessionId,
					sessionKey: record.sessionKey,
					status: record.status,
					phaseId: record.phaseId ?? null,
					created: record.created,
					healthStatus: record.healthStatus ?? null,
				})),
			},
			cdp: cdpSummary(),
		};
	}

	function cdpSummary() {
		const services = [...cdpServices.entries()].map(([sessionId, service]) => ({
			sessionId,
			state: service.status().state,
			supportedDomains: service.status().supportedDomains,
			unsupportedDomains: service.status().unsupportedDomains,
		}));
		return { services };
	}

	/** Launch-free channel discovery surface. */
	async function channels() {
		return discoverEdgeChannels({ channels: config.discoveryChannels, registryEntry });
	}

	/**
	 * Connect: initialize the adapter through the bounded retry (the ONLY
	 * launch path). Never a silent channel/Chromium substitution (the resolver
	 * is honest by construction).
	 */
	async function connect() {
		const outcome = await retry.run(() => adapter.initialize(), { category: 'BROWSER_LAUNCH', operationName: 'edge-initialize' });
		const result = outcome.result;
		return {
			code: `EDGE_${String(result.status).toUpperCase()}`,
			status: result.status,
			...result,
			attempts: outcome.attempts,
			attemptLog: outcome.attemptLog,
		};
	}

	/** Disconnect: close all sessions, then the browser. */
	async function disconnect() {
		await sessionManager.closeAll('edge layer disconnect');
		for (const [, service] of cdpServices) await service.release('layer disconnect').catch(() => {});
		cdpServices.clear();
		for (const [, recorder] of mutationRecorders) await recorder.release().catch(() => {});
		mutationRecorders.clear();
		const cleanup = await adapter.cleanup();
		return {
			code: cleanup.ok ? 'EDGE_DISCONNECTED' : 'EDGE_DISCONNECT_FAILED',
			ok: cleanup.ok,
			...(cleanup.reason ? { reason: cleanup.reason } : {}),
			sessionsClosed: true,
		};
	}

	/** Close ONE session (page → context); never the shared browser. */
	async function closeSession(sessionId, reason = 'api close') {
		const closed = await sessionManager.close(sessionId, reason);
		const service = cdpServices.get(sessionId);
		if (service) {
			await service.release(reason).catch(() => {});
			cdpServices.delete(sessionId);
		}
		const recorder = mutationRecorders.get(sessionId);
		if (recorder) {
			await recorder.release().catch(() => {});
			mutationRecorders.delete(sessionId);
		}
		return closed;
	}

	function sessions() { return sessionManager.list(); }
	function session(sessionId) { return sessionManager.lookup(sessionId); }

	/** Create a session + wire its health monitor and (optionally) CDP service. */
	async function createSession(request = {}) {
		const created = await sessionManager.createSession(request);
		if (!created.ok) return created;
		const record = created.data;
		if (request.ownerUserId) sessionManager.bindOwner(record.sessionId, request.ownerUserId);
		return created;
	}

	/** On-demand health check for one session (records onto the session). */
	async function health(sessionId) {
		const record = sessionManager.lookup(sessionId);
		if (!record) return null;
		const browser = adapter._browser();
		if (!browser) {
			const verdict = { status: 'DISCONNECTED', reason: 'no live Edge browser', sessionId, checkedAt: new Date().toISOString() };
			sessionManager.recordHealth(sessionId, 'DISCONNECTED');
			return verdict;
		}
		const monitor = createEdgeSessionHealthMonitor({
			browser,
			page: sessionPage(sessionId),
			env,
			sessionId,
			onHealth: (verdict) => sessionManager.recordHealth(sessionId, verdict.status),
		});
		return monitor.check();
	}

	/** Health check over the whole layer (all live sessions). */
	async function healthAll() {
		const results = [];
		for (const record of sessionManager.list()) {
			if (['CLOSED', 'FAILED'].includes(record.status)) continue;
			results.push(await health(record.sessionId));
		}
		return results;
	}

	/** CDP service for a session (created lazily, one per session). */
	function cdpFor(sessionId) {
		if (!cdpServices.has(sessionId)) return null;
		return cdpServices.get(sessionId);
	}

	/**
	 * Phase 05 (#24480): mutation recorder for a session (created lazily,
	 * one per session; released with the session like the CDP service).
	 */
	function mutationRecorderFor(sessionId) {
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) return null;
		if (!mutationRecorders.has(sessionId)) {
			mutationRecorders.set(sessionId, createEdgeMutationRecorder({ page, sessionId, diagnostics }));
		}
		return mutationRecorders.get(sessionId);
	}

	/**
	 * Phase 04 (#24458): run the full shadow/iframe/navigation inspection on a
	 * LIVE session page (reuses #24453–#24457 services — no duplicate engine).
	 * The CDP service is attached opportunistically; a CDP failure never
	 * blocks the inspection (page-evaluate provenance is the floor).
	 */
	async function runPhase4Inspection({ sessionId, limits = {}, cdp = true } = {}) {
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) {
			return { ok: false, code: 'EDGE_PHASE4_SESSION_NOT_FOUND', reason: `No live Edge session "${sessionId}" with a page to inspect.` };
		}
		if (['CLOSED', 'FAILED', 'DISCONNECTED', 'CLOSING'].includes(record.status)) {
			return { ok: false, code: 'EDGE_PHASE4_SESSION_INACTIVE', reason: `Edge session "${sessionId}" is ${record.status}.` };
		}
		let cdpService = null;
		if (cdp) {
			const attached = await attachCdp(sessionId).catch(() => null);
			cdpService = attached?.service ?? null;
		}
		try {
			const report = await runEdgePhase4Inspection({ page, sessionId, cdpService, limits, sessionInfo: record });
			return { ok: report.executed !== false, code: 'EDGE_PHASE4_COMPLETED', report };
		} catch (error) {
			return { ok: false, code: 'EDGE_PHASE4_FAILED', reason: String(error?.message ?? error).split('\n')[0].slice(0, 300), report: null };
		}
	}

	/**
	 * Phase 05 (#24482): run a snapshot capture on a LIVE session page
	 * (reuses #24476 snapshotService — no duplicate engine). The CDP service
	 * is attached opportunistically; a CDP failure never blocks the capture
	 * (playwright-evaluate provenance is the floor, recorded honestly).
	 */
	async function runPhase5Snapshot({ sessionId, trigger = 'manual', parentId = null, readiness, customCondition, limits = {}, cdp = true } = {}) {
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) {
			return { ok: false, code: 'EDGE_PHASE5_SESSION_NOT_FOUND', reason: `No live Edge session "${sessionId}" with a page to snapshot.` };
		}
		if (['CLOSED', 'FAILED', 'DISCONNECTED', 'CLOSING'].includes(record.status)) {
			return { ok: false, code: 'EDGE_PHASE5_SESSION_INACTIVE', reason: `Edge session "${sessionId}" is ${record.status}.` };
		}
		let cdpService = null;
		if (cdp) {
			const attached = await attachCdp(sessionId).catch(() => null);
			cdpService = attached?.service ?? null;
		}
		try {
			const service = snapshotServiceFor(sessionId, { page, record, cdpService });
			const snapshot = await service.capture({ trigger, parentId, readiness, customCondition, ...(limits && Object.keys(limits).length ? { limits } : {}) });
			const ok = snapshot.snapshotStatus === 'completed';
			return { ok, code: ok ? 'EDGE_PHASE5_CAPTURED' : (snapshot.code ?? 'EDGE_PHASE5_PARTIAL'), snapshot, history: service.history() };
		} catch (error) {
			return { ok: false, code: 'EDGE_PHASE5_FAILED', reason: String(error?.message ?? error).split('\n')[0].slice(0, 300), snapshot: null };
		}
	}

	/**
	 * Phase 06 (#24483): run the CSS/layout analysis on a LIVE session page
	 * through the SHARED layout engine (server/layout/) — no duplicate
	 * engine. CDP enrichment is attached opportunistically; official
	 * layout-shift watch + CLS session windows run via the shared dynamic
	 * module. Honest failures for unknown/inactive sessions.
	 */
	async function runPhase6LayoutInspection({ sessionId, runStore = null, session = null, limits = {}, monitor = {}, viewports = [], layoutOptions = {}, visualBaseline = null, cdp = true } = {}) {
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) {
			return { ok: false, code: 'EDGE_PHASE6_SESSION_NOT_FOUND', reason: `No live Edge session "${sessionId}" with a page to analyze.` };
		}
		if (['CLOSED', 'FAILED', 'DISCONNECTED', 'CLOSING'].includes(record.status)) {
			return { ok: false, code: 'EDGE_PHASE6_SESSION_INACTIVE', reason: `Edge session "${sessionId}" is ${record.status}.` };
		}
		try {
			const report = await runEdgePhase6LayoutInspection({
				edgeLayer: layerSelf,
				sessionId,
				page,
				runStore,
				session,
				limits,
				monitor,
				viewports,
				layoutOptions,
				...(visualBaseline ? { visualBaseline } : {}),
				cdp,
			});
			const ok = report.executed !== false && report.status !== 'failed';
			return { ok, code: ok ? 'EDGE_PHASE6_COMPLETED' : 'EDGE_PHASE6_FAILED', report };
		} catch (error) {
			return { ok: false, code: 'EDGE_PHASE6_FAILED', reason: String(error?.message ?? error).split('\n')[0].slice(0, 300), report: null };
		}
	}

	/**
	 * Phase 07 (#24486): run the full accessibility analysis on a LIVE session
	 * page through the SHARED Chrome a11y engine + the pure Safari extension
	 * checks (contrast/dialogs/navigation) — no duplicate modules. CDP is
	 * attached opportunistically (capability-gated a11y tree); a CDP failure
	 * never blocks the scan.
	 */
	async function runPhase7A11yInspection({ sessionId, runStore = null, session = null, categories = null, check = null, axeTags = null, wcagLevel = null, screenshotBudget = null, timeoutMs = null, projectId = '', runId = '', artifactStore = null, cdp = true, interactive = true } = {}) {
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) {
			return { ok: false, code: 'EDGE_PHASE7_SESSION_NOT_FOUND', reason: `No live Edge session "${sessionId}" with a page to scan.` };
		}
		if (['CLOSED', 'FAILED', 'DISCONNECTED', 'CLOSING'].includes(record.status)) {
			return { ok: false, code: 'EDGE_PHASE7_SESSION_INACTIVE', reason: `Edge session "${sessionId}" is ${record.status}.` };
		}
		try {
			const report = await runEdgePhase7A11yInspection({
				edgeLayer: layerSelf,
				sessionId,
				page,
				runStore,
				session: session ?? record,
				env,
				artifactStore,
				projectId,
				runId,
				categories,
				check,
				axeTags,
				wcagLevel,
				screenshotBudget,
				timeoutMs,
				cdp,
				interactive,
			});
			const ok = report.executed !== false && report.status !== 'failed';
			return { ok, code: ok ? 'EDGE_PHASE7_COMPLETED' : 'EDGE_PHASE7_FAILED', report };
		} catch (error) {
			return { ok: false, code: 'EDGE_PHASE7_FAILED', reason: String(error?.message ?? error).split('\n')[0].slice(0, 300), report: null };
		}
	}


	function snapshotServiceFor(sessionId, { page, record, cdpService = null } = {}) {
		const existing = snapshotServices.get(sessionId);
		if (existing && existing.page === page) return existing.service;
		const service = createEdgeSnapshotService({
			page,
			sessionId,
			sessionInfo: record,
			cdpService,
			diagnostics,
		});
		snapshotServices.set(sessionId, { page, service });
		return service;
	}

	/**
	 * Phase 05 (#24482): snapshot storage composed over the app's run store.
	 * Storage is optional at the layer level — the routes compose it; the
	 * controller evidence path (artifact store) is unaffected.
	 */
	let snapshotStorageInstance = null;
	function snapshotStorage() {
		if (snapshotStorageInstance) return snapshotStorageInstance;
		const runStore = options.runStore ?? null;
		if (!runStore) return null;
		snapshotStorageInstance = createEdgeSnapshotStorage({ runStore, diagnostics });
		return snapshotStorageInstance;
	}

	/** Attach a CDP service to a live session (idempotent per session). */
	async function attachCdp(sessionId) {
		if (cdpServices.has(sessionId)) {
			const existing = cdpServices.get(sessionId);
			return { ok: existing.status().state === 'available', service: existing, alreadyInitialized: true };
		}
		const record = sessionManager.lookup(sessionId);
		const page = pageForSession(sessionId);
		if (!record || !page) {
			return { ok: false, reason: `No live Edge session "${sessionId}" to attach CDP to.` };
		}
		const service = createEdgeCdpSessionService({ page, sessionId, diagnostics });
		cdpServices.set(sessionId, service);
		const init = await service.initialize();
		return { ok: init.ok, ...(init.reason ? { reason: init.reason } : {}), service };
	}

	function sessionPage(sessionId) {
		return pageForSession(sessionId);
	}

	// Session-manager entries hold the page; expose a page accessor.
	function pageForSession(sessionId) {
		const entry = sessionManager._entry?.(sessionId);
		return entry?.page ?? null;
	}

	/** Capability summary: browser availability + channel discovery + CDP areas. */
	async function capabilities() {
		const registry = await safeRegistry();
		const availability = await detectEdgeAvailability({
			config,
			registryEntry: registry !== undefined ? () => registry : undefined,
			canExecute: options.canExecute,
			...(options.launchProbe ? { launchProbe: options.launchProbe } : {}),
		});
		const channelDiscovery = await channels();
		const cdp = {};
		for (const [sessionId, service] of cdpServices) {
			cdp[sessionId] = service.capabilities();
		}
		return {
			code: 'EDGE_CAPABILITIES',
			browser: availability,
			channels: channelDiscovery.channels,
			channelErrors: channelDiscovery.errors,
			cdp,
		};
	}

	async function safeRegistry() {
		try { return await registryEntry('edge'); } catch { return null; }
	}

	const layerSelf = {
		version: EDGE_LAYER_VERSION,
		status,
		connect,
		disconnect,
		closeSession,
		sessions,
		session,
		createSession,
		health,
		healthAll,
		channels,
		capabilities,
		attachCdp,
		cdpFor,
		mutationRecorderFor,
		runPhase4Inspection,
		runPhase5Snapshot,
		runPhase6LayoutInspection,
		runPhase7A11yInspection,
		snapshotStorage,
		pageForSession,
		sessionManager,
		adapter,
	};
	return layerSelf;
}
