# Phase 8 — Dynamic DOM, SPA and Animation Testing Engine

## Scope
A reusable engine in `server/dynamic/` (new module family, mirroring `server/dom/`
and `server/functional/`) that monitors dynamic DOM changes, detects SPA
navigation, inspects CSS animations/transitions and the Web Animations API,
correlates delayed API responses with DOM changes, classifies expected vs
defect behavior, and collects honest evidence — reusing Phases 3/4/7 surfaces
and the QA browser layer with zero duplication. Opt-in via env flags, default
OFF; wired into QA/SQA/Founder exactly like the Phase 4/7 bridges.

## Deviations from the prompt (grounded in code)
- **Phases 5 (CSS/Layout) and 6 (Accessibility) do not exist** in the rebuilt
  architecture — the prompt's claim is false. Phase 8 reuses what exists:
  Phase 3 fingerprints/inspection, Phase 4 snapshots/noise rules, Phase 7
  actor/validation, plus the inline QA detectors (pageAudit's computed-style
  helpers, interactions' transition/animation listeners).
- **OCR does not exist** in the rebuilt architecture (tesseract.js absent).
  OCR stays out of Phase 8 — a documented limitation, not a fabricated
  capability. No OCR claims.
- **CDP manager has no event subscription** (`send`-only). Phase 8.1 extends
  it (subscribe + re-attach on navigation, Animation.enable/disable in
  dispose) — an extension of the Phase 2/3 manager, NOT a duplicate CDP manager.
- **Video recording**: `recordVideo` is absent from the QA browser path. Phase
  8 adds an explicitly-labeled optional capability check: video evidence is
  claimed ONLY when the capability is verified; otherwise a recorded
  limitation. No fabricated video evidence.

## Phase map (six tickets)
1. **8.1 Foundation**: CDP Animation domain extension to `server/dom/cdp.js`
   (subscribe/re-attach, enable/disable on dispose); `server/dynamic/`
   status model (statuses WITH SPACE: 'completed', 'partially completed',
   'failed', 'skipped'); in-page mutation recorder script (self-contained,
   `__qase`-prefixed, ring buffer, batching, scoped containers, childList/
   attributes/characterData/subtree, element fingerprints via an in-page
   attribute-stable fingerprint derived from Phase 3's fingerprint
   properties, not node IDs).
2. **8.2 Mutation + lifecycle**: Node-side collector polling the ring buffer;
   grouping related mutations into UI update events (time+element window);
   lifecycle states (created/removed/replaced/visible/hidden/enabled/disabled/
   moved/detached/interactive-state); noise rules reuse (Phase 4 noiseRules);
   record shape = the Dynamic Change Classification field table.
3. **8.3 SPA navigation**: URL+history signals (pushState/replaceState hooks,
   popstate/hashchange listeners via an init script), `revalidation.js`
   document-key reuse, content-change-without-URL-change detection (mutation
   batch + main-content fingerprint), post-navigation inspection/snapshot
   triggers; route→content association.
4. **8.4 Animation inspection**: CSS animation/transition harvesting via
   in-page computed styles + `document.getAnimations()`; CDP Animation events
   (started/updated/canceled, ids, targets mapped to fingerprints); lifecycle
   states (running/paused/finished/canceled/pending); stuck-animation and
   never-starting detection; per-element animation metadata records.
5. **8.5 Dynamic components + network correlation + rendering defects**:
   component archetypes (menu/dropdown/modal/tooltip/tab/autocomplete/
   notification/loading/dynamic form/responsive nav); appears/visible-in-time/
   content/interactive/closes-on-time validations reusing Phase 7 actor;
   delayed-API correlation using `log.responses` timestamps +
   `pageRequests`/`settle()`; loading-stuck/hidden-after-load/disabled-after-
   load detection; flicker/layout-shift/element-disappearance detection using
   bounded frame sampling (NO per-frame defects).
6. **8.6 Orchestration + history + evidence + classification + matrix**:
   classification (7 classes) with severity/priority; structured history
   records persisted (migration 048: `qa_dynamic_events`, scoped
   organization/project/run + step id); before/during/after animation
   snapshots via Phase 4 snapshotEngine (configurable triggers, thresholds);
   evidence via artifactStore (screenshots on defect only; video only when
   capability verified); `dynamicBridge` (opt-in flag pattern, default OFF)
   wired into the three engines; 29-scenario validation matrix on new
   animation fixtures; delivery report.

## Key reuse contracts
- cdp manager: `createCdpManager({bridge})` → `{ session, send, available,
  dispose, size }`; sessions dropped on navigation — subscription must
  re-attach.
- fingerprint: Phase 3 `server/dom/fingerprint.js` (stable multi-property);
  in-page scripts derive a simplified stable fingerprint (tag+id+text+class
  slice) server-side reconciled with Phase 3 records when available.
- noise: `createNoiseRules({custom})` — rules applied recorded per event.
- snapshots: `snapshotEngine` content-hash dedup; `snapshotBridge` attach
  pattern (enabled flag, getPage getter, dispose in finally).
- evidence: `artifactStore.save` → ART-XXXXXXXX; `collectEvidence` Phase 7
  pattern (failure-only, redacted).
- findings: `qa/findings.js candidate()` + `fingerprint()`/`mergeCandidates()`
  for cross-engine dedup — Phase 8 uses detector id `dynamic-engine`.
- runStore.commit: durable only with `checkpoint: true` or type
  'report'/'question'.
- Browser seams: openPage log.responses (MAX 400), pageRequests, settle()
  with `__qaseLastMutation` timestamps, blockedCounts/onBlocked.
- In-page scripts: self-contained, `__qase`-prefixed, navigation-safe
  (re-install via init script or per-evaluate with guard `if (window.__qaseX) return;`).

## Performance and cleanup invariants
- Mutation callbacks batched (microtask/rAF coalescing), ring-buffer capped
  (default 500 records), overflow honestly reported as dropped count.
- Observers disconnected, CDP Animation disabled, listeners removed in
  `dispose()`; idempotent dispose.
- No per-animation-frame snapshot/screenshot capture; bounded sampling.

## Flags (default OFF everywhere)
- `QASE_QA_DYNAMIC_TESTS` / `QASE_SQA_DYNAMIC_TESTS` / `QASE_FOUNDER_DYNAMIC_TESTS` = 'true'
- knobs: `QASE_DYNAMIC_MAX_EVENTS`, `QASE_DYNAMIC_MUTATION_WINDOW_MS`,
  `QASE_DYNAMIC_ANIMATION_TIMEOUT_MS`.

## Fixtures (new)
`server/dynamic/fixtures.js`: animated accordion, keyframes spin/fade,
infinite loop animation (intentional), transition states (opacity/transform/
width), WAAPI script, late-injected + stuck loading spinner, delayed content
(with /api/delay endpoint), autocomplete suggestions, animated nav drawer
(desktop + mobile viewport), flicker page (bounded sampling), page with
expected-noise (timestamps/live counters) to prove no false positives.
QA Lab already offers: infinite spinner, 2.4s transition accordion,
delayed /api/auth/login (2500ms), late cookie banner, /api/fail.

## Out of scope
- Production deployment (branch-level only), UI redesign, replacing
  Playwright/CDP, modifying/cancelling app animations during passive
  inspection, OCR implementation.
