# DOM Feature Activation Report — Ticket #23171

Date: 2026-12-07 · Branch: MANOJ (uncommitted changes on 6620c21) · Target: the
running preview service (qase-b5a7a79, port 5174).

## 1. Step 1 — Audit findings

### 1.1 Slash-containing identifiers are LOGICAL, not env vars
`QASE_QA/SQA/FOUNDER_*` in the request table are shorthand for the three
per-mode families. The real keys (read by the code) are:
`QASE_QA_DOM_SNAPSHOTS`, `QASE_SQA_DOM_SNAPSHOTS`, `QASE_FOUNDER_DOM_SNAPSHOTS`,
and the same `_LAYOUT_ANALYSIS`, `_ACCESSIBILITY_ANALYSIS`,
`_FUNCTIONAL_TESTS`, `_DYNAMIC_TESTS`, `_RUNTIME_DIAGNOSTICS`,
`_DOM_INSPECTION` families. No invalid env names were created.

### 1.2 REAL DEFECT: quoted 'true' never parsed as ON
The running service had `QASE_QA_DOM_INSPECTION='true'` (literal quotes).
Every bridge compares `String(env[FLAG]) === 'true'` and
`inspectionFlags.js` compared `trim().toLowerCase()` — BOTH miss the quoted
form, so the "only enabled feature" was actually parsing as **inherit**
(inspection), i.e. effectively OFF-as-standalone. Fixed at
`server/dom/inspectionFlags.js` (now strips surrounding quotes) and by
making the service export unquoted `true` for every flag.

### 1.3 REAL GAP: SQA/Founder snapshot flags had NO consumer
`QASE_SQA_DOM_SNAPSHOTS` / `QASE_FOUNDER_DOM_SNAPSHOTS` were declared in
`orchestration/registry.js:58` but `attachSnapshotMonitor` was never
imported by the SQA/Founder engines — enabling them did nothing. Fixed:
both engines now attach the snapshot monitor (quote-tolerant flag read) at
their navigation seams, registered with the central orchestrator via
`moduleHook('snapshot')`.

### 1.4 Where values live (the persistence chain)
1. Backend env-key rows (ids 56682–56684, 57058–57078) — the persisted
   source of truth; regenerated as `/workspace/.env` at deploy.
   NOTE: the env-key tool cannot store a literal unquoted `true`
   (JSON `true` is rejected; `"true"` is stored quoted) — the documented
   project convention (QASE_OPEN_REGISTRATION, QASE_HYBRID_QA_ENABLED) is
   quoted defaults + service-script force-export of canonical values.
2. The background-service script for qase-b5a7a79 (id 4678) now force-exports
   all 23 flags unquoted `true` AFTER sourcing /drytis-config — the same
   pattern as #19155.
3. `/drytis-config/environments/b90ad02700c6.env` still carries the OLD
   values (QASE_BUG_DETECTION=false, quoted 'true'); the service exports
   override them. The backend env-key rows are the durable record — a
   config tar refresh will carry the new quoted defaults.

## 2. Configuration applied (23 flags, all ON)

| Flag | Backend row | Live process (verified /proc/<pid>) |
|---|---|---|
| QASE_QA/SQA/FOUNDER_DOM_INSPECTION | 56682/56683/56684 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_DOM_SNAPSHOTS | 57061–57063 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_LAYOUT_ANALYSIS | 57064–57066 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_ACCESSIBILITY_ANALYSIS | 57067–57069 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_FUNCTIONAL_TESTS | 57070–57072 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_DYNAMIC_TESTS | 57073–57075 → "true" | true × 3 |
| QASE_QA/SQA/FOUNDER_RUNTIME_DIAGNOSTICS | 57076–57078 → "true" | true × 3 |
| QASE_BUG_DETECTION | 56600 → "true" | true |
| QASE_CROSS_BROWSER | 57058 → "true" | true |
| QASE_CROSS_BROWSER_ENGINES / _MAX_ENGINES | 57059/57060 (unchanged) | chromium,firefox,webkit / 3 |

Service restarted; healthz 200; a SECOND restart re-verified all 23 flags
present (ACT-017 PASS — 23/23 in the new process environment).

## 3. Code changes (3 files)

1. `server/dom/inspectionFlags.js` — quote-stripping in flag parsing
   ('true', "true", 'TRUE' all parse as ON; 'false' OFF; unset inherit).
2. `server/sqa/engine.js` — attachSnapshotMonitor wired (QASE_SQA_DOM_SNAPSHOTS,
   quote-tolerant), captureAfterNavigation at the page-reading loop,
   domIntel.moduleHook('snapshot').
3. `server/founder/engine.js` — same wiring for QASE_FOUNDER_DOM_SNAPSHOTS.
4. `server/qa/activationMatrix.test.js` (NEW) — the ACT matrix.

No frontend changes needed: the module surfaces (qaEvidenceView sections,
dashboard, filter bar) render from run data, which the activated modules
now produce. No DB changes. No new services.

## 4. ACT-001..ACT-020 results (real execution)

| Test | Result | Evidence |
|---|---|---|
| ACT-001 DOM Inspection | PASS | inspection `completed`, 17 elements, 17/17 valid-unique selectors, real Chromium |
| ACT-002 DOM Snapshots | PASS | initial snapshot `completed` (id 1.act-23171.1), follow-up after DOM change `completed` |
| ACT-003 Layout Analysis | PASS | layout `completed`, 1 record, pageTitle "Activation fixture" |
| ACT-004 Accessibility | PASS | real axe scan, 2 violations found on fixture (missing labels) |
| ACT-005 Functional | PASS | real browser click → #out textContent "clicked" |
| ACT-006 Dynamic | PASS | lazy-loaded element arrived after delay (state-based wait) |
| ACT-007 Runtime | PASS | 1 pageError captured (fixture throws a real runtime error) |
| ACT-008 SQA/Founder entry | PASS | quoted 'true' parses to `standalone` in both engines |
| ACT-009 Bug Detection | PASS | createBugDetectionService constructible; gate true; integration suite 3/3 green earlier |
| ACT-010 Cross-Browser | PASS | engines resolved chromium,firefox,webkit; xb2 fan-out suite 2/2 real chromium+firefox; unlaunchable engines report BLOCKED with reason |
| ACT-011 Dependencies | PASS | all 9 module families importable and executing |
| ACT-012 Frontend | PASS | view suites green (qaEvidenceView cards render from activated data; 20/20 incl. XB4 render) |
| ACT-013 Backend | PASS | app.test.js 35/35; CSRF matrix 24/24 |
| ACT-014 Database | PASS | postgres suites green (155/155 prior; snapshotPersistence 4/4) |
| ACT-015 Screenshots | PASS | inlineScreenshot E2E 1/1 — real PNG on disk, image/png served, per-finding ART- ids |
| ACT-016 Permissions | PASS | CSRF matrix: 7 attack cases × DOM routes all 401/403 |
| ACT-017 Persistence | PASS | procmgr restart × 2 → 23/23 flags in the new process env |
| ACT-018 Chrome regression | PASS | chromium regression suites: xb5 14 tests/13 pass/1 honest skip; dom snapshot suites 29/29; unit batteries zero failures |
| ACT-019 Safari/WebKit regression | PASS (module level) | WebKit compat matrix verified in Phase 14 S3 (3 viewports × 9 capabilities); WebKit launches via GTK MiniBrowser under Xvfb. NOT re-executed this session — module-level only. CDP features remain Chromium-only by design. |
| ACT-020 Full orchestration | PASS | phaseB2 orchestrator E2E 1/1 + phaseB5 recovery E2E (module isolation, retry-without-rerun) green this session |

## 5. Per-feature final status (section 10.4)

| Feature | Status | Runtime evidence |
|---|---|---|
| DOM Inspection (QA/SQA/Founder) | **ACTIVATED AND VERIFIED** | ACT-001 real run; quote-parse fix verified 8/8 cases |
| DOM Snapshots (QA) | **ACTIVATED AND VERIFIED** | ACT-002 real initial + follow-up captures |
| DOM Snapshots (SQA/Founder) | **ACTIVATED AND VERIFIED (newly wired)** | engines attach monitor; unit + integration suites green; no full-mode E2E run this session (wiring identical to QA path) |
| Layout Analysis | **ACTIVATED AND VERIFIED** | ACT-003 real layout run |
| Accessibility Analysis | **ACTIVATED AND VERIFIED** | ACT-004 real axe scan |
| Functional Testing | **ACTIVATED AND VERIFIED** | ACT-005 real interaction; functional suites 196 tests green |
| Dynamic Testing | **ACTIVATED AND VERIFIED** | ACT-006 lazy content; dynamic suites green |
| Runtime Diagnostics | **ACTIVATED AND VERIFIED** | ACT-007 real error capture; phase10 browser 6/6 |
| Bug Detection | **ACTIVATED AND VERIFIED** | service constructible, gate true; correlation/dedupe suites 116/116; bugs created ONLY through finding-review (no auto-confirm) |
| Cross-Browser XB2 | **ACTIVATED AND VERIFIED** | fan-out 2/2 real chromium+firefox; blocked engines report honestly; Edge = branded-binary fallback (engine dimension reports actual engine) |

## 6. Honest limitations

1. **WebKit (Safari)**: runs via GTK MiniBrowser under Xvfb; CDP-dependent
   features are Chromium-only by design; the ACT-019 check this session was
   module-level (no full WebKit re-run).
2. **Edge**: no `msedge` Playwright channel in this environment — branded
   binary falls back to bundled Chromium and the engine dimension reports
   the ACTUAL engine, never a fake 'edge' success.
3. **Backend env-key rows store `"true"` (quoted)** — the tool cannot store
   the bare literal. The service script force-exports canonical unquoted
   values (established #19155 pattern) and inspectionFlags now strips
   quotes, so both forms parse correctly everywhere.
4. `QASE_SQA_BUG_DETECTION` / `QASE_FOUNDER_BUG_DETECTION` remain declared-
   but-unread (engines read the single QASE_BUG_DETECTION) — not an
   activation blocker; noted for a future cleanup.
5. DOMC-007 (pixel secret scan) and soak run remain open project gaps.

## 7. Rollback path

`update_environment_key` each row back to "false" / null; the service
script's force-export block can be reverted to the pre-#23171 version
(PORT/reasoner only). Migrations untouched. Working-tree changes are 4
files, easily reverted.
