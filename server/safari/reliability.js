/**
 * Safari DOM Intelligence Engine — Phase 14 · unified reliability layer
 * (ticket #24101; Prompt 14 §4 Reliability).
 *
 * Three pieces, all REUSING existing machinery — no duplicate services:
 *
 *  1. SAFARI_RELIABILITY_TAXONOMY — the prompt's 12 categories, each mapped
 *     onto the EXISTING Safari error/status vocabularies (errors.js statuses,
 *     inspectionErrorHandler INSPECTION_ERROR_TYPE, interactionClassify
 *     failure categories). classifySafariError() maps any thrown error /
 *     result envelope onto exactly one of the 12. Mapping is additive: the
 *     legacy statuses are preserved; the taxonomy is a rollup view for
 *     reporting and readiness, never a replacement.
 *
 *  2. createSafariCheckpointTracker — checkpoint/resume vocabulary for run
 *     services. A run records checkpoints (stage completions); on
 *     interruption the tracker emits which completed module outputs are
 *     preserved (already-committed store entries survive) and an honest
 *     resume hint. It NEVER fabricates completion: a run that stopped before
 *     its first committed stage reports resumableFrom: null.
 *
 *  3. createSafariRunCleanupVerifier — cleanup verification across
 *     success/failure/timeout/cancel/disconnect. In-page (observers,
 *     MutationObserver records, injected trackers) is verified via a trusted
 *     probe when a live facade is available; backend (sessions, timers,
 *     locks) via the existing sessionManager/healthMonitor surfaces. Every
 *     finding is honest — "unknown" when not observable, never "clean".
 *
 * Chrome paths never import this module.
 */

import { SAFARI_ERROR_STATUS_MAP } from './errors.js';
import { INSPECTION_ERROR_TYPE } from './inspectionErrorHandler.js';
import { trustedScript } from './trustedProbe.js';

/** The prompt's 12 reliability categories (§4), frozen. */
export const SAFARI_RELIABILITY_TAXONOMY = Object.freeze([
	'browser-infrastructure',      // 1 driver/session infra unreachable or broken
	'safaridriver',                // 2 safaridriver-specific failures
	'browser-session',             // 3 session lost, stale, expired, ownership
	'dom-inspection',              // 4 extraction/snapshot/inspection failures
	'network-monitoring',          // 5 in-page collector / network monitor failures
	'permission',                  // 6 authorization/permission refusals
	'configuration',               // 7 misconfiguration (env keys, URL policy)
	'timeout',                     // 8 bounded timeouts
	'resource-exhaustion',         // 9 memory/element/command budget exhaustion
	'unsupported-capability',      // 10 WebKit/WebDriver capability gaps
	'application-defect',          // 11 the APP under test misbehaving
	'partial-execution',           // 12 some steps completed, some did not
]);

const TAXONOMY_SET = new Set(SAFARI_RELIABILITY_TAXONOMY);

/** Legacy status → taxonomy rollup (errors.js SAFARI_STATUS vocabulary).
 *  Pure-success statuses (initialized, ready_for_next_phase) are absent —
 *  they are not failures and never classify. partially_supported/skipped
 *  ARE mapped (→ partial-execution): partial execution is a genuine
 *  reliability category even when the envelope is "ok". */
const STATUS_TO_TAXONOMY = Object.freeze({
	connection_failed: 'browser-infrastructure',
	connection_unauthorized: 'permission',
	connection_lost: 'browser-session',
	connection_rejected: 'browser-infrastructure',
	capability_rejected: 'unsupported-capability',
	capability_unavailable: 'unsupported-capability',
	capability_unsupported: 'unsupported-capability',
	session_not_initialized: 'browser-session',
	session_invalid: 'browser-session',
	session_expired: 'browser-session',
	session_conflict: 'browser-session',
	session_not_found: 'browser-session',
	session_timeout: 'browser-session',
	command_failed: 'browser-infrastructure',
	command_timeout: 'timeout',
	navigation_failed: 'browser-infrastructure',
	navigation_timeout: 'timeout',
	environment_not_available: 'browser-infrastructure',
	webdriver_not_available: 'browser-infrastructure',
	browser_not_installed: 'browser-infrastructure',
	initialization_failed: 'safaridriver',
	security_refused: 'permission',
	resource_exhausted: 'resource-exhaustion',
	partially_supported: 'partial-execution',
	skipped: 'partial-execution',
	failed: 'dom-inspection',
	disabled: 'configuration',
});

/** inspectionErrorHandler types → taxonomy rollup. */
const INSPECTION_TYPE_TO_TAXONOMY = Object.freeze({
	[INSPECTION_ERROR_TYPE.CLOSED_SHADOW_DOM]: 'unsupported-capability',
	[INSPECTION_ERROR_TYPE.CROSS_ORIGIN_FRAME]: 'unsupported-capability',
	[INSPECTION_ERROR_TYPE.FRAME_NOT_LOADED]: 'browser-session',
	[INSPECTION_ERROR_TYPE.FRAME_REMOVED]: 'dom-inspection',
	[INSPECTION_ERROR_TYPE.STALE_FRAME_REFERENCE]: 'browser-session',
	[INSPECTION_ERROR_TYPE.NAVIGATION_TIMEOUT]: 'timeout',
	[INSPECTION_ERROR_TYPE.UNEXPECTED_REDIRECT]: 'dom-inspection',
	[INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE]: 'dom-inspection',
	[INSPECTION_ERROR_TYPE.DOM_MODIFIED]: 'dom-inspection',
	[INSPECTION_ERROR_TYPE.UNSUPPORTED_CAPABILITY]: 'unsupported-capability',
	[INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE]: 'dom-inspection',
	[INSPECTION_ERROR_TYPE.FACADE_FAILURE]: 'browser-infrastructure',
});

/** Message-fragment heuristics for thrown errors (additive, last resort). */
const MESSAGE_HINTS = Object.freeze([
	{ fragments: ['econnrefused', 'socket hang up', 'fetch failed', 'unreachable'], taxonomy: 'browser-infrastructure' },
	{ fragments: ['timed out', 'timeout', 'exceeded'], taxonomy: 'timeout' },
	{ fragments: ['session not found', 'invalid session id', 'no such session', 'stale element'], taxonomy: 'browser-session' },
	{ fragments: ['safaridriver', 'safari:webdriver'], taxonomy: 'safaridriver' },
	{ fragments: ['not supported', 'unsupported command', 'unknown command'], taxonomy: 'unsupported-capability' },
	{ fragments: ['out of memory', 'heap', 'max elements', 'too large'], taxonomy: 'resource-exhaustion' },
	{ fragments: ['unauthorized', 'forbidden', 'ownership', 'permission'], taxonomy: 'permission' },
	{ fragments: ['not configured', 'invalid config', 'missing env', 'qase_safari_'], taxonomy: 'configuration' },
	{ fragments: ['observers', 'mutationobserver', 'collector', 'netmon'], taxonomy: 'network-monitoring' },
]);

/**
 * Classify ANY error or result-shaped failure onto exactly one of the 12
 * taxonomy categories. Never throws; unknown input maps to
 * 'dom-inspection' with an honest unknown flag.
 *
 * @param {Error|object} error — thrown error, SafariError, or result envelope.
 * @returns {{ taxonomy: string, known: boolean, status?: string, reason?: string }}
 */
export function classifySafariError(error) {
	if (!error) return { taxonomy: 'dom-inspection', known: false, reason: 'no error provided' };
	// Result envelope shape: { ok: false, status, reason }
	const status = typeof error.status === 'string' ? error.status : null;
	const reasonSource = typeof error?.reason === 'string'
		? error.reason
		: (typeof error?.message === 'string'
			? error.message
			: (typeof error?.type === 'string' ? error.type : ''));
	const reason = reasonSource || (typeof error === 'string' ? error : (error ? '[unstructured-error]' : 'no error provided'));
	if (status && STATUS_TO_TAXONOMY[status]) {
		return { taxonomy: STATUS_TO_TAXONOMY[status], known: true, status, reason };
	}
	// Inspection error record shape: { type: INSPECTION_ERROR_TYPE }
	if (typeof error.type === 'string' && INSPECTION_TYPE_TO_TAXONOMY[error.type]) {
		return { taxonomy: INSPECTION_TYPE_TO_TAXONOMY[error.type], known: true, status: error.type, reason };
	}
	const lower = reason.toLowerCase();
	for (const hint of MESSAGE_HINTS) {
		if (hint.fragments.some(fragment => lower.includes(fragment))) {
			return { taxonomy: hint.taxonomy, known: true, status: status ?? undefined, reason };
		}
	}
	// Honest fallback: unclassifiable failures roll up to dom-inspection but
	// are flagged unknown so reports never present a guess as knowledge.
	return { taxonomy: 'dom-inspection', known: false, status: status ?? undefined, reason: reason.slice(0, 300) };
}

/** Roll a list of classified errors up to a run-level taxonomy summary. */
export function summarizeTaxonomy(classifications) {
	const counts = Object.fromEntries(SAFARI_RELIABILITY_TAXONOMY.map(t => [t, 0]));
	let unknown = 0;
	for (const classification of classifications ?? []) {
		if (!TAXONOMY_SET.has(classification?.taxonomy)) { unknown += 1; continue; }
		counts[classification.taxonomy] += 1;
		if (!classification.known) unknown += 1;
	}
	return { counts, unknown, categories: Object.keys(counts).filter(k => counts[k] > 0) };
}

// ---------------------------------------------------------------------------
// Checkpoint tracker
// ---------------------------------------------------------------------------

/**
 * Checkpoint/resume vocabulary for run services.
 *
 * A run service records stage checkpoints as they COMPLETE (after the
 * store commit, so "preserved" means genuinely durable). On interruption,
 * the tracker reports which outputs survive and where a resume would start.
 * It never fabricates: a stage recorded but not committed is NOT preserved.
 */
export function createSafariCheckpointTracker({ runId, logger = null } = {}) {
	const checkpoints = [];
	const log = (event, fields) => {
		try { logger?.event?.(event, 'completed', fields); } catch { /* never blocks */ }
	};

	/**
	 * Record a completed stage checkpoint.
	 * @param {object} stage { id, label, committedAt?: string|null, outputs?: object }
	 *        committedAt null → the stage ran but its store commit FAILED or
	 *        was never attempted — outputs are NOT preserved (honest).
	 */
	function record(stage) {
		const entry = {
			stageId: stage?.id ?? 'unknown-stage',
			label: stage?.label ?? stage?.id ?? 'unknown',
			completedAt: new Date().toISOString(),
			committed: Boolean(stage?.committedAt),
			preserved: Boolean(stage?.committedAt),
			outputs: stage?.outputs ?? null,
		};
		checkpoints.push(entry);
		log('checkpoint.recorded', { runId, stageId: entry.stageId, committed: entry.committed });
		return entry;
	}

	/** Honest resume assessment for an interrupted run. */
	function resumePlan({ interruption } = {}) {
		const preserved = checkpoints.filter(c => c.preserved);
		const lastCommitted = preserved.length > 0 ? preserved[preserved.length - 1] : null;
		return {
			runId,
			interrupted: true,
			interruption: interruption ?? { reason: 'unknown interruption' },
			preservedStages: preserved.map(c => ({ stageId: c.stageId, outputs: c.outputs })),
			lostStages: checkpoints.filter(c => !c.preserved).map(c => c.stageId),
			resumableFrom: lastCommitted ? lastCommitted.stageId : null,
			hint: lastCommitted
				? `Resume after stage "${lastCommitted.stageId}" — its outputs were committed and survive; uncommitted stage outputs are lost and must re-run.`
				: 'No stage output was committed before the interruption — a resume must start from the beginning; nothing is preserved.',
		};
	}

	/**
	 * Mark every recorded checkpoint as committed/preserved — called by the
	 * run service AFTER its store commit lands, so completed-stage outputs
	 * become durable in the tracker's eyes. (The store commit is the moment
	 * the outputs become durable; the tracker's view updates to match.)
	 */
	function markAllCommitted() {
		for (const entry of checkpoints) {
			entry.preserved = true;
			entry.committed = true;
		}
	}

	return {
		record,
		resumePlan,
		list: () => checkpoints.map(c => ({ ...c })),
		stats: () => ({ total: checkpoints.length, committed: checkpoints.filter(c => c.committed).length }),
		markAllCommitted,
	};
}

// ---------------------------------------------------------------------------
// Cleanup verifier
// ---------------------------------------------------------------------------

/** In-page residue probe (trusted, read-only): reports injected globals. */
const CLEANUP_PROBE_SCRIPT = trustedScript(`(() => {
	const globals = ['__qaseMutRec', '__qaseNetMon', '__qaseInteractionErrors', '__qaseMutationObservers', '__qaseFrameContextId'];
	const found = {};
	for (const name of globals) {
		if (Object.prototype.hasOwnProperty.call(window, name)) found[name] = true;
	}
	const observers = (window.__qaseMutRec && typeof window.__qaseMutRec.count === 'function') ? window.__qaseMutRec.count() : null;
	return { ok: true, residue: { injectedGlobals: found, activeObservers: observers } };
})()`);

/**
 * Verify cleanup across the run lifecycle. Honest by construction:
 *  - in-page residue is only observable with a live facade; without one the
 *    verdict is 'unknown', never 'clean'.
 *  - backend resources (sessions, timers) are checked via the injected
 *    sessionManager/healthMonitor surfaces.
 */
export function createSafariRunCleanupVerifier({ sessionManager = null, healthMonitor = null, logger = null, probeTimeoutMs = 2000 } = {}) {
	// A stuck WebDriver must not prevent the finally block from quitting it.
	async function readResidue(facade) {
		let timer;
		try {
			return await Promise.race([
				facade.evaluate(CLEANUP_PROBE_SCRIPT),
				new Promise((_, reject) => {
					timer = setTimeout(() => reject(new Error('cleanup probe timed out')), probeTimeoutMs);
				}),
			]);
		} finally {
			clearTimeout(timer);
		}
	}
	const log = (event, status, fields) => {
		try { logger?.event?.(event, status, fields); } catch { /* never blocks */ }
	};

/**
 * @param {object} context
 *   facade — live pageFacade or null (in-page check skipped → unknown)
 *   sessionId — the run's session id (backend check)
 *   cause — 'success' | 'failure' | 'timeout' | 'cancel' | 'disconnect'
 *
 * Design note (#24101 round 3): the in-page residue probe must run on a
 * LIVE page — a facade whose driver has already quit will throw and the
 * in-page half degrades to unknown. Callers that need the full picture
 * should probe in-page residue BEFORE driver quit (pre-teardown) and pass
 * the resulting report here, or call this verifier pre-teardown with the
 * live facade and re-check the backend half separately after teardown.
 */
async function verify({ facade = null, sessionId = null, cause = 'success', inPageReport = null } = {}) {
		const report = {
			cause,
			checkedAt: new Date().toISOString(),
			inPage: { status: 'unknown', residue: null, note: 'no live facade available — in-page residue is not observable, never assumed clean' },
			backend: { status: 'unknown', sessionsSwept: null, liveSessions: null, healthTimerActive: null },
			verdict: 'unknown',
		};

		// In-page residue: only observable with a live facade. A caller that
		// probed PRE-teardown (driver still live) can pass that result in
		// inPageReport instead — see the design note above.
		if (inPageReport && inPageReport.status) {
			report.inPage = inPageReport;
		} else if (facade && typeof facade.evaluate === 'function') {
			try {
				const raw = await readResidue(facade);
				const value = raw?.ok === true && raw?.value ? raw.value : (raw?.ok === true ? raw : null);
				const residue = value?.residue ?? null;
				if (residue) {
					const hasResidue = Object.keys(residue.injectedGlobals ?? {}).length > 0 || (residue.activeObservers ?? 0) > 0;
					report.inPage = {
						status: hasResidue ? 'residue-found' : 'clean',
						residue,
						note: hasResidue
							? 'Injected globals/observers remain in the page — cleanup did not complete for this lifecycle.'
							: 'No known injected globals or active observers remain.',
					};
				}
			} catch (error) {
				report.inPage = { status: 'unknown', residue: null, note: `residue probe failed (${String(error?.message ?? error).slice(0, 160)}) — unknown, never assumed clean` };
			}
		}

		// Backend: sessions and timers via the injected surfaces.
		if (sessionManager && typeof sessionManager.sweepOrphaned === 'function') {
			try {
				const swept = await sessionManager.sweepOrphaned();
				report.backend.sessionsSwept = swept?.swept ?? swept ?? null;
			} catch (error) {
				report.backend.sessionsSwept = `sweep failed: ${String(error?.message ?? error).slice(0, 160)}`;
			}
		}
		if (sessionManager && typeof sessionManager.getSession === 'function') {
			try {
				const session = sessionId ? sessionManager.getSession(sessionId) : null;
				report.backend.liveSessions = session ? 'session-still-live' : 'session-gone';
			} catch { report.backend.liveSessions = 'unknown'; }
		}
		if (healthMonitor && typeof healthMonitor.isActive === 'function') {
			try { report.backend.healthTimerActive = Boolean(healthMonitor.isActive()); } catch { report.backend.healthTimerActive = null; }
		}

		// Verdict: clean only when BOTH halves were observed clean.
		const inPageClean = report.inPage.status === 'clean';
		const backendClean = report.backend.liveSessions === 'session-gone' || (report.backend.liveSessions === null && report.backend.sessionsSwept !== null);
		if (inPageClean && backendClean) report.verdict = 'clean';
		else if (report.inPage.status === 'residue-found') report.verdict = 'residue-found';
		else if (report.backend.liveSessions === 'session-still-live') report.verdict = 'session-leaked';
		// Everything else stays 'unknown' — honesty over optimism.

		log('cleanup.verified', report.verdict === 'clean' ? 'completed' : 'failed', { sessionId, cause, verdict: report.verdict });
		return report;
	}

	return { verify, probeInPageResidue: async (facade) => {
		if (!facade || typeof facade.evaluate !== 'function') {
			return { status: 'unknown', residue: null, note: 'no live facade available — in-page residue is not observable, never assumed clean' };
		}
		try {
			const raw = await readResidue(facade);
			const value = raw?.ok === true && raw?.value ? raw.value : (raw?.ok === true ? raw : null);
			const residue = value?.residue ?? null;
			if (!residue) {
				return { status: 'unknown', residue: null, note: 'probe returned no residue object — unknown, never assumed clean' };
			}
			const hasResidue = Object.keys(residue.injectedGlobals ?? {}).length > 0 || (residue.activeObservers ?? 0) > 0;
			return {
				status: hasResidue ? 'residue-found' : 'clean',
				residue,
				note: hasResidue
					? 'Injected globals/observers remain in the page — cleanup did not complete for this lifecycle.'
					: 'No known injected globals or active observers remain.',
			};
		} catch (error) {
			return { status: 'unknown', residue: null, note: `residue probe failed (${String(error?.message ?? error).slice(0, 160)}) — unknown, never assumed clean` };
		}
	} };
}
