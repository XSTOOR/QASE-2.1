# Phase 3.6 — Full test matrix + live validation + delivery report

Branch: MANOJ. This phase proves the engine against the prompt's 15 scenarios and
produces the deliverables list.

## Goal
Coverage of all 15 required scenarios, regression proof, and the implementation
summary + known limitations document.

## Files
- NEW `server/dom/fixtures/` — fixture HTML generators for the matrix: basic page;
  buttons/links/inputs; forms with select/checkbox/radio; multi-row tables; deeply
  nested hierarchy; duplicate + missing + empty ids; multi-iframe (same-origin child,
  cross-origin child); open + closed shadow DOM; JS-rendered SPA; hidden + disabled
  elements; 5000+ node page; long-text/noise page; navigation-during-inspection page;
  CDP-unavailable fallback (non-chromium engine stub).
- NEW `server/dom/inspectionMatrix.integration.test.js` — one test per scenario
  (fixture-site pattern: local http server on 127.0.0.1:0, QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1),
  asserting per-scenario expected outcomes: hierarchy correctness, parent-child
  integrity, selector match-back, visibility/state accuracy, duplicate-id reporting,
  no sensitive values, interactions counter 0, project/run association, status honesty
  (partial/failed/skipped never reported completed).
- Extend fixtureSite.js? NO — new fixtures are DOM-engine-local to avoid touching QA-Lab.
- NEW `/workspace/.drytis/specs/dom-engine-phase3-report.md` — implementation summary:
  new/modified file list, test results, known limitations (documented honestly:
  closed shadow roots, cross-origin frames, CDP chromium-only, rebuild-context note
  that the claimed Phase 2 CDP manager did not exist and was built in 3.1).

## Acceptance criteria
- [ ] All 15 scenarios have a passing test (or an honest environmental skip with reason, e.g. libgstreamer webkit baseline).
- [ ] Passive-inspection proof across the matrix: zero dispatched interactions on every fixture.
- [ ] Full `npm test` (chunked) shows no new failures vs the pre-implementation baseline on this branch.
- [ ] Deliverables report exists with file list, test results, limitations.
- [ ] Live smoke: inspection of https://meeting.drytis.dev/meeting/mtg-zO6vS9c4BQLMM completes with honest status + zero interactions.

## Edge cases
- A scenario test that intermittently fails environmental (browser resource) → retried once, then documented as environment-shaped, not silently dropped.
