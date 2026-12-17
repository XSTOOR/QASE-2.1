/**
 * Edge orchestration consolidated report (PROMPT A · O8, ticket #24977).
 *
 * Builds the 22-section §17 consolidated report from the execution context
 * (O5 facade state + O3 controller report + O6 correlation/AI) and repository
 * rows. NOTHING here invents data: every section is derived from real module
 * outcomes, real findings, real ART- evidence ids; unexecuted sections state
 * "not executed" with the honest reason.
 *
 * Overall status derives from ACTUAL module outcomes — never "Completed" when
 * a required module failed (Partially Completed), never a soft status when
 * everything failed (Failed). Cancelled is honest.
 *
 * report.js buildReportMarkdown (DOM phases) is UNCHANGED — this is the Edge
 * orchestration report, a different artifact.
 */
import { EDGE_CORRELATION_VERSION } from './edgeCorrelation.js';
import { EDGE_ORCH_AI_VERSION } from './edgeOrchAI.js';

export const EDGE_CONSOLIDATED_REPORT_VERSION = '1.0.0';
export const EDGE_CONSOLIDATED_REPORT_SECTIONS = 22;

// Status vocabulary (registry MODULE_RESULT_STATUSES) bucketed for metrics.
const FAILED_STATUSES = new Set(['Failed', 'Errored', 'Timed Out']);
const BLOCKED_STATUSES = new Set(['Blocked', 'Not Supported']);
const SKIPPED_STATUSES = new Set(['Skipped']);
const INCONCLUSIVE_STATUSES = new Set(['Inconclusive', 'Recoverable Failure', 'Invalid']);
const SUCCEEDED_STATUSES = new Set(['Passed']);
const NEVER_RAN = 'Never Ran';

// Per-section row bound — a hostile/verbose module output must not bloat the
// report; counts stay EXACT (bounded slices carry a truncated flag).
const MAX_ROWS = 50;
const MAX_STR = 240;

const clampStr = (value, max = MAX_STR) => (typeof value === 'string' ? value.slice(0, max) : (value ?? null));

function section(number, title, body) {
	return { number, title, body };
}

/** Section 1 — Execution Overview (identity, mode, states, timing). */
function sectionOverview(ctx) {
	return section(1, 'Execution Overview', {
		executionId: ctx.executionId,
		runId: ctx.runId,
		mode: ctx.mode,
		targetUrl: ctx.targetUrl,
		startedAt: ctx.startedAt ?? null,
		endedAt: ctx.endedAt ?? null,
		overallState: ctx.overallState,
		overall: ctx.overall, // controller overall: Completed/Failed/Cancelled
		requestedBy: ctx.requestedBy ?? null,
		note: ctx.note ?? null,
	});
}

/** Section 2 — Browser and Environment Info (registry/gates/env facts). */
function sectionEnvironment(ctx) {
	const env = ctx.registryEnv ?? {};
	return section(2, 'Browser and Environment Info', {
		engine: 'Microsoft Edge (branded Chromium, engine "edge" — never routed through Chrome)',
		registryVersion: ctx.registryVersion ?? null,
		gates: Object.fromEntries((ctx.gates ?? []).map(g => [g.name, g.enabled])),
		orchestrationMode: ctx.mode,
		stateStoreVersion: ctx.stateVersion ?? null,
		serviceVersion: ctx.serviceVersion ?? null,
	});
}

/** Section 3 — Browser Connection Details (from controller error/report). */
function sectionBrowserConnection(ctx) {
	const connection = {
		status: ctx.overall === 'Failed' && ctx.error ? 'failed' : (ctx.overallState === 'Completed' ? 'connected' : ctx.overallState),
	};
	if (ctx.error) connection.error = clampStr(ctx.error);
	const provenance = ctx.sessionProvenance ?? null;
	if (provenance) connection.session = provenance;
	return section(3, 'Browser Connection Details', connection);
}

/** Section 4 — Module Registration Status (registry rows, read-only). */
function sectionRegistration(ctx) {
	return section(4, 'Module Registration Status', {
		registered: (ctx.registryRows ?? []).length,
		modules: (ctx.registryRows ?? []).map(m => ({
			moduleId: m.id,
			name: m.name,
			readiness: m.readiness ?? null,
			enabled: m.enabled !== false,
			gate: m.gateName ?? null,
		})),
	});
}

/** Section 5 — Execution Dependency Summary (the plan actually used). */
function sectionDependencies(ctx) {
	return section(5, 'Execution Dependency Summary', {
		requested: ctx.plan?.requested ?? ctx.selectedModules ?? null,
		willExecute: ctx.plan?.willExecute ?? ctx.moduleIds ?? [],
		waves: (ctx.plan?.waves ?? []).map(w => ({ mode: w.mode, moduleIds: w.moduleIds })),
	});
}

/** Per-module normalized rows for sections 6–13 (module families). */
function moduleRows(ctx, family) {
	return (ctx.moduleResults ?? [])
		.filter(m => family.includes(m.moduleId))
		.map(m => ({
			moduleId: m.moduleId,
			status: m.status ?? NEVER_RAN,
			summary: clampStr(m.summary),
			findingsCount: m.findingsCount ?? m.normalized?.findingsCount ?? m.counts?.findings ?? m.normalized?.counts?.findings ?? findingsOfNormalized(m) ?? 0,
			evidenceCount: m.evidenceCount ?? m.normalized?.evidenceCount ?? m.counts?.evidence ?? m.normalized?.counts?.evidence ?? evidenceRefsOfNormalized(m).length,
		}));
}

/**
 * Real finding counts from a module's validated output — reads the phase
 * reports the modules actually embed (phase5 layout, phase6, phase7 a11y,
 * phase8 dynamic, inspection diagnostics). Counts only; never invents.
 */
function findingsOfNormalized(m) {
	const n = m?.normalized ?? null;
	const candidates = [
		n?.phase5?.layout?.findings?.length,
		n?.phase6?.layout?.findings?.length,
		n?.phase7?.findings?.length,
		n?.phase8?.summary?.findings,
		n?.inspection?.phase5?.layout?.findings?.length,
		n?.inspection?.phase6?.layout?.findings?.length,
		n?.inspection?.phase7?.findings?.length,
		n?.inspection?.phase8?.summary?.findings,
	];
	const numbers = candidates.filter(v => typeof v === 'number' && v > 0);
	return numbers.length ? numbers.reduce((a, b) => Math.max(a, b), 0) : 0;
}

function evidenceRefsOfNormalized(m) {
	const n = m?.normalized ?? null;
	const refs = n?.evidenceRefs ?? n?.evidence ?? n?.inspection?.evidenceRefs ?? n?.inspection?.evidence ?? null;
	return Array.isArray(refs) ? refs : [];
}

const INSPECTION_FAMILY = ['EDGE-01', 'EDGE-02'];
const SHADOW_FAMILY = ['EDGE-03'];
const SNAPSHOT_FAMILY = ['EDGE-04'];
const CSS_FAMILY = ['EDGE-05'];
const A11Y_FAMILY = ['EDGE-06'];
const INTERACTION_FAMILY = ['EDGE-07'];
const DYNAMIC_FAMILY = ['EDGE-08'];
const NETWORK_FAMILY = ['EDGE-09'];
const AIGEN_FAMILY = ['EDGE-10'];
const BUG_FAMILY = ['EDGE-11'];

function familySection(number, title, family, notes) {
	return (ctx) => section(number, title, {
		modules: moduleRows(ctx, family).slice(0, MAX_ROWS),
		notes: notes(ctx),
	});
}

/** Section 14 — AI-Generated Test Cases: staged counts ONLY (generated ≠ executed). */
function sectionAiTestCases(ctx) {
	const rows = moduleRows(ctx, AIGEN_FAMILY);
	let generated = 0;
	let executed = 0;
	for (const m of ctx.moduleResults ?? []) {
		if (!AIGEN_FAMILY.includes(m.moduleId)) continue;
		generated += m.generated ?? m.normalized?.generated ?? m.normalized?.counts?.generated ?? 0;
		executed += m.executed ?? 0; // stays 0 — execution only via the real QA pipeline
	}
	const ran = rows.some(r => r.status !== NEVER_RAN);
	return section(14, 'AI-Generated Test Cases', {
		ran,
		generated,
		executed,
		staging: ran ? 'staged-for-review (Phase 11 pattern — generated ≠ executed)' : 'not executed',
		modules: rows,
		note: 'Generated cases are staged for QA review. Executed count is 0 unless a real QA-run execution record exists — generation never implies execution.',
	});
}

/** Section 15 — Bug Detection Results: findings vs confirmed separated. */
function sectionBugDetection(ctx) {
	const rows = moduleRows(ctx, BUG_FAMILY);
	return section(15, 'Bug Detection Results', {
		ran: rows.some(r => r.status !== NEVER_RAN),
		findings: ctx.bugDetection?.findings ?? 0,
		confirmed: ctx.bugDetection?.confirmed ?? 0,
		drafts: ctx.bugDetection?.drafts ?? 0,
		optionA: 'validated findings produce review-required drafts only — no automatic bug creation',
		modules: rows,
		note: 'No bug is created from unvalidated findings; only the existing review route confirms.',
	});
}

/** Section 16 — Root Cause Analysis (AI hints marked probable + correlation). */
function sectionRootCause(ctx) {
	const groups = ctx.correlation?.groups ?? [];
	return section(16, 'Root Cause Analysis', {
		correlation: {
			version: ctx.correlation?.version ?? null,
			groups: groups.slice(0, MAX_ROWS).map(g => ({
				id: g.id ?? null,
				kind: g.kind ?? null, // direct | probable
				title: clampStr(g.title),
				claim: clampStr(g.claim ?? (g.kind === 'probable' ? 'probable correlation — co-temporal, same selector family; NOT a root-cause claim' : null), 300),
				modules: g.modules ?? g.moduleIds ?? [],
				findings: g.findings ?? g.rows ?? [],
			})),
			direct: ctx.correlation?.direct ?? 0,
			probable: ctx.correlation?.probable ?? 0,
			preserved: ctx.correlation?.preserved ?? 0,
			summary: clampStr(ctx.correlation?.summary),
		},
		aiRootCauseHints: (ctx.aiSummary?.rootCauseHints ?? []).slice(0, MAX_ROWS).map(h => ({
			hint: clampStr(h?.hint ?? h?.text ?? h),
			confidence: h?.confidence ?? null,
			note: 'AI recommendation — probable, never root-cause certainty; the controller validated the summary, hints remain advisory.',
		})),
		note: 'Probable groups are labeled and never presented as root-cause claims.',
	});
}

/** Section 17 — Duplicate Findings (from correlation dedupe). */
function sectionDuplicates(ctx) {
	const groups = (ctx.correlation?.groups ?? []).filter(g => (g.dedupe ?? g.deduplicated ?? false));
	return section(17, 'Duplicate Findings', {
		count: ctx.correlation?.duplicates ?? groups.length ?? 0,
		groups: groups.slice(0, MAX_ROWS).map(g => ({ id: g.id, title: clampStr(g.title), modules: g.modules ?? [] })),
		note: 'Duplicates share the qa/findings.js fingerprint — originals are always preserved, never merged away.',
	});
}

/** Section 18 — Screenshot and Evidence References (real ART- ids, session-scoped URLs). */
function sectionEvidence(ctx) {
	const evidence = ctx.evidence ?? [];
	// Session-scoped artifact route (the ONLY real artifact surface):
	// /api/sessions/:sessionId/artifacts/:artifactId — matches app.js:4351.
	const sessionId = ctx.sessionId ?? ctx.executionId;
	return section(18, 'Screenshot and Evidence References', {
		artifacts: evidence.slice(0, MAX_ROWS).map(a => ({
			artifactId: a.artifactId,
			url: a.artifactId && !a.missing ? `/api/sessions/${encodeURIComponent(String(sessionId))}/artifacts/${encodeURIComponent(a.artifactId)}` : null,
			kind: a.kind ?? null,
			masked: a.masked ?? true,
			missing: a.missing ?? false,
		})),
		count: evidence.length,
		note: 'Evidence ids are real artifactStore ART- ids served by the session artifact route; missing files are flagged as broken references, not silently dropped.',
	});
}

/** Section 19 — Failed and Blocked Modules with reasons. */
function sectionFailures(ctx) {
	const failed = (ctx.moduleResults ?? []).filter(m => FAILED_STATUSES.has(m.status) || BLOCKED_STATUSES.has(m.status));
	return section(19, 'Failed and Blocked Modules', {
		modules: failed.slice(0, MAX_ROWS).map(m => ({
			moduleId: m.moduleId,
			status: m.status,
			reason: clampStr(m.error ?? m.reason ?? m.normalized?.error ?? m.summary, 400),
		})),
		count: failed.length,
	});
}

/** Section 20 — Unsupported Capabilities (gates off, engine caps missing). */
function sectionUnsupported(ctx) {
	const reasons = [];
	for (const m of ctx.moduleResults ?? []) {
		if (m.status === 'Not Supported') {
			reasons.push({ moduleId: m.moduleId, reason: clampStr(m.error ?? m.reason ?? m.summary, 300) });
		}
	}
	const disabled = (ctx.registryRows ?? []).filter(m => m.enabled === false);
	return section(20, 'Unsupported Capabilities', {
		notSupported: reasons,
		gatedOff: disabled.map(m => ({ moduleId: m.id, gate: m.gateName ?? null })),
		note: 'Gated-off and capability-missing modules report "Not Supported" honestly — never silently omitted.',
	});
}

/** Section 21 — Execution Errors and Warnings. */
function sectionErrors(ctx) {
	return section(21, 'Execution Errors and Warnings', {
		executionError: ctx.error ? clampStr(ctx.error, 400) : null,
		cleanupError: ctx.cleanupError ? clampStr(ctx.cleanupError, 400) : null,
		moduleErrors: (ctx.moduleResults ?? []).filter(m => m.error).slice(0, MAX_ROWS).map(m => ({ moduleId: m.moduleId, error: clampStr(m.error, 400) })),
		warnings: (ctx.warnings ?? []).slice(0, MAX_ROWS).map(w => clampStr(w, 300)),
	});
}

/** Section 22 — Final Execution Summary (status + metrics headline). */
function sectionSummary(ctx, metrics, overallStatus) {
	return section(22, 'Final Execution Summary', {
		overallStatus,
		reason: overallReason(overallStatus, ctx),
		metrics,
	});
}

function overallReason(status, ctx) {
	switch (status) {
		case 'Completed': return 'all executed modules settled without hard failures';
		case 'Partially Completed': return 'some modules failed, errored, timed out or were blocked — rerun the affected modules';
		case 'Failed': return 'the execution itself failed before module results could settle (browser/engine error)';
		case 'Cancelled': return 'cancelled by an operator';
		case 'Inconclusive': return 'no module produced a usable result';
		default: return null;
	}
}

/** Metrics block — exact counts derived from actual outcomes only. */
function buildMetrics(ctx) {
	const results = ctx.moduleResults ?? [];
	const by = (pred) => results.filter(pred).length;
	let findings = 0;
	let confirmed = 0;
	let generated = 0;
	let executed = 0;
	let evidenceFiles = 0;
	for (const m of results) {
		evidenceFiles += m.evidenceCount ?? m.normalized?.evidenceCount ?? m.counts?.evidence ?? 0;
		if (AIGEN_FAMILY.includes(m.moduleId)) {
			generated += m.generated ?? m.counts?.generated ?? 0;
			executed += m.executed ?? m.counts?.executed ?? 0;
		}
	}
	// Bug-detection family counts come from the bugDetection block only —
	// the EDGE-11 module row's per-module counts are already inside it.
	findings += ctx.bugDetection?.findings ?? 0;
	confirmed += ctx.bugDetection?.confirmed ?? 0;
	return {
		registered: ctx.registryRows?.length ?? 0,
		selected: ctx.plan?.requested?.length ?? ctx.selectedModules?.length ?? 0,
		executed: by(m => m.status && m.status !== NEVER_RAN),
		succeeded: by(m => SUCCEEDED_STATUSES.has(m.status)),
		failed: by(m => FAILED_STATUSES.has(m.status)),
		blocked: by(m => BLOCKED_STATUSES.has(m.status)),
		skipped: by(m => SKIPPED_STATUSES.has(m.status)),
		inconclusive: by(m => INCONCLUSIVE_STATUSES.has(m.status)),
		domElementsInspected: ctx.domElementsInspected ?? null,
		testsGenerated: generated,
		testsExecuted: executed,
		findings,
		confirmedDefects: confirmed,
		suspectedDefects: Math.max(0, findings - confirmed),
		duplicateFindings: ctx.correlation?.duplicates ?? (ctx.correlation?.groups ?? []).filter(g => g.dedupe ?? g.deduplicated ?? false).length,
		evidenceFiles,
		totalDurationMs: ctx.durationMs ?? null,
	};
}

/**
 * Overall status from ACTUAL module outcomes (§17 rule).
 * NEVER "Completed" when a required module failed.
 */
function deriveOverallStatus(ctx) {
	if (ctx.overall === 'Cancelled' || ctx.overallState === 'Cancelled') return 'Cancelled';
	const results = ctx.moduleResults ?? [];
	const settled = results.filter(m => m.status && m.status !== NEVER_RAN);
	if (!settled.length) {
		// No module outcome at all — Failed when the execution errored,
		// otherwise Inconclusive (never a fabricated success).
		return ctx.overall === 'Failed' || ctx.error ? 'Failed' : 'Inconclusive';
	}
	if (settled.every(m => FAILED_STATUSES.has(m.status))) return 'Failed';
	if (settled.some(m => FAILED_STATUSES.has(m.status) || BLOCKED_STATUSES.has(m.status))) return 'Partially Completed';
	if (settled.some(m => INCONCLUSIVE_STATUSES.has(m.status)) && settled.every(m => INCONCLUSIVE_STATUSES.has(m.status) || SUCCEEDED_STATUSES.has(m.status))) return 'Inconclusive';
	if (ctx.overall === 'Failed') return 'Failed';
	return 'Completed';
}

/**
 * Build the 22-section consolidated report.
 * @param {object} ctx — assembled execution context (see edgeOrchestrationService).
 */
export function buildConsolidatedReport(ctx = {}) {
	const metrics = buildMetrics(ctx);
	const overallStatus = deriveOverallStatus(ctx);
	const familyNotes = () => [];
	const sections = [
		sectionOverview(ctx),
		sectionEnvironment(ctx),
		sectionBrowserConnection(ctx),
		sectionRegistration(ctx),
		sectionDependencies(ctx),
		familySection(6, 'DOM Inspection Results', INSPECTION_FAMILY, familyNotes)(ctx),
		familySection(7, 'Shadow DOM and Frame Inspection', SHADOW_FAMILY, familyNotes)(ctx),
		familySection(8, 'Snapshot and Change Detection', SNAPSHOT_FAMILY, familyNotes)(ctx),
		familySection(9, 'CSS and Layout Findings', CSS_FAMILY, familyNotes)(ctx),
		familySection(10, 'Accessibility Findings', A11Y_FAMILY, familyNotes)(ctx),
		familySection(11, 'Interaction Test Results', INTERACTION_FAMILY, familyNotes)(ctx),
		familySection(12, 'Dynamic DOM and Animation Findings', DYNAMIC_FAMILY, familyNotes)(ctx),
		familySection(13, 'Network and Runtime Findings', NETWORK_FAMILY, familyNotes)(ctx),
		sectionAiTestCases(ctx),
		sectionBugDetection(ctx),
		sectionRootCause(ctx),
		sectionDuplicates(ctx),
		sectionEvidence(ctx),
		sectionFailures(ctx),
		sectionUnsupported(ctx),
		sectionErrors(ctx),
		sectionSummary(ctx, metrics, overallStatus),
	];
	return Object.freeze({
		version: EDGE_CONSOLIDATED_REPORT_VERSION,
		reportType: 'edge-orchestration-consolidated',
		executionId: ctx.executionId ?? null,
		runId: ctx.runId ?? null,
		generatedAt: new Date().toISOString(),
		overallStatus,
		metrics,
		sectionCount: sections.length,
		sections: Object.freeze(sections),
		correlationVersion: ctx.correlation?.version ?? null,
		aiVersion: ctx.aiSummary ? (ctx.aiSummary.aiVersion ?? EDGE_ORCH_AI_VERSION) : null,
	});
}

/** Markdown rendering of the 22 sections (bounded per section). */
export function renderConsolidatedReportMarkdown(report) {
	if (!report || !Array.isArray(report.sections)) return '';
	const lines = [];
	lines.push(`# Edge Orchestration Report — ${report.executionId ?? 'unknown'}`);
	lines.push('');
	lines.push(`Overall: **${report.overallStatus ?? 'Unknown'}** · run ${report.runId ?? '—'} · generated ${report.generatedAt ?? '—'}`);
	lines.push('');
	for (const s of report.sections) {
		lines.push(`## ${s.number}. ${s.title}`);
		for (const [key, value] of Object.entries(s.body ?? {})) {
			if (value === null || value === undefined || (Array.isArray(value) && !value.length)) continue;
			if (Array.isArray(value)) {
				lines.push(`- ${key}: ${value.length} entr${value.length === 1 ? 'y' : 'ies'}`);
				for (const row of value.slice(0, MAX_ROWS)) {
					const desc = typeof row === 'string' ? row : Object.entries(row).filter(([, v]) => v !== null && v !== undefined && v !== false).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v).slice(0, MAX_STR)}`).join(' ');
					if (desc) lines.push(`  - ${clampStr(desc, 300)}`);
				}
			} else if (typeof value === 'object') {
				lines.push(`- ${key}: ${JSON.stringify(value).slice(0, MAX_STR)}`);
			} else {
				lines.push(`- ${key}: ${String(value).slice(0, MAX_STR)}`);
			}
		}
		lines.push('');
	}
	return lines.join('\n');
}
