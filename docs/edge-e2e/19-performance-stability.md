# Deliverable 19 — Performance / stability / resource baselines

> Generated from the real full-suite execution `docs/edge-e2e/data/run-2026-12-17T02-11-00.json`
> (started 2026-12-17T02:07:43.856Z, finished 2026-12-17T02:11:00.130Z, 196s, 85 scenario rows).
> Browser: real Microsoft Edge (/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge), Edg/142.0.0.0, X11; Linux x86_64.
> Every status below is read from the run — nothing is hand-entered.

- **E2E-PRF-001** Browser launch + connection duration — **Passed** (phase edge-dom-02, performance, 0ms).
- **E2E-PRF-002** DOM inspection duration (normal vs large DOM) — **Passed** (phase edge-dom-03, performance, 0ms).
- **E2E-PRF-003** Snapshot creation + comparison duration — **Passed** (phase edge-dom-05, performance, 0ms).
- **E2E-PRF-004** Accessibility scan duration — **Passed** (phase edge-dom-07, performance, 0ms).
- **E2E-PRF-005** Session teardown completeness (no leaked pages/contexts) — **Passed** (phase edge-dom-14, performance, 0ms).
- **E2E-PRF-006** Repeated-run resource stability (3 session cycles) — **Passed** (phase edge-dom-14, performance, 0ms).

- Launch duration: 1338ms. Full suite wall time: 196s for 85 rows.
- PRF-006 repeated-run stability evidence: -430080 RSS growth across 3 full Edge session cycles.