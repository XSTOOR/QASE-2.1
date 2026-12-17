# DOM Phase Execution Controller — Developer Guide

The centralized Safari DOM Phase Execution Controller lets developers independently
execute, validate, monitor, resume and maintain all 14 Safari DOM implementation
phases. It never runs more than the one phase you explicitly request, never
auto-implements dependencies, and records every outcome honestly.

## Where things live

| Concern | Location |
|---|---|
| Phase catalog (14 phases, dependencies, module maps) | `server/domPhaseExecution/phaseCatalog.js` |
| Phase state model (statuses, history) | `server/domPhaseExecution/phaseState.js` |
| Dependency validation | `server/domPhaseExecution/dependencyValidator.js` |
| 12-step execution controller | `server/domPhaseExecution/executionController.js` |
| Execution log (append-only) | `server/domPhaseExecution/executionLog.js` (local) / `server/postgres/phaseExecutionRepository.js` (postgres) |
| §13 final report | `server/domPhaseExecution/finalReport.js` |
| REST API | `server/domPhaseExecution/api.js`, mounted in `server/app.js` |
| Admin UI | `public/domPhasesView.js` (`#/dom-phases`) |
| PEC-001…016 validation suite | `server/domPhaseExecution/pecSuite.mjs` |
| Database migration | `server/postgres/migrations/059_dom_phase_execution.sql` |

## API surface (all under `/api`, session-authenticated)

- `GET /api/dom-phases` — the registry: all 14 phases with the three sub-statuses,
  the live-computed dependency status, and last-execution pointers.
- `GET /api/dom-phases/report` — the §13 controller-wide final report.
- `GET /api/dom-phases/:number` — one phase's full state row.
- `POST /api/dom-phases/:number/validate` — dependency validation only (no execution).
- `POST /api/dom-phases/:number/execute` — the 12-step controlled workflow, one phase only.
- `POST /api/dom-phases/:number/resume` — resume an interrupted execution (completed steps reused, not repeated).
- `POST /api/dom-phases/:number/retry` — a NEW record referencing the failed one; retryCount increments; history preserved.
- `POST /api/dom-phases/:number/cancel` — cancel an in-progress execution.
- `GET /api/dom-phases/:number/executions` — append-only execution history.
- `GET /api/dom-phases/executions/:executionId` — one execution record.
- `GET /api/dom-phases/executions/:executionId/report` — the per-execution report (409 while not final).

Mutations require the **owner / admin / developer** roles; **viewer** is read-only
(403, audited — PEC-016). All POSTs require the standard CSRF token.

## Status vocabularies

- Primary: Not Started · In Progress · Completed · Failed · Blocked · Requires Revalidation
- Sub-statuses (implementation / integration / testing): the primary set + Verified · N/A
- Dependencies: Satisfied · Incomplete · Failed · Missing · Requires Revalidation · Environment Unavailable

## The 12-step controlled workflow

1. Identify requested phase (invalid number → 400 `DOM_PHASE_INVALID_NUMBER`)
2. Verify the phase exists in the catalog (404 `DOM_PHASE_NOT_FOUND`)
3. Inspect existing implementation (module map audited against the filesystem — never rebuilt)
4. Validate dependencies and the Safari environment. A missing prerequisite
   → phase Blocked (409 `DOM_PHASE_BLOCKED` naming the exact prerequisite).
   Dependencies are NEVER auto-implemented.
5. Acquire the execution lock (duplicates → 409)
6. Execute the phase's real test suites (`node --test` on the catalog suites; resumes may reuse completed results)
7. Integration validation (module map presence)
8. Regression guard (executions write no application source)
9. Evidence collection (artifact store seam; absence is recorded with a reason, never swallowed)
10. Honest three-track status update
11. Append the execution record and generate the report
12. STOP — the next phase is only ever *recommended*, never auto-executed

## Environment

Phases 02+ need a real macOS Safari WebDriver endpoint:

- `QASE_SAFARI_ENABLED` — enable the Safari adapter (default off)
- `QASE_SAFARI_WEBDRIVER_URL` — the remote macOS endpoint

Until that endpoint exists, the controller honestly reports
`Dependency Environment Unavailable` for the browser-connection phases —
never a fabricated pass.

## Running the validation suite

```bash
node server/domPhaseExecution/pecSuite.mjs   # against localhost:5174 (default)
```

Writes `.drytis/reports/pec-validation-report.{json,md}`. Unexecuted scenarios
are reported as **Not executed — never Passed**. PEC-015 (the full Chrome
regression sweep) is executed in the Phase G ticket, not in this suite.

## Guards

- The controller is inert for existing QA/SQA/Founder runs — no orchestrator, bridge, or Chrome code was modified.
- Execution logs are append-only; terminal records are immutable.
- State is never fabricated: `Not Started` stays `Not Started` until a real execution says otherwise.
- No production deployment happens without explicit authorization.
