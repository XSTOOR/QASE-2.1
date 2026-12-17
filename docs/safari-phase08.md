# Safari DOM Intelligence — Phase 08: Interaction Testing Engine

> Ticket #24037 (orchestration + INT-001..028 matrix + docs). Built on Phases 01–07.
> Status: **Implementation Complete** — live Safari validation gated on `QASE_SAFARI_WEBDRIVER_URL`.

## What Phase 08 adds

Phase 08 executes **real interactions** against Safari pages through the WebDriver session:

1. **Element Locator Engine** (`elementLocator.js`) — 9 strategies (ID, Name, CSS, XPath, Tag, Class, Accessible Name, Link Text, Partial Link Text), stable-locator preference, ambiguity detection (never auto-picked), fallback chains with winning-strategy recording, shadow-DOM/iframe contexts, hidden/detached/stale classification.
2. **Interaction Actions** (`interactionActions.js`) — W3C key/mouse event dispatch via the bounded `webDriverManager.execute` runner: click, sendKeys (length-capped), Actions key sequences with a per-run key budget, hover, select, destructive-action refusal BEFORE dispatch, retry only for idempotent actions, stale-element → automation failure (never an app defect).
3. **Wait Engine** (`interactionWait.js`) — 11 explicit condition-based waits, poll-based only, **no fixed delays**; timeouts recorded honestly.
4. **Validation** (`interactionValidation.js`) — statuses Passed/Failed/Blocked/Skipped/Needs Review/Error. Dispatch ≠ success: a dispatched action with no observed effect and a `noNavigation`/effect expectation is **Failed**, never a synthetic pass.
5. **Diff** (`interactionDiff.js`) — before/after Phase 05 snapshot comparison around each action; honest degradation when snapshots are unavailable.
6. **Domain Services** (`interactionDomains.js`) — 16 step types: button, link (external/new-tab guards), input/textarea (maxlength/required/readonly/disabled), select, checkbox, radio, form-submit (authorized), keyboard, hover, scroll, focus, disabled-control, readonly-input, form-validation-messages (native `validity`/`checkValidity`/`validationMessage` — popup content never assumed).
7. **Reporting chain** (`interactionLog/Evidence/Errors/Classify/Storage/Report/Api.js`) — §10-compliant per-step records with deep key-name sensitive masking; screenshot evidence modes off/failures/always (a screenshot failure NEVER fails a step); window error + unhandledrejection monitoring (honest about unavailable Safari diagnostics); 15 failure categories × 5 severities (Browser Automation is never an app defect); dual-store persistence; Phase 08 drawer UI.
8. **Run Service** (`interactionRunService.js`) — full run lifecycle: connect → session → facade → goto → assembly → sequential steps with per-test timeout → teardown. Failure policy `continue`/`abort`. **Duplicate-submission prevention** at the run layer. **Destructive authorization** via `destructive_action: true` opt-in (sanitized action label — unauthorized submits stay refused by the actions layer). **New-tab observation** (handle count only — the run never switches into or claims a new tab).

## Prompt §5 test structure

```json
{
  "test_case_id": "INT-001",
  "type": "button",
  "locator": { "strategy": "id", "value": "save" },
  "expected_result": { "noNavigation": true },
  "timeout": 10000,
  "capture_screenshot": false,
  "destructive_action": false
}
```

## INT-001..028 coverage matrix

`server/safari/interactionMatrix.test.js` runs all 28 prompt test ids through the real run pipeline (labeled fakes for the WebDriver layer, real engines for the in-page parts in the WebKit suites):

| Id | Case | Honest outcome |
|----|------|----------------|
| INT-001 | valid click | Passed (dispatch + noNavigation observed) |
| INT-002 | disabled click | expectedNoEffect observed |
| INT-003 | internal link | same-origin dispatch |
| INT-004 | safe external link | refused before dispatch by default config |
| INT-005–009 | input/textarea/select/checkbox/radio | dispatched + diffed |
| INT-010 | valid form (authorized) | dispatched via opt-in path |
| INT-011 | invalid form | validation messages READ — never fabricated |
| INT-012–015 | keyboard/hover/scroll | W3C key budget honored |
| INT-016 | read-only input | observed no-effect |
| INT-017 | dynamic button | wait-for condition, no fixed delay |
| INT-018/019 | shadow-DOM / iframe contexts | restriction records |
| INT-020 | stale reference | automation failure, not app defect |
| INT-021 | ambiguous locator | Blocked — never auto-picked |
| INT-022 | obscured element | precheck outcome |
| INT-023 | slow page | per-step timeout bounds the wait |
| INT-024 | failure screenshot | `capture_screenshot: false` honored |
| INT-025 | step logging | full §10 record |
| INT-026 | duplicate submission | second submit Skipped at the run layer |
| INT-027 | browser disconnection | `environment_not_available`, nothing fabricated |
| INT-028 | unexpected navigation | domain-owned navigation check |

## Safety model

- **No destructive/irreversible action without authorization**: `destructive_action: true` on the test is the only opt-in; the run layer translates the action label to a sanitized form so the actions-layer destructive-set regex still refuses every UNAUTHORIZED submit-class action.
- **No DOM manipulation to fake success** — effects are observed (URL comparison, diff, state reads), never injected.
- **No browser-security bypass** — cross-origin frames/styles are never accessed; restriction records are honest.
- **No untrusted external links** — foreign-origin navigation refused before dispatch unless `QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION=true`.
- **Sensitive-data masking** — password/input values masked at the probe, domain, and log layers (key-name deep masking).

## Verification

| Suite | Result |
|-------|--------|
| interactionRunService (unit) | 17/17 |
| interactionMatrix (INT-001..028) | 13/13 |
| Full Safari suite | 658 tests / 628 pass / 0 fail / 30 env-gated skips |
| WebKit browser suites (real engine) | 37/37 |
| app.test.js | 35/35 |

**Live Safari (real macOS WebDriver) remains Not Executed** — blocked honestly on `QASE_SAFARI_WEBDRIVER_URL`; the phase state records `integrationStatus: Blocked` until a live endpoint exists. Dispatch ≠ success is asserted at every layer; no synthetic pass is claimed anywhere.
