/**
 * Defect reports (Phase 7.4).
 *
 * VERIFIED functional defects only. Converts to the EXISTING QA candidate
 * shape (server/qa/findings.js) — not a parallel findings pipeline — and
 * deduplicates by fingerprint: sha256 over [detector, category, page path,
 * element selector, failure description]. Same defect twice → ONE finding
 * with merged evidence; a DIFFERENT failure on the same element → distinct
 * fingerprint → separate finding. Cross-run recurrence is surfaced by
 * matching fingerprints against prior-run findings.
 */
import { createHash } from 'node:crypto';
import { candidate } from '../qa/findings.js';
import { FINDING_CLASS, SEVERITY } from './status.js';
import { classifyStep } from './classification.js';

/** severity (Critical/High/Medium/Low) → QA candidate severity ladder */
const SEVERITY_MAP = { Critical: 'critical', High: 'high', Medium: 'medium', Low: 'low' };

/** priority ladder derived from the same classification (Severity AND Priority both recorded) */
const PRIORITY_MAP = { Critical: 'urgent', High: 'high', Medium: 'normal', Low: 'low' };

/**
 * functionalFingerprint(step, scenario) — stable duplicate key. Distinct
 * failure descriptions on the same element stay distinct.
 */
export function functionalFingerprint(step, scenario = {}) {
	const key = [
		'functional-engine',
		'functional',
		pathOf(step.pageUrl ?? scenario.pageUrl),
		text(scenario.cssSelector ?? step.elementId, 200).toLowerCase(),
		text(failureDescription(step), 200).toLowerCase(),
	].join('|');
	return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

function failureDescription(step) {
	return `${step.interactionType ?? 'interaction'}: ${step.actual ?? 'no observable result'}`;
}

function pathOf(url) {
	try { return new URL(url).pathname || '/'; } catch { return ''; }
}

function text(value, max = 2000) {
	return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * buildDefectReport(step, scenario, evidence) → QA candidate or null.
 * Null for anything that is not a VERIFIED functional defect.
 */
export function buildDefectReport(step, scenario = {}, evidence = null) {
	const classification = classifyStep(step);
	if (classification.class !== FINDING_CLASS.VERIFIED_DEFECT) return null;
	const severity = SEVERITY.includes(classification.severity) ? classification.severity : 'Medium';
	return candidate({
		source: 'functional-engine',
		detector: 'functional-engine',
		category: 'functional',
		severity: SEVERITY_MAP[severity],
		confidence: 0.95, // verified: dispatched + expected-observed mismatch
		title: defectTitle(step, scenario),
		url: step.pageUrl ?? scenario.pageUrl ?? '',
		// Phase XB3 (#23155) Gap 10: structured page context, additive.
		pageTitle: text(step.pageTitle ?? scenario.pageTitle, 200) || undefined,
		selector: scenario.cssSelector ?? null,
		expected: expectedText(step, scenario),
		actual: step.actual,
		evidence: evidence?.record ? JSON.stringify(evidence.record).slice(0, 4000) : undefined,
		steps: reproductionSteps(step, scenario),
		artifactId: evidence?.record?.screenshotArtifactId ?? undefined,
		data: {
			priority: PRIORITY_MAP[severity],
			severityLabel: severity,
			module: moduleOf(step.pageUrl ?? scenario.pageUrl),
			elementName: scenario.accessibleName ?? null,
			elementType: scenario.elementType ?? null,
			testCaseId: step.testCaseId ?? null,
			testStepId: step.testStepId ?? null,
			consoleErrors: evidence?.record?.consoleErrors ?? [],
			networkFailures: evidence?.record?.networkFailures ?? [],
			evidenceIds: evidence?.evidenceIds ?? [],
			reason: classification.reason,
		},
		fingerprint: functionalFingerprint(step, scenario),
	});
}

function defectTitle(step, scenario) {
	const element = scenario.accessibleName ?? scenario.elementType ?? step.elementId ?? 'element';
	const verb = step.interactionType ?? 'interaction';
	return `${verb} on "${element}" does not produce its expected behavior`;
}

function expectedText(step, scenario) {
	const expectation = step.expected ?? scenario.expected;
	if (expectation == null) return 'No approved expectation was available.';
	if (typeof expectation === 'object') return `Expected: ${expectation.kind}${expectation.state ? ` (${expectation.state})` : ''}`;
	return String(expectation);
}

function moduleOf(url) {
	try { const pathname = new URL(url).pathname; return pathname === '/' ? 'root' : pathname.split('/')[1] || 'root'; } catch { return 'unknown'; }
}

function reproductionSteps(step, scenario) {
	const steps = [];
	steps.push(`Navigate to ${step.pageUrl ?? scenario.pageUrl ?? 'the page'}`);
	if (scenario.cssSelector) steps.push(`Locate the element at ${scenario.cssSelector}`);
	if (scenario.elementId) steps.push(`Element reference: ${scenario.elementId}`);
	// Phase 08 D (#22637): keyboard sequences are part of the reproduction —
	// an engineer replaying the defect needs the exact keys pressed, not just
	// "perform keyboard".
	const verb = step.interactionType ?? 'the interaction';
	if (/keyboard/i.test(verb) && executionVerbLabel(step)) {
		steps.push(`Press ${executionVerbLabel(step)} on the element`);
	} else {
		steps.push(`Perform ${verb}`);
	}
	steps.push(`Observe: ${text(step.actual, 300)}`);
	return steps;
}

function executionVerbLabel(step) {
	return step.observation?.verb ?? step.errorDetails?.verb ?? null;
}

/**
 * consolidateDefects(reports, priorFindings = []) — merges duplicates by
 * fingerprint (worst severity, union of evidence/scenario ids, first
 * artifact kept) and marks cross-run recurrence.
 */
export function consolidateDefects(reports = [], priorFindings = []) {
	const priorKeys = new Map(priorFindings.map(f => [f.fingerprint ?? functionalFingerprint(f, {}), f]));
	const merged = new Map();
	for (const report of reports) {
		if (!report) continue;
		const existing = merged.get(report.fingerprint);
		if (!existing) {
			const prior = priorKeys.get(report.fingerprint);
			merged.set(report.fingerprint, {
				...report,
				occurrences: 1,
				scenarioIds: [report.data?.testStepId].filter(Boolean),
				priorFinding: prior ? { id: prior.id, status: prior.status ?? 'open', unresolved: true, firstSeen: prior.ts ?? null } : null,
			});
			continue;
		}
		existing.occurrences++;
		if (report.data?.testStepId && !existing.scenarioIds.includes(report.data.testStepId)) existing.scenarioIds.push(report.data.testStepId);
		// Worst severity wins (lower index = worse).
		const order = ['critical', 'high', 'medium', 'low'];
		if (order.indexOf(report.severity) < order.indexOf(existing.severity)) {
			existing.severity = report.severity;
			existing.data.priority = report.data?.priority ?? existing.data.priority;
		}
		if (!existing.artifactId && report.artifactId) existing.artifactId = report.artifactId;
		if (!existing.evidence && report.evidence) existing.evidence = report.evidence;
	}
	return [...merged.values()];
}

/**
 * Non-defect observations (potential/inconclusive/informational/environment)
 * — recorded with evidence, never promoted to findings.
 */
export function observationFrom(step, scenario = {}, evidence = null) {
	const classification = classifyStep(step);
	if (classification.class === FINDING_CLASS.VERIFIED_DEFECT) return null;
	return {
		kind: 'observation',
		class: classification.class,
		reason: classification.reason,
		testStepId: step.testStepId ?? scenario.scenarioId ?? null,
		elementId: step.elementId ?? scenario.elementId ?? null,
		actual: step.actual ?? null,
		evidence: evidence?.record ?? null,
	};
}
