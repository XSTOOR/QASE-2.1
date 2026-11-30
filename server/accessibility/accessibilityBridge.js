/**
 * Opt-in accessibility bridge (DOM Intelligence Phase 6, #22035).
 * QASE_{QA,SQA,FOUNDER}_ACCESSIBILITY_ANALYSIS, default OFF.
 */
import { runAccessibilityAnalysis } from './engine.js';

const A11Y_BRIDGE_VERSION = '1.0.0';

export function accessibilityEnabled(env = process.env, mode = 'qa') {
	const flag = { qa: 'QASE_QA_ACCESSIBILITY_ANALYSIS', sqa: 'QASE_SQA_ACCESSIBILITY_ANALYSIS', founder: 'QASE_FOUNDER_ACCESSIBILITY_ANALYSIS' }[mode];
	if (!flag) return false;
	return String(env[flag] ?? '') === 'true';
}

export function attachAccessibilityMonitor({ enabled = false, session, runStore, browser, env = process.env, options = {} } = {}) {
	if (!enabled) return null;

	const state = { cycles: 0, findings: 0, reports: [] };

	async function captureAccessibility({ page, url } = {}) {
		if (!page) return null;
		try {
			const report = await runAccessibilityAnalysis({ session, runStore, page, env, options });
			state.cycles++;
			if (report) {
				state.reports.push({ url: url ?? report.url, status: report.status, findings: report.findings?.length ?? 0 });
				state.findings += report.findings?.length ?? 0;
			}
			return report;
		} catch (error) {
			console.warn('[a11y-bridge] capture failed:', error?.message);
			return null;
		}
	}

	function stats() {
		return { version: A11Y_BRIDGE_VERSION, cycles: state.cycles, findings: state.findings, reports: state.reports };
	}

	async function dispose() {
		const out = { cycles: state.cycles, findings: state.findings };
		state.cycles = 0; state.findings = 0; state.reports = [];
		return out;
	}

	return { captureAccessibility, stats, reports: () => [...state.reports], dispose, version: A11Y_BRIDGE_VERSION };
}
