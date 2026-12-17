/**
 * Safari DOM Intelligence Engine — Phase 07 · report assembly (ticket #23886,
 * prompt §7 JSON schema).
 *
 * Builds the Safari accessibility scan report from orchestrator output:
 *   { execution_id, browser, accessibility_standard, severity summary,
 *     findings (selectors, names, WCAG, severity, status, recommendation),
 *     tree capability, check statuses (Passed/Failed/Needs Manual Review),
 *     NO_CONFORMANCE_CLAIM }
 *
 * REUSED: NO_CONFORMANCE_CLAIM + spec display labels from the Chrome
 * report.js (identical honesty contract). Sensitive values are excluded by
 * construction — findings carry sanitized evidence only (finding.js/
 * htmlSanitize.js sanitize at creation; password values are redacted by
 * dom/properties.js accessibleName before mapping).
 */
import { NO_CONFORMANCE_CLAIM } from '../qa/accessibility/wcag.js';
import { withSpecLabels } from '../qa/accessibility/report.js';

const CHECK_THREE_STATUS = Object.freeze({
	completed: 'Passed',
	executed: 'Passed',
	blocked: 'Needs Manual Review',
	'partially-completed': 'Needs Manual Review',
	failed: 'Failed',
	skipped: 'Not Executed'
});

/**
 * @param {object} input — orchestrator output + run labeling:
 *   executionId, projectId, runId, pageUrl, browser ('Safari'),
 *   safariVersion (honest null when unknown), scan (orchestrator result)
 */
export function buildSafariA11yReport({ executionId, projectId = '', runId = '', pageUrl, browser = 'Safari', safariVersion = null, scan }) {
	if (!scan) return null;
	const findings = scan.findings ?? [];
	const threeStatus = Object.fromEntries(
		Object.entries(scan.checks ?? {}).map(([name, entry]) => [name, {
			status: CHECK_THREE_STATUS[entry.status] ?? entry.status,
			raw: entry.status,
			issues: (entry.issues ?? []).slice(0, 5)
		}])
	);

	const report = {
		execution_id: executionId,
		projectId,
		runId,
		browser,
		safari_version: safariVersion,
		page_url: pageUrl,
		accessibility_standard: 'WCAG 2.2 Level A/AA (automated checks; manual review required for full conformance)',
		executed: scan.status === 'completed',
		status: scan.status,
		timestamp: new Date().toISOString(),
		duration_ms: scan.durationMs ?? 0,

		severity_summary: scan.summary?.bySeverity ?? {},
		finding_count: findings.length,
		check_status_three: threeStatus,
		checks_executed: scan.summary?.checksExecuted ?? 0,
		checks_blocked: scan.summary?.checksBlocked ?? 0,

		findings: findings.map(f => ({
			finding_id: f.id,
			rule: f.rule,
			category: categoryOf(f),
			wcag_criteria: (f.wcag ?? []).map(c => `${c.version} ${c.sc}`).slice(0, 6),
			severity: f.severity,
			severity_label: f.data?.specSeverity ?? null,
			classification: f.classification,
			classification_label: f.data?.specClassification ?? null,
			status: threeStatusOfFinding(f),
			element: f.elementMapping?.element
				? {
					selector: f.elementMapping.element.cssSelector ?? null,
					tag: f.elementMapping.element.tag ?? null,
					role: f.elementMapping.element.role ?? null,
					accessible_name: f.elementMapping.element.accessibleName ?? null
				}
				: null,
			selectors: f.data?.selectors ?? [],
			actual: f.actual ?? null,
			expected: f.expected ?? null,
			recommendation: f.fix ?? null,
			evidence: f.evidence ?? null,
			sources: f.data?.sources ?? [],
			automated: (f.data?.sources ?? []).length > 0 && !(f.data?.sources ?? []).includes('manual')
		})),

		tree_capability: scan.treeCapabilityDeclaration ?? null,
		wcag_notes: scan.wcagNotes ?? [],
		no_conformance_claim: NO_CONFORMANCE_CLAIM,
		keyboard_evidence: scan.keyboardEvidence ?? null
	};
	return report;
}

/** Finding-level three-status (prompt §7: status per finding). */
function threeStatusOfFinding(f) {
	switch (f.classification) {
		case 'verified_violation': return 'Failed';
		case 'potential_violation': return 'Failed';
		case 'inconclusive': return 'Needs Manual Review';
		case 'best_practice':
		case 'informational': return 'Passed';
		default: return 'Needs Manual Review';
	}
}

/** 14-category defect classification (prompt §5) mapped from rule ids. */
const RULE_CATEGORY = {
	'images.alt_missing': 'Missing Alternative Text',
	'images.alt_filename': 'Missing Alternative Text',
	'images.image_control_unnamed': 'Missing Alternative Text',
	'images.decorative_unmarked': 'Missing Alternative Text',
	'headings.': 'Heading Hierarchy Issue',
	'landmarks.': 'Semantic HTML Issue',
	'interactive.nonsemantic_control': 'Semantic HTML Issue',
	'forms.': 'Form Label Issue',
	'names.': 'Accessible Name Issue',
	'aria.': 'ARIA Validation Issue',
	'keyboard.': 'Keyboard Accessibility Issue',
	'focus.': 'Focus Management Issue',
	'contrast.': 'Color Contrast Issue',
	'dialog.': 'Dialog Accessibility Issue',
	'navigation.': 'Navigation Accessibility Issue',
	'axe.': 'WCAG Violation'
};

function categoryOf(finding) {
	const rule = String(finding?.rule ?? '');
	// Inconclusive findings are exactly what §5's "Manual Verification
	// Required" category describes — classify by confidence first.
	if (finding?.classification === 'inconclusive') return 'Manual Verification Required';
	const exact = RULE_CATEGORY[rule];
	if (exact) return exact;
	for (const [prefix, category] of Object.entries(RULE_CATEGORY)) {
		if (prefix.endsWith('.')) {
			if (rule.startsWith(prefix)) return category;
		}
	}
	return 'Accessibility Tree Issue';
}
