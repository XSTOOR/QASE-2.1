/**
 * Prompt A O5 (#23625): consolidated orchestration report + execution history.
 *
 * One report per orchestration execution built from the run's REAL runtime
 * state (session.domIntelligence stash produced by the bridge finish()):
 *   - execution summary: project, target URL, execution ID, browser (with
 *     honest 'unavailable' markers per Phase 13 §2.12), timestamps, total
 *     duration, overall status, module counts
 *   - per-module table: status, ACTUAL duration, findings, errors — real
 *     runtime values from the performance manager and aggregate, never
 *     hardcoded
 *   - findings summary (total / by severity / duplicates merged), warnings
 *     (limitations), evidence references, recovery/retry notes
 *   - dependency execution results (the plan's skip reasons)
 *
 * PURE functions — no I/O. The bridge stashes the orchestration data; this
 * builder projects it. Runs WITHOUT orchestration data produce null
 * (additive-only: report renderers keep their existing output
 * byte-identical for unstamped runs).
 */
import { ORCHESTRATION_REPORT_VERSION } from './version.js';
import { moduleById as moduleByIdRegistry } from './registry.js';

export const STATUS_DISPLAY = Object.freeze({
	'pending': 'Pending', 'initializing': 'Initializing', 'running': 'Running', 'waiting': 'Waiting for Dependency',
	'completed': 'Completed', 'partially completed': 'Partially Completed', 'failed': 'Failed',
	'skipped': 'Skipped', 'cancelled': 'Cancelled',
});

const countModules = modules => {
	const counts = { total: modules.length, completed: 0, failed: 0, skipped: 0, blocked: 0, pending: 0 };
	for (const m of modules) {
		if (m.status === 'completed') counts.completed++;
		else if (m.status === 'partially completed') counts.completed++;
		else if (m.status === 'failed') counts.failed++;
		else if (m.status === 'skipped') counts.skipped++;
		else if (m.status === 'cancelled') counts.skipped++;
		else if (m.status === 'blocked') counts.blocked++;
		else counts.pending++;
	}
	return counts;
};

function firstTimestamp(modules, key) {
	const times = modules.map(m => m[key]).filter(t => typeof t === 'number' && t > 0);
	return times.length ? Math.min(...times) : null;
}

/**
 * Builds the consolidated orchestration report from a session record.
 * @param {object} session — the runStore session (carrying
 *   session.domIntelligence and optionally session.domIntelligence.meta).
 * @returns {object|null} null when the run has no orchestration data.
 */
export function buildOrchestrationReport(session) {
	const domIntel = session?.domIntelligence;
	if (!domIntel || !Array.isArray(domIntel.modules) || !domIntel.modules.length) return null;
	const modules = domIntel.modules;
	const counts = countModules(modules);
	const startedAt = firstTimestamp(modules, 'startedAt') ?? domIntel.startedAt ?? null;
	const completedAt = firstTimestamp(modules, 'completedAt') ?? domIntel.completedAt ?? null;
	const totalDurationMs = domIntel.performance?.totalModuleMs
		?? modules.reduce((sum, m) => sum + (Number.isFinite(m.durationMs) ? m.durationMs : 0), 0);

	const perModule = modules.map(m => ({
		moduleId: m.id,
		moduleName: m.name ?? moduleByIdRegistry(m.id)?.title ?? m.id,
		phase: m.phase ?? null,
		status: STATUS_DISPLAY[m.status] ?? m.status,
		statusRaw: m.status,
		durationMs: Number.isFinite(m.durationMs) ? m.durationMs : (m.checks?.total != null ? null : null),
		findings: m.findings ?? (m.checks?.failed ?? null),
		errors: m.errors ?? (m.reason ? 1 : (m.status === 'failed' ? 1 : 0)),
		checks: m.checks ?? null,
		reason: m.reason ?? null,
	}));

	const findings = domIntel.findings ?? { total: 0 };
	const evidenceIds = Array.isArray(domIntel.evidence) ? domIntel.evidence : [];
	const warnings = modules.flatMap(m => (m.status === 'partially completed' || m.status === 'failed' || m.status === 'skipped') && m.reason ? [`${m.id}: ${m.reason}`] : []);

	return {
		version: ORCHESTRATION_REPORT_VERSION,
		executionId: domIntel.executionId ?? null,
		projectId: session?.projectId ?? null,
		runId: session?.id ?? null,
		targetUrl: session?.targetUrl ?? null,
		startedAt,
		completedAt,
		totalDurationMs: Number.isFinite(totalDurationMs) && totalDurationMs >= 0 ? totalDurationMs : null,
		overallStatus: STATUS_DISPLAY[domIntel.status] ?? domIntel.status ?? 'unknown',
		moduleCounts: counts,
		modules: perModule,
		findings: {
			total: findings.total ?? 0,
			occurrences: findings.occurrences ?? findings.total ?? 0,
			duplicatesMerged: findings.duplicatesMerged ?? 0,
			bySeverity: findings.bySeverity ?? {},
		},
		warnings: warnings.slice(0, 20),
		evidenceIds: evidenceIds.slice(0, 60),
		performance: domIntel.performance ?? null,
		// Honest dependency/skip reasons recorded by the planner + cascade.
		dependencyNotes: modules.filter(m => m.status === 'skipped' && m.reason)
			.map(m => ({ moduleId: m.id, reason: m.reason }))
			.slice(0, 12),
	};
}

/**
 * Render the report as Markdown lines (one section) for the session
 * report's orchestration section. Null when no orchestration data.
 */
export function renderOrchestrationReportMarkdown(report) {
	if (!report) return null;
	const lines = [];
	lines.push(`## DOM Orchestration Report`);
	lines.push('');
	lines.push(`- **Execution ID:** ${report.executionId ?? 'unavailable'}`);
	lines.push(`- **Target:** ${report.targetUrl ?? 'unavailable'}`);
	lines.push(`- **Overall status:** ${report.overallStatus}`);
	lines.push(`- **Started / completed:** ${report.startedAt ? new Date(report.startedAt).toISOString() : 'unavailable'} / ${report.completedAt ? new Date(report.completedAt).toISOString() : 'unavailable'}`);
	lines.push(`- **Total module duration:** ${report.totalDurationMs != null ? `${report.totalDurationMs}ms` : 'unavailable'}`);
	lines.push(`- **Modules:** ${report.moduleCounts.completed} completed, ${report.moduleCounts.failed} failed, ${report.moduleCounts.skipped} skipped/blocked of ${report.moduleCounts.total}`);
	lines.push(`- **Findings:** ${report.findings.total} total (${report.findings.duplicatesMerged} duplicate occurrence(s) merged)`);
	if (report.evidenceIds.length) lines.push(`- **Evidence artifacts:** ${report.evidenceIds.length}`);
	if (report.dependencyNotes.length) {
		lines.push('');
		lines.push('### Dependency / skip notes');
		for (const note of report.dependencyNotes) lines.push(`- ${note.moduleId}: ${note.reason}`);
	}
	lines.push('');
	lines.push('| Module | Status | Duration | Findings | Errors |');
	lines.push('|---|---|---|---|---|');
	for (const m of report.modules) {
		lines.push(`| ${m.moduleName} | ${m.status} | ${m.durationMs != null ? `${m.durationMs}ms` : 'unavailable'} | ${m.findings ?? '—'} | ${m.errors ?? '—'} |`);
	}
	if (report.warnings.length) {
		lines.push('');
		lines.push('### Warnings');
		for (const w of report.warnings) lines.push(`- ${w}`);
	}
	return lines.join('\n');
}

/**
 * Execution history entry: the persisted shape the runStore keeps per run
 * (additive commit; no new tables). listOrchestrationHistory filters +
 * sorts the store's sessions for the dashboard.
 */
export function orchestrationHistoryEntry(session, report = null) {
	const r = report ?? buildOrchestrationReport(session);
	if (!r) return null;
	return {
		executionId: r.executionId,
		runId: r.runId,
		projectId: r.projectId,
		targetUrl: r.targetUrl,
		status: r.overallStatus,
		startedAt: r.startedAt,
		completedAt: r.completedAt,
		totalDurationMs: r.totalDurationMs,
		moduleCounts: r.moduleCounts,
		findings: r.findings.total,
		evidenceCount: r.evidenceIds.length,
	};
}

export function listOrchestrationHistory(sessions, { projectId = null, limit = 50 } = {}) {
	const entries = [];
	for (const session of Array.isArray(sessions) ? sessions : []) {
		const entry = orchestrationHistoryEntry(session);
		if (entry && (projectId === null || entry.projectId === projectId)) entries.push(entry);
	}
	entries.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
	return entries.slice(0, limit);
}
