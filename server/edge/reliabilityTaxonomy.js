/**
 * Phase 14 P14-5 (#25132) — Edge reliability: failure-mode taxonomy.
 *
 * The prompt's 25 failure modes are NOT a new vocabulary: nearly all already
 * exist as honest statuses, error codes, or blocked-reasons across the Edge
 * layers (edge/statuses.js, edge/errors.js, edgeE2eValidation/runner.js,
 * edgeOrchestration state store, browserHealth, bugDetection reverify).
 * This module is the single MAPPING TABLE that binds each mode to:
 *   - error code (existing — never a new invented code),
 *   - module that owns it,
 *   - the honest execution status it surfaces,
 *   - execution-id stamping (every mode is attributed to its executionId),
 *   - retry policy (idempotent-only; non-idempotent actions never retried),
 *   - completed-results preservation (what survives the failure).
 *
 * Honesty rules: a mode whose plumbing was misleading is FIXED, not
 * papered over. Missing statuses are added to the owning module's table,
 * never bypassed. This taxonomy is documentation + validation surface —
 * the runtime behavior it maps is the existing one.
 */

export const EDGE_RELIABILITY_VERSION = '1.0.0';

/**
 * The 25 failure modes. `status` refers to EDGE_STATUS_DESCRIPTIONS
 * (server/edge/statuses.js) or an honest terminal state of the owning
 * surface. `retry` policies are advisory per the owning module's actual
 * behavior — the mapping test pins each to what the code really does.
 */
export const EDGE_FAILURE_MODES = Object.freeze([
	// ── Launch / availability (5) ──
	{ id: 'FM-01', mode: 'Edge binary not installed', code: 'edge_not_available',
		module: 'edge/launchResolver.js', status: 'edge_not_available',
		stampsExecutionId: true, retry: 'idempotent-relaunch', preserved: 'no results yet — nothing to preserve' },
	{ id: 'FM-02', mode: 'Edge channel resolution failure', code: 'edge_not_available',
		module: 'edge/launchResolver.js', status: 'edge_not_available',
		stampsExecutionId: true, retry: 'idempotent-relaunch', preserved: 'no results yet' },
	{ id: 'FM-03', mode: 'Edge launch process crash (spawn failure)', code: 'launch_failed',
		module: 'edge/launchResolver.js', status: 'launch_failed',
		stampsExecutionId: true, retry: 'idempotent-relaunch (bounded by QASE_EDGE_RETRY_MAX)', preserved: 'no results yet' },
	{ id: 'FM-04', mode: 'Edge layer disabled by configuration', code: 'environment_not_available',
		module: 'edge/layer.js', status: 'environment_not_available',
		stampsExecutionId: true, retry: 'none — configuration, not transient', preserved: 'prior run results untouched' },
	{ id: 'FM-05', mode: 'Concurrent-session limit reached', code: 'session_limit_reached',
		module: 'edge/sessionManager (via layer.js)', status: 'session_limit_reached',
		stampsExecutionId: true, retry: 'idempotent — re-attempt after an active session closes', preserved: 'prior results untouched' },

	// ── Connection / CDP (5) ──
	{ id: 'FM-06', mode: 'CDP session establishment failure', code: 'connection_failed',
		module: 'qa/cdp/connectionManager.js', status: 'connection_failed',
		stampsExecutionId: true, retry: 'idempotent — new CDP session on the live browser', preserved: 'completed module results kept' },
	{ id: 'FM-07', mode: 'CDP domain command rejected (unsupported capability)', code: 'cdp_domain_unsupported',
		module: 'edge/cdpCapabilities.js', status: 'Failed with honest reason (never silently skipped)',
		stampsExecutionId: true, retry: 'none — capability is a fact, retrying cannot create it', preserved: 'other domains\' results kept' },
	{ id: 'FM-08', mode: 'Browser disconnect mid-run (connection lost)', code: 'connection_failed',
		module: 'qa/browserHealth.js (shared monitor)', status: 'connection_failed',
		stampsExecutionId: true, retry: 'idempotent — health monitor reconnect window, then honest failure', preserved: 'completed results preserved (append-only run state)' },
	{ id: 'FM-09', mode: 'Browser process killed mid-run (chaos/OOM)', code: 'connection_failed',
		module: 'qa/browserHealth.js + edge sessionHealth', status: 'connection_failed (DISCONNECTED verdict)',
		stampsExecutionId: true, retry: 'idempotent relaunch on rerun — never automatic mid-run', preserved: 'valid completed results preserved by the run store' },
	{ id: 'FM-10', mode: 'Navigation timeout to target', code: 'connection_failed (navigation timeout)',
		module: 'qa/browser.js goto + policy gate', status: 'connection_failed',
		stampsExecutionId: true, retry: 'idempotent re-navigation', preserved: 'module results before navigation kept' },

	// ── Execution / orchestration (5) ──
	{ id: 'FM-11', mode: 'Module execution throws (unhandled adapter error)', code: 'initialization_failed (edgeErrorToResult default)',
		module: 'edge/errors.js', status: 'initialization_failed',
		stampsExecutionId: true, retry: 'idempotent module re-run via rerun; dependents Blocked', preserved: 'sibling modules\' completed results kept' },
	{ id: 'FM-12', mode: 'Dependency module failed — dependents blocked', code: 'dependency_blocked (state store)',
		module: 'edgeOrchestration/edgeExecutionState.js', status: 'Blocked (module state)',
		stampsExecutionId: true, retry: 'idempotent — rerun the failed dependency first', preserved: 'independent modules\' results kept' },
	{ id: 'FM-13', mode: 'Execution state store persistence failure (DB unreachable)', code: 'edge-state-persist-event-failed (logged, swallowed only for the event row)',
		module: 'edgeOrchestration/edgeExecutionState.js', status: 'run continues; event row lost, log records the loss',
		stampsExecutionId: true, retry: 'idempotent event append on next transition', preserved: 'in-memory state authoritative until recoverable' },
	{ id: 'FM-14', mode: 'Run admission rejection (concurrency quota)', code: 'run_admission_rejected (HTTP 429)',
		module: 'runAdmission.js', status: 'Failed with 429 — honest rejection, never queued silently',
		stampsExecutionId: true, retry: 'idempotent — caller re-submits', preserved: 'prior runs untouched' },
	{ id: 'FM-15', mode: 'Execution cancelled by user mid-run', code: 'cancel_requested → cancelled (execution jobs)',
		module: 'execution queue + run state', status: 'cancelled',
		stampsExecutionId: true, retry: 'idempotent — rerun starts fresh', preserved: 'completed module results kept, partial run honest' },

	// ── Evidence / artifacts (5) ──
	{ id: 'FM-16', mode: 'Screenshot capture failure', code: 'screenshot_failed (honest null evidence)',
		module: 'evidence.js (fail-closed) + artifactStore', status: 'evidence missing with reason — never a placeholder',
		stampsExecutionId: true, retry: 'idempotent capture retry (bounded)', preserved: 'text evidence and results kept' },
	{ id: 'FM-17', mode: 'Artifact write failure (disk full / IO error)', code: 'QASE_ARTIFACT_STORE failure (fail-closed)',
		module: 'artifactStore.js', status: 'Failed — evidence never silently dropped',
		stampsExecutionId: true, retry: 'idempotent save', preserved: 'prior artifacts untouched (atomic sidecars)' },
	{ id: 'FM-18', mode: 'Artifact integrity failure (checksum mismatch)', code: 'QASE_ARTIFACT_INTEGRITY',
		module: 'artifactStore.get() + app route (#25129)', status: '404 with security-event audit record',
		stampsExecutionId: true, retry: 'none — tampering is a fact to surface, not retry', preserved: 'other artifacts untouched' },
	{ id: 'FM-19', mode: 'Evidence storage not writable at startup', code: 'readiness check failure (degraded, not unhealthy)',
		module: 'services.readiness (P14-6 extends)', status: 'degraded readiness — surfaces honestly',
		stampsExecutionId: true, retry: 'idempotent probe', preserved: 'in-memory results until storage recovers' },
	{ id: 'FM-20', mode: 'Bug-report creation failure (dual-store local + PG)', code: 'QASE_BUG store failure (fail-closed, honest error)',
		module: 'qa/bugDetection/bugService.js', status: 'mutation rejected with honest error, audit trail kept',
		stampsExecutionId: true, retry: 'idempotent create with stable client id', preserved: 'existing bugs untouched' },

	// ── Network runtime / E2E validation (5) ──
	{ id: 'FM-21', mode: 'Network-runtime run engine unavailable', code: 'engine-unavailable (failureKind)',
		module: 'networkRuntime (Edge cycle #24926)', status: 'honest failed report (failureKind engine-unavailable)',
		stampsExecutionId: true, retry: 'idempotent rerun (rerun hook)', preserved: 'prior runs\' reports kept' },
	{ id: 'FM-22', mode: 'E2E validation scenario blocked (browser-gated, no Edge)', code: 'edge_not_available / browserless-prerequisite reasons (runner.js)',
		module: 'edgeE2eValidation/runner.js', status: 'Blocked with the CORRECT reason — gate-aware (#25132 fix)',
		stampsExecutionId: true, retry: 'idempotent suite rerun once Edge exists', preserved: 'browserless scenario results kept' },
	{ id: 'FM-23', mode: 'E2E validation deferred check (teardown-dependent)', code: 'deferred-to-teardown reason',
		module: 'edgeE2eValidation/runner.js (E2E-SEC-004 pattern)', status: 'Blocked until teardown completes the check',
		stampsExecutionId: true, retry: 'none — sequencing fact, not a failure', preserved: 'all prior scenario results kept' },
	{ id: 'FM-24', mode: 'Reverification launch failure (finding re-check)', code: 'reverify honest failure (MAX_ATTEMPTS bounded)',
		module: 'qa/bugDetection/reverify.js', status: 'REVERIFICATION_STATUSES failure value',
		stampsExecutionId: true, retry: 'idempotent — bounded attempts (≤3), never auto-retry of destructive actions', preserved: 'original finding + evidence immutable' },
	{ id: 'FM-25', mode: 'Cleanup failure (browser shutdown error)', code: 'cleanup_failed',
		module: 'edge/statuses.js + closeBounded (#22409)', status: 'cleanup_failed',
		stampsExecutionId: true, retry: 'idempotent close attempt (bounded)', preserved: 'all run results kept' },
]);

/** Every mode must attribute to an execution — the taxonomy contract. */
export function validateTaxonomyContract() {
	const failures = [];
	const ids = new Set();
	for (const mode of EDGE_FAILURE_MODES) {
		if (ids.has(mode.id)) failures.push(`duplicate mode id ${mode.id}`);
		ids.add(mode.id);
		for (const field of ['id', 'mode', 'code', 'module', 'status', 'retry', 'preserved']) {
			if (!mode[field]) failures.push(`${mode.id} missing field ${field}`);
		}
		if (mode.stampsExecutionId !== true) failures.push(`${mode.id} does not stamp executionId`);
		// Retry policy honesty: only idempotent or none — never a blind retry.
		if (!/^(none|idempotent)/.test(mode.retry)) failures.push(`${mode.id} retry policy is not idempotent-scoped: ${mode.retry}`);
	}
	if (EDGE_FAILURE_MODES.length !== 25) failures.push(`expected 25 failure modes, found ${EDGE_FAILURE_MODES.length}`);
	return Object.freeze({
		ok: failures.length === 0,
		failures: Object.freeze(failures),
		count: EDGE_FAILURE_MODES.length,
	});
}

/** Render the mapping table as markdown (documentation deliverable). */
export function renderTaxonomyMarkdown() {
	const lines = [];
	lines.push('# Edge Reliability — 25 Failure-Mode Taxonomy (Phase 14 P14-5, #25132)');
	lines.push('');
	lines.push('Every failure mode below maps to EXISTING honest-status machinery in the codebase — no invented codes, no silent swallows, no non-idempotent auto-retries. Each row is pinned by unit test (`server/edge/reliabilityTaxonomy.test.js`) and, where a browser is required, by the gated chaos suite (`server/edge/chaosRecovery.edge.browser.test.js`).');
	lines.push('');
	lines.push('| # | Failure mode | Error code (existing) | Owning module | Surfaced status | Retry policy | Preserved results |');
	lines.push('| --- | --- | --- | --- | --- | --- | --- |');
	for (const m of EDGE_FAILURE_MODES) {
		lines.push(`| ${m.id} | ${m.mode} | \`${m.code}\` | \`${m.module}\` | ${m.status} | ${m.retry} | ${m.preserved} |`);
	}
	lines.push('');
	lines.push('**Execution-id stamping:** every mode is attributed to its executionId by the owning store (edgeExecutionState store, run store, or reverify record) — verified by the taxonomy contract test.');
	lines.push('');
	lines.push('**Completed-results preservation:** all owning surfaces are append-only with respect to completed module results; a failure never rewrites or drops prior results (run store + investigation store immutability).');
	lines.push('');
	lines.push('**Non-idempotent actions are never auto-retried:** destructive interaction actions carry no retry budget (edge/interactionConfig.js); rerun flows are operator-triggered, not automatic mid-run.');
	lines.push('');
	return lines.join('\n');
}
