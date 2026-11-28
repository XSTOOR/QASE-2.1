# Phase 4.5 — QA workflow integration (non-invasive)

Branch: MANOJ. Wires the monitor into QA/SQA/Founder run modes without altering workflows.

## Goal
The snapshot monitor observes run execution through existing seams only: capture initial at run start, capture after actions via the explorer's `onStep` hook (engine.js:755-762 — receives {name, args, url, line, thought} after every acting tool), capture after navigation via openPage. Unexpected changes flow to the existing findings candidate path WITHOUT auto-failing tests or creating duplicate bug reports.

## Files
- NEW `server/dom/snapshotBridge.js` — `attachSnapshotMonitor(engineHooks, { monitor, policy })`:
  - Wraps (never replaces) the existing seams: initial capture piggybacked on the run-start activity; per-action capture from onStep events filtered by the policy's capture triggers (navigation/click/type/select/menu/SPA-route — the explorer tool names map directly); test-step context pulled from the current scenario/unit metadata for the classify context.
  - Unexpected-change surfacing: at the end of a scenario (or the configured report interval), the latest diff report's unexpected/uncertain entries become **observation records** appended to the existing evidence bundle (saveEvidenceBundle precedent, localServices.js:388) — NOT auto-created findings and NOT auto-fails. If a finding already exists with the same fingerprint (findings.js candidate/fingerprint dedup, sha256), the observation references it instead of duplicating (Req 4: "Do not automatically create duplicate bug reports").
  - Test outcome untouched: the QA engine's own validation decides pass/fail; the bridge only records.
- MODIFIED (minimal, additive only): `server/qa/engine.js` — one seam: instantiate the monitor + bridge when DOM snapshots are enabled (config-gated, default off in this phase so no run behavior changes without opt-in); dispose with the run. NO loop, stage, or executor logic changes. If a truly non-invasive injection point exists (executorContext engine.js:588), prefer it over touching engine.js internals.
- SQA/Founder: same bridge attaches to their engines (same stage-machine shape per recon) — config-gated, default off. If their engines lack an onStep-equivalent, the monitor still captures initial + explicit checkpoints; per-action capture is QA-mode-only and documented as a limitation.

## Acceptance criteria
- [ ] A QA run with snapshots enabled produces: initial snapshot, action-triggered snapshots, diff reports — all visible in the run's history — with zero changes to run outcomes (same pass/fail as without the monitor).
- [ ] No duplicate observations for a repeated change (fingerprint dedup against existing findings + within-run observation dedup).
- [ ] Monitor disposed at run end; no leaked CDP sessions or listeners across two consecutive runs (test).
- [ ] Default-off config: existing runs byte-identical in behavior (no capture, no storage writes).
- [ ] SQA/Founder runs unaffected (config off or initial+checkpoint only).

## Edge cases
- Explorer emits onStep for non-acting tools (scroll/press) → filtered by the policy trigger list.
- Scenario failure mid-run → snapshots retained (never cleanup-on-failure) for investigation.
- The run navigates to an external origin → cross-document guard already prevents fabricated diffs; capture continues honestly.
