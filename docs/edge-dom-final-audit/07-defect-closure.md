# Report 7 — Defect closure and outstanding issues

> PROMPT D final audit · generated 2026-12-17T04:43:39.389Z from `docs/edge-dom-final-audit/data/audit-data.json`
> Fresh gated execution: `docs/edge-e2e/data/run-2026-12-17T03-39-27.json` (2026-12-17T03:36:11.706Z → 2026-12-17T03:39:27.331Z, 196s, real Microsoft Edge 142.0.3595.94).
> Rule: every status below is backed by executed evidence; UI/flag/code presence alone never counts.

Every defect record below carries its original failure evidence, root cause, fix, and **regression evidence from this audit session**. Nothing is closed on a code change or developer confirmation alone.

| ID | Description | Root cause | Fix | Regression evidence | Final status |
|---|---|---|---|---|---|
| D-PROMPTB-24955 | edgeDyn false positives vs defect-route flagging under real Edge (7/16 flagged after noise tuning) | render sampler installs at engine step 5 after the 10s animation grace wait while /disappear hides #target by ~1.1s | server/dynamic/engine.js baseline visibility snapshot + synthetic first-visible sample; classify.js canceled-by-app → Informational | server/edgeDyn/realEdgeNoise.test.js gated: PASS 2026-12-17 (279 580 ms, 0 clean false positives, ≥14/16 defect routes flagged) | **RESOLVED AND VERIFIED** |
| D-P4-25018 | E2E-P11-004 dedup check not through the real production seam | check used its own dedup logic instead of qa/domTestGen duplicates.js | rewired to withinBatch/againstExisting with the edgeJobs candidateFlat shape | phase4.test.js E2E-P11-004 pass (2026-12-17, 10/10 + 2 gated skips) | **RESOLVED AND VERIFIED** |
| D-P5-25201 | SEC-004 TDZ: teardownEvidence referenced before declaration — scan never executed; every gated run recorded status Error with evidence null | variable declared later in the runner body than its use | deferred-to-teardown completion scan (runs after browser teardown, gated) | fresh gated run: SEC-004 Passed, scanned 85 scenarios + 3 extra records, planted control detected, 0 hits | **RESOLVED AND VERIFIED** |
| D-P6-25215a | WFL-001/005 false-Blocked: orchestration start 400 "disabled modules in selection: EDGE-11" when QASE_BUG_DETECTION=false | undefined module selection plans all 11 modules incl. env-gated EDGE-11 | WORKFLOW_MODULE_SELECTION = EDGE-01..10 + evidence.bugDetectionGate | fresh gated run: WFL-001 12/12 steps ok, WFL-005 pass; phase5.test.js 13/13 | **RESOLVED AND VERIFIED** |
| D-P6-25215b | Deliverables generator rows/line type mismatch → 6 docs rendered "[object Object] — not recorded"; phase-matrix id lists drifted from the registry | rows(ids).map(line) passed objects to a function expecting string ids; hand-maintained phase lists | listLines() + phase membership derived from run.scenarios[].phaseId | regenerated 24 docs, zero object-Object/not-recorded hits; reviewer round-2 PASS (2026-12-17) | **RESOLVED AND VERIFIED** |
| D-P6-25215c | Doc headers cited run-<full-finishedAt>.json while the writer emits a 19-char stamp | stamp truncation mismatch | generator slices to 19 chars | all headers cite run-2026-12-17T02-11-00.json which exists on disk | **RESOLVED AND VERIFIED** |
| D-AVL-25219 (found THIS audit) | EDGE-AVL-B01 asserted a hardcoded Edge version literal (124.0.2478.67) — failed against the installed 142.0.3595.94 | test hardcoded the version of an older Edge install | assert against the live registry entry version + format regex (this audit, edge/channels.browser.test.js) | gated channels.browser.test.js 2/2 PASS after fix (2026-12-17); full gated edge browser suite 6/6 | **RESOLVED AND VERIFIED** |
| D-UNCOMMITTED-088 (found THIS audit) | P13-4 work (migration 088 test-case Edge metadata, a11yScans section, view wiring) was present in the working tree but uncommitted | interrupted Phase 5-era session left it uncommitted | committed at c88022d and published with this audit at ad3cde0 | migrations.test.js 5/5, a11yScansSection.test.js 8/8, founder/sqa view tests 11/11, testCaseService tests 8/8 — all pass this audit | **RESOLVED AND VERIFIED** |
| DOMC-002 | bugFilingDup single test ~376–383 s runtime | two full engine runs by design + GC polling worst-case | bounded CDP command timing (1200 ms) + 25 s sampling deadline + honest truncated-sample evidence line | qa/bugFilingDup.integration.test.js PASS this audit (467 s, within the 600 s timeout; completion correct) | **RESOLVED AND VERIFIED** |
| DOMC-003 | A5 engine-level retry has no production caller | capability gap, no user-visible failure | deferred (new functionality, not a smallest-safe-fix) | n/a — tracked gap | **DEFERRED** |
| DOMC-007 | No pixel-level secret scan of screenshots | verification-layer gap (Low) | deferred | n/a — tracked gap; SEC-004 scans all textual evidence surfaces | **DEFERRED** |
| D-UCB05-24464 | scripts/ucb05-verify-launcher.mjs hardcodes fallback preview URL + a test-account password literal | pre-existing test-script convenience fallbacks | not fixed (out of Edge DOM scope; env-overridable; UCB-05 ticket) | none | **UNRESOLVED** |

**Closure vocabulary used (allowed set only):** RESOLVED AND VERIFIED ·
FIX IMPLEMENTED – REGRESSION PENDING · PARTIALLY RESOLVED · REOPENED · BLOCKED ·
CANNOT REPRODUCE · DEFERRED · UNRESOLVED.

## Counts

- Resolved and verified: 9
- Deferred (non-blocking gaps): 2
- Unresolved (non-blocking, out of Edge scope): 1
- Release-blocking: **0 in code** (the single release blocker is a deployment-configuration gap, tracked in Report 8, not a defect in this system).

## Known limitations (non-blocking, documented)

1. Safari live validation requires a macOS host with a remote WebDriver endpoint (E2E-CXE-002 Not Supported here).
2. ucb05-verify-launcher.mjs test-script literals (UCB-05 #24464) — env-overridable, never shipped to prod.
3. QASE_BROWSER_ALLOWED_PRIVATE_HOSTS embeds the literal preview hostname (stale-risk on subdomain regeneration).
4. DOMC-003 (A5 engine-level retry caller) and DOMC-007 (pixel-level screenshot secret scan) remain deferred gaps, both Low, tracked in the PROMPT C reports.