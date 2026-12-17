# Phase 13 — Safari DOM Integration: Existing QASE Architecture Audit

**Branch**: MANOJ @ 447596d · **Date**: 2026-12-08 · **Ticket**: #23580
**Scope**: read-only audit performed before any modification, per the Phase 13 implementation rules.

## 1. Objective
Integrate the complete Safari DOM Intelligence Engine (Phases 03–12 + the central orchestration engine) into the existing QASE application as an **extension** — reusing browser selection, New QA Run, test case management, test runs, bug reporting, evidence, dashboards, and RBAC. No separate Safari QA platform, no duplicate services/APIs/tables/UI.

## 2. Existing frontend and backend architecture

| Concern | Where | Notes |
|---|---|---|
| SPA entry | `public/index.html` (~1800 lines) + `public/app.js` (8737 lines controller) | Views as `<dialog data-route-page>` or `<section hidden>` |
| Hash router | `public/pageRouter.js` | `routeHash` map, `navigate()`, `#/runs/new`, `#/runs/:uuid`, `#/dom-phases`, `#/bugs`, `#/review-queue`, `#/matrix-run/:id` |
| View convention | `public/*View.js` factories (`create*View({api, toast, fail, elements, role})`) | Pure presentation split into testable siblings (`domGenView.js`, `qaBrowserStatus.js`); `*.test.js` colocated |
| Backend | `server/app.js` REST + SSE; services via `serviceFactory.js` | Postgres migrations 001–063; local JSON fallbacks |
| Auth | cookie session + CSRF (`public/app.js:305-334` shared `api()` helper sends `X-CSRF-Token`) | RBAC: `requireDeveloperPlus` etc.; views receive `role: () => state.user?.role` |

## 3. Browser selection (current state)
- No hardcoded browser dropdown — the **environment catalog** drives it: `GET /api/qa-configurations` (`server/qaConfigurations.js` → `server/environmentCatalog.js`, BROWSERS includes `safari`; macOS env ids like `macos-tahoe-safari26`).
- **`server/browserSupportResolution.js` is the single decision point**: chrome → SUPPORTED chromium; firefox → SUPPORTED firefox; **safari → ENGINE_EQUIVALENT webkit ("executed on the Playwright WebKit engine — engine-equivalent to Safari, not the branded browser; SIMULATED")**; iOS/iPadOS → webkit.
- Engine vocabulary is exactly `chromium|firefox|webkit` (`ENGINE_IDS`, `isEngineId` gate in `server/app.js:2108`), sent as the `engine` field on `POST /api/sessions` (hybrid) or derived per matrix item (`server/runRuntime.js:27`).
- Frontend display: `runCard.js` engine map, `app.js:1960` engine pill, `crossBrowserDashboard.js` per-engine columns, `qaBrowserStatus.js` (loading/blocked/ready states).

## 4. New QA Run workflow
3-step journey (`public/qaJourney.js`, dialog `#qa-start` at `index.html:1067-1199`):
1. **Target** — URL (http(s) validated), goal, advanced test-writes/test-account + consent.
2. **Browser & checks** — matrix browser families/device tree from the catalog; coverage scopes (`qaScopeCatalog.js`, 20 scopes incl. `dom-intelligence`) and DOM modules (`domScopeCatalog.js`, `#qa-dom-modules`); availability banner `#qa-browser-status` (`qaBrowserStatus.js`).
3. **Review & launch** — submit `app.js:6080`: single-flight guard, authorization checkbox, then **hybrid** `POST /api/sessions` (`engine`, `scopeSelection`, `domModuleSelection`) or **matrix** `POST /api/qa-matrix-runs` → `#/matrix-run/:id` durable queue.

Progress: SSE activity stream → Activity/Plan tabs; matrix startup view polls `GET /api/matrix-runs/:id`. Stop → `POST /api/sessions/:id/stop`; Resume gated by workflow status.

## 5. Test case management
- UI `public/testCaseView.js` (list/create/edit/delete, env assignment, pagination), review screen `public/domGenView.js` (already has `safari-compat` category label).
- API `server/testCaseApi.js`: CRUD, `POST /api/test-cases/generate` (AI gen job), review/batch-review, `/save` (approved only — unreviewed cases are never auto-saved).
- Persistence: local JSON + Postgres migration **061** (`ai_test_generation_jobs`, `ai_test_case_dom_mappings`, `ai_test_review_history`, `ai_test_duplicate_matches`, `ai_test_generation_metadata`) with duplicate detection.

## 6. Test runs, reports, dashboards
- Results workspace `#/runs/:id` (Details/Plan/Activity/Findings/Report tabs); evidence workspace `public/qaEvidenceView.js`; matrix results `qaMatrixResultsView.js`; cross-browser dashboard `crossBrowserDashboard.js`.
- Reports: `GET /api/sessions/:id/report.md` / `report.pdf` (mode-specific builders + user feedback + confirmed bugs sections), `public/v1/runs/:id/report.md`.
- Dashboards: `analyticsView.js`, `runCard.js`, `resultsOverview.js`, `sqaComplianceView.js`.

## 7. Bug reporting
- Classic surface `server/bugApi.js` + `bugService.js` (BUG-NNNN, append-only occurrences); Postgres `bugs` table (migration 028) + provenance (migration **060**: fingerprint, priority, source_module, defect_category, verification_status, duplicate_ref) + Safari defect entities (migration **063**).
- **Programmatic creation path**: review queue → `POST /api/sessions/:id/findings/:findingId/review` `{action:'confirm'}` → `server/qa/findingReview.js` → `hooks.createBug` with provenance.
- Phase 12 defect spine `server/qa/bugDetection/` (never creates bugs) + Safari layer `server/safari/defect/` with six-way outcome separation (only `application_defect` → `detected`).
- Safari-defect endpoints exist **backend only**: `GET /api/sessions/:id/safari-defects`, `POST .../status` (requireDeveloperPlus). **No frontend consumer** (verified by grep).

## 8. Evidence / attachments
- `server/artifactStore.js`: `save(session, {type, fileName, bytes, ...})` → `ART-XXXXXXXX`, mode 0600, sidecar JSON with runtime browser truth; list/serve via `GET /api/sessions/:id/artifacts[/:artifactId]`.
- Display: `public/screenshotEvidenceView.js` (lazy thumbnails, honest load-error state, overlay preview) consumed by `qaEvidenceView.js`.
- Sensitive-data redaction exists in the Phase 12 report path (`redactText`).

## 9. Authentication, authorization, audit
- Cookie session + CSRF token on all mutations; 401 → reload with toast.
- Role gating in views (`canReview` = owner/admin/developer), enforced server-side (`requireDeveloperPlus`).
- Audit log: migration **056** `audit_log` (append-only) — exists, reused.

## 10. Browser automation / Safari-specific state
- Production launch: `server/browserBridge.js:960-1079` — engine resolution, remote Browserstack or local Playwright `engine.type.launch()`; RT5 video; branded/bundled chromium fallback.
- **Real-Safari WebDriver layer exists but is unwired in production**: `server/safari/adapter.js` (`QASE_SAFARI_ENABLED==='true'` gate, default off), `webDriverManager.js` (`QASE_SAFARI_WEBDRIVER_URL`, honest `environment_not_available`/`webdriver_not_available`), `executionManager.js`. Only the DOM Phase Execution Controller's dependency validator reads these envs.
- Test launcher `server/testing/testBrowser.js` — chromium/firefox/webkit channels (webkit uses the production `resolveEngine('webkit')`).
- Safari DOM modules from Phases 03–12: `server/dom/`, `server/safari/`, `server/domIntelligence/` (orchestration + bugDetection), `server/testing/`, `server/runtime/`, `server/dynamic/` — all built and tested in prior phases.

## 11. Integration gaps (what Phase 13 must add)

| # | Gap | Plan |
|---|---|---|
| 1 | `browserSupportResolution.js` resolves safari → SIMULATED engine-equivalent WebKit only | Availability-aware branch: `QASE_SAFARI_ENABLED` + reachable WebDriver URL → real-Safari execution level; else keep the honest WebKit-equivalent resolution |
| 2 | Safari adapter/webDriver/execution managers exist but no production launch wiring | Wire into `browserBridge.js` launch path under `QASE_SAFARI_ENABLED`; pre-execution validation with clear errors |
| 3 | Engine vocabulary has no `safari` id | **Decision: keep `engine='webkit'`**, carry real-vs-equivalent via execution level/adapter metadata (avoids touching isEngineId, runCard, crossBrowserDashboard; matches the honesty contract) |
| 4 | `qaBrowserStatus.js` has no Safari-availability state; Safari matrix rows silently WebKit-equivalent | Add env-var-driven availability state; selectable-with-reason rows; honest when off |
| 5 | Safari-defect queue endpoints have no frontend | Build the consumer view (create*View + pageRouter + role gating), mirroring `findingReviewView.js`; 8-state ladder; confirm bridge into existing bug creation |
| 6 | Reports/dashboards don't distinguish real Safari vs engine-equivalent | Add a Safari provenance line so reports never over-claim real Safari coverage |
| 7 | No integration test channel for the WebDriver/Safari path | QSI-001..QSI-024 suite (S8): engine-equivalent path executed for real in this container; WebDriver path limited to connection validation — reported as environment-limited, never faked |

## 12. Database and API changes (documented before implementation)
- **No new tables planned.** Migrations 047 (dom_snapshots), 056 (audit_log), 060 (bug provenance), 061 (AI test generation), 062 (dom phase execution), 063 (safari defect detection) already cover the needed entities. Any proven gap would go through a new additive migration documented before implementation.
- **No new parallel APIs planned.** Existing endpoints extended: `/api/qa-configurations` rows gain Safari availability metadata; session/run surfaces gain Safari execution-level metadata; reports gain Safari DOM sections. Safari-defect endpoints already exist.

## 13. Plan
Implementation proceeds in the 8 board tickets #23580–#23587 (audit/spec → browser selection+connection → QA Run+orchestration → test case/run mapping → bug+evidence → snapshot viewer+dashboard → reporting+filters → permissions/QSI suite/Chrome regression/final report), each verified before the next, Chrome paths regression-checked throughout.

**Verification reality check**: this Linux container can execute the engine-equivalent WebKit path for real; the branded-Safari WebDriver path requires a remote macOS endpoint (`QASE_SAFARI_WEBDRIVER_URL`) — when unset, integration is verified at the connection-validation and honest-unavailable level and reported as environment-limited, never as simulated success.
