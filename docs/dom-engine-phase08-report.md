# Phase 08 — DOM-Based Interaction Testing: Final Implementation Report

Status: **Completed** — all four enhancement tickets (#22634 A, #22635 B, #22636 C, #22637 D) built and verified with real-browser test runs on 2026-12-03. Working tree sits on the MANOJ branch, uncommitted per the governance rules (no commit/push without authorization).

## 1. Scope decision

Phase 08's `InteractionTestingService` is `server/functional/` (20+ files), built pre-orchestrator (tickets #21786–#21791). The prompt's own restriction — "no separate automation/inspection framework" — made this round a **gap-fill + real-bug-fix round** on the existing engine, not a new service. The recon (memory `phase08-dom-interaction-recon-f41ec3b`) identified 13 defects/gaps; all critical ones are now closed.

## 2. Ticket A (#22634) — engine real bugs

| # | Bug | Fix | Verified by |
|---|-----|-----|-------------|
| 1 | `locatorFor` frame targeting: `inFrame` null either way → iframe elements resolved on the MAIN page | `frameTargetFor` resolves the live Playwright frame (name / frame.id / URL-with-ordinal); gone frame → FUNCTIONAL_FRAME_NOT_FOUND → `blocked` evidence, never a main-page mis-target | phase08a test 6 (out-of-range ordinal blocked, never frame 0) |
| 2 | `scenarioToElement` dropped attributes, guessed inputType 'text' | real attributes/inputType/options flow through → constraint-aware synthetic data works | phase08a test 1, 3 |
| 3 | select verb filled a text value — always failed on real selects | real options read live from the element in its frame; childOptions chain: inspection → inventory → scenario | phase08a test 1 (select moves off default) + test 2 |
| 4 | state/value/selection channels never derived — oracles inconclusive | channels derived from actor before/after elementState | phase08a test 3 |

## 3. Ticket B (#22635) — new verbs + opt-in browser surfaces

- **New verbs**: `rightClick`, `dragAndDrop` (Playwright `dragTo`, no synthetic DOM events), `navigateBack/Forward/reload`, `pressChord` (combo keys; click-then-press — `locator.focus()` leaves the caret at 0, so a real user's click-first is reproduced).
- **DESTRUCTIVE narrowed** (was over-broad): bare `update` / `reset` / `drop` no longer refuse benign controls ("Update preferences", "Reset filters", "Drop files here"); noun phrases (`update account settings`, `reset password`, `drop table`) still refused. During verification the bare-`drop` term was itself found refusing a dropzone target — fixed.
- **browser.js opt-ins (defaults preserve pre-Phase-08 behavior exactly)**: dialogs captured sanitized and auto-dismissed by default; `record` mode captures the message WITHOUT accepting (a confirm is never accepted). Popups auto-closed by default; `track` mode keeps the new tab, records its sanitized URL into `log.popups`. Both are per-page handles the functional engine opts into.
- **Page-level navigation scenarios** (`generateNavigationScenarios`): emitted only when the live page actually has history entries / forms — never padding.

## 4. Ticket C (#22636) — snapshot-verified interaction outcomes

- New `server/functional/interactionDiff.js`: page-model capture (query-selector harvest, honest `capabilities.harvest: 'playwright-evaluate'` — never claims CDP DOMSnapshot it did not take; sensitive VALUES excluded by design; 2000-node cap; 4s bound) + pure 7-category diff + `stateChannelFromDiff`.
- Wired into `executeScenario`: before/after models taken around the verb (after the actor's MutationObserver settle — **no fixed delays**), diff counts recorded on every execution.
- `channelsFor` now derives **content** and **ariaState** channels (contentOracle/ariaStateOracle previously had ZERO production callers) and a diff-derived state channel when no per-element state exists. Open-close/tab/expandable scenarios now judge through observable channels.
- Real bugs fixed during verification: template placeholder not replaced (capture always null); ancestor-display:none visibility; state classes in node identity (menu open looked like remove+add).

## 5. Ticket D (#22637) — authorization surface + evidence

- **External links are never dispatched**: scenario generation hard-blocks cross-origin http(s) hrefs with a `blocked-external-navigation` scenario → step reported `blocked` with the policy reason (static validation only). The engine may not leave the authorized origin set. Internal links still dispatch (phase08d test 2).
- Reproduction steps now carry the element reference and selector (phase08d test 3).
- Destructive-label refusal (pre-existing S27) remains the authorization gate for destructive controls.

## 6. What was NOT done (honest)

- Forms submission in the orchestrated cycle remains validation-only (native constraint validation), gated by authorization — full submission is deliberately not auto-performed (no unapproved external submissions).
- The prompt's "modal focus-behavior / Escape handling" scenarios exist in the fixtures (keyboard battery, S-matrix) and are covered by the existing keyboard oracle; no new dedicated dialog-verb was added beyond the B-round opt-ins.
- CDP-based snapshot comparison for the interaction engine was not attempted — the interactionDiff layer is the playwright-evaluate fallback by design (the functional actor does not own the run CDP manager).

## 7. Test evidence (ACTUAL counts, real Chromium)

| Suite | Result |
|---|---|
| phase08a.browser.test.js | 6/6 |
| phase08b.browser.test.js | 10/10 |
| phase08c.browser.test.js | 5/5 |
| phase08d.browser.test.js | 3/3 |
| matrix.browser.test.js (29-scenario) | 29/29 |
| actions.browser.test.js | 9/9 |
| forms.browser.test.js | 4/4 |
| engine/findings/inventory.browser.test.js | 15/15 |
| unit (actions/engine/validation/scenarios/sync/oracles/testdata/inventory/forms/findings) | 103/103 |

Browser tests require `QASE_RUN_BROWSER_TESTS=1 QASE_BROWSER_ALLOWED_PRIVATE_HOSTS=127.0.0.1 NODE_ENV=test`.

## 8. STOP gate

Phase 08 implementation stops here. Per the governance rules, no commit/push/deploy happens without explicit authorization, and Phase 09 (Dynamic DOM and Animation Testing — note: largely built pre-orchestrator in `server/dynamic/`) does not start without explicit approval.
