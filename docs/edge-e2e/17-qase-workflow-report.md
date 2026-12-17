# Deliverable 17 — QASE workflow integration E2E

> Generated from the real full-suite execution `docs/edge-e2e/data/run-2026-12-17T02-11-00.json`
> (started 2026-12-17T02:07:43.856Z, finished 2026-12-17T02:11:00.130Z, 196s, 85 scenario rows).
> Browser: real Microsoft Edge (/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge), Edg/142.0.0.0, X11; Linux x86_64.
> Every status below is read from the run — nothing is hand-entered.

- **E2E-WFL-001** Orchestration REST surface mounted and authorized — **Passed** (phase edge-dom-13, workflow, 0ms).
- **E2E-WFL-002** Module registry endpoint serves the 11-module surface — **Passed** (phase edge-dom-13, workflow, 0ms).
- **E2E-WFL-003** Durable orchestration history persisted (migration 084) — **Passed** (phase edge-dom-13, workflow, 0ms).
- **E2E-WFL-004** Orchestration UI view present in the application shell — **Passed** (phase edge-dom-13, workflow, 0ms).
- **E2E-WFL-005** Bug detection routes findings to review (no auto bugs) — **Passed** (phase edge-dom-13, workflow, 0ms).

- WFL-001 executed the full in-app journey on a real application instance: health → orchestrator wired → run created with engine 'edge' → orchestration started (module selection EDGE-01..10, gate state recorded) → terminal state → run history + activity evidence (12 of 12 steps ok).
- The bug-detection gate state this run: disabled (QASE_BUG_DETECTION not "true") — EDGE-11 excluded from this journey; validated by E2E-P12-001/002 and E2E-WFL-005.