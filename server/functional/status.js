/**
 * Functional-interaction statuses (Phase 7).
 *
 * Frozen vocabularies shared by every Phase 7 layer so records stay honest:
 * a step is never "passed" unless its expected behavior was verified, and
 * skipped/blocked/inconclusive are never folded into passed counts.
 */
export const FUNCTIONAL_VERSION = '1.0.0';

/** Per-test-step statuses (the request's Requirement 9 taxonomy). */
export const STEP_STATUS = Object.freeze({
	PASSED: 'passed',
	FAILED: 'failed',
	BLOCKED: 'blocked',
	SKIPPED: 'skipped',
	INCONCLUSIVE: 'inconclusive',
});

/** Per-scenario / per-run aggregation statuses (repo convention: space, not dash). */
export const SCENARIO_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	BLOCKED: 'blocked',
});

/** Finding classification taxonomy (the request's "Finding classification"). */
export const FINDING_CLASS = Object.freeze({
	VERIFIED_DEFECT: 'Verified Functional Defect',
	POTENTIAL_DEFECT: 'Potential Functional Defect',
	ENVIRONMENT_ISSUE: 'Environment Issue',
	EXPECTED_BEHAVIOR: 'Expected Behavior',
	INFORMATIONAL: 'Informational',
	INCONCLUSIVE: 'Inconclusive',
});

/** Severity ladder (defect records always carry severity AND priority). */
export const SEVERITY = Object.freeze(['Critical', 'High', 'Medium', 'Low']);

export const PRIORITY = Object.freeze(['urgent', 'high', 'normal', 'low']);

const STEP_STATUSES = new Set(Object.values(STEP_STATUS));
const SCENARIO_STATUSES = new Set(Object.values(SCENARIO_STATUS));

/** Aggregates step statuses into a scenario status, honestly:
 *  any failed → failed; any blocked-only → blocked; any skipped/inconclusive
 *  mixed with passes → partially completed; all passed → completed. */
export function aggregateScenarioStatus(stepStatuses = []) {
	const counts = { passed: 0, failed: 0, blocked: 0, skipped: 0, inconclusive: 0 };
	for (const status of stepStatuses) {
		if (!STEP_STATUSES.has(status)) throw Object.assign(new Error(`Unknown step status "${status}".`), { code: 'FUNCTIONAL_INVALID_STATUS' });
		counts[status]++;
	}
	const total = stepStatuses.length;
	if (total === 0) return { scenarioStatus: SCENARIO_STATUS.BLOCKED, counts };
	if (counts.failed > 0) return { scenarioStatus: SCENARIO_STATUS.FAILED, counts };
	if (counts.passed === total) return { scenarioStatus: SCENARIO_STATUS.COMPLETED, counts };
	if (counts.blocked > 0 && counts.passed + counts.blocked === total) return { scenarioStatus: SCENARIO_STATUS.BLOCKED, counts };
	return { scenarioStatus: SCENARIO_STATUS.PARTIAL, counts };
}

export function isStepStatus(value) { return STEP_STATUSES.has(value); }
export function isScenarioStatus(value) { return SCENARIO_STATUSES.has(value); }
