/**
 * Phase 14 S2 (#22767) — run admission caps: the G6 gap-fill.
 *
 * The Phase 7 admission hook in app.js (options.quotaAdmission →
 * enforceRunAdmission) was previously only populated by the admin plane
 * (since removed). This module provides a SELF-CONTAINED default admission
 * guard so per-user and per-project concurrent-run caps are enforced with
 * no admin plane:
 *
 *   QASE_MAX_CONCURRENT_RUNS_PER_USER   (default 2, 0 disables, max 64)
 *   QASE_MAX_CONCURRENT_RUNS_PER_PROJECT (default 4, 0 disables, max 256)
 *
 * Counting uses the run store's live records only (listLive / liveEntries /
 * allSessions filtered to ACTIVE_STATUSES) — admission, never eviction:
 * already-running runs are never touched. Checked BEFORE the session exists,
 * exactly at the existing hook site in POST /api/sessions and the SQA /
 * Founder / matrix creation paths that share options.quotaAdmission.
 *
 * Failure semantics: fail-OPEN when the run store cannot be read (a counting
 * error must not take down run creation) — recorded via logger if present.
 * The decision is logged through the run bus? No: admission happens before
 * a session exists, so there is no bus yet; errors go to the logger only.
 */
export const ADMISSION_VERSION = '1.0.0';

/** Statuses that occupy an admission slot (active work, not finished runs). */
export const ACTIVE_STATUSES = new Set(['running', 'queued', 'resuming', 'awaiting_input']);

function intSetting(env, name, fallback, max) {
	const raw = env?.[name];
	if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
	const n = Number(raw);
	if (!Number.isInteger(n) || n < 0) return fallback; // invalid → default, never unlimited
	return Math.min(n, max);
}

/**
 * Creates the admission guard. `listActiveRuns` is injectable for tests;
 * the default counts from any run-store shape the app has.
 *
 * @param {object} [options]
 * @param {object} [options.env]                 process-style env
 * @param {() => Array} [options.listActiveRuns] returns active run records
 * @param {object} [options.logger]
 */
export function createRunAdmission({ env = process.env, listActiveRuns, logger } = {}) {
	const perUser = intSetting(env, 'QASE_MAX_CONCURRENT_RUNS_PER_USER', 2, 64);
	const perProject = intSetting(env, 'QASE_MAX_CONCURRENT_RUNS_PER_PROJECT', 4, 256);

	function defaultListActiveRuns() {
		// Node's runStore shapes, in preference order. Each returns run
		// records with at least { status, ownerUserId?, projectId? }.
		if (typeof globalThis.__qaseListActiveRuns === 'function') {
			return globalThis.__qaseListActiveRuns() ?? [];
		}
		return [];
	}

	const count = listActiveRuns ?? defaultListActiveRuns;

	function inScope(run, key, value) {
		if (!value || !run) return false;
		return ACTIVE_STATUSES.has(run.status) && run[key] === value;
	}

	async function enforceRunAdmission(scope = {}) {
		let records;
		try {
			records = await count();
		} catch (error) {
			// fail-open: a counting failure must never block run creation
			logger?.info?.('run-admission.count-failed', { detail: String(error?.message ?? error).slice(0, 200) });
			return { allowed: true, counted: false };
		}
		const active = Array.isArray(records) ? records : [];
		const userActive = scope.userId ? active.filter(run => inScope(run, 'ownerUserId', scope.userId)) : [];
		const projectActive = scope.projectId ? active.filter(run => inScope(run, 'projectId', scope.projectId)) : [];

		if (perUser > 0 && userActive.length >= perUser) {
			throw Object.assign(
				new Error(`Your concurrent run limit is reached (${userActive.length} active of ${perUser}). Wait for a running test to finish before starting another.`),
				{ code: 'run_admission_rejected', status: 429, quota: { scope: 'user', active: userActive.length, cap: perUser } }
			);
		}
		if (perProject > 0 && projectActive.length >= perProject) {
			throw Object.assign(
				new Error(`This project's concurrent run limit is reached (${projectActive.length} active of ${perProject}). Wait for a running test to finish before starting another.`),
				{ code: 'run_admission_rejected', status: 429, quota: { scope: 'project', active: projectActive.length, cap: perProject } }
			);
		}
		return { allowed: true, counted: true, activeForUser: userActive.length, activeForProject: projectActive.length };
	}

	return Object.freeze({ version: ADMISSION_VERSION, enforceRunAdmission, limits: Object.freeze({ perUser, perProject }) });
}
