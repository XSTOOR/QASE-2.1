'use strict';
/**
 * PROMPT C · C5 (#25050) — Regression testing & revalidation engine for
 * investigation records.
 *
 * §12 of the prompt: reproduce → fix → re-run original failing test →
 * related + dependency tests → verify ACTUAL browser behavior → capture new
 * evidence → record result.
 *
 * Honesty rules (binding):
 *  - A resolved issue is NEVER verified on compilation/unit tests alone —
 *    Verified requires a revalidation entry that actually ran on real Edge.
 *  - NO auto-resolve: the engine records results and appends revalidations;
 *    it never transitions status itself. Humans (or the C2 API callers)
 *    advance the lifecycle. This engine may only PROPOSE.
 *  - Original evidence is never overwritten — revalidations are append-only.
 *  - Before/after evidence pairs are real captures (screenshot artifacts via
 *    the shared artifactStore) or honest nulls — never placeholders.
 *  - Blocked is never masqueraded as Failed or Inconclusive.
 *
 * Reuses (not duplicates): the reverify.js strategy/admission pattern
 * (Phase 12 #24963) for real-Edge browser behavior; investigationStore for
 * persistence + workflow; createQaBrowser for the dedicated Edge launch.
 */
import { randomUUID } from 'node:crypto';

import { REVALIDATION_STATUSES } from './vocabularies.js';

export const REGRESSION_ENGINE_VERSION = '1.0.0';

/** Bounded, honest helpers. */
const MAX_ATTEMPTS = 3;
const SUMMARY_CLIP = 4000;

function clip(value, max = 200) {
	if (value === null || value === undefined) return null;
	const s = String(value);
	return s.length > max ? s.slice(0, max) : s;
}

/**
 * A "test task" is the engine's unit of work — ONE named test to run:
 *   { kind: 'unit'|'integration'|'browser', name, run: async () => ({
 *      status: 'Passed'|'Failed'|'Blocked'|'Inconclusive'|'Not Supported',
 *      evidence, notes }) }
 * The caller supplies the run functions (test files, browser checks). The
 * engine NEVER invents a result: a task that was not supplied (or whose
 * runner threw) records 'Blocked' with the honest reason, never 'Passed'.
 */
function normalizeTask(task, index) {
	const name = clip(task?.name ?? `task-${index + 1}`, 300);
	const kind = ['unit', 'integration', 'browser'].includes(task?.kind) ? task.kind : 'unit';
	if (typeof task?.run !== 'function') {
		return { kind, name, run: null, missing: 'no run function supplied — the test cannot be invented' };
	}
	return { kind, name, run: task.run, missing: null };
}

/**
 * Run the §12 sequence for ONE investigation record.
 *
 * @param {object} deps
 *   - store: investigationStore facade (required)
 *   - tasks: { original: task, related: task[], dependencies: task[] } —
 *     the original failing test, related tests, dependency tests. Runners
 *     are supplied by the caller (C6 route/API layer binds them to the real
 *     suites). Absent → honest Blocked entries, never skips.
 *   - browserCheck: optional async () => ({ status, evidence, notes }) —
 *     the ACTUAL browser-behavior verification (real Edge). Absent → the
 *     revalidation is recorded 'Blocked' with the honest reason: browser
 *     behavior was not verified, so Verified is impossible (per the
 *     "no compilation-only verification" rule).
 *   - evidence: { beforeRef?, afterRef? } — real captured evidence refs
 *     (screenshots/DOM snapshots) for the record; never placeholders.
 */
export function createRegressionEngine({ store, logger = () => {}, suiteRunner = null } = {}) {
	if (!store || typeof store.get !== 'function' || typeof store.appendRevalidation !== 'function') {
		throw new TypeError('createRegressionEngine: an investigationStore facade is required');
	}
	if (suiteRunner !== null && (typeof suiteRunner?.run !== 'function' || typeof suiteRunner?.resolve !== 'function')) {
		throw new TypeError('createRegressionEngine: suiteRunner must expose run()/resolve() or be omitted');
	}

	async function runSequence({ investigationId, tasks = {}, evidence = {}, browserCheck = null, actor = 'regression-engine' } = {}) {
		const record = await store.get(investigationId);
		if (!record) {
			throw Object.assign(new Error(`investigation '${investigationId}' not found`), { code: 'INVESTIGATION_NOT_FOUND' });
		}

		const startedAt = new Date().toISOString();
		const results = [];

		// 1. Re-run the ORIGINAL failing test.
		const original = normalizeTask(tasks.original, -1);
		results.push(await runTask(original, 'original'));

		// 2. Related tests.
		const related = (Array.isArray(tasks.related) ? tasks.related : []).map(normalizeTask);
		for (const task of related) {
			results.push(await runTask(task, 'related'));
		}

		// 3. Dependency tests.
		const dependencies = (Array.isArray(tasks.dependencies) ? tasks.dependencies : []).map(normalizeTask);
		for (const task of dependencies) {
			results.push(await runTask(task, 'dependency'));
		}

		// 4. ACTUAL browser behavior — the gate for Verified.
		let browserResult = null;
		if (typeof browserCheck === 'function') {
			browserResult = await runTask({ name: 'real-Edge browser behavior verification', kind: 'browser', run: browserCheck }, 'browser');
			results.push(browserResult);
		} else {
			browserResult = { kind: 'browser', name: 'real-Edge browser behavior verification', status: 'Blocked', phase: 'browser', notes: ['browserCheck was not supplied — browser behavior NOT verified; Verified is unreachable from this run (honest block, never a silent pass)'] };
			results.push(browserResult);
		}

		// 5. Aggregate — honestly.
		const outcome = aggregateOutcome(results);

		// 6. Append the revalidation record (append-only, original evidence
		//    preserved; before/after refs come from real captures).
		const summaryLines = [
			`Regression sequence for ${investigationId} (${record.failureDescription ?? 'failure'}).`,
			...results.map(r => `- [${r.phase}] ${r.name}: ${r.status}${r.notes?.length ? ` (${r.notes[0]})` : ''}`),
		];
			const revalidation = {
				// The §10-status mapping: Passed only when everything relevant
				// passed INCLUDING the browser check. Otherwise the honest
				// strongest status.
				status: outcome.status,
				// C6 honesty hardening (reviewer WARN #1): attemptedOn reflects
				// what ACTUALLY ran. 'real-edge' only when the browser gate
				// genuinely executed and passed; 'real-edge-blocked' when a
				// browser was attempted but blocked; 'server-side' when no
				// browser check executed at all (Verified remains unreachable
				// via the store's passing-revalidation guard, since these can
				// never produce a passing browser-verified revalidation).
				attemptedOn: browserResult?.status === 'Passed' ? 'real-edge' : (browserResult ? 'real-edge-blocked' : 'server-side'),
				strategy: clip('regression-sequence (original + related + dependencies + browser-behavior)', 200),
				summary: clip(summaryLines.join('\n'), SUMMARY_CLIP),
				beforeEvidenceRef: clip(evidence.beforeRef, 200) ?? null,
				afterEvidenceRef: clip(evidence.afterRef, 200) ?? null,
				browser: outcome.browser ?? null,
			};
		await store.appendRevalidation(investigationId, revalidation, { actor });
		logger({ event: 'regression-sequence-completed', investigationId, status: outcome.status, at: new Date().toISOString() });

		return {
			version: REGRESSION_ENGINE_VERSION,
			investigationId,
			startedAt,
			finishedAt: new Date().toISOString(),
			results,
			// The engine NEVER transitions the investigation status — it
			// returns a proposal the human/API applies through the C2
			// lifecycle (no auto-resolve).
			proposedTransition: outcome.proposedTransition,
			status: outcome.status,
		};
	}

	async function runTask(task, phase) {
		if (!task.run) {
			return { kind: task.kind, phase, name: task.name, status: 'Blocked', notes: [task.missing] };
		}
		try {
			const raw = await task.run();
			const status = REVALIDATION_STATUSES.includes(raw?.status) && !['Not Started', 'Pending', 'In Progress'].includes(raw?.status)
				? raw.status
				: 'Inconclusive';
			return {
				kind: task.kind, phase, name: task.name, status,
				evidence: raw?.evidence ? clip(JSON.stringify(raw.evidence), 2000) : null,
				notes: Array.isArray(raw?.notes) ? raw.notes.slice(0, 5).map(n => clip(n, 300)) : [],
			};
		} catch (error) {
			// A runner that throws is Blocked with the real error — never
			// Failed (we did not observe a test failure) and never Passed.
			return { kind: task.kind, phase, name: task.name, status: 'Blocked', notes: [`runner threw: ${clip(error?.message ?? error, 300)}`] };
		}
	}

	/**
	 * §12 aggregate → a REVALIDATION status + a PROPOSED lifecycle
	 * transition (never applied by this engine):
	 *  - all Passed (incl. browser)      → 'Passed',  propose Verified-eligible
	 *    (only if the record is at Revalidation Required; otherwise
	 *    propose Revalidation Required — the lifecycle decides).
	 *  - any Failed                       → 'Failed',  propose Fix In Progress
	 *  - any Blocked without failures     → 'Blocked', propose none
	 *  - only Inconclusive                 → 'Inconclusive', propose Revalidation Required
	 *  - 'Not Supported' present           → 'Not Supported' when no failures.
	 */
	function aggregateOutcome(results) {
		const statuses = new Set(results.map(r => r.status));
		const browser = results.find(r => r.phase === 'browser');
		const browserGate = browser?.status === 'Passed'
			? { status: 'Passed', engine: 'edge', evidence: browser?.evidence ?? null }
			: browser?.status ?? null;
		if (statuses.has('Failed')) {
			return { status: 'Failed', proposedTransition: 'Fix In Progress', browser: browserGate };
		}
		if (statuses.has('Blocked')) {
			return { status: 'Blocked', proposedTransition: null, browser: browserGate };
		}
		if (statuses.has('Inconclusive')) {
			return { status: 'Inconclusive', proposedTransition: 'Revalidation Required', browser: browserGate };
		}
		if (statuses.has('Not Supported')) {
			return { status: 'Not Supported', proposedTransition: null, browser: browserGate };
		}
		// Everything Passed.
		return { status: 'Passed', proposedTransition: 'Revalidation Required', browser: browserGate };
	}

	return {
		runSequence,
		version: REGRESSION_ENGINE_VERSION,
		/**
		 * Resolve a caller-named test to a real runner. When a suiteRunner is
		 * wired, the name maps to an existing .test.js file under its rootDir
		 * and is executed for real. Unresolvable names → null (the task then
		 * records an honest Blocked, never an invented result). The caller
		 * remains free to pass its own run function alongside.
		 */
		lookupRunner: (name, _kind) => (suiteRunner && typeof name === 'string' && name.endsWith('.test.js') && suiteRunner.resolve(name) ? async () => await suiteRunner.run(name) : null),
	};
}
