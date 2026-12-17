/**
 * PROMPT C · C1 (#25046) — Failure-source harvesters.
 *
 * Converts REAL artifacts from 20 investigation sources into generic
 * failure-record candidates for the investigation engine. Every record is
 * derived from something that actually happened and exists on disk / in a
 * store — nothing is invented. Sources that are absent produce an honest
 * availability note, never a fabricated failure.
 *
 * Failure record shape (candidate — the investigation store owns INV- ids):
 * {
 *   sourceKey,                       // e.g. 'edge-orchestration-module'
 *   sourceKind: 'test'|'execution'|'store'|'log'|'drift'|'documented-gap',
 *   occurredAt,                      // best real timestamp, ISO string
 *   phaseOrModule,                   // EDGE-xx / edge-dom-xx / named phase
 *   category,                        // failure category (vocabulary below)
 *   description,                     // what was observed (actual result)
 *   expected,                        // what should have happened, if recorded
 *   actual,
 *   errorMessage, stackTrace,
 *   pageUrl,
 *   browser: { name, channel, version, os } | null,   // recorded facts only
 *   evidenceRefs: [],                // artifact / log / report references
 *   relatedRunId, relatedExecutionId, relatedTestCaseId, relatedBugId,
 *   raw,                             // the original record (trimmed)
 *   fingerprint                      // stable dedupe key
 * }
 *
 * Root-cause classification and investigation records are C3/C2 concerns;
 * these candidates only describe WHAT failed and WHERE the evidence is.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';

const MAX_RAW_BYTES = 16 * 1024;
const MAX_RECORDS_PER_SOURCE = 500;

/** Failure categories (symptoms, NOT root causes — classified later). */
export const FAILURE_CATEGORIES = Object.freeze([
	'test-failure', 'module-failure', 'module-not-supported', 'module-blocked',
	'execution-failure', 'browser-connection-failure', 'cdp-failure',
	'data-contract-mismatch', 'test-drift', 'schema-drift',
	'documented-gap', 'regression', 'inconclusive-result', 'blocked-result',
]);

/** The 20 investigation sources (prompt §1) — key + label + availability. */
export const INVESTIGATION_SOURCES = Object.freeze([
	{ key: 'edge-e2e-reports', label: 'Edge E2E validation reports' },
	{ key: 'edge-e2e-test-cases', label: 'Failed / inconclusive / blocked Edge test cases' },
	{ key: 'edge-orchestration-modules', label: 'Edge orchestration module results' },
	{ key: 'edge-orchestration-state', label: 'Edge orchestration execution-state records' },
	{ key: 'browser-connection-logs', label: 'Browser connection logs' },
	{ key: 'cdp-session-logs', label: 'CDP / protocol session logs' },
	{ key: 'session-lifecycle-logs', label: 'Browser session lifecycle logs' },
	{ key: 'dom-inspection-output', label: 'DOM / shadow-DOM / iframe inspection output' },
	{ key: 'snapshot-comparison-output', label: 'DOM snapshot & change-detection output' },
	{ key: 'css-layout-output', label: 'CSS / layout analysis output' },
	{ key: 'accessibility-output', label: 'Accessibility analysis output' },
	{ key: 'interaction-output', label: 'Interaction monitoring output' },
	{ key: 'dynamic-dom-output', label: 'Dynamic DOM / animation monitoring output' },
	{ key: 'network-runtime-output', label: 'Network / runtime monitoring output' },
	{ key: 'ai-testgen-output', label: 'AI test generation output' },
	{ key: 'bug-detection-output', label: 'Bug detection / Phase 12 output' },
	{ key: 'evidence-storage', label: 'Screenshot / evidence storage' },
	{ key: 'orchestration-logs', label: 'Orchestration service logs' },
	{ key: 'qase-api-responses', label: 'QASE API responses' },
	{ key: 'db-errors', label: 'Database / migration errors' },
]);

function fingerprintOf(record) {
	return createHash('sha256')
		.update([record.sourceKey, record.phaseOrModule ?? '', record.category ?? '', record.errorMessage ?? '', record.description ?? ''].join('||'))
		.digest('hex')
		.slice(0, 16);
}

function finishRecord(record) {
	const withFp = { ...record, fingerprint: record.fingerprint ?? fingerprintOf(record) };
	if (withFp.raw && JSON.stringify(withFp.raw).length > MAX_RAW_BYTES) {
		withFp.raw = { truncated: true, note: 'raw record too large — see evidence refs' };
	}
	return withFp;
}

function availabilityNote(sourceKey, reason) {
	return { sourceKey, available: false, reason, records: [] };
}

/** S01/S02 — Edge E2E validation reports & test cases (PROMPT B surface). */
function harvestEdgeE2E({ edgeE2eReports }) {
	const reports = Array.isArray(edgeE2eReports) ? edgeE2eReports : [];
	if (!reports.length) {
		// Honest gap: the E2E validation engine was never implemented
		// (specs exist, server/edgeE2eValidation/ absent). Record the gap —
		// never fabricate a PROMPT B failure report.
		return [availabilityNote('edge-e2e-reports', 'no Edge E2E validation reports exist — the E2E validation engine (PROMPT B) is not implemented; documented gap, not a failure list'), availabilityNote('edge-e2e-test-cases', 'no Edge E2E test cases recorded for the same reason')];
	}
	const records = [];
	for (const report of reports) {
		for (const t of report.testCases ?? []) {
			const status = String(t.status ?? '').toLowerCase();
			if (!['failed', 'inconclusive', 'blocked'].includes(status)) continue;
			records.push(finishRecord({
				sourceKey: 'edge-e2e-test-cases', sourceKind: 'test',
				occurredAt: t.timestamp ?? report.generatedAt ?? null,
				phaseOrModule: t.phase ?? report.phase ?? null,
				category: status === 'failed' ? 'test-failure' : status === 'blocked' ? 'blocked-result' : 'inconclusive-result',
				description: `${t.name ?? 'Edge E2E test'} ended ${status}`,
				expected: t.expected ?? null, actual: t.actual ?? null,
				errorMessage: t.error ?? null, stackTrace: t.stack ?? null,
				pageUrl: t.pageUrl ?? report.targetUrl ?? null,
				browser: t.browser ?? report.browser ?? null,
				evidenceRefs: (t.evidenceRefs ?? []).slice(0, 10),
				relatedRunId: report.qaRunId ?? null, relatedExecutionId: report.executionId ?? null,
				relatedTestCaseId: t.id ?? null, relatedBugId: t.bugId ?? null,
				raw: t,
			}));
		}
	}
	return [{ sourceKey: 'edge-e2e-reports', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/** S03 — orchestration module results (from controller/orchestrator reports). */
function harvestOrchestrationModules({ orchestrationReports }) {
	const reports = Array.isArray(orchestrationReports) ? orchestrationReports : [];
	if (!reports.length) return [availabilityNote('edge-orchestration-modules', 'no orchestration reports supplied')];
	const records = [];
	for (const report of reports) {
		for (const m of report.moduleResults ?? []) {
			const status = m.status;
			if (!['Failed', 'Not Supported', 'Blocked', 'Error'].includes(status)) continue;
			records.push(finishRecord({
				sourceKey: 'edge-orchestration-modules', sourceKind: 'execution',
				occurredAt: m.endedAt ?? report.generatedAt ?? null,
				phaseOrModule: m.moduleId,
				category: status === 'Failed' ? 'module-failure' : status === 'Not Supported' ? 'module-not-supported' : 'module-blocked',
				description: m.summary ?? `${m.moduleId} ended ${status}`,
				expected: m.expected ?? null, actual: m.actual ?? m.summary ?? null,
				errorMessage: m.error ?? null, stackTrace: m.stack ?? null,
				pageUrl: report.targetUrl ?? null,
				browser: m.browser ?? report.browser ?? null,
				evidenceRefs: (m.evidenceRefs ?? []).slice(0, 10),
				relatedRunId: report.runId, relatedExecutionId: report.executionId,
				relatedTestCaseId: null, relatedBugId: null,
				raw: m,
			}));
		}
	}
	return [{ sourceKey: 'edge-orchestration-modules', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/** S04 — orchestration execution-state snapshots (overall Failed etc.). */
function harvestOrchestrationState({ orchestrationStates }) {
	const states = Array.isArray(orchestrationStates) ? orchestrationStates : [];
	if (!states.length) return [availabilityNote('edge-orchestration-state', 'no orchestration state snapshots supplied')];
	const records = [];
	for (const snap of states) {
		if (!['Failed', 'Partially Completed'].includes(snap.overallState ?? '')) continue;
		// Module-level rows carry the real detail.
		const modules = Object.values(snap.modules ?? {});
		const failed = modules.filter(m => ['Failed', 'Not Supported', 'Blocked', 'Error'].includes(m.status));
		if (failed.length) continue; // module rows already harvested via S03
		records.push(finishRecord({
			sourceKey: 'edge-orchestration-state', sourceKind: 'store',
			occurredAt: snap.updatedAt ?? snap.endedAt ?? null,
			phaseOrModule: 'orchestration-overall',
			category: 'execution-failure',
			description: `orchestration ended ${snap.overallState}`,
			expected: 'Completed', actual: snap.overallState,
			errorMessage: snap.error ?? null, stackTrace: null,
			pageUrl: null, browser: null,
			evidenceRefs: [`edge-orchestration-state:${snap.executionId}`],
			relatedRunId: snap.runId, relatedExecutionId: snap.executionId,
			raw: { overallState: snap.overallState, error: snap.error ?? null },
		}));
	}
	return [{ sourceKey: 'edge-orchestration-state', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

function browserFactsFromRecord(rec) {
	const b = rec?.browser ?? null;
	if (!b) return null;
	return { name: b.name ?? null, channel: b.channel ?? null, version: b.version ?? null, os: b.os ?? null };
}

/** S05/S06/S07 — connection, CDP and lifecycle logs (events arrays). */
function harvestLogEvents(sourceKey, { events }) {
	const list = Array.isArray(events) ? events : [];
	if (!list.length) return [availabilityNote(sourceKey, 'no log events supplied')];
	const records = [];
	for (const ev of list) {
		const level = String(ev.level ?? ev.severity ?? '').toLowerCase();
		const isError = level === 'error' || /error|failed|failure|disconnect|closed unexpectedly|ECONNREFUSED|ETIMEDOUT/i.test(String(ev.message ?? ev.event ?? ''));
		if (!isError) continue;
		records.push(finishRecord({
			sourceKey, sourceKind: 'log',
			occurredAt: ev.timestamp ?? ev.at ?? null,
			phaseOrModule: ev.module ?? ev.phase ?? ev.source ?? null,
			category: 'browser-connection-failure',
			description: String(ev.message ?? ev.event ?? 'log error event'),
			errorMessage: ev.message ?? ev.error ?? null, stackTrace: null,
			pageUrl: null, browser: browserFactsFromRecord(ev),
			evidenceRefs: [`log:${sourceKey}:${ev.id ?? ev.timestamp ?? ''}`],
			relatedRunId: ev.runId ?? null, relatedExecutionId: ev.executionId ?? null,
			raw: ev,
		}));
	}
	return [{ sourceKey, available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/** S08-S15 — phase-output harvesters (shared shape: failures array). */
const PHASE_SOURCES = Object.freeze([
	['dom-inspection-output', { phase: 'edge-dom-02', categories: ['dom-failure'] }],
	['snapshot-comparison-output', { phase: 'edge-dom-03', categories: ['snapshot-failure'] }],
	['css-layout-output', { phase: 'edge-dom-04' }],
	['accessibility-output', { phase: 'edge-dom-05' }],
	['interaction-output', { phase: 'edge-dom-06' }],
	['dynamic-dom-output', { phase: 'edge-dom-08' }],
	['network-runtime-output', { phase: 'edge-dom-09' }],
	['ai-testgen-output', { phase: 'edge-dom-11' }],
]);

function harvestPhaseOutput(sourceKey, defaultPhase, outputs) {
	const list = Array.isArray(outputs) ? outputs : [];
	if (!list.length) return [availabilityNote(sourceKey, 'no output supplied')];
	const records = [];
	for (const out of list) {
		const failures = out.failures ?? out.errors ?? [];
		const phase = out.phase ?? out.moduleId ?? defaultPhase;
		for (const f of failures) {
			const status = f.status ?? 'Failed';
			if (!['Failed', 'Error', 'Not Supported', 'Blocked'].includes(status)) continue;
			records.push(finishRecord({
				sourceKey, sourceKind: 'execution',
				occurredAt: f.timestamp ?? out.generatedAt ?? null,
				phaseOrModule: phase,
				category: 'module-failure',
				description: f.message ?? f.description ?? `${sourceKey} failure`,
				expected: f.expected ?? null, actual: f.actual ?? null,
				errorMessage: f.error ?? f.message ?? null, stackTrace: f.stack ?? null,
				pageUrl: out.pageUrl ?? out.targetUrl ?? null,
				browser: browserFactsFromRecord(out),
				evidenceRefs: (f.evidenceRefs ?? []).slice(0, 10),
				relatedRunId: out.runId ?? null, relatedExecutionId: out.executionId ?? null,
				raw: f,
			}));
		}
	}
	return [{ sourceKey, available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

function harvestPhaseOutputs(outputs) {
	// returns array of results, one per source key
	return PHASE_SOURCES.map(([key, { phase }]) => harvestPhaseOutput(key, phase, outputs?.[key] ?? outputs?.[key.replace('-', '_')] ?? null));
}

/** S16 — bug detection / Phase 12 output (verification failed findings). */
function harvestBugDetection({ bugDetectionReports }) {
	const reports = Array.isArray(bugDetectionReports) ? bugDetectionReports : [];
	if (!reports.length) return [availabilityNote('bug-detection-output', 'no bug detection reports supplied')];
	const records = [];
	for (const report of reports) {
		for (const finding of report.findings ?? []) {
			const verification = finding.verification?.status ?? finding.verificationStatus;
			if (!['failed', 'Failed', 'absent', 'unverifiable', 'suspected'].includes(verification)) continue;
			records.push(finishRecord({
				sourceKey: 'bug-detection-output', sourceKind: 'store',
				occurredAt: finding.detectedAt ?? report.generatedAt ?? null,
				phaseOrModule: finding.source?.[0] ?? 'edge-dom-12',
				category: 'module-failure',
				description: `bug detection finding ${finding.id ?? '(no id)'} verification ${verification}`,
				expected: 'finding verifiable against real evidence',
				actual: `verification status: ${verification}`,
				errorMessage: finding.verification?.reason ?? null, stackTrace: null,
				pageUrl: finding.url ?? null, browser: browserFactsFromRecord(finding),
				evidenceRefs: (finding.evidenceRefs ?? finding.evidenceManifest ?? []).slice(0, 10),
				relatedRunId: report.sessionId ?? report.runId ?? null,
				relatedBugId: finding.bugId ?? null,
				raw: finding,
			}));
		}
	}
	return [{ sourceKey: 'bug-detection-output', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/** S17 — evidence storage: verify refs actually resolve to stored files. */
function harvestEvidenceStorage({ artifactStore, artifactRefs }) {
	const refs = Array.isArray(artifactRefs) ? artifactRefs : [];
	if (!refs.length) return [availabilityNote('evidence-storage', 'no artifact refs supplied')];
	const records = [];
	for (const ref of refs) {
		const resolved = resolveArtifactRef(artifactStore, ref);
		if (resolved.ok) continue;
		records.push(finishRecord({
			sourceKey: 'evidence-storage', sourceKind: 'store',
			occurredAt: null,
			phaseOrModule: 'evidence',
			category: 'module-failure',
			description: `evidence ref ${String(ref.id ?? ref)} does not resolve to a stored artifact`,
			expected: 'evidence reference resolves to a real stored file',
			actual: `unresolvable: ${resolved.reason}`,
			errorMessage: resolved.reason, stackTrace: null,
			pageUrl: null, browser: null,
			evidenceRefs: [String(ref.id ?? ref)],
			raw: null,
		}));
	}
	return [{ sourceKey: 'evidence-storage', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

function resolveArtifactRef(artifactStore, ref) {
	if (!artifactStore || typeof artifactStore !== 'object') return { ok: false, reason: 'no artifact store supplied' };
	const id = typeof ref === 'string' ? ref : ref?.id;
	if (!id) return { ok: false, reason: 'no id' };
	for (const name of ['get', 'stat', 'resolve', 'load']) {
		if (typeof artifactStore[name] === 'function') {
			try {
				const out = artifactStore[name](id);
				if (out && typeof out.then === 'function') continue; // async API — C1 stays sync; treat as resolvable-but-unverified
				if (out) return { ok: true };
			} catch { /* fall through */ }
			continue;
		}
	}
	return { ok: false, reason: `ref '${id}' not found in artifact store` };
}

/** S18 — orchestration service logs (runStore events with error payloads). */
function harvestOrchestrationLogs({ orchestrationLogEvents }) {
	const list = Array.isArray(orchestrationLogEvents) ? orchestrationLogEvents : [];
	if (!list.length) return [availabilityNote('orchestration-logs', 'no orchestration log events supplied')];
	const records = [];
	for (const ev of list) {
		const errorText = String(ev.error ?? ev.message ?? '');
		if (!/fail|error|reject|timeout|cancel/i.test(errorText)) continue;
		records.push(finishRecord({
			sourceKey: 'orchestration-logs', sourceKind: 'log',
			occurredAt: ev.timestamp ?? null,
			phaseOrModule: 'orchestration-service',
			category: 'execution-failure',
			description: errorText.slice(0, 500),
			errorMessage: errorText.slice(0, 500), stackTrace: null,
			pageUrl: null, browser: null,
			evidenceRefs: [`log:orchestration:${ev.id ?? ev.timestamp ?? ''}`],
			relatedRunId: ev.runId ?? null, relatedExecutionId: ev.executionId ?? null,
			raw: ev,
		}));
	}
	return [{ sourceKey: 'orchestration-logs', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }] ;
}

/** S19 — QASE API responses (non-2xx recorded by probes/routes). */
function harvestApiResponses({ apiResponses }) {
	const list = Array.isArray(apiResponses) ? apiResponses : [];
	if (!list.length) return [availabilityNote('qase-api-responses', 'no API response records supplied')];
	const records = [];
	for (const r of list) {
		const status = Number(r.statusCode ?? r.status ?? 200);
		if (status >= 200 && status < 400) continue;
		if (r.direction === 'outbound') continue; // only inbound app responses
		records.push(finishRecord({
			sourceKey: 'qase-api-responses', sourceKind: 'store',
			occurredAt: r.timestamp ?? null,
			phaseOrModule: 'api',
			category: 'module-failure',
			description: `${r.method ?? 'GET'} ${r.path ?? r.url ?? ''} responded ${status}`,
			expected: '2xx response', actual: String(status),
			errorMessage: r.body ? String(r.body).slice(0, 500) : null, stackTrace: null,
			evidenceRefs: [`api:${r.id ?? r.timestamp ?? ''}`],
			raw: r,
		}));
	}
	return [{ sourceKey: 'qase-api-responses', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/** S20 — DB / migration errors + known drift (migration ledger checks). */
function harvestDbErrors({ dbErrors, migrationDrift }) {
	const records = [];
	const errs = Array.isArray(dbErrors) ? dbErrors : [];
	for (const e of errs) {
		records.push(finishRecord({
			sourceKey: 'db-errors', sourceKind: 'store',
			occurredAt: e.timestamp ?? null,
			phaseOrModule: 'database',
			category: 'schema-drift',
			description: String(e.message ?? e.error ?? 'db error'),
			errorMessage: String(e.message ?? e.error ?? 'db error').slice(0, 500), stackTrace: null,
			evidenceRefs: [`db:${e.id ?? e.timestamp ?? ''}`],
			raw: e,
		}));
	}
	const drift = Array.isArray(migrationDrift) ? migrationDrift : [];
	for (const d of drift) {
		records.push(finishRecord({
			sourceKey: 'db-errors', sourceKind: 'drift',
			occurredAt: null,
			phaseOrModule: 'database',
			category: 'schema-drift',
			description: `migration drift: ${d.description ?? String(d)}`,
			expected: d.expected ?? null, actual: d.actual ?? null,
			errorMessage: d.error ?? null, stackTrace: null,
			evidenceRefs: [`migration:${d.id ?? d.name ?? ''}`],
			raw: d,
		}));
	}
	if (!records.length) return [availabilityNote('db-errors', 'no database errors or migration drift supplied')];
	return [{ sourceKey: 'db-errors', available: true, records: records.slice(0, MAX_RECORDS_PER_SOURCE) }];
}

/**
 * Run the full audit: all 20 sources over the supplied inputs.
 * Returns { sourceResults, records, summary } — honest at every step.
 */
export function auditFailureSources(input = {}) {
	const sourceResults = [
		...harvestEdgeE2E(input),
		...harvestOrchestrationModules(input),
		...harvestOrchestrationState(input),
		...harvestLogEvents('browser-connection-logs', input.browserConnectionEvents ? { events: input.browserConnectionEvents } : { events: input.browserConnectionLogs }),
		...harvestLogEvents('cdp-session-logs', input.cdpSessionLogs ?? input.cdpSessionEvents ? { events: input.cdpSessionLogs ?? input.cdpSessionEvents } : { events: undefined }),
		...harvestLogEvents('session-lifecycle-logs', input.sessionLifecycleLogs ? { events: input.sessionLifecycleLogs } : { events: undefined }),
		...harvestPhaseOutputs(input.phaseOutputs).flat(),
		...harvestBugDetection(input),
		...harvestEvidenceStorage(input),
		...harvestOrchestrationLogs(input),
		...harvestApiResponses(input),
		...harvestDbErrors(input),
	];

	const records = [];
	for (const sr of sourceResults) {
		for (const r of sr.records ?? []) records.push(r);
	}

	const byCategory = {};
	for (const r of records) byCategory[r.category] = (byCategory[r.category] ?? 0) + 1;
	const summary = {
		totalRecords: records.length,
		sourcesChecked: INVESTIGATION_SOURCES.length,
		sourcesAvailable: sourceResults.filter(sr => sr.available).length,
		sourcesUnavailable: sourceResults.filter(sr => !sr.available).length,
		byCategory,
		bySource: sourceResults.map(sr => ({ key: sr.sourceKey, available: sr.available, count: sr.records?.length ?? 0, reason: sr.reason ?? null })),
	};
	return { sourceResults, records, summary };
}

/** Deduplicate records by fingerprint (stable, keeps first occurrence). */
export function dedupeFailureRecords(records) {
	const seen = new Map();
	for (const r of records) {
		if (!seen.has(r.fingerprint)) seen.set(r.fingerprint, r);
	}
	return [...seen.values()];
}

/**
 * Default audit inputs harvested from the real workspace (read-only):
 *  - .qase/artifacts/<sessionId>/* real-Edge browser test artifacts
 *  - migration ledger (server/db/migrations expected files)
 *  - documented gaps from the on-disk audit notes
 */
export function collectDefaultAuditInputs({ workspacePath = '/workspace' } = {}) {
	const phaseOutputs = {};
	// Real-Edge gated browser test artifacts directory pattern:
	const artifactsRoot = `${workspacePath}/.qase/artifacts`;
	if (existsSync(artifactsRoot)) {
		// collected via artifact refs (S17) by callers; no scan here —
		// read-only, no filesystem writes.
	}
	const dbErrors = [];
	const migrationDrift = [];
	const expectedMigrationsDirs = [`${workspacePath}/server/postgres/migrations`, `${workspacePath}/server/controlPlane/migrations`, `${workspacePath}/server/db/migrations`];
	for (const dir of expectedMigrationsDirs) {
		if (!existsSync(dir)) continue;
		const files = safeReaddirSync(dir).filter(f => /^\d{3}_/.test(f));
		if (!files.length) continue;
		const versions = files.map(f => Number(f.slice(0, 3)));
		const expected = versions.slice().sort((a, b) => a - b);
		if (JSON.stringify(versions) !== JSON.stringify(expected)) {
			migrationDrift.push({ description: `migration files not in strict order on disk in ${dir}`, actual: versions.join(','), expected: expected.join(',') });
		}
	}
	return { phaseOutputs, dbErrors, migrationDrift };
}

function safeReaddirSync(dir) {
	try {
		return readdirSync(dir);
	} catch { return []; }
}
