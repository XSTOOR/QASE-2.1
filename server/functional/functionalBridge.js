/**
 * Opt-in integration bridge (Phase 7.5).
 *
 * Copies the snapshotBridge wiring EXACTLY: `attachFunctionalMonitor`
 * returns an inert null-like object when `enabled` is false, hooks are
 * fire-and-guarded (never block the step, never change run outcomes),
 * everything is additive, teardown in the run's finally.
 *
 * This is a MODE-LEVEL bridge: when enabled, runFunctionalTests executes a
 * full functional cycle against the run's pages after the engine's normal
 * observe/discover stage. It does NOT alter QA/SQA/Founder step flows.
 */
import { runFunctionalTests } from './engine.js';

const FUNCTIONAL_BRIDGE_VERSION = '1.0.0';

export function attachFunctionalMonitor({ enabled = false, session, runStore, browser, env = process.env, testCases = [], authorization = {}, artifactStore = null, options = {} } = {}) {
	if (!enabled) return null;

	const state = {
		runs: [],
		pages: new Set(),
		reports: [],
	};

	/** Runs the functional cycle against the run's current page. Fire-and-guarded. */
	async function captureFunctional({ page, url } = {}) {
		if (!page) return null;
		try {
			const report = await runFunctionalTests({
				session, runStore, page,
				url: url ?? page.url?.(),
				bridge: browser,
				env, testCases, authorization, artifactStore,
				options,
			});
			state.reports.push(report);
			return report;
		} catch (error) {
			// Never throw into the run loop.
			return { functionalVersion: FUNCTIONAL_BRIDGE_VERSION, status: 'failed', error: String(error?.message ?? error).slice(0, 200), steps: [], findings: [], observations: [], summary: { total: 0, passed: 0, failed: 0, blocked: 0, skipped: 0, inconclusive: 0 } };
		}
	}

	/** Hook for the engine's per-step seam: post-action functional re-checks stay OFF by default (cost); the bridge is stage-level. */
	async function afterStep() { return null; }

	function stats() {
		return {
			version: FUNCTIONAL_BRIDGE_VERSION,
			runs: state.reports.length,
			steps: state.reports.reduce((total, report) => total + (report.summary?.total ?? 0), 0),
			findings: state.reports.reduce((total, report) => total + (report.findings?.length ?? 0), 0),
		};
	}

	async function dispose() {
		state.pages.clear();
		return stats();
	}

	/** DOM Intelligence Phase 11: read-only access to the cycle reports. */
	function reports() {
		return [...state.reports];
	}

	return { captureFunctional, afterStep, stats, reports, dispose };
}

/** Reads the opt-in flag the way snapshotBridge does (default OFF). */
export function functionalEnabled(env = process.env, mode = 'qa') {
	const flags = { qa: 'QASE_QA_FUNCTIONAL_TESTS', sqa: 'QASE_SQA_FUNCTIONAL_TESTS', founder: 'QASE_FOUNDER_FUNCTIONAL_TESTS' };
	return String(env[flags[mode] ?? flags.qa] ?? '') === 'true';
}
