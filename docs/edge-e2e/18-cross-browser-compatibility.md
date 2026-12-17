# Deliverable 18 — Chrome/Edge/Safari coexistence

> Generated from the real full-suite execution `docs/edge-e2e/data/run-2026-12-17T02-11-00.json`
> (started 2026-12-17T02:07:43.856Z, finished 2026-12-17T02:11:00.130Z, 196s, 85 scenario rows).
> Browser: real Microsoft Edge (/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge), Edg/142.0.0.0, X11; Linux x86_64.
> Every status below is read from the run — nothing is hand-entered.

- **E2E-CXE-001** Chrome engines unaffected (unit-level regression) — **Passed** (phase edge-dom-14, coexistence, 0ms).
- **E2E-CXE-002** Safari engine architecture untouched (unit-level) — **Not Supported** — webdriver_not_available: no remote WebDriver endpoint configured on this host; Safari cannot be validated here (phase edge-dom-14, coexistence, 0ms).
- **E2E-CXE-003** Edge engine resolves branded-Edge only — **Passed** (phase edge-dom-14, coexistence, 0ms).

- Safari is an honest Not Supported on this host: its WebDriver architecture is separate and no remote endpoint is configured (E2E-CXE-002 reason recorded verbatim above). This is a documented limitation, never reported as validated.