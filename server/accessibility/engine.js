/**
 * Accessibility analysis engine (DOM Intelligence Phase 6, #22035).
 *
 * Pipeline: axe-core injection+run (honest skip on CSP block) → custom
 * checks on harvested structural facts (no input values ever read) →
 * WCAG mapping → finding candidates via qa/findings.js (fingerprint dedup)
 * → runStore commit ('accessibility-analysis'). Never throws; statuses
 * honest; capped harvest → partially completed.
 */
import { runAxe } from './axe.js';
import { harvestA11yFacts, applyCustomChecksAll, probeFocusVisibility } from './checks.js';
import { mapToWcag, criteriaSummary } from './mapping.js';
import { A11Y_VERSION, A11Y_STATUS, createA11yReport } from './status.js';
import { candidate as findingCandidate, mergeCandidates } from '../qa/findings.js';

export const DEFAULT_A11Y_OPTIONS = Object.freeze({
	axeTimeoutMs: 10000,
	harvestTimeoutMs: 4000,
	focusProbeTimeoutMs: 3000,
	maxCustomFindings: 200,
});

export async function runAccessibilityAnalysis({ session, runStore, page, env = process.env, signal, options = {} } = {}) {
	const merged = { ...DEFAULT_A11Y_OPTIONS, ...options };
	const { report, finalize } = createA11yReport({ url: page?.url?.() ?? session?.targetUrl ?? null });
	try {
		if (signal?.aborted) { report.status = A11Y_STATUS.SKIPPED; return finalize(); }
		if (!page?.evaluate) {
			report.status = A11Y_STATUS.FAILED;
			report.error = 'page.evaluate unavailable — no page to analyze';
			await commitReport(runStore, session, report);
			return finalize();
		}

		// 1. Custom checks from structural facts + live focus probe (always attempted).
		const facts = await harvestA11yFacts(page, { timeoutMs: merged.harvestTimeoutMs });
		const focusProbe = await probeFocusVisibility(page, { timeoutMs: merged.focusProbeTimeoutMs });
		let customFindings = [];
		if (facts.ok) {
			customFindings = applyCustomChecksAll(facts, focusProbe.ok ? focusProbe : null).slice(0, merged.maxCustomFindings);
			report.capabilities.customChecks = 'ok';
			if (!focusProbe.ok) report.capabilities.focusProbe = `unavailable: ${focusProbe.error}`;
			if (focusProbe.caps?.capped === true) report.capabilities.focusProbe = `${report.capabilities.focusProbe ? report.capabilities.focusProbe + '; ' : ''}capped at ${focusProbe.probed?.length ?? 0} elements`;
			if (facts.caps?.capped === true || focusProbe.caps?.capped === true) report.status = A11Y_STATUS.PARTIAL;
		} else {
			report.capabilities.customChecks = `unavailable: ${facts.error}`;
			report.status = A11Y_STATUS.PARTIAL;
		}

		// 2. axe-core (honest skip when injection is blocked).
		const axeResult = await runAxe(page, { timeoutMs: merged.axeTimeoutMs });
		const axeFindings = [];
		if (axeResult.ok) {
			report.axeVersion = axeResult.axeVersion;
			report.summary.violations = axeResult.violations?.length ?? 0;
			report.summary.incomplete = axeResult.incomplete?.length ?? 0;
			report.capabilities.axe = 'ok';
			for (const violation of axeResult.violations ?? []) {
				const wcag = mapToWcag(violation.id, { impact: violation.impact });
				for (const node of violation.nodes ?? []) {
					axeFindings.push({
						rule: violation.id,
						severity: wcag.severity,
						selector: (node.target ?? []).join(' >> ').slice(0, 300) || undefined,
						title: violation.help ? String(violation.help).slice(0, 200) : `axe rule ${violation.id}`,
						expected: `WCAG ${wcag.criteria.join(', ')} (${wcag.name}) satisfied.`,
						actual: `${violation.help ?? violation.id}: ${node.summary ?? node.html ?? ''}`.slice(0, 400),
						criteria: wcag.criteria,
						level: wcag.level,
					});
				}
			}
		} else if (axeResult.skipped) {
			report.capabilities.axe = `skipped: ${axeResult.reason}`;
			// CSP-blocked injection: custom checks already ran; report honest partial.
			report.status = report.status === A11Y_STATUS.PARTIAL || report.status === A11Y_STATUS.FAILED ? report.status : A11Y_STATUS.PARTIAL;
		} else {
			report.capabilities.axe = `error: ${axeResult.error}`;
			report.status = A11Y_STATUS.PARTIAL;
		}

		// 3. Candidates through the shared findings pipeline (dedup by
		// fingerprint; custom findings and axe findings for the same element
		// collapse by selector+rule).
		const candidates = [
			...customFindings.map(f => {
				const wcag = mapToWcag(f.rule);
				return findingCandidate({
					source: 'detector',
					detector: `a11y:${f.rule}`,
					category: 'accessibility',
					severity: f.severity ?? wcag.severity,
					confidence: 0.75,
					title: f.title,
					url: report.url ?? '',
					selector: f.selector,
					expected: f.expected,
					actual: f.actual,
					data: { key: `${f.rule}:${String(f.selector).slice(0, 150)}`, rule: f.rule, criteria: wcag.criteria, wcagName: wcag.name, level: wcag.level },
				});
			}),
			...axeFindings.map(f => findingCandidate({
				source: 'detector',
				detector: `a11y-axe:${f.rule}`,
				category: 'accessibility',
				severity: f.severity,
				confidence: 0.8,
				title: f.title,
				url: report.url ?? '',
				selector: f.selector,
				expected: f.expected,
				actual: f.actual,
				data: { key: `${f.rule}:${String(f.selector).slice(0, 150)}`, rule: f.rule, criteria: f.criteria, wcagName: 'axe', level: f.level },
			})),
		];
		report.findings = mergeCandidates(candidates);
		report.summary.custom = customFindings.length;
		report.summary.findings = report.findings.length;
		report.criteria = criteriaSummary(report.findings);

		await commitReport(runStore, session, report);
		return finalize();
	} catch (error) {
		report.status = A11Y_STATUS.FAILED;
		report.error = String(error?.message ?? error).slice(0, 300);
		try { await commitReport(runStore, session, report); } catch { /* honest failure recorded */ }
		return finalize();
	}
}

async function commitReport(runStore, session, report) {
	if (!runStore?.commit) return;
	try {
		await runStore.commit(session, 'accessibility-analysis', {
			a11yVersion: A11Y_VERSION,
			axeVersion: report.axeVersion,
			status: report.status,
			url: report.url,
			summary: report.summary,
			criteria: report.criteria ?? {},
			capabilities: report.capabilities,
			findings: report.findings?.map(({ fingerprint, title, severity, selector, url, data }) => ({ fingerprint, title, severity, selector, url, rule: data?.rule, criteria: data?.criteria })),
		});
	} catch { /* best-effort persistence */ }
}

export { A11Y_VERSION, A11Y_STATUS };
