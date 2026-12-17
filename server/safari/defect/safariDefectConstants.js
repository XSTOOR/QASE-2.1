/**
 * Safari DOM Bug Detection and Evidence Engine — Phase 12 (S1).
 *
 * Frozen vocabularies for the Safari defect layer. These ADD to the existing
 * defect spine (server/qa/bugDetection/ + domIntelligence/bugDetection.js) —
 * the existing finding status ladder (open/in_progress/fixed/wont_fix), the
 * review ladder (unreviewed/confirmed/rejected) and the BugDetectionService
 * outcome classes are NOT extended or duplicated. The Safari defect status is
 * a NEW additive field (finding.safariDefectStatus) carried alongside them.
 */
export const SAFARI_DEFECT_ENGINE_VERSION = '1.0.0';

/** The 12 defect categories (prompt §14.1). Frozen — add nothing ad hoc. */
export const SAFARI_DEFECT_CATEGORIES = Object.freeze([
	'dom-structural',
	'interactive-element',
	'broken-link-navigation',
	'form-validation',
	'css-layout',
	'accessibility',
	'dynamic-dom',
	'animation',
	'javascript-runtime',
	'network-resource',
	'safari-compatibility',
	'performance-related',
]);

/** Priority is kept SEPARATE from severity (prompt §14.3). */
export const DEFECT_PRIORITIES = Object.freeze(['P0', 'P1', 'P2', 'P3']);

/** Confidence ladder (prompt §14.4). AI confidence never replaces severity. */
export const DEFECT_CONFIDENCE = Object.freeze(['confirmed', 'high', 'medium', 'low']);

/**
 * The 8-state Safari defect lifecycle (prompt §17). Additive field on QA
 * findings — `finding.safariDefectStatus`. Never overlaps the frozen QA
 * finding status or review ladders.
 */
export const SAFARI_DEFECT_STATUSES = Object.freeze([
	'detected',
	'pending_review',
	'needs_investigation',
	'confirmed',
	'rejected_not_a_defect',
	'duplicate',
	'approved_for_reporting',
	'reported_in_qase',
]);

/**
 * The mandatory six-way outcome separation (prompt §21). A failed inspection,
 * unsupported Safari capability, expected browser behavior or harmless
 * rendering difference must NEVER be silently collapsed into 'defect'.
 */
export const DEFECT_OUTCOMES = Object.freeze([
	'application_defect',       // genuine defect in the app under test
	'browser_environment_issue', // third-party/infra/environment failure
	'test_automation_failure',  // the harness itself failed
	'inspection_limitation',    // capability unsupported on this engine
	'expected_behavior',        // approved behavior matched
	'insufficient_evidence',    // cannot conclude — needs more evidence
]);

/**
 * Statuses of an orchestrated Safari defect-detection job.
 */
export const SAFARI_DEFECT_JOB_STATUSES = Object.freeze([
	'pending',
	'running',
	'completed',
	'failed',
	'cancelled',
	'skipped',
]);

/**
 * Phase sources the engine consumes (all from actual prior phase execution —
 * never fabricated). source -> defect category routing for candidates that
 * arrive without their own category.
 */
export const SOURCE_CATEGORY = Object.freeze({
	'functional-engine': 'interactive-element',
	'dynamic-engine': 'dynamic-dom',
	'runtime-engine': 'javascript-runtime',
	'layout-engine': 'css-layout',
	'a11y-engine': 'accessibility',
	'qa': 'interactive-element',
	'dom-inspection': 'dom-structural',
	'safari-inspection': 'dom-structural',
	'safari-structural': 'dom-structural',
	'safari-interactive': 'interactive-element',
	'safari-compat': 'safari-compatibility',
});

/** Default engine limits (performance rules: bounded, cancellable, async). */
export const DEFAULT_SAFARI_DEFECT_LIMITS = Object.freeze({
	maxCandidates: 400,     // cap on collected candidates before correlation
	maxDefects: 200,        // cap on classified defects (matches MAX_FINDINGS)
	maxEvidencePerDefect: 12,
});
