/**
 * Opt-in layout analysis bridge (DOM Intelligence Phase 5, #22034).
 *
 * Same wiring contract as snapshotBridge/functionalBridge/dynamicBridge:
 * returns null when disabled, fire-and-guarded capture, additive only —
 * layout observations never change run outcomes. Flags:
 * QASE_{QA,SQA,FOUNDER}_LAYOUT_ANALYSIS (default OFF).
 */
import { runLayoutAnalysis } from './engine.js';
import { resolveViewports } from './viewports.js';

const LAYOUT_BRIDGE_VERSION = '1.1.0';

export function layoutEnabled(env = process.env, mode = 'qa') {
	const flag = { qa: 'QASE_QA_LAYOUT_ANALYSIS', sqa: 'QASE_SQA_LAYOUT_ANALYSIS', founder: 'QASE_FOUNDER_LAYOUT_ANALYSIS' }[mode];
	if (!flag) return false;
	return String(env[flag] ?? '') === 'true';
}

export function layoutComparisonEnabled(env = process.env, mode = 'qa') {
	const flag = { qa: 'QASE_QA_LAYOUT_COMPARE', sqa: 'QASE_SQA_LAYOUT_COMPARE', founder: 'QASE_FOUNDER_LAYOUT_COMPARE' }[mode];
	if (!flag) return false;
	return String(env[flag] ?? '') === 'true';
}

export function attachLayoutMonitor({ enabled = false, session, runStore, browser, env = process.env, artifactStore = null, cdp = null, bridge = null, options = {} } = {}) {
	if (!enabled) return null;

	const state = { cycles: 0, reports: [], findings: 0 };

	/** Runs one analysis cycle on the given page. Fire-and-guarded. */
	async function captureLayout({ page, url, previousSnapshot = null, expectedKeys = [] } = {}) {
		if (!page) return null;
		try {
			const report = await runLayoutAnalysis({
				session, runStore, page, browser, env, artifactStore,
				bridge: options.bridge ?? bridge,
				cdp: options.cdp ?? cdp ?? browser?.cdp ?? null,
				options: {
					runResponsive: options.runResponsive !== false && String(env.QASE_LAYOUT_RESPONSIVE ?? 'false') === 'true',
					// Phase 06 §9: caller viewports win; QASE_LAYOUT_VIEWPORTS env
					// second (validated, honest notes); default 3-profile cycle last
					// (byte-identical Phase 5 behavior with no override).
					viewports: options.viewports ?? resolveViewports({ env }).viewports,
					viewportNotes: options.viewports ? null : resolveViewports({ env }).notes,
					runComparison: options.runComparison ?? layoutComparisonEnabled(env, options.mode ?? 'qa'),
					previousSnapshot,
					expectedKeys,
					...options,
				},
			});
			state.cycles++;
			if (report) {
				state.reports.push({ url: url ?? report.url, status: report.status, findings: report.findings?.length ?? 0 });
				state.findings += report.findings?.length ?? 0;
			}
			return report;
		} catch (error) {
			// Never throw into the run loop.
			console.warn('[layout-bridge] capture failed:', error?.message);
			return null;
		}
	}

	function stats() {
		return { version: LAYOUT_BRIDGE_VERSION, cycles: state.cycles, findings: state.findings, reports: state.reports };
	}

	async function dispose() {
		const out = { cycles: state.cycles, findings: state.findings };
		state.cycles = 0; state.findings = 0; state.reports = [];
		return out;
	}

	return { captureLayout, stats, reports: () => [...state.reports], dispose, version: LAYOUT_BRIDGE_VERSION };
}
