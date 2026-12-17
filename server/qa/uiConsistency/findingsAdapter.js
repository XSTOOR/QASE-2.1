/**
 * UIC-11 (#24553) · Cross-Page UI Consistency findings adapter.
 *
 * Translates UIC comparison verdicts into the ONE existing candidate/findings
 * funnel (server/qa/findings.js) — never a parallel findings system:
 *
 *   evaluateComparison() verdicts (UIC-05 rules.js)
 *     → uicCandidate() — single candidate shape, `detector: 'uic.<kind>'`
 *     → findings.js mergeCandidates() (fingerprint + occurrence merge,
 *       cross-engine stays separate by design)
 *     → qa_findings rows with 067 traceability fields
 *     → qa/bugDetection/duplicates.js 6-class duplicate labels
 *     → optional bug-report payload for the existing bug funnel
 *
 * Honest classification (never blanket severity):
 *   - defect   → severity from the matched RULE's severity (ruleId required);
 *                rule-less diffs are never defects (verdict 'no-rule').
 *   - variant  → approved variant suppression: informational only, never a
 *                defect, never counted in defect totals.
 *   - excepted → exception suppression: same as variant.
 *   - rule-vacated / no-rule → informational candidates at most.
 *
 * Dedup: every candidate is shaped so findings.js fingerprint() keys on
 * detector|category|scope|selector|engine|title-key. One component with N
 * property diffs yields N candidates that share componentKey/groupId in
 * `data` and differ in the per-property key — cross-page repeats of the same
 * component/property collapse via mergeCandidates, exactly like every other
 * QASE detector.
 */
import { randomUUID } from 'node:crypto';
import { candidate, mergeCandidates, CATEGORIES, SEVERITIES } from '../findings.js';
import { classifyDuplicate, detectDuplicates, RECOMMENDED_ACTION } from '../bugDetection/duplicates.js';
import { withTraceability } from '../executionStatus.js';

const UIC_KIND = 'cross-page-consistency';

const SEVERITY_BY_HINT = Object.freeze({ high: 'high', medium: 'medium', low: 'low' });
const DEFAULT_SEVERITY = 'medium';

const STATE_SEVERITY = Object.freeze({
	default: 'low',
	hover: 'low',
	focus: 'medium',
	active: 'low',
	disabled: 'low',
	selected: 'low',
	expanded: 'medium',
	loading: 'low',
	error: 'medium',
	success: 'low'
});

/** Only real severities — anything else degrades to the rule's or default. */
function ruleSeverity(verdict) {
	if (SEVERITIES.includes(verdict.severity)) return verdict.severity;
	if (verdict.diff?.severityHint && SEVERITY_BY_HINT[verdict.severityHint]) {
		return SEVERITY_BY_HINT[verdict.severityHint];
	}
	return verdict.diff?.severityHint === 'high' ? 'high' : DEFAULT_SEVERITY;
}

function formatValue(value) {
	const text = String(value ?? '').trim();
	if (!text) return '(empty)';
	return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/** One evaluated diff → one candidate. See module header for the contract. */
export function uicCandidate(input) {
	const { verdict, diff, context = {}, runContext = {} } = {} = input ?? {};
	if (!verdict || !diff || typeof diff !== 'object') return null;
	const isDefect = verdict.verdict === 'defect';
	const property = diff.property ?? 'unknown';
	const category = isDefect ? 'layout' : undefined;
	const severity = isDefect ? ruleSeverity(verdict) : 'info';
	const propertyValue = diff.actual;

	// Deterministic key per (component, property) — the dedup lens. Repeats
	// across pages/occurrences land on the same fingerprint via findings.js.
	const key = [
		context.componentKey ?? 'unknown-component',
		property,
		context.deviceClass ?? 'default',
		context.engine ?? 'default'
	].join('|');

	const expected = verdict.expected ?? diff.expected;
	const actual = verdict.actual ?? diff.actual;
	// Device-class scoping keeps desktop vs mobile defects of the same
	// component+property as separate findings (they have distinct viewports).
	const deviceScope = context.deviceClass ? ` on ${context.deviceClass}` : '';

	let title;
	let actualText;
	switch (verdict.verdict) {
		case 'defect':
			title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: inconsistent ${property}${deviceScope} across pages`;
			actualText = `${property} is ${formatValue(actual)} on ${diff.pages?.candidate ?? 'candidate page'} but ${formatValue(expected)} on ${diff.pages?.baseline ?? 'baseline page'} (rule ${verdict.ruleId ?? 'unassigned'})`;
			break;
		case 'variant':
			title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: ${property} differs by approved variant`;
			actualText = `${property} variance covered by approved variant ${verdict.variantId ?? 'unknown'}${verdict.reason ? ` — ${verdict.reason}` : ''}`;
			break;
		case 'excepted':
			title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: ${property} difference excepted`;
			actualText = `${property} difference suppressed by exception ${verdict.exceptionId ?? 'unknown'}${verdict.reason ? ` — ${verdict.reason}` : ''}`;
			break;
		case 'rule-vacated':
			title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: ${property} variance with rule pending review`;
			actualText = `rule ${verdict.ruleId ?? 'unknown'} is pending review — informational, never enforced (verdict rule-vacated)`;
			break;
		case 'no-rule':
		default:
			title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: ${property} differs with no applicable rule`;
			actualText = `no rule covers ${property} on this scope — informational, never a defect (verdict ${verdict.verdict ?? 'no-rule'})`;
			break;
	}

	const fixed = isDefect
		? `Align ${property} across pages: expected ${formatValue(expected)} (from ${diff.pages?.baseline ?? 'baseline page'}). ${
			context.recommendedCorrection ?? 'Set the component\'s shared token/style to the baseline value.'
		}`
		: undefined;

	const evidence = `Property: ${property}\nGroup: ${context.groupId ?? 'unknown'} (${context.category ?? 'unknown'} category)\nPages: ${
		diff.pages?.baseline ?? '?'
	} → ${diff.pages?.candidate ?? '?'}\nExpected: ${formatValue(expected)}\nActual: ${formatValue(actual)}\nDifference: ${
		diff.difference ?? 'structural'
	}${
		verdict.ruleId ? `\nRule: ${verdict.ruleId}` : ''
	}${
		context.screenshotEvidence ? `\nEvidence: ${context.screenshotEvidence}` : ''
	}`;

	return withTraceability(candidate({
		id: randomUUID(),
		detector: `uic.${verdict.verdict === 'defect' ? 'style' : 'informational'}`,
		category,
		severity,
		confidence: isDefect ? 0.85 : 0.6,
		title,
		url: runContext.url ?? diff.pages?.baseline,
		viewport: context.deviceClass ? `${context.deviceClass}` : runContext.viewport,
		selector: context.selector,
		expected,
		actual: actualText,
		evidence,
		fix: fixed,
		artifactId: context.screenshotEvidence,
		priority: isDefect ? (severity === 'high' || severity === 'critical' ? 'high' : 'medium') : undefined,
		specCategory: UIC_KIND,
		pageTitle: runContext.pageTitle,
		engine: runContext.engine,
		runtimeFacts: runContext.runtimeFacts,
		steps: [
			`Baseline page: ${diff.pages?.baseline ?? 'unknown'}`,
			`Candidate page: ${diff.pages?.candidate ?? 'unknown'}`,
			`Compared property ${property} across both pages`
		],
		data: {
			siteWide: false,
			key,
			uic: {
				kind: verdict.verdict,
				componentKey: context.componentKey,
				componentLabel: context.componentLabel,
				groupId: context.groupId,
				category: context.category,
				ruleId: verdict.ruleId ?? null,
				variantId: verdict.variantId ?? null,
				exceptionId: verdict.exceptionId ?? null,
				property,
				propertyValue: propertyValue === undefined ? null : String(propertyValue),
				pages: diff.pages ?? null,
				deviceClass: context.deviceClass ?? null,
				engine: context.engine ?? null,
				approved: verdict.verdict === 'variant' || verdict.verdict === 'excepted'
			}
		},
		// 067 traceability (qa_findings test_case_ref/module/os/logs_ref/...)
		capturedAt: new Date().toISOString(),
		fingerprint: undefined // let findings.js compute it
	}), { module: 'uiConsistency', testCaseId: runContext.testCaseRef });
}

/** State-consistency candidates (UIC-06 states.js verdicts). */
export function stateCandidate(input) {
	const { verdict, context = {}, runContext = {} } = {} = input ?? {};
	if (!verdict || typeof verdict !== 'object') return null;
	const state = verdict.state ?? 'unknown';
	const property = verdict.property ?? 'state';
	const isDefect = verdict.verdict === 'defect';
	const severity = isDefect ? (STATE_SEVERITY[state] ?? DEFAULT_SEVERITY) : 'info';
	const expected = verdict.expected;
	const actual = verdict.actual;
	const title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: ${state} state ${
		isDefect ? 'inconsistent' : 'variance (informational)'
	}${property !== 'state' ? ` — ${property}` : ''}`;
	const actualText = isDefect
		? `${state} state ${property !== 'state' ? property + ' ' : ''}is ${formatValue(actual)} on ${
			verdict.pages?.candidate ?? 'candidate page'
		} but ${formatValue(expected)} on ${verdict.pages?.baseline ?? 'baseline page'}`
		: `state variance covered by ${verdict.verdict} — informational`;

	return withTraceability(candidate({
		id: randomUUID(),
		detector: `uic.state.${verdict.verdict === 'defect' ? 'defect' : 'informational'}`,
		category: isDefect ? 'layout' : undefined,
		severity,
		confidence: isDefect ? 0.8 : 0.6,
		title,
		url: runContext.url,
		viewport: context.deviceClass ?? runContext.viewport,
		selector: context.selector,
		expected,
		actual: actualText,
		evidence: `State: ${state}\nProperty: ${property}\nPages: ${verdict.pages?.baseline ?? '?'} → ${
			verdict.pages?.candidate ?? '?'
		}\nExpected: ${formatValue(expected)}\nActual: ${formatValue(actual)}`,
		fix: isDefect
			? `Align the component's ${state} state styling (expected ${formatValue(expected)}). ${
				context.recommendedCorrection ?? 'Check the state-specific CSS rules on the candidate page.'
			}`
			: undefined,
		artifactId: context.screenshotEvidence,
		priority: isDefect ? (severity === 'medium' || severity === 'high' ? 'medium' : 'low') : undefined,
		specCategory: UIC_KIND,
		pageTitle: runContext.pageTitle,
		engine: runContext.engine,
		runtimeFacts: runContext.runtimeFacts,
		data: {
			siteWide: false,
			key: [
				context.componentKey ?? 'unknown-component',
				`state:${state}`,
				property,
				context.deviceClass ?? 'default',
				context.engine ?? 'default'
			].join('|'),
			uic: {
				kind: `state.${verdict.verdict}`,
				componentKey: context.componentKey,
				componentLabel: context.componentLabel,
				groupId: context.groupId,
				category: context.category,
				state,
				property,
				pages: verdict.pages ?? null,
				deviceClass: context.deviceClass ?? null,
				engine: context.engine ?? null,
				approved: verdict.verdict !== 'defect'
			}
		},
		capturedAt: new Date().toISOString()
	}), { module: 'uiConsistency', testCaseId: runContext.testCaseRef });
}

/** Responsive candidate (UIC-07 responsive.js) — presence/level drift. */
export function responsiveCandidate(input) {
	const { verdict, context = {}, runContext = {} } = {} = input ?? {};
	if (!verdict || typeof verdict !== 'object') return null;
	const isDefect = verdict.verdict === 'defect';
	const deviceClass = verdict.deviceClass ?? context.deviceClass ?? 'unknown';
	const severity = isDefect ? DEFAULT_SEVERITY : 'info';
	const title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: responsive divergence on ${deviceClass}${
		verdict.level ? ` (${verdict.level})` : ''
	}`;
	const actualText = isDefect
		? `on ${deviceClass}: ${verdict.actual}`
		: `${verdict.actual} (informational — ${verdict.verdict})`;

	return withTraceability(candidate({
		id: randomUUID(),
		detector: `uic.responsive.${verdict.verdict === 'defect' ? 'defect' : 'informational'}`,
		category: isDefect ? 'responsive' : undefined,
		severity,
		confidence: isDefect ? 0.75 : 0.6,
		title,
		url: runContext.url,
		viewport: deviceClass,
		selector: context.selector,
		expected: verdict.expected,
		actual: actualText,
		evidence: `Device class: ${deviceClass}\nExpected: ${formatValue(verdict.expected)}\nActual: ${formatValue(verdict.actual)}\n${
			verdict.notes?.join('\n') ?? ''
		}`,
		fix: isDefect ? `Fix ${deviceClass} layout: expected ${formatValue(verdict.expected)}.` : undefined,
		artifactId: context.screenshotEvidence,
		priority: isDefect ? 'medium' : undefined,
		specCategory: UIC_KIND,
		pageTitle: runContext.pageTitle,
		engine: runContext.engine,
		runtimeFacts: runContext.runtimeFacts,
		data: {
			siteWide: false,
			key: [
				context.componentKey ?? 'unknown-component',
				`responsive:${deviceClass}`,
				verdict.level ?? '',
				context.engine ?? 'default'
			].join('|'),
			uic: {
				kind: `responsive.${verdict.verdict}`,
				componentKey: context.componentKey,
				groupId: context.groupId,
				category: context.category,
				deviceClass,
				level: verdict.level ?? null,
				approved: verdict.verdict !== 'defect'
			}
		},
		capturedAt: new Date().toISOString()
	}), { module: 'uiConsistency', testCaseId: runContext.testCaseRef });
}

/** Screenshot-comparison candidate (UIC-09 screenshots.js). */
export function screenshotCandidate(input) {
	const { verdict, context = {}, runContext = {} } = {} = input ?? {};
	if (!verdict || typeof verdict !== 'object') return null;
	const isDefect = verdict.verdict === 'defect';
	const severity = isDefect ? (verdict.severity ?? DEFAULT_SEVERITY) : 'info';
	const title = `${context.componentLabel ?? context.componentKey ?? 'Component'} [${context.componentKey ?? 'unknown'}]: visual mismatch${
		verdict.ratio !== undefined ? ` (diff ${Math.round(verdict.ratio * 1000) / 10}%)` : ''
	}`;
	const actualText = isDefect
		? `pixel diff ratio ${verdict.ratio} exceeds threshold ${verdict.threshold} at ${
			verdict.pages?.candidate ?? 'candidate page'
		}`
		: `visual diff within threshold or excepted (${verdict.verdict})`;

	return withTraceability(candidate({
		id: randomUUID(),
		detector: `uic.screenshot.${verdict.verdict === 'defect' ? 'defect' : 'informational'}`,
		category: isDefect ? 'visual' : undefined,
		severity,
		confidence: isDefect ? 0.7 : 0.5,
		title,
		url: runContext.url,
		viewport: context.deviceClass ?? runContext.viewport,
		selector: context.selector,
		expected: `diff ratio ≤ ${verdict.threshold ?? 'configured threshold'}`,
		actual: actualText,
		evidence: `Ratio: ${verdict.ratio}\nThreshold: ${verdict.threshold}\nPages: ${
			verdict.pages?.baseline ?? '?'
		} → ${verdict.pages?.candidate ?? '?'}${verdict.notes ? `\n${verdict.notes.join('\n')}` : ''}`,
		artifactId: context.screenshotEvidence ?? verdict.artifactId,
		priority: isDefect ? 'low' : undefined,
		specCategory: UIC_KIND,
		pageTitle: runContext.pageTitle,
		engine: runContext.engine,
		runtimeFacts: runContext.runtimeFacts,
		data: {
			siteWide: false,
			key: [
				context.componentKey ?? 'unknown-component',
				'screenshot',
				context.deviceClass ?? 'default',
				context.engine ?? 'default'
			].join('|'),
			uic: {
				kind: `screenshot.${verdict.verdict}`,
				componentKey: context.componentKey,
				groupId: context.groupId,
				category: context.category,
				ratio: verdict.ratio ?? null,
				threshold: verdict.threshold ?? null,
				deviceClass: context.deviceClass ?? null,
				engine: context.engine ?? null,
				approved: verdict.verdict !== 'defect'
			}
		},
		capturedAt: new Date().toISOString()
	}), { module: 'uiConsistency', testCaseId: runContext.testCaseRef });
}

/**
 * Merge raw UIC candidates through the existing funnel (findings.js
 * mergeCandidates — fingerprint dedup + occurrence/viewport/URL merge +
 * cross-engine separation preserved). Returns the merged list.
 */
export function mergeUicCandidates(candidates) {
	if (!Array.isArray(candidates)) return [];
	return mergeCandidates(candidates.filter(Boolean));
}

/**
 * Bug-detection integration: label every merged UIC candidate with the
 * existing 6-class duplicate taxonomy (qa/bugDetection/duplicates.js) and
 * build the payload for the existing bug funnel. Nothing is deleted or
 * overwritten — labels and links are advisory (dedupe.js contract).
 */
export function integrateWithBugDetection({ candidates = [], existingFindings = [], existingBugs = [], limit = 50 } = {}) {
	const labels = [];
	for (const item of candidates) {
		const matchReport = detectDuplicates({ finding: item, existingFindings, existingBugs, limit });
		const label = classifyDuplicate(matchReport);
		labels.push({
			candidateId: item.id,
			fingerprint: item.fingerprint,
			label,
			recommendedAction: RECOMMENDED_ACTION[label] ?? undefined,
			matchCount: matchReport?.matches?.length ?? 0,
			bestMatchScore: matchReport?.matches?.[0]?.matchScore ?? null,
			isUic: Boolean(item.data?.uic),
			verdictKind: item.data?.uic?.kind ?? null,
			ruleId: item.data?.uic?.ruleId ?? null
		});
	}
	// Count DEFECT-kind candidates (verdicts that became real findings),
	// regardless of duplicate label — a fresh unique defect is still a defect.
	const defectCount = labels.reduce((count, entry) => {
		const candidateRow = candidates.find(c => c.id === entry.candidateId);
		return candidateRow?.data?.uic?.kind === 'defect' ? count + 1 : count;
	}, 0);
	return { labels, defectCount };
}

/** Bug-report payload for the existing bug funnel (bugReporter shape). */
export function bugReportPayload(mergedCandidate) {
	const uic = mergedCandidate?.data?.uic;
	if (!uic) return null;
	return {
		title: mergedCandidate.title,
		severity: mergedCandidate.severity,
		url: mergedCandidate.url,
		selector: mergedCandidate.selector,
		selectorLabel: uic.componentLabel ?? uic.componentKey ?? undefined,
		evidence: mergedCandidate.evidence,
		artifactId: mergedCandidate.artifactId,
		notes: `Cross-Page UI Consistency (${uic.kind}) — component ${uic.componentKey}, property ${uic.property ?? 'n/a'}, rule ${
			uic.ruleId ?? 'none'
		}, pages ${uic.pages ? `${uic.pages.baseline} → ${uic.pages.candidate}` : 'n/a'}`
	};
}

export { CATEGORIES, SEVERITIES };
