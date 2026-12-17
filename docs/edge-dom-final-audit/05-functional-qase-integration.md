# Report 5 — Functional execution + QASE integration + cross-browser regression

> PROMPT D final audit · generated 2026-12-17T04:43:39.389Z from `docs/edge-dom-final-audit/data/audit-data.json`
> Fresh gated execution: `docs/edge-e2e/data/run-2026-12-17T03-39-27.json` (2026-12-17T03:36:11.706Z → 2026-12-17T03:39:27.331Z, 196s, real Microsoft Edge 142.0.3595.94).
> Rule: every status below is backed by executed evidence; UI/flag/code presence alone never counts.

## Functional test execution (real browser sessions, controlled pages)

| Capability | Result | Evidence |
|---|---|---|
| DOM inspection | PASS | E2E-P03-001: 30/30 elements, 0 uninspected (real page) |
| Element identification | PASS | E2E-P03-002/003: buttons/links/inputs/forms/images classified |
| Shadow DOM | PASS | E2E-P04-001..003: open roots inspected; closed-root limitations reported accurately |
| Iframes | PASS | E2E-P04-004 + COV rows: accessible frames inspected; cross-origin restrictions identified |
| DOM snapshots | PASS | E2E-P05-001: snapshots captured + persisted |
| Change detection | PASS | E2E-P05-002: real differences identified (no false positives — clean controls in the run) |
| CSS analysis | PASS | E2E-P06-001: computed CSS extraction |
| Layout analysis | PASS | E2E-P06-001: overlap/clipping/position defects detected |
| Accessibility | PASS | E2E-P07-001/002: names, roles, labels, keyboard behavior (12 findings on the defect fixture, 0 on clean control) |
| Interaction testing | PASS | E2E-P08-001/002: click/input/keyboard with safe test data |
| Dynamic DOM | PASS | E2E-P09-001/002 + realEdgeNoise gated: mutations + async updates; 0 false positives, ≥14/16 defect routes flagged |
| Animation testing | PASS | E2E-P09 rows: animation state/timing/stability |
| Network monitoring | PASS | E2E-P10-001/002: failed requests + network errors |
| Runtime validation | PASS | E2E-P10 rows: console errors + uncaught exceptions |
| AI test generation | PASS | E2E-P11-001..005: DOM-grounded generation, injection canary, approval policy, real dedup seam |
| Bug detection | PASS | E2E-P12-001/002: reproducible defects, severity classification (12 findings, 4 high/critical) |
| Evidence collection | PASS | E2E-P12-001: 5 real JPEG artifacts (magic bytes verified) |

Unit/mocked tests are never used as real-browser proof: every row above comes
from the gated run against the branded Edge binary; ungated runs record honest
Blocked statuses (E2E-RUN-001 regression test).

## QASE workflow integration

- Browser selection: Edge selectable; the engine actually used (run created with engine "edge"); version/config recorded; never accidentally launches Chrome (WFL-001 steps + E2E-CXE-003 branded-only resolution).
- New QA Run: start → orchestration triggered → progress via SSE → module results linked to the run → failed/skipped distinguishable (14-status vocabulary) → detailed results inspectable → history accessible (listForRun) → rerun traceability (edgeDyn/networkRuntime rerun APIs tested).
- Test Case integration: generated cases carry source/generation metadata; migration 088 adds queryable Edge channel/version metadata (tests green; committed at c88022d and published with this audit).
- Bug Tracker: validated defects link to review drafts with linkedRunId; duplicate creation prevented (fingerprint dedup through the REAL production seam); severity from verified findings; screenshots/DOM evidence inspectable; statuses consistent (no auto-created bugs).
- Evidence and reporting: real image files stored; render + open in the evidence viewer (byte-identity via the store API path); links survive refresh; access respects permissions (P14-1 RBAC); dashboards show actual execution data; reports distinguish passed/failed/skipped/blocked/inconclusive.

## Cross-browser regression

| Area | Result | Evidence |
|---|---|---|
| Chrome selection + automation | PASS | qa/browserChannelSelection + qa/browser tests green this audit; adapters untouched |
| Chrome CDP integration | PASS | existing CDP suites green |
| Safari selection + automation | NOT SUPPORTED (environment) | validate-safari-env.js: environment_not_available on Linux; code-level tests green; honestly reported |
| SafariDriver/WebDriver integration | PASS (code) / NOT SUPPORTED (live) | selenium-webdriver wiring intact; no remote macOS endpoint |
| Shared orchestration services | PASS | full orchestration suite 225 pass / 9 skip |
| Existing QA Run workflows | PASS | WFL rows + deployment validation 5/5 |
| Bug reporting + evidence management | PASS | bugFiling suites + P14 evidence integrity |

No working Chrome or Safari adapter was modified. One corrective change this
audit: `edge/channels.browser.test.js` EDGE-AVL-B01 hardcoded Edge version
literal replaced with a live-registry assertion (test defect, not adapter).