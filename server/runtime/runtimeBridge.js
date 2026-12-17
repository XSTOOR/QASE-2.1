/**
 * Opt-in runtime diagnostics bridge (DOM Intelligence Engine Phase 9,
 * ticket #22033; Phase 10 Safari SFN4 #23332 extension).
 *
 * Mirrors the dynamicBridge wiring exactly: `attachRuntimeMonitor` returns
 * null when `enabled` is false; the capture seam harvests the browser
 * layer's per-page log once (fire-and-guarded, never blocks a step, never
 * changes run outcomes); teardown in the run's finally; default OFF.
 *
 * Phase 10 SFN4 (#23332):
 *   - `repository` (optional): persists diagnostics rows via
 *     persistRuntimeDiagnostics (the same local-services path the dynamic
 *     bridge uses) when the passive engine produced records.
 *   - `monitor` (optional): a createNetworkRuntimeMonitor instance. When
 *     provided, the capture seam first attaches it to the runtime target
 *     page (Layer 1 in-page provider — Safari/WebKit-compatible), lets the
 *     page produce real traffic, drains + merges the provider events into
 *     the page log, and disposes it. Provider failures are isolated and
 *     surface as limitations, never as run failures.
 *   - `slowApiEndpoints` / `slowApiDefaultBand` pass the per-endpoint
 *     threshold configuration through to the engine.
 *
 * Flag: QASE_{QA,SQA,FOUNDER}_RUNTIME_DIAGNOSTICS === 'true' (default OFF).
 */
import { runRuntimeDiagnostics } from './engine.js';
import { aggregateMonitoringSessions } from './monitoringSession.js';
import { createNetworkRuntimeMonitor, createInPageProvider } from './providerMonitor.js';

const RUNTIME_BRIDGE_VERSION = '2.0.0';

/** Reads the mode flag honestly: only the literal 'true' enables. */
export function runtimeEnabled(env, mode) {
	return env?.[`QASE_${mode.toUpperCase()}_RUNTIME_DIAGNOSTICS`] === 'true';
}

/**
 * Per-endpoint slow-API threshold rules from env. JSON shape:
 * QASE_QA_RUNTIME_SLOW_API_ENDPOINTS='[{"pattern":"/api/search*","warnMs":400,"failMs":1500,"timeoutMs":8000}]'
 * Invalid JSON → [] + a limitation note (fail-closed, never crashes).
 */
export function readSlowApiEndpointRules(env, mode) {
	const key = `QASE_${mode.toUpperCase()}_RUNTIME_SLOW_API_ENDPOINTS`;
	const raw = env?.[key];
	if (!raw) return { endpoints: [], note: null };
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return { endpoints: [], note: `${key} is not a JSON array — ignored` };
		return { endpoints: parsed, note: null };
	} catch {
		return { endpoints: [], note: `${key} is not valid JSON — ignored` };
	}
}

export function attachRuntimeMonitor({
	enabled = false,
	session,
	runStore,
	browser,
	env = process.env,
	interactions = [],
	options = {},
	// Phase 10 SFN4 (#23332):
	repository = null,
	monitor = null,
	useInPageProvider = true,
} = {}) {
	if (!enabled) return null;

	const state = {
		cycles: [],
		persisted: 0,
		monitorCycles: 0,
		monitorLimitations: [],
	};

	/** Slow-API endpoint rules read once at attach (mode-scoped env). */
	const mode = session?.mode ?? 'qa';
	const { endpoints: slowApiEndpoints, note: slowApiNote } = readSlowApiEndpointRules(env, mode);
	if (slowApiNote) state.monitorLimitations.push(slowApiNote);

	const engineOptions = {
		...options,
		slowApiEndpoints,
		slowApiDefaultBand: options.slowApiDefaultBand ?? null,
	};

	/**
	 * Builds the Layer-1 monitor when the caller did not provide one and
	 * in-page provider usage is allowed (default). The monitor attaches to
	 * the capture page ONLY — it never touches pages owned by other
	 * services mid-run.
	 */
	function ensureMonitor() {
		if (monitor) return monitor;
		if (!useInPageProvider) return null;
		return createNetworkRuntimeMonitor({ providers: [createInPageProvider()] });
	}

	/**
	 * Phase 10 SFN4: run the Layer-1 monitor against the runtime target page
	 * and merge its drained events into the page log. Fire-and-guarded; the
	 * monitor is disposed even when the engine cycle fails after it.
	 * @param {object} page Playwright page
	 * @param {object} log page log
	 * @param {Function} [trafficFn] optional bounded traffic driver executed
	 *        between attach and drain (production callers leave it unset —
	 *        the page's own behavior provides the traffic).
	 */
	async function captureWithMonitor(page, log, trafficFn) {
		const active = ensureMonitor();
		if (!active) return { log, monitorReport: null };
		let mergedLog = log;
		const monitorReport = { attached: false, drained: false, coverage: null, limitations: [], cycles: 0 };
		try {
			const attach = await active.attach(page);
			monitorReport.attached = Boolean(attach?.attached);
			monitorReport.coverage = attach?.coverage ?? active.status().coverage ?? null;
			// Bounded, honest wait — the page's own behavior produces the
			// traffic; the monitor never drives the app.
			if (typeof trafficFn === 'function') {
				await Promise.race([trafficFn(page), new Promise(resolve => setTimeout(resolve, 5000))]).catch(() => {});
			}
			await page.waitForTimeout(1200).catch(() => {});
			const drained = await active.drain(page);
			if (drained) {
				monitorReport.drained = true;
				// Merge into the page log (conversion + masking inside).
				const { mergeInPageLog } = await import('./inPageCollector.js');
				mergedLog = mergeInPageLog({ ...log }, drained, { maxPerList: 500 });
				monitorReport.limitations.push(...(drained.inPage?.limitations ?? []));
			}
			monitorReport.cycles = active.status().cycles;
			state.monitorCycles += 1;
		} catch (error) {
			monitorReport.limitations.push(`monitor cycle failed: ${String(error?.message ?? error).slice(0, 150)}`);
		} finally {
			try { await active.dispose(page); } catch { /* best-effort */ }
		}
		state.monitorLimitations.push(...monitorReport.limitations.slice(0, 10));
		return { log: mergedLog, monitorReport };
	}

	/**
	 * Phase 10 SFN4: persist diagnostic records through the repository
	 * (postgres qa_runtime_diagnostics, migration 049) — best-effort,
	 * failures surface as cycle limitations, never throw.
	 */
	async function persistReport(report) {
		if (!repository?.persistRuntimeDiagnostics || !report?.records?.length) return 0;
		const runId = session?.runId ?? session?.id;
		if (!runId) return 0;
		try {
			const persisted = await repository.persistRuntimeDiagnostics({ runId, payload: { records: report.records, report: { pageUrl: report.pageUrl, summary: report.summary, security: report.security, slowApi: report.slowApi?.summary ?? null } } });
			const count = Number.isFinite(persisted?.persisted) ? persisted.persisted : report.records.length;
			state.persisted += count;
			return count;
		} catch (error) {
			state.monitorLimitations.push(`runtime persistence failed: ${String(error?.message ?? error).slice(0, 150)}`);
			return 0;
		}
	}

	/**
	 * Harvests one runtime diagnostics cycle from the page's browser-layer
	 * log. Fire-and-guarded: never throws into the run loop.
	 */
	async function captureRuntime({ page, log, url, interactions: cycleInteractions, mutationGroups, useMonitor = true, trafficFn } = {}) {
		try {
			let effectiveLog = log ?? page?.__qaseLog ?? null;
			let monitorReport = null;
			if (useMonitor && page?.addInitScript) {
				const result = await captureWithMonitor(page, effectiveLog ?? {}, trafficFn);
				effectiveLog = result.log;
				monitorReport = result.monitorReport;
			}
			const report = await runRuntimeDiagnostics({
				session,
				runStore,
				log: effectiveLog,
				page,
				interactions: cycleInteractions ?? interactions,
				mutationGroups,
				options: engineOptions,
			});
			if (monitorReport) {
				report.monitor = monitorReport;
				for (const limitation of monitorReport.limitations) {
					if (limitation && !report.reasons.includes(limitation)) report.reasons.push(limitation);
				}
				if (monitorReport.limitations.length) report.status = report.status === 'failed' ? report.status : 'partially completed';
			}
			await persistReport(report);
			state.cycles.push(report);
			return report;
		} catch (error) {
			return {
				runtimeVersion: RUNTIME_BRIDGE_VERSION,
				status: 'failed',
				error: String(error?.message ?? error).slice(0, 200),
				reasons: [`Runtime diagnostics failed: ${String(error?.message ?? error).slice(0, 200)}`],
				summary: { events: 0, requests: 0, failedRequests: 0, consoleErrors: 0, consoleWarnings: 0, runtimeExceptions: 0, slowResponses: 0, correlations: 0, informational: 0, findings: 0, diagnostics: 0 },
				records: [], correlations: [], findings: [],
			};
		}
	}

	function stats() {
		return {
			version: RUNTIME_BRIDGE_VERSION,
			cycles: state.cycles.length,
			findings: state.cycles.reduce((total, report) => total + (report.summary?.findings ?? 0), 0),
			status: state.cycles.length
				? (state.cycles.some(r => r.status === 'failed') ? 'failed' : state.cycles.some(r => r.status === 'partially completed') ? 'partially completed' : 'completed')
				: 'skipped',
			// Phase 10 SFN4: monitor + persistence aggregates.
			monitorCycles: state.monitorCycles,
			persistedRecords: state.persisted,
			monitorLimitations: [...state.monitorLimitations].slice(0, 10),
			// Phase 10: vocabulary counts + monitoring-session aggregates.
			monitoringSessions: state.cycles.map(r => r.monitoringSession).filter(Boolean),
			aggregate: aggregateMonitoringSessions(state.cycles.map(r => r.monitoringSession).filter(Boolean)),
			repeats: state.cycles.reduce((total, report) => total + (report.summary?.repeatedFailures ?? 0) + (report.summary?.repeatedSlow ?? 0), 0),
		};
	}

	async function dispose() {
		const out = stats();
		state.cycles = [];
		return out;
	}

	/** DOM Intelligence Phase 11: read-only access to the cycle reports. */
	function cycles() {
		return [...state.cycles];
	}

	return {
		version: RUNTIME_BRIDGE_VERSION,
		captureRuntime,
		stats,
		cycles,
		dispose,
	};
}
