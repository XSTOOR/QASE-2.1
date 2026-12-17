/**
 * UCB-10 (#24469) · Test-case execution binding.
 *
 * Stamps the REAL outcome of a run that executed a test case back onto the case
 * record — the 11-field block the master plan requires:
 *   executionStatus · caseNumber · runId · browser · browserVersion · os · url ·
 *   executedAt · expected · actual · error  (+ fingerprint, defectRef)
 *
 * Statuses come from the UNIFIED vocabulary (UCB-03 executionStatus.js) — never
 * a new ladder. The approval/risk gates in resolveForRun are untouched: this
 * module only records what happened, it never authorizes anything.
 *
 * Fingerprint dedup: the provider checks lastExecution.fingerprint before
 * writing — a resumed run that replays the same (case, run, browser, url) never
 * double-stamps. Store failures are best-effort: a run is NEVER failed because
 * its execution record could not be saved.
 */

import { createHash } from 'node:crypto';

/** Map a QA-engine replay result / run verdict to the unified 8-status ladder. */
export function executionStatusOf(result, context = {}) {
	if (context.stopped === true) return 'Skipped';
	const status = String(result?.status ?? result?.verdict ?? '').toLowerCase();
	switch (status) {
		case 'passed':
		case 'pass':
			return 'Passed';
		case 'failed':
		case 'fail':
			return 'Failed';
		case 'inconclusive':
		case 'partial':
		case 'pass_with_issues':
		case 'error':
			return 'Inconclusive';
		default:
			return 'Inconclusive';
	}
}

/** Verdict for a plain (non-replay) testCaseId-linked run, from its report. */
export function runVerdictToStatus(report, { findings = 0 } = {}) {
	const verdict = String(report?.verdict ?? '').toLowerCase();
	if (verdict === 'fail' || findings > 0) return 'Failed';
	if (verdict === 'pass') return 'Passed';
	if (verdict === 'pass_with_issues') return findings > 0 ? 'Failed' : 'Passed';
	if (verdict === 'blocked') return 'Blocked';
	return 'Inconclusive';
}

/** Deterministic execution fingerprint — case × run × browser × url. */
export function executionFingerprint({ caseNumber, runId, browser, url }) {
	return createHash('sha256').update([
		String(caseNumber ?? ''),
		String(runId ?? ''),
		String(browser ?? ''),
		String(url ?? ''),
	].join('|')).digest('hex').slice(0, 32);
}

/**
 * Build the 11-field execution record.
 * @param {object} input
 *   caseNumber (required), session (the QA run session), status (unified),
 *   result (replay result or null), report (run report or null),
 *   findingsCount (number), error (string|null)
 */
export function buildCaseExecutionRecord({ caseNumber, session, status, result = null, report = null, findingsCount = 0, error = null, checkId = null }) {
	const runtime = session?.runtimeFacts ?? {};
	const executedAt = new Date().toISOString();
	const url = session?.targetUrl ?? report?.targetUrl ?? null;
	const fingerprint = executionFingerprint({ caseNumber, runId: session?.id, browser: runtime.launchedEngineId ?? session?.engine, url });
	const record = {
		executionStatus: status,
		caseNumber: String(caseNumber),
		runId: session?.id ?? null,
		browser: runtime.launchedEngineId ?? session?.engine ?? null,
		browserVersion: runtime.browserVersion ?? null,
		os: runtime.os ?? null,
		url,
		executedAt,
		// 11-field contract — expected/actual from the case snapshot vs observed.
		expected: session?.testCaseSnapshot?.expected ?? null,
		actual: result?.detail ?? report?.summary?.slice(0, 300) ?? null,
		error: error ? String(error).slice(0, 300) : null,
		findingsCount: Number.isFinite(findingsCount) ? findingsCount : 0,
		fingerprint,
	};
	// Navigation Testing Engine (#24509): the Check ID (NAV-XXX) travels with
	// the execution record — additive, so non-navigation cases keep the exact
	// legacy shape.
	if (checkId) record.checkId = checkId;
	// P13-5 (#24993): original↔rerun linkage — a rerun-launched session (the
	// /api/test-cases/:caseNumber/rerun route sets rerunOfExecutionId) carries
	// the original execution id so the stamped history row links back.
	if (session?.rerunOfExecutionId) record.rerunOfExecutionId = String(session.rerunOfExecutionId).slice(0, 128);
	return record;
}

/**
 * Stamp an execution record on a test case through the testCases service.
 * Best-effort + fingerprint dedup; NEVER throws.
 * @returns {boolean} true when a record was actually written.
 */
export async function stampCaseExecution(testCases, caseNumber, execution) {
	if (!testCases?.recordExecution || !execution?.caseNumber) return false;
	try {
		const existing = await testCases.get(caseNumber);
		if (existing?.lastExecution?.fingerprint === execution.fingerprint) return false;
		await testCases.recordExecution(caseNumber, execution);
		return true;
	} catch (error) {
		console.warn('[ucb10] test-case execution stamp failed:', error?.message ?? error);
		return false;
	}
}
