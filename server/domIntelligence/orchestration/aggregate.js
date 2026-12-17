/**
 * DOM Intelligence — Phase 12: DOMModuleResult aggregation (#22122).
 *
 * Normalizes every module outcome into ONE shape:
 *   executionId, projectId, testRunId, moduleId, moduleName, status,
 *   startedAt, completedAt, durationMs, totalChecks, passedChecks,
 *   failedChecks, skippedChecks, findings, evidenceIds, errors, limitations
 *
 *   - live merge: aggregate(results) produces the running totals without
 *     destroying the per-module records
 *   - finding dedupe reuses the existing qa/findings.js fingerprint scheme
 *     via mergeCandidates — no parallel dedup logic
 *   - the aggregate stashes in the EXISTING domIntelPhaseReports session
 *     shape so bugDetection (Phase 11) keeps working unchanged
 *   - honest statuses: partial ≠ completed; a module that ran some checks
 *     and failed some is 'partially completed', not 'completed'
 *   - stack traces (#22952, PROMPT A §9.2): error records may carry a
 *     bounded, redacted `stack` alongside `message` — max 20 entries per
 *     module (same cap as messages), 2000 chars per stack, one line per
 *     frame; secret-looking values (Bearer/sk-…/assignments) are masked.
 */
import { mergeCandidates } from '../../qa/findings.js';

export const AGGREGATE_VERSION = '1.0.0';

const TERMINAL = new Set(['completed', 'partially completed', 'failed', 'skipped', 'cancelled']);

const STACK_MAX_CHARS = 2000;
const SECRET_STACK_RE = /(Bearer\s+|sk-)[A-Za-z0-9._~+/=-]+|(password|token|secret|key|auth)\s*[:=]\s*\S+/gi;

function sanitizeStack(stack) {
	if (typeof stack !== 'string' || !stack.trim()) return null;
	return stack
		.replace(/\r/g, '')
		.split('\n')
		.map(line => line.replace(SECRET_STACK_RE, (match) => match.split(/(?<=Bearer\s+|sk-|[:=]\s*)/)[0] + '[redacted]'))
		.join('\n')
		.slice(0, STACK_MAX_CHARS);
}

/** Normalizes error entries: { message } or Error-like { message, stack }. */
function normalizeErrors(errors) {
	if (!Array.isArray(errors)) return [];
	return errors.slice(0, 20).map(error => {
		if (typeof error === 'string') return { message: error };
		const message = String(error?.message ?? error).slice(0, 300);
		const out = { message };
		const stack = sanitizeStack(error?.stack ?? error?.stackTrace);
		if (stack && stack !== message) out.stack = stack;
		return out;
	});
}

/** Normalizes a raw module outcome into the canonical DOMModuleResult. */
export function normalizeResult(raw, { executionId, projectId, testRunId } = {}) {
	const startedAt = raw?.startedAt ?? null;
	const completedAt = raw?.completedAt ?? null;
	const checks = raw?.checks ?? {};
	const result = {
		version: AGGREGATE_VERSION,
		executionId: raw?.executionId ?? executionId ?? null,
		projectId: raw?.projectId ?? projectId ?? null,
		testRunId: raw?.testRunId ?? testRunId ?? null,
		moduleId: raw?.moduleId ?? null,
		moduleName: raw?.moduleName ?? raw?.moduleId ?? null,
		status: TERMINAL.has(raw?.status) ? raw.status : (raw?.status === 'running' ? 'running' : 'pending'),
		startedAt,
		completedAt,
		durationMs: (startedAt && completedAt) ? completedAt - startedAt : (raw?.durationMs ?? null),
		// Idempotent (#22753 review): an already-normalized record (from
		// moduleCompleted) carries totalChecks/passedChecks/... — preserve
		// them when re-normalized by aggregateResults, or a double pass
		// silently zeroes every module's check totals.
		totalChecks: checks.total ?? raw?.totalChecks ?? 0,
		passedChecks: checks.passed ?? raw?.passedChecks ?? 0,
		failedChecks: checks.failed ?? raw?.failedChecks ?? 0,
		skippedChecks: checks.skipped ?? raw?.skippedChecks ?? 0,
		// Phase 10: additive vocabulary surfaces (confidence/lifecycle/repeat
		// counts, taxonomy breakdowns) ride alongside the four canonical
		// check fields — preserved through both normalization passes so
		// report renderers can read them from real session data.
		vocabulary: (Object.keys(checks).some(k => !['total', 'passed', 'failed', 'skipped'].includes(k)))
			? Object.fromEntries(
				Object.entries(checks)
					.filter(([k]) => !['total', 'passed', 'failed', 'skipped'].includes(k))
			)
			: (raw?.vocabulary && typeof raw.vocabulary === 'object' ? raw.vocabulary : {}),
		findings: Array.isArray(raw?.findings) ? raw.findings : [],
		evidenceIds: Array.isArray(raw?.evidenceIds) ? raw.evidenceIds : [],
		errors: normalizeErrors(raw?.errors),
		limitations: Array.isArray(raw?.limitations) ? raw.limitations.slice(0, 20) : [],
		notReached: raw?.notReached === true,
	};
	// total can be derived when omitted.
	if (checks.total === undefined && raw?.totalChecks === undefined) {
		result.totalChecks = result.passedChecks + result.failedChecks + result.skippedChecks;
	}
	return result;
}

/**
 * Aggregates normalized results into an execution-level summary.
 * Findings are deduped through the existing mergeCandidates fingerprint
 * scheme — source module is preserved on every merged record.
 */
export function aggregateResults(results, { executionId } = {}) {
	const normalized = results.map(r => normalizeResult(r, { executionId }));
	const byStatus = { pending: 0, running: 0, 'partially completed': 0, completed: 0, failed: 0, skipped: 0, cancelled: 0 };
	for (const r of normalized) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;

	const allFindings = normalized.flatMap(r => (r.findings ?? []).map(f => ({ ...f, sourceModule: f.sourceModule ?? r.moduleId })));
	const deduped = mergeCandidates(allFindings);

	const summary = {
		version: AGGREGATE_VERSION,
		executionId: executionId ?? normalized[0]?.executionId ?? null,
		modules: normalized,
		moduleCount: normalized.length,
		statusCounts: byStatus,
		checks: {
			total: normalized.reduce((s, r) => s + r.totalChecks, 0),
			passed: normalized.reduce((s, r) => s + r.passedChecks, 0),
			failed: normalized.reduce((s, r) => s + r.failedChecks, 0),
			skipped: normalized.reduce((s, r) => s + r.skippedChecks, 0),
		},
		findings: {
			total: deduped.length,
			occurrences: deduped.reduce((s, f) => s + (f.occurrences ?? 1), 0),
			duplicatesMerged: allFindings.length - deduped.length,
			deduped,
			bySourceModule: tallyBy(deduped, 'sourceModule'),
			bySeverity: tallyBy(deduped, 'severity'),
		},
		evidenceIds: [...new Set(normalized.flatMap(r => r.evidenceIds))],
		errors: normalized.flatMap(r => r.errors),
		limitations: normalized.flatMap(r => r.limitations),
	};
	// Honest overall status: failed if any module failed; partially
	// completed if any module partial/failed; modules that were ENABLED but
	// never ran (notReached) make the run 'partially completed' — honest;
	// modules skipped by the planner (disabled/dependency) do NOT degrade
	// completion because they were never supposed to run.
	const ran = normalized.filter(r => r.status !== 'skipped' && r.status !== 'pending' && r.status !== 'cancelled');
	const notReached = normalized.filter(r => r.status === 'skipped' && r.notReached === true);
	if (ran.length === 0 && notReached.length === 0) summary.status = normalized.some(r => r.status === 'cancelled') ? 'cancelled' : 'skipped';
	else if (ran.some(r => r.status === 'failed')) summary.status = 'failed';
	else if (ran.some(r => r.status !== 'completed') || notReached.length > 0) summary.status = 'partially completed';
	else summary.status = 'completed';
	return summary;
}

function tallyBy(items, key) {
	const out = {};
	for (const item of items) {
		const k = item?.[key] ?? 'unknown';
		out[k] = (out[k] ?? 0) + 1;
	}
	return out;
}

/**
 * Feeds the EXISTING session.domIntelPhaseReports shape (bugDetection
 * input) from aggregated results — no second stash format. Uses the
 * DEDUPED findings with sourceModule attribution, never the raw per-module
 * duplicates.
 */
export function toPhaseReports(aggregate) {
	const MODULE_TO_SLOT = { functional: 'functional', dynamic: 'dynamic', runtime: 'runtime', layout: 'layout', accessibility: 'a11y' };
	const out = { functional: [], dynamic: [], runtime: [], layout: [], a11y: [] };
	for (const finding of aggregate.findings.deduped ?? []) {
		const slot = MODULE_TO_SLOT[finding.sourceModule];
		if (slot) out[slot].push(finding);
	}
	return out;
}
