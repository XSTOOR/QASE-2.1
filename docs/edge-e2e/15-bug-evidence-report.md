# Deliverable 15 — Bug detection + real evidence report

> Generated from the real full-suite execution `docs/edge-e2e/data/run-2026-12-17T02-11-00.json`
> (started 2026-12-17T02:07:43.856Z, finished 2026-12-17T02:11:00.130Z, 196s, 85 scenario rows).
> Browser: real Microsoft Edge (/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge), Edg/142.0.0.0, X11; Linux x86_64.
> Every status below is read from the run — nothing is hand-entered.

Bugs are never auto-created: findings are committed to the QA run store and bug *drafts* route to review (linkedRunId) — that behavior is itself validated (E2E-P12-002).

- **E2E-P12-001 — a11y inspection + real JPEG screenshots** (Passed) — findingCount 12, screenshot artifacts: 5. Real artifacts created this run:
  - `ART-B27E484A` — image/jpeg, 12647 bytes — Edge Phase 07 finding aria.hidden_on_interactive (high) — page state
  - `ART-876E4351` — image/jpeg, 12647 bytes — Edge Phase 07 finding contrast.text_insufficient (medium) — page state
  - `ART-81231211` — image/jpeg, 12647 bytes — Edge Phase 07 finding axe.aria-hidden-focus (high) — page state
  - `ART-17735CDD` — image/jpeg, 12647 bytes — Edge Phase 07 finding axe.color-contrast (high) — page state
  - `ART-8FEC520E` — image/jpeg, 12647 bytes — Edge Phase 07 finding axe.image-alt (critical) — page state
- **E2E-P12-002 — Option A pipeline: engine never creates bugs** (Passed) — detectionStatus completed, collected 12 / correlated 0, findings committed: 12, reviewRequired=4, routed drafts: 4.