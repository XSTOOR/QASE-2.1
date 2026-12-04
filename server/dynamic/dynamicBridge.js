/**
 * Opt-in dynamic monitor bridge (Phase 8.6).
 *
 * Mirrors the snapshotBridge/functionalBridge wiring exactly:
 * `attachDynamicMonitor` returns null when `enabled` is false, the capture
 * seam runs one full dynamic cycle (fire-and-guarded, never blocks a step,
 * never changes run outcomes), teardown in the run's finally, default OFF.
 */
import { runDynamicTests } from './engine.js';

const DYNAMIC_BRIDGE_VERSION = '1.0.0';

export function attachDynamicMonitor({ enabled = false, session, runStore, browser, env = process.env, repository = null, artifactStore = null, options = {} } = {}) {
	if (!enabled) return null;

	const state = {
		cycles: [],
	};

	/** Runs one dynamic cycle against the run's current page. Fire-and-guarded. */
	async function captureDynamic({ page, url, log } = {}) {
		if (!page) return null;
		try {
			const report = await runDynamicTests({
				session, runStore, page,
				url: url ?? page.url?.(),
				bridge: log ? { ...browser, log } : browser,
				env,
				repository,
				artifactStore,
				options,
			});
			state.cycles.push(report);
			return report;
		} catch (error) {
			// Never throw into the run loop.
			return {
				dynamicVersion: DYNAMIC_BRIDGE_VERSION,
				status: 'failed',
				error: String(error?.message ?? error).slice(0, 200),
				reasons: [`Dynamic cycle failed: ${String(error?.message ?? error).slice(0, 200)}`],
				summary: { events: 0, mutations: 0, lifecycleEvents: 0, animationEvents: 0, spNavigations: 0, componentsDetected: 0, renderingObservations: 0, stuckStates: 0, findings: 0, droppedRecords: 0 },
				findings: [],
			};
		}
	}

	function stats() {
		return {
			version: DYNAMIC_BRIDGE_VERSION,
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

	return { captureDynamic, stats, cycles, dispose };
}

/** Reads the opt-in flag the way the sibling bridges do (default OFF). */
export function dynamicEnabled(env = process.env, mode = 'qa') {
	const flags = { qa: 'QASE_QA_DYNAMIC_TESTS', sqa: 'QASE_SQA_DYNAMIC_TESTS', founder: 'QASE_FOUNDER_DYNAMIC_TESTS' };
	return String(env[flags[mode] ?? flags.qa] ?? '') === 'true';
}
