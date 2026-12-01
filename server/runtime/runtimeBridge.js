/**
 * Opt-in runtime diagnostics bridge (DOM Intelligence Engine Phase 9,
 * ticket #22033).
 *
 * Mirrors the dynamicBridge wiring exactly: `attachRuntimeMonitor` returns
 * null when `enabled` is false; the capture seam harvests the browser
 * layer's per-page log once (fire-and-guarded, never blocks a step, never
 * changes run outcomes); teardown in the run's finally; default OFF.
 *
 * Flag: QASE_{QA,SQA,FOUNDER}_RUNTIME_DIAGNOSTICS === 'true' (default OFF).
 */
import { runRuntimeDiagnostics } from './engine.js';

const RUNTIME_BRIDGE_VERSION = '1.0.0';

/** Reads the mode flag honestly: only the literal 'true' enables. */
export function runtimeEnabled(env, mode) {
	return env?.[`QASE_${mode.toUpperCase()}_RUNTIME_DIAGNOSTICS`] === 'true';
}

export function attachRuntimeMonitor({ enabled = false, session, runStore, browser, env = process.env, interactions = [], options = {} } = {}) {
	if (!enabled) return null;

	const state = {
		cycles: [],
	};

	/**
	 * Harvests one runtime diagnostics cycle from the page's browser-layer
	 * log. Fire-and-guarded: never throws into the run loop.
	 */
	async function captureRuntime({ page, log, url, interactions: cycleInteractions, mutationGroups } = {}) {
		try {
			const report = await runRuntimeDiagnostics({
				session,
				runStore,
				log: log ?? page?.__qaseLog ?? null,
				page,
				interactions: cycleInteractions ?? interactions,
				mutationGroups,
				options,
			});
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
