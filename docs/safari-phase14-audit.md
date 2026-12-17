# Phase 14 — Safari DOM Security, Performance, Reliability & Production: Architecture Audit

**Branch**: NIHARIKA · **Date**: 2026-12-10 · **Ticket**: #24097
**Scope**: read-only pre-implementation audit of Safari DOM Phases 01–13, per the Phase 14 prompt §1 — audit BEFORE any implementation. The three #24097 modules (securityConfig, auditLog, killSwitch) were built after this audit; findings below drove their design.

---

## 1. Safari engine inventory (Phases 01–13, as shipped on NIHARIKA)

| Phase | Status | Modules | Production caveats |
|---|---|---|---|
| 01 Architecture audit | Completed (deliverable) | docs/phase13-safari-integration-audit.md + memory | — |
| 02 WebDriver connection | Completed | webDriverManager.js, connectionConfig.js, connectionCapabilities.js, adapter.js | connect() reads QASE_SAFARI_WEBDRIVER_URL; honest environment_not_available without an endpoint |
| 03 DOM inspection | Completed | inspectionService.js, inspectionSelectors.js, pageFacade.js, inspectionScript.js | Read-only in-page scripts via facade.evaluate |
| 04 Shadow/iframe/navigation | Completed | advancedInspectionService.js, inspectionStore.js, phase4Api.js | Cross-origin frames recorded as restricted, never accessed |
| 05 Snapshot & change | Completed | snapshotService/Engine/Compare/Observer/Classify/Filter/Storage/Report + snapshotRunService.js, snapshotApi.js | 10 QASE_SAFARI_SNAPSHOT_* keys; diffId `diff-<snapshotId>-<previousSnapshotId>` |
| 06 CSS & layout | Completed | layoutConfig, layoutScript, cssInspection, geometry, viewportManager, layoutMonitors | 15 QASE_SAFARI_LAYOUT_*/VIEWPORT_*/VISUAL_* keys |
| 07 Accessibility | Completed | a11y* (14 modules) + a11yService/a11yApi | axe-core via facade; 3 result statuses |
| 08 Interaction testing | Completed | interaction* (16 modules) + interactionRunService.js, interactionApi.js | 10 QASE_SAFARI_INTERACTION_* keys; 16 domain step types; destructive refusal; password masking |
| 09 Dynamic DOM/animation | Completed | dynamicMonitor.js (Phase 04 extension) | — |
| 10 Network/runtime | Completed | networkMonitor.js (runRuntime/network seams) | — |
| 11 AI test generation | Completed | aiDomGen modules (guarded, host allowlist) | Default OFF |
| 12 Bug detection & evidence | Completed | defect/safariDefectEngine.js + evidence seams | review-gated |
| 13 Integration | Partial | adapter.js/executionManager.js/capabilities.js wired into app.js Safari routes; QA-run dispatch (Central orchestration) is the roadmap's safari-dom-13/14 scope, not yet delivered | phaseCatalog seedStatus Not Started |

## 2. Session, execution and persistence architecture

- **Driver lifecycle**: every run service follows connect → sessionManager.create → facade (via `webDriverManager.execute`) → goto → engine stages → runStore.commit + artifactStore.save → guarded teardown. Teardown is `finally`-based in snapshotRunService/interactionRunService; a11y/inspection services use bounded try/catch.
- **Persistence**: dual-store convention (local runStore `commit(session, kind, payload)` / postgres repository seam). Kinds: `inspection`, `dom-snapshot-run`, `interaction-run`, `safari-audit` (new, #24097). QASE_RUN_STORE=local in this environment.
- **Sessions**: sessionManager.create records runId/projectId/controller; **no inactivity timeout, no concurrency cap, no ownership check** before Phase 14 (finding S-3).
- **URL validation**: facade.goto validates origin against an allowlist derived from QASE_BROWSER_ALLOWED_ORIGINS/PRIVATE_HOSTS (browserPolicy conventions) — but **no scheme re-check, no redirect revalidation, no DNS-resolution pinning at the Safari layer** (finding S-4; Chrome layer has full SSRF guard in browserPolicy.js — Safari reuses only the allowlist half).

## 3. Security findings (risk-ranked, pre-hardening)

| ID | Finding | Risk | Fixed by |
|---|---|---|---|
| S-1 | SafariDriver URL unauthenticated in env (by design, WebDriver); no audit of who starts sessions | Medium | #24097 auditLog (session.created/terminated, execution.request) |
| S-2 | Sensitive values masked per-module (interactionLog key-name masking) — no unified mask layer; snapshot text/attributes can carry secrets | High | #24100 sensitiveMask |
| S-3 | No session ownership validation, inactivity timeout, concurrency cap, or expired-session sweep | High | #24099 sessionSecurity |
| S-4 | URL guard: no scheme revalidation (file:, javascript: rejected only by facade.goto string check), no redirect revalidation, no DNS rebinding defense | High | #24098 urlGuard |
| S-5 | Script execution: facade.evaluate strings are app-controlled constants today, but nothing ENFORCES that (no hash allowlist) | High | #24100 scriptTrust |
| S-6 | Evidence access through generic artifact routes — no Safari-specific permission record, no retention sweep | Medium | #24103 evidenceGuard |
| S-7 | No security audit log at all (session lifecycle, authz failures, URL rejections, config changes) | High | #24097 auditLog ✓ (this ticket) |
| S-8 | No kill switch — a broken Safari layer cannot be disabled without a redeploy | Medium | #24097 killSwitch ✓ (this ticket) |
| S-9 | Stale env key 50925 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS embeds the old preview hostname (qase-2-1-s1dpov.drytis.dev; current cvtryq) | Low | ops fix, carried from infra audits |

## 4. Performance findings (baseline-before-optimization per §3)

| ID | Finding | Impact | Ticket |
|---|---|---|---|
| P-1 | No measured baseline exists for extraction/snapshot/compare at large DOM sizes (5k+ elements) | Blocks honest optimization | #24102 |
| P-2 | Snapshot storage is full-payload per capture; no fingerprint-gated skip of unchanged elements | Storage growth | #24102 |
| P-3 | In-page scripts batch reads (good); WebDriver command counts not measured | Unknown | #24102 |
| P-4 | No RSS/CPU monitoring for Safari sessions (Chrome layer has Prometheus qase_process_resident_memory_bytes) | Blind spot | #24102 |
| P-5 | Screenshot capture on failures only (good default); no compression/dedup controls | Minor | #24102/#24103 |
| P-6 | Execution cleanup exists (finally teardown) but is not VERIFIED post-run (observers, listeners, timers) | Reliability | #24101 |

## 5. Reliability findings

| ID | Finding | Ticket |
|---|---|---|
| R-1 | Disconnect detection exists (webDriverManager.isAlive + connect retry), but no health validation before CRITICAL ops (pre-submit state check) | #24101 |
| R-2 | Error taxonomy per-module (SAFARI_* codes) — not the unified 12-category classification the prompt §4 requires | #24101 |
| R-3 | No checkpoint/recovery between engine stages — a mid-run SafariDriver crash loses completed module outputs | #24101 |
| R-4 | Cancellation via AbortSignal-like controller honored in snapshot/interaction runs; a11y/inspection services not controller-aware | #24101 |

## 6. Environment & deployment findings

| ID | Finding | Ticket |
|---|---|---|
| E-1 | No macOS endpoint in this environment (Linux container) — SafariDriver validation will honestly be Blocked / Not Executed | #24104 |
| E-2 | 135 QASE_SAFARI_*-family env keys exist across phases 02–08 + the 15 new Phase 14 keys (ids 57559–57573); all master gates default OFF | — |
| E-3 | Production deploy path exists (service 4678, Caddy qase-web → 5174); Safari phases are all default-off so production carries them inert until armed | #24104 |
| E-4 | Rollback: no Safari-specific kill switch (pre-#24097); deployment rollback via git_manager publish flow + branch prod-rollback-2026-10-27 | #24097 ✓ |

## 7. What #24097 delivers from this audit

1. **securityConfig.js** — resolver for the 15 Phase 14 keys (default-off master gates, honest invalid/clamped reporting; audit on by default, kill switch off).
2. **auditLog.js** — dual-store security audit log (`safari-audit` kind): 17 contract actions, deep key-name masking BEFORE storage, FIFO retention (90d default), honest persistence failure (never breaks the audited operation), postgres seam `persistSafariAudit`.
3. **killSwitch.js** — rollback lever honored independently of the security gate: `envKillSwitchGate(trigger)` reads QASE_SAFARI_KILL_SWITCH lazily at run time; wired into ALL five Safari run services (snapshot, interaction, a11y, inspection, advanced-inspection) BEFORE connection — no session, no persistence, honest `disabled` envelope. In interactionRunService the kill switch precedes the master enabled-gate (rollback wins over feature flags). Chrome paths never import this module.
4. **securityFoundation.test.js** — 24 tests SAF-DOM-1401..1424: config resolution, key catalogue vs backend, masking, retention, persistence honesty, kill-switch wiring incl. "no side-effect before connect" proofs.
5. **Catalog reconciliation** — safari-dom-14 identity updated to 'Security, performance, reliability & production' (documented data-change convention, phases 04/05/07/08 precedent; deps widened to 01–13; catalog tests updated, 23/23 green).

## 8. Honest limitations

- This audit is code-level (grep/read) plus the running app; no macOS SafariDriver endpoint exists here, so all live-Safari validation remains Blocked (environment_not_available) — consistent with every prior Safari phase.
- #24097 does not yet fix S-2..S-6 — those are #24098–#24103 tickets, in board order.
