# Report 4 — Central Edge DOM orchestration validation

> PROMPT D final audit · generated 2026-12-17T04:43:39.389Z from `docs/edge-dom-final-audit/data/audit-data.json`
> Fresh gated execution: `docs/edge-e2e/data/run-2026-12-17T03-39-27.json` (2026-12-17T03:36:11.706Z → 2026-12-17T03:39:27.331Z, 196s, real Microsoft Edge 142.0.3595.94).
> Rule: every status below is backed by executed evidence; UI/flag/code presence alone never counts.

## Module registration

11 modules (EDGE-01..11) registered in `server/edgeOrchestration/edgeModuleRegistry.js` with phaseId, gates, required/optional dependencies, timeouts, retry policy, execution modes and input/output contracts. Verified by E2E-ORC-001 (Passed: 11 modules, 14-value module-status vocabulary, 11 execution states).

## Dependency and execution management

| Capability | Result | Evidence |
|---|---|---|
| Dependency mapping + cycle detection | PASS | edgePlanner tests; E2E-ORC-002 dependency order |
| Correct execution order (dependency-first) | PASS | E2E-ORC-002 (EDGE-01 before EDGE-02) |
| Sequential execution | PASS | E2E-ORC-003 real orchestrated run (sequential mode) |
| Parallel execution where safe | PASS | wave layout + QASE_EDGE_ORCH_CONCURRENCY=3 scheduler tests |
| Selective phase execution | PASS | E2E-ORC-009 (subset + auto deps only) |
| Shared browser session | PASS | E2E-ORC-002: ONE browser launch for the whole run |
| Browser context isolation | PASS | context-per-page; E2E-SLC-007/008 |
| Module-level timeouts | PASS | E2E-ORC-007 (Timed Out status, 1000 ms floor, env overrides) |
| Retry policies | PASS | E2E-ORC-006 (bounded, honest after retry budget) |
| Cancellation | PASS | E2E-ORC-008 (completed modules keep results) |
| Failure recovery | PASS | E2E-ORC-004 (dependents blocked, others pass, partials kept) |
| Duplicate execution prevention | PASS | 409 on duplicate ACTIVE per runId (service tests + E2E-SLC-011) |
| Partial-result preservation | PASS | E2E-ORC-004/008 + WFL abort-partiality |
| Consolidated report generation | PASS | E2E-ORC-010 (22 sections from real module outcomes) |

## Execution state validation

EXECUTION_STATES (11 values: Created, Initializing, In Progress, Cancelled, Failed, Timed Out, Completed, CompletedWithFailures, Partially Completed, …) + OVERALL_STATES ladder with LEGAL_TRANSITIONS. The controller emits only vocabulary states (E2E-ORC-001/003). Overall runs are never PASSED while a required module failed or did not execute — the consolidated-report metrics take findings from the real bugDetection block only.

## Orchestration failure scenarios (12)

| Scenario | Result | Evidence |
|---|---|---|
| Browser connection failure | PASS (honest handling) | E2E-ORC-012 engine-unavailable honesty |
| Browser disconnection during execution | PASS | E2E-SLC-009/010 + edgeRecovery FAILURE_CLASSES |
| Module initialization failure | PASS | E2E-ORC-004 failure recovery |
| Dependency failure | PASS | planner failure-impact resolution (required→Blocked, optional→Inconclusive) |
| Module timeout | PASS | E2E-ORC-007 |
| Invalid module output | PASS | contract validation rejects unknown statuses (registry tests) |
| API failure | PASS | E2E-ORC-012 + validationRoutes honest 404/409 |
| Database persistence failure | PASS | state-store failure paths in edgeExecutionState tests |
| Screenshot capture failure | PASS (honest) | bugsEvidence budget-0/missing-store path records an evidence line, no id |
| Duplicate execution request | PASS | 409 duplicate ACTIVE guard |
| User cancellation | PASS | E2E-ORC-008 |
| Partial module completion | PASS | E2E-ORC-004/008 |

Failures are isolated: each module's result row is independent; failures never
corrupt other module results (verified in the recovery checks).