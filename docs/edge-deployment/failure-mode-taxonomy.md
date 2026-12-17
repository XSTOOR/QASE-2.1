# Edge Reliability — 25 Failure-Mode Taxonomy (Phase 14 P14-5, #25132)

Every failure mode below maps to EXISTING honest-status machinery in the codebase — no invented codes, no silent swallows, no non-idempotent auto-retries. Each row is pinned by unit test (`server/edge/reliabilityTaxonomy.test.js`) and, where a browser is required, by the gated chaos suite (`server/edge/chaosRecovery.edge.browser.test.js`).

| # | Failure mode | Error code (existing) | Owning module | Surfaced status | Retry policy | Preserved results |
| --- | --- | --- | --- | --- | --- | --- |
| FM-01 | Edge binary not installed | `edge_not_available` | `edge/launchResolver.js` | edge_not_available | idempotent-relaunch | no results yet — nothing to preserve |
| FM-02 | Edge channel resolution failure | `edge_not_available` | `edge/launchResolver.js` | edge_not_available | idempotent-relaunch | no results yet |
| FM-03 | Edge launch process crash (spawn failure) | `launch_failed` | `edge/launchResolver.js` | launch_failed | idempotent-relaunch (bounded by QASE_EDGE_RETRY_MAX) | no results yet |
| FM-04 | Edge layer disabled by configuration | `environment_not_available` | `edge/layer.js` | environment_not_available | none — configuration, not transient | prior run results untouched |
| FM-05 | Concurrent-session limit reached | `session_limit_reached` | `edge/sessionManager (via layer.js)` | session_limit_reached | idempotent — re-attempt after an active session closes | prior results untouched |
| FM-06 | CDP session establishment failure | `connection_failed` | `qa/cdp/connectionManager.js` | connection_failed | idempotent — new CDP session on the live browser | completed module results kept |
| FM-07 | CDP domain command rejected (unsupported capability) | `cdp_domain_unsupported` | `edge/cdpCapabilities.js` | Failed with honest reason (never silently skipped) | none — capability is a fact, retrying cannot create it | other domains' results kept |
| FM-08 | Browser disconnect mid-run (connection lost) | `connection_failed` | `qa/browserHealth.js (shared monitor)` | connection_failed | idempotent — health monitor reconnect window, then honest failure | completed results preserved (append-only run state) |
| FM-09 | Browser process killed mid-run (chaos/OOM) | `connection_failed` | `qa/browserHealth.js + edge sessionHealth` | connection_failed (DISCONNECTED verdict) | idempotent relaunch on rerun — never automatic mid-run | valid completed results preserved by the run store |
| FM-10 | Navigation timeout to target | `connection_failed (navigation timeout)` | `qa/browser.js goto + policy gate` | connection_failed | idempotent re-navigation | module results before navigation kept |
| FM-11 | Module execution throws (unhandled adapter error) | `initialization_failed (edgeErrorToResult default)` | `edge/errors.js` | initialization_failed | idempotent module re-run via rerun; dependents Blocked | sibling modules' completed results kept |
| FM-12 | Dependency module failed — dependents blocked | `dependency_blocked (state store)` | `edgeOrchestration/edgeExecutionState.js` | Blocked (module state) | idempotent — rerun the failed dependency first | independent modules' results kept |
| FM-13 | Execution state store persistence failure (DB unreachable) | `edge-state-persist-event-failed (logged, swallowed only for the event row)` | `edgeOrchestration/edgeExecutionState.js` | run continues; event row lost, log records the loss | idempotent event append on next transition | in-memory state authoritative until recoverable |
| FM-14 | Run admission rejection (concurrency quota) | `run_admission_rejected (HTTP 429)` | `runAdmission.js` | Failed with 429 — honest rejection, never queued silently | idempotent — caller re-submits | prior runs untouched |
| FM-15 | Execution cancelled by user mid-run | `cancel_requested → cancelled (execution jobs)` | `execution queue + run state` | cancelled | idempotent — rerun starts fresh | completed module results kept, partial run honest |
| FM-16 | Screenshot capture failure | `screenshot_failed (honest null evidence)` | `evidence.js (fail-closed) + artifactStore` | evidence missing with reason — never a placeholder | idempotent capture retry (bounded) | text evidence and results kept |
| FM-17 | Artifact write failure (disk full / IO error) | `QASE_ARTIFACT_STORE failure (fail-closed)` | `artifactStore.js` | Failed — evidence never silently dropped | idempotent save | prior artifacts untouched (atomic sidecars) |
| FM-18 | Artifact integrity failure (checksum mismatch) | `QASE_ARTIFACT_INTEGRITY` | `artifactStore.get() + app route (#25129)` | 404 with security-event audit record | none — tampering is a fact to surface, not retry | other artifacts untouched |
| FM-19 | Evidence storage not writable at startup | `readiness check failure (degraded, not unhealthy)` | `services.readiness (P14-6 extends)` | degraded readiness — surfaces honestly | idempotent probe | in-memory results until storage recovers |
| FM-20 | Bug-report creation failure (dual-store local + PG) | `QASE_BUG store failure (fail-closed, honest error)` | `qa/bugDetection/bugService.js` | mutation rejected with honest error, audit trail kept | idempotent create with stable client id | existing bugs untouched |
| FM-21 | Network-runtime run engine unavailable | `engine-unavailable (failureKind)` | `networkRuntime (Edge cycle #24926)` | honest failed report (failureKind engine-unavailable) | idempotent rerun (rerun hook) | prior runs' reports kept |
| FM-22 | E2E validation scenario blocked (browser-gated, no Edge) | `edge_not_available / browserless-prerequisite reasons (runner.js)` | `edgeE2eValidation/runner.js` | Blocked with the CORRECT reason — gate-aware (#25132 fix) | idempotent suite rerun once Edge exists | browserless scenario results kept |
| FM-23 | E2E validation deferred check (teardown-dependent) | `deferred-to-teardown reason` | `edgeE2eValidation/runner.js (E2E-SEC-004 pattern)` | Blocked until teardown completes the check | none — sequencing fact, not a failure | all prior scenario results kept |
| FM-24 | Reverification launch failure (finding re-check) | `reverify honest failure (MAX_ATTEMPTS bounded)` | `qa/bugDetection/reverify.js` | REVERIFICATION_STATUSES failure value | idempotent — bounded attempts (≤3), never auto-retry of destructive actions | original finding + evidence immutable |
| FM-25 | Cleanup failure (browser shutdown error) | `cleanup_failed` | `edge/statuses.js + closeBounded (#22409)` | cleanup_failed | idempotent close attempt (bounded) | all run results kept |

**Execution-id stamping:** every mode is attributed to its executionId by the owning store (edgeExecutionState store, run store, or reverify record) — verified by the taxonomy contract test.

**Completed-results preservation:** all owning surfaces are append-only with respect to completed module results; a failure never rewrites or drops prior results (run store + investigation store immutability).

**Non-idempotent actions are never auto-retried:** destructive interaction actions carry no retry budget (edge/interactionConfig.js); rerun flows are operator-triggered, not automatic mid-run.
