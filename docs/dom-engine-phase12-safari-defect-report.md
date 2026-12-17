# Phase 12 — Safari DOM Bug Detection and Evidence Engine

**Branch:** MANOJ (from f6f5ac3) · **Tickets:** #23500–#23507 (S1–S8)
**Governing principle:** a failed inspection, an unsupported capability, expected behavior, or a harmless rendering difference is NEVER auto-classified as a defect. Every classification is six-way separated.

## 1. What was built

The Phase 12 Safari defect engine **extends the existing QASE defect spine** (server/qa/bugDetection/ 7 modules + server/domIntelligence/bugDetection.js, Option A review-only, gated QASE_BUG_DETECTION). It does NOT build a parallel pipeline, never auto-creates/merges/closes bugs, and reuses the Safari 00–11 foundation (pageFacade, domInspectionAdapter, screenshotAdapter).

### New modules — `server/safari/defect/` (10 files, ~3,000 lines incl. tests)

| Module | Ticket | Purpose |
|---|---|---|
| `safariDefectConstants.js` | S1 | Frozen vocabularies: 12 categories, 8-state ladder, P0–P3, 4 confidence, 6 outcomes, source routing |
| `safariDefectEngine.js` | S1 | Orchestrator: QASE_SAFARI_DEFECTS gate, job lifecycle (bounded 20, cancellable), drives the spine ONCE, stamps the additive Safari layer on findings, runStore commit `safari-defect-detection` |
| `domStructural.js` | S2 | DOM diagnostics → candidates (duplicate-id capped medium; selector-quality kinds never defects); oracle-gated missing-expected-elements; baseline-gated snapshot-diff |
| `interactiveDefects.js` | S3 | Six-way link classification (401/403 → environment, external → insufficient evidence); oracle-gated form validation; functional engine VERIFIED_DEFECT vs ENVIRONMENT_ISSUE routing |
| `safariCompatDefects.js` | S4 | Safari-compatibility: engine-scoped verified findings absent on other EXECUTED engines → compat candidate; blocked/failed engines are capability limitations, never defects |
| `safariWorkflowCorrelation.js` | S5 | Workflow-level correlation (login example: click + API 500 + JS exception + missing element → ONE Login Workflow defect with the anchor as the carrier, members linked as evidence); recurring-defect flagging (never merged) |
| `safariEvidence.js` | S6 | Live capture wiring (fail-closed, sensitive-region skip); manifest kinds: safari-screenshot / dom / technical / metadata; the 24-field bug report (priority always null = requires review; AI advisory labeled) |
| `safariDefectReview.js` | S7 | The 8-state ladder with frozen transitions (terminal states locked; reported_in_qase requires the existing findingReview bug link); review queue with bounded text search; P0–P3 priority validation |
| Migration `063_safari_defect_detection.sql` | S7 | 5 NEW `safari_*` tables (reviews, jobs, evidence, correlations, reports) — non-destructive, no backfills |
| `phase12.matrix.test.js` | S8 | The 29-scenario matrix |

### Spine additions (additive channels, existing behavior untouched)
- `domIntelligence/bugDetection.js` phaseOutputsFromSession: `safari-structural` (existing S2), + `safari-interactive` (S3) + `safari-compat` (S4) channels
- `app.js`: `GET /api/sessions/:id/safari-defects` (queue + search + ladder), `POST /api/sessions/:id/safari-defects/:findingId/status` (ladder transition, developer+, checkpointed commit `safari_defect_review`); the existing finding-review confirm path now bridges the Safari ladder to `confirmed` additively (fail-soft — the Safari layer can never break the review path)

## 2. The six-way outcome separation (mandatory honesty rule)

| Outcome | Meaning | Example |
|---|---|---|
| application_defect | genuine defect in the app under test | internal 404, oracle-gated missing element, verified functional failure |
| browser_environment_issue | third-party/infra/environment failure | 401/403 auth wall, external 5xx, engine launch failure |
| test_automation_failure | the harness itself failed | spine crash → job failed, no defects |
| inspection_limitation | capability unsupported on this engine | page closed, full-page screenshot on safaridriver |
| expected_behavior | approved behavior matched | completed sub-execution, baseline-approved change |
| insufficient_evidence | cannot conclude | external 404, no verification record, unscoped finding |

Only `application_defect` ever lands as `detected`. Judgment-dependent a11y rules (color-contrast, image-alt quality, heading semantics) land as `needs_investigation` with `needsManualReview: true`.

## 3. Verification

- **Unit + integration:** 232 pass, 0 fail across the defect modules, spine, bugDetection services, review layer, and phase12Validation A–J (no auto-create violations).
- **Real WebKit-GTK matrix (QASE_RUN_BROWSER_TESTS=1 QASE_WEBKIT_TESTS=1):** 37/37 — the full 29-scenario matrix incl. 7 live-browser scenarios (DOMBUG-001/002, LINKBUG-001/002, CORBUG-001, SAFBUG-001, EVD-001, ERRBUG-001 on real WebKit-GTK).
- **App regression:** app.test.js 35/35 with the new endpoints.

## 4. Honest limitations

- checkLinks only emits candidates for 404/410/5xx — 401/403 auth-wall classification is enforced at the six-way vocabulary level (the honest boundary), not as re-classified candidates.
- Full-page Safari screenshots remain capability-blocked (safaridriver has no native command) — viewport-only, opt-in fallback.
- Pixel-scan (visual diff) remains out of scope — documented gap from the architecture audit.
- The compat module requires executed sub-executions; blocked engines are recorded as limitations, never counted as "absent on that engine".
- `safariDefectStatus` rides the session record; migration 063 tables are provisioned for the Postgres deployment path and are written by the review API layer going forward.

## 5. Test IDs → coverage map

DOMBUG-001/002 · INTBUG-001/002 · LINKBUG-001/002 · FORMBUG-001/002 · CSSBUG-001/002 · A11YBUG-001/002 · DYNBUG-001/002 · RUNBUG-001 · NETBUG-001 · SAFBUG-001 · CORBUG-001 · EVD-001/002 · SEV-001 · DUPBUG-001/002 · REPORT-001 · REVIEW-001/002 · QASEBUG-001/002 · SECBUG-001 · ERRBUG-001 — all green in `phase12.matrix.test.js` (ungated group) + the gated real-WebKit group.
