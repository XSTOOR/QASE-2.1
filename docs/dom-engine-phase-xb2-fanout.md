# Phase XB2 — Cross-Engine Execution Fan-Out (#23154)

## What was built

One QA session can execute the DOM Intelligence detection suite on more than one
engine. The primary run executes exactly as before on the selected engine; after
the primary report is built (and before it is committed), a fan-out coordinator
runs one sub-execution per ADDITIONAL engine.

### New module: server/qa/crossBrowserFanout.js
- `resolveCrossBrowserEngines(env)` — engine list from
  `QASE_CROSS_BROWSER_ENGINES` (default `chromium,firefox,webkit`), invalid ids
  dropped, bounded by `QASE_CROSS_BROWSER_MAX_ENGINES` (default 3, bounded 1..3).
- `createCrossBrowserFanout({ session, env, engineRegistry, runCycle, onCandidates })`
  — `enabled` only when `QASE_CROSS_BROWSER === 'true'` AND >1 engine
  configured; otherwise `execute()` is a no-op and single-engine runs are
  byte-identical.
- `execute(primaryEngineId, signal)` — sequential per-engine sub-executions
  (one browser at a time; the QA process already owns one live browser),
  each fully isolated: an engine failure or unavailability never aborts the
  others. Hard sub-execution row cap 8.
- Sub-execution row: `executionId` (`xb-<engine>-<hex>`), `sessionId`,
  `engine`, `status` (blocked | running | completed | failed), `reason`,
  `runtimeFacts` (real browser version/viewport/DPR/capturedAt — `null` for
  blocked engines, never fabricated), `cycles`, `startedAt`/`finishedAt`.
- Engines that cannot run are honestly BLOCKED with the real registry reason
  (e.g. WebKit without a display); failing cycles are FAILED with the first
  error line, bounded to 300 chars.

### Engine wiring (server/qa/engine.js)
- The fan-out runs in the publish stage after `session.report = report` and
  before the report commit, so one report carries the sub-execution rows:
  `report.crossBrowser = { engines, subExecutions }`.
- Each engine's cycle reuses the SAME QA browser layer (`createQaBrowser`) and
  the REAL DOM inspection engine (`runDomInspection`) as the primary run — no
  duplicate screenshot/detection services.
- `state.coverage.engines` gains one entry per sub-execution.
- A fan-out failure is a limitation note, never a run failure.

### Env keys (backend-registered, ids 57058–57060)
- `QASE_CROSS_BROWSER` — master flag, default `false` (OFF).
- `QASE_CROSS_BROWSER_ENGINES` — comma-separated engine ids.
- `QASE_CROSS_BROWSER_MAX_ENGINES` — bounded 1..3.

### API + frontend
- `GET /api/sessions/:id/qa-evidence` now serves `crossBrowser` (engines +
  sub-executions) when the run recorded any.
- `public/qaEvidenceView.js` renders a "Cross-browser executions (N)" card:
  per-engine row with real browser version, viewport, inspected-element count,
  honest blocked/failed reason. Absent for single-engine runs. QASE theme CSS
  in `public/qaEvidence.css` (`.qe-phase-list`, `.qe-phase`, `.qe-phase-badge`).

## Verification (real execution, no mocks)
- `server/qa/crossBrowserFanout.test.js` — 9/9 unit (gating, isolation,
  BLOCKED/FAILED honesty, abort, limits, engine dimension).
- `server/qa/xb2.fanout.browser.test.js` — 2/2 REAL browsers:
  BUG-018 proven: chromium primary + firefox additional on the real QA Lab
  fixture — real Firefox 153 launch, real `runDomInspection` (41 elements),
  real runtime facts; WebKit honestly BLOCKED with the real registry reason.
- `server/qa/xb2.engineWiring.test.js` — 3/3 engine wiring contract.
- `public/qaEvidenceView.xb2.test.js` — 3/3 production view card rendering.
- Regression battery (all zero failures): browser/connection suites 43,
  findings/correlation/dedupe/XB1 35, domIntelligence 86, dom 25, frontend
  views 20, bugDetection + phase12 112, app.test 35, dom orchestrator/planner
  31, orchestration 30, phaseB2 E2E 1/1 (real browser).

## Honest limitations
- The first-cut additional-engine cycle runs the inspection cycle; functional/
  dynamic/layout detector cycles per additional engine arrive with XB3 gap-fill
  (candidates currently flow via `onCandidates` → `addCandidates`, empty in
  this cut).
- Sequential engine execution (no parallel launches) — deliberate resource bound.
- The fan-out is disabled by default everywhere; no production run changes.
