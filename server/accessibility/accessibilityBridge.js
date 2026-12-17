/**
 * Opt-in accessibility bridge (DOM Intelligence Phase 6, #22035).
 * QASE_{QA,SQA,FOUNDER}_ACCESSIBILITY_ANALYSIS, default OFF.
 */
import { runAccessibilityAnalysis } from './engine.js';

const A11Y_BRIDGE_VERSION = '1.1.0';

/** Phase 3 (#25116): cap on candidate rows carried per report row (bounded memory). */
const MAX_REPORT_CANDIDATES = 100;

export function accessibilityEnabled(env = process.env, mode = 'qa') {
	const flag = { qa: 'QASE_QA_ACCESSIBILITY_ANALYSIS', sqa: 'QASE_SQA_ACCESSIBILITY_ANALYSIS', founder: 'QASE_FOUNDER_ACCESSIBILITY_ANALYSIS' }[mode];
	if (!flag) return false;
	return String(env[flag] ?? '') === 'true';
}

export function attachAccessibilityMonitor({ enabled = false, session, runStore, browser, env = process.env, artifactStore = null, repository = null, options = {} } = {}) {
	if (!enabled) return null;

	const state = { cycles: 0, findings: 0, reports: [], candidates: 0, candidateRows: [] };

	// Phase 07.A double-scan guard: the QA executor path (EXECUTORS.accessibility,
	// server/qa/executors.js) runs the full engine per scenario. When that path
	// is active for this run, the bridge must NOT also scan — the DOM
	// Intelligence aggregate only needs the executor's results, and a second
	// scan would double the findings and the time.
	const executorPathActive = options.executorPathActive === true || (typeof options.executorPathActive !== 'boolean' && String(env.QASE_QA_A11Y_EXECUTOR ?? 'true') === 'true');

	async function captureAccessibility({ page, url } = {}) {
		if (!page) return null;
		if (executorPathActive) {
			// Honest skip: the executor path owns accessibility scanning for
			// QA runs; the bridge records why it did nothing.
			state.reports.push({ url, status: 'skipped', findings: 0, reason: 'executor-path-active' });
			return { status: 'skipped', reason: 'Accessibility scanning is owned by the QA executor path (accessibility scenario); the bridge skipped to avoid a double scan.', url, findings: [], candidates: [] };
		}
		try {
			const report = await runAccessibilityAnalysis({ session, runStore, page, env, artifactStore, repository, options });
			state.cycles++;
			if (report) {
				// Phase 3 (#25116): report rows carry the CANDIDATE rows (capped)
				// so the engines' domIntelPhaseReports.a11y stash feeds the
				// bug-detection harvest channel — a findings COUNT (the previous
				// shape) carried no routable rows.
				state.reports.push({
					url: url ?? report.url,
					status: report.status,
					findings: report.findings?.length ?? 0,
					candidates: (Array.isArray(report.candidates) ? report.candidates : []).slice(0, MAX_REPORT_CANDIDATES)
				});
				state.findings += report.findings?.length ?? 0;
				state.candidates += report.candidates?.length ?? 0;
				// Phase 3 (#25116): keep the candidate rows for the engine's
				// findings-publish seam (stashed before disposal; QA runs never
				// reach here — the executor-path guard owns their scans).
				if (Array.isArray(report.candidates)) state.candidateRows.push(...report.candidates);
			}
			return report;
		} catch (error) {
			console.warn('[a11y-bridge] capture failed:', error?.message);
			return null;
		}
	}

	function stats() {
		return { version: A11Y_BRIDGE_VERSION, cycles: state.cycles, findings: state.findings, candidates: state.candidates, reports: state.reports };
	}

	/** Phase 3 (#25116): the candidate list the engines publish as findings.
	 *  QA candidate shape (qa/findings.js candidate()), a11y-fingerprint
	 *  dedupe keys — same semantics as the QA executor path. */
	function candidates() {
		return [...state.candidateRows];
	}

	async function dispose() {
		const out = { cycles: state.cycles, findings: state.findings, candidates: state.candidates };
		state.cycles = 0; state.findings = 0; state.reports = []; state.candidates = 0; state.candidateRows = [];
		return out;
	}

	return { captureAccessibility, stats, reports: () => [...state.reports], candidates, dispose, version: A11Y_BRIDGE_VERSION };
}
