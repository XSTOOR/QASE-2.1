# DOM Dynamic, SPA and Animation Testing Engine — Phase 8 Delivery Report

Branch: MANOJ (built on 1676df4) · Tickets: #21827–#21832 · Spec: `.drytis/specs/dom-dynamic-phase8*.md`

## 1. Overview

Phase 8 adds a passive, read-only Dynamic DOM / SPA / Animation testing engine
under `server/dynamic/`. It observes live pages during QA/SQA/Founder runs
without altering workflows, classifies observed changes into the 7-class
taxonomy, records honest statuses, persists structured history through the
existing run-store conventions, and produces failure-only, redacted evidence.

Recon deviations (documented, agreed):

- **Phases 5/6 (CSS/Layout, Accessibility) do not exist** in the rebuilt
  architecture. Where Phase 8 depended on them (rendering-defect vocabulary,
  network-log correlation), the needed primitives were built inside Phase 8
  modules instead.
- **CDP extensions built here**: `server/dom/cdp.js` is send-only; the
  subscription layer (`subscribe`/`unsubscribe`/`withDomain`, replay on session
  re-open, `Animation.disable` on dispose) was implemented as part of Phase 8.1
  rather than the (non-existent) Phase 2 connection manager.

## 2. Modules delivered (deliverables 1–22)

| # | Deliverable | Module |
|---|---|---|
| 1 | CDP Animation-domain subscription + re-attach | `dom/cdp.js` (additive) |
| 2 | Dynamic status model (honest, with-space statuses) | `dynamic/status.js` |
| 3 | In-page mutation recorder (redaction, ring cap) | `dynamic/recorder.js` |
| 4 | Mutation collection + grouping | `dynamic/collector.js`, `grouping.js` |
| 5 | Element lifecycle via Phase 3 fingerprints | `dynamic/lifecycle.js` |
| 6 | Configurable noise filtering (data-driven rules, NEVER_IGNORE) | `dynamic/noiseFilter.js` |
| 7 | SPA navigation + soft-navigation detection (Jaccard 0.25) | `dynamic/spa.js`, `routeContent.js` |
| 8 | CSS animation/transition/WAAPI inspection + CDP Animation domain | `animation.js`, `animationLifecycle.js`, `animationScripts.js` |
| 9 | Dynamic component archetypes + validation | `components.js` |
| 10 | Delayed-API/network correlation (server-slow / frontend-slow / stuck / honest no-correlation) | `network.js` |
| 11 | Rendering defect detection (flicker, disappearance, layout shift, partial end states) | `renderingDefects.js`, `renderSampleScripts.js` |
| 12 | Stuck-state validation | `stuckStates.js` |
| 13 | 7-class classification with severity-by-impact | `classify.js` |
| 14 | Structured history (batch 500, ON CONFLICT DO NOTHING) | `history.js`, `postgres/runRepository.js` |
| 15 | Migration 048 | `postgres/migrations/048_dynamic_events.sql` |
| 16 | Failure-only redacted evidence; video honestly unsupported | `evidence.js` |
| 17 | Orchestration pipeline | `engine.js` (`runDynamicTests`) |
| 18 | QA/SQA/Founder bridges, config-gated default OFF | `dynamic/dynamicBridge.js` + engine seams |
| 19 | Dedicated deterministic fixtures | `fixtures.js` |
| 20 | 29-scenario browser matrix | `matrix.browser.test.js` |
| 21 | Orchestration unit tests | `orchestration.test.js` + per-module tests |
| 22 | Delivery report | this file |

Flags: `QASE_QA_DYNAMIC_TESTS` / `QASE_SQA_DYNAMIC_TESTS` /
`QASE_FOUNDER_DYNAMIC_TESTS` (default OFF), `QASE_DYNAMIC_NOISE_RULES`
(JSON array of custom rules; invalid JSON falls back to defaults honestly).

## 3. Classification taxonomy

7 classes: Expected Dynamic Change, Unexpected DOM Change, Animation Defect,
Rendering Defect, Performance Observation, Informational, Inconclusive.
Only verified classes produce findings (`toCandidateInput` → `qa/findings.js`
candidate + fingerprint dedup, detector `dynamic-engine`). Severity is derived
from IMPACT (Critical/High/Medium/Low), never from mutation counts. Infinite
animations are `running-indefinitely` Informational, never stuck.

## 4. Test results

- Dynamic unit suite: **174 pass / 0 fail / 0 skipped**
- 29-scenario browser matrix on real Chromium:
  **29 pass / 0 fail** (S7 fixed: `parseCustomNoiseRules` returning `null`
  when the env var is unset crashed `createDynamicNoiseFilter` — fixed to
  `custom ?? []`)
- DOM regression (Phases 3/4/7): 208 dom + 194 func tests, 0 fail
- Full `npm test` retains the pre-existing baseline failures (webkit
  libgstreamer, postgres migration-order, engine.integration 1047s
  pending-promise) — not introduced by Phase 8; single-branch fetch caveat
  from prior sessions applies.

## 5. Design notes

- In-page scripts (`__qaseMutRec`, `__qaseSpaWatch`, `__qaseAnimWatch`,
  `__qaseRenderSampler`) are read-only singletons with install-once guards;
  all engine-side monitors (CDP domains, subscriptions) are disposed in
  `finalize()`.
- Sensitive attributes (password values etc.) are redacted at the recorder
  boundary and again in history (`sanitizeDetails`) — verified by S29.
- Evidence: screenshots only for suspected defects, via `artifactStore.save`
  (ART- ids), redacted. Video is probed and honestly reported unsupported —
  never fabricated (S26).
- The bridge attaches one passive cycle per run at the same seams as the
  snapshot/functional bridges; no QA/SQA/Founder workflow changes.
