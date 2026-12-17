# REQUIRED PROMPT C — Phase C1: Consolidated Defect Investigation List

> **C3 root-cause update:** DOMC-001/005 root cause CONFIRMED as the node --test runner
> file-level timeout boundary — a controlled experiment with three trivial 180 s-sleep
> tests and ZERO application code reproduced the identical failure signature. The engine
> is exonerated. DOMC-002 root cause CORRECTED after deeper CDP timing: the ~383 s test
> duration is TWO full engine runs by design (~187 s each, silent observe-stage work,
> clean teardown); the GC-polling worst case was real but measured at only ~1 s and was
> never the dominant cost. A bounding fix was still applied (1200 ms per-command timeout
> + 25 s sampling deadline). Full analysis: docs/dom-engine-promptc-rootcause.md;
> reproduction evidence: docs/dom-engine-promptc-reproduction.md.

**Ticket #22996.** Read-only investigation at MANOJ @ 1d9e3df (clean tree,
no code modified). Sources: (1) all prior phase reports on disk
(`docs/dom-engine-*.md`, incl. all six Prompt B documents), (2) the
project memory (`/workspace/.drytis/memory/`), (3) **fresh test
batteries executed this session** to observe current reality rather than
historical claims, (4) service logs under `/var/log/services/`.

## Fresh execution record at 1d9e3df (evidence for the statuses below)

| Battery | Result |
|---|---|
| domIntelligence + orchestration | 120 tests, 116 pass, 0 fail, 4 gated skips |
| dom/ sweep | 363 tests, 324 pass, 0 fail, 39 gated skips |
| dynamic + functional + runtime + layout + accessibility + security + postgres | 851 tests, 709 pass, 0 fail, 142 gated skips |
| app + auth + tenancy + matrix + qaScopeCatalog | 72/72, 0 fail |
| qa/engine.integration.test.js — full file | 4 tests: 3 pass, 1 cancelled — 'Promise resolution is still pending but the event loop has already resolved'; run exceeds 120 s |
| qa/engine.integration.test.js — each test individually via --test-name-pattern (all 4) | **4/4 pass** ('entry result', 'reasoner and JEV', 'both models fail', 'user stop') |
| qa/bugFiling.integration + bugFilingDup.integration (combined, one process) | **3/3 pass** in 384 s (no deadlock — see DOMC-002) |
| qa/explorerClicks.integration | 15/15 |
| qa/adaptive.integration | 3 tests, 2 pass, 1 cancelled ('Promise resolution still pending' — same signature as DOMC-001) |

**Zero assertion failures anywhere.** Every "fail" candidate below is a
hang/cancelled signature or an honest limitation — none is a failing
assertion.

## Consolidated defect list

Per-defect required fields are given inline. Project ID refers to the
single-project tenant (QASE-2.1 project 55555555-… per phase14s4
harness); test-run/execution IDs are the ephemeral fixture-run IDs from
the reproduction logs.

---

### DOMC-001 — qa/engine.integration.test.js full-file run hangs (1 test cancelled)
- **Title:** engine integration suite cancels its last test when run as one file
- **Affected Phase:** QA engine (pre-DOM core; observed since Phase B1, proven pre-existing via git-stash on clean base 15c30fd)
- **Affected Module:** server/qa/engine.js integration harness (test file orchestration, not engine logic)
- **Project ID:** n/a (local test harness) · **Test Run ID:** fixture-run (ephemeral) · **Execution ID:** n/a
- **Error Message:** 'Promise resolution is still pending but the event loop has already resolved' + node --test 'Interrupted while running' after ~120 s
- **Failure Timestamp:** first observed 2026-12-05 ~13:00Z (Phase B1); reproduces 2026-12-05T14:5xZ
- **Failure Frequency:** Deterministic on full-file run; never on individual test runs
- **Severity:** Medium (test-harness usability; zero production impact — engine logic verified by 4/4 individual passes)
- **Priority:** P3 (per prompt ordering: test infrastructure, below module defects)
- **Current Status:** Open — candidate for C5 fix (root-cause in C3: likely multiple full engine runs in one process share an unsettled timer/handle; same signature in qa/adaptive.integration.test.js)

### DOMC-002 — bugFiling 'duplicate guard' test takes ~383 s (was mis-classified as a stall)
- **Title:** extreme duration in bugFilingDup integration test, not a deadlock
- **Affected Phase:** Bug detection/filing (Phase 11 integration)
- **Affected Module:** server/qa memory executor + CDP HeapProfiler/Runtime.getHeapUsage polling during real engine runs
- **Project ID / Test Run ID / Execution ID:** fixture runs (CDP sessions cdp-8cw66217/pt56xhhi/l0qkk0bl in this session's log)
- **Error Message:** none — passes; duration_ms 382,887 for one test; combined 2-file run now completes (383,976 ms) where earlier sessions reported a stall
- **Failure Timestamp:** historical reports B1–B8; fresh run 2026-12-05T14:5xZ COMPLETED
- **Failure Frequency:** every run (duration, not failure); Intermittently-Reproduced as a *stall* under earlier session conditions
- **Severity:** Low (test-duration only; cleanup verified healthy — sessions detached, browser closed, no leaks)
- **Priority:** P10 (performance/usability of tests)
- **Current Status:** Open — reclassified from 'hang' to 'extreme duration'; C3 to confirm the polling loop is the cost driver and C5 to decide the smallest safe fix (bounded polling interval) or document as accepted duration

### DOMC-003 — A5 engine-level retry wiring not implemented (retry verified only at orchestrator layer)
- **Title:** withRecovery/retry semantics are exercised by the orchestrator's own tests, but no production engine caller invokes orchestrator retry of a failed module
- **Affected Phase:** Prompt A A5 (central orchestration) / Prompt B criterion 15
- **Affected Module:** server/domIntelligence/orchestration/manager.js runModule (G3: zero production callers)
- **Error Message:** none (missing functionality, not an error)
- **Failure Timestamp:** identified in Prompt A recon; confirmed at 1d9e3df
- **Frequency:** structural — always
- **Severity:** Medium (feature gap; retry itself works and is tested at its own layer)
- **Priority:** P3 (orchestration)
- **Current Status:** Open — C3/C5 scope decision: wire a minimal, guarded engine caller or record as documented limitation requiring a feature request

### DOMC-004 — Firefox full-phase verification gap
- **Title:** phases 03–11 engine-neutral code has zero Firefox execution evidence (connection layer + S3 matrix verified only)
- **Affected Phase:** 03–11
- **Affected Module:** all DOM modules on the Firefox engine path
- **Error Message:** none — unexecuted, therefore NOT a software defect (per Prompt C rule: unexecuted ≠ defect)
- **Severity:** n/a — **verification gap, not a defect**
- **Priority:** P9 (verification work)
- **Current Status:** Open verification item — no code fix applicable until a Firefox failure is actually observed

### DOMC-005 — qa/adaptive.integration.test.js cancels 1 of 3 tests (same signature as DOMC-001)
- **Title:** adaptive integration suite leaves pending promise resolution on full-file run
- **Affected Phase:** QA engine core (pre-DOM)
- **Affected Module:** server/qa adaptive engine harness
- **Error Message:** 'Promise resolution is still pending but the event loop has already resolved'; 1 cancelled
- **Timestamp:** observed this session 2026-12-05T14:5xZ
- **Frequency:** deterministic on full-file run (2/3 pass + 1 cancelled)
- **Severity:** Medium (same harness class as DOMC-001)
- **Priority:** P3
- **Current Status:** Open — group with DOMC-001 for shared root cause

### DOMC-006 — Long-duration soak testing not performed
- **Title:** browser stability during multi-hour execution unverified
- **Error Message:** none — unexecuted scope
- **Severity:** n/a — **verification gap, not a defect**
- **Current Status:** Open verification item (documented in B6; no fix applicable)

### DOMC-007 — Pixel-level screenshot secret scanning not implemented
- **Title:** redaction pipeline covers text/DOM/URL content, not screenshot pixels
- **Affected Module:** evidence/redaction pipeline
- **Error Message:** none — documented limitation (Phase 14 S1 + B7)
- **Severity:** Low
- **Priority:** P8 (evidence)
- **Current Status:** Open — accepted limitation; would be a feature (OCR scan), not a localized defect fix

### Already fixed and verified during Prompt B (recorded, not re-opened)
- **DOMC-F01** axe-core path resolution (cwd vs module dir) — a11y engine degraded to 'partially completed' in test environments. Fixed; verified 5/5 + sweeps. **Status: fixed-verified.**
- **DOMC-F02** moduleCompleted/moduleHook double-execution guard absent (DOM-E2E-025). Fixed; verified. **Status: fixed-verified.**
- **DOMC-F03** evidence-store save failure still counted as persisted artifact (DOM-E2E-023). Fixed; verified. **Status: fixed-verified.**
- **DOMC-F04** moduleHook guard used wrong step's status. Fixed; verified 30/30. **Status: fixed-verified.**

## Failed / blocked / partial / skipped module inventory (Prompt B Phase 01 item 4)

- **Failed modules:** none — zero assertion failures across 1,043+ fresh tests.
- **Cancelled (harness signature):** engine.integration (1), adaptive.integration (1) — DOMC-001/005.
- **Partially completed (honest engine statuses by design):** large-DOM inspection (20,000-node cap, remainder reported); orchestrator partial status where module work is a no-op in a harness.
- **Skipped:** all browser-gated skips (QASE_RUN_BROWSER_TESTS / Firefox flags) — not defects.
- **Incomplete integrations (functional gaps, not failures):** DOMC-003 (A5 wiring), DOMC-004 (Firefox verification), DOMC-006 (soak), DOMC-007 (pixel scan).

## Counts (initial, subject to C2 reproduction + C3 RCA)

| Metric | Count |
|---|---|
| Defects identified (open) | 7 |
| Fixed-verified (prior, recorded) | 4 |
| Verification gaps (not defects) | 3 (DOMC-004, 006, +07 counted as Low defect) |
| Critical | 0 |
| High | 0 |
| Medium | 3 (DOMC-001, 003, 005) |
| Low | 4 (DOMC-002, 007 + recorded F-items excluded) |

**Honest headline: no Critical or High defects exist at 1d9e3df.** The
engine's fresh full battery is green (0 assertion failures); the open
items are harness hangs, one feature gap, and verification scope — each
carried forward to C2 reproduction with evidence.
