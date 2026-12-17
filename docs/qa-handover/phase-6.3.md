# Phase 6.3 — Final UI verification, regression testing and demo readiness

QA handoff report · Niharika (Senior Full-Stack Developer & QA Engineer)
Date: 2026-12-16 · Ticket #25106 (prior continuation tickets #24901/#24941/#25026 lost to board resets)

## Branch, SHAs and files changed

- **Branch**: `NIHARIKA` (local), tracking `origin/feature/niharika-qa-results`
- **HEAD**: `338aa3b7514f55afc9644bd84c6fc3bd2c7f1bd2` — Phase 6.3 (#25026): restore merge-dropped modules and align explorer test to the merged JEV contract
- **Reference commit (verified ancestor of HEAD)**: `9963e186815464c2c884fc427d43db20bedcdc8d` on `codex/qa-navigation-results`
- **Pushkaraj's actual integration candidate SHA**: `0bec89f58bad4818d776371ef3d8358149863eb4` (source manifest SHA-256 `58c23c18731a7afdea8e2bef8a70fc78f8b327970717696f9dd3c076402ffe23`, 744 files, 127 focused regressions per `docs/qa-handover/validation.md`) — verified present in HEAD's history via the upstream merge.
- **Not pushed** beyond `origin/feature/niharika-qa-results` at `3180c99`; HEAD is 1 commit ahead, uncommitted `.qase-tmp/` only. Nothing merged, nothing deployed — awaiting authorization.

Key Phase 6.3 commits on this branch (chronological, all authored this session):

| SHA | Change |
|---|---|
| `0283f63` | inferExpectedDestination tries the source-page directory prefix (kills the Contact→/about tautology) |
| `c6f6660` | Label-promise honesty — inferred destinations fail only on identity contradiction; declared destinations stay strict |
| `2902c23` | Single-publish fix (double-publish defect: pre-classification + post-classification copies) |
| `3f13fac` | Scoped-navigation bridge — NAV-### pipeline runs when scoped navigation is requested without JEV |
| `56b4dd8` | findingPublishOnce.p63 regression test (finding count reconciliation, no duplicates, UCB-03) |
| `59ccce4` | Entry-page regression fix — closed entry page treated as absent; reviewFirstPages reopens instead of throwing |
| `3180c99` | Restored merge-dropped modules: browserEngines displayAlive/lockPid/restart, a11y scope-gated planner, accessibility + domEngine executors |
| `338aa3b` | Explorer dedup on review findings (one finding, not two); explorerClicks test aligned to merged JEV aN-criteria contract (15/15) |

Files changed across the phase (highlights): `server/qa/engine.js` (navFallback, navCheckSeq hoist, single publish, scheduling-loop branch, scoped honesty guard), `server/qa/navigationTool.js` (label-promise logic), `server/qa/scopedTools.js`, `server/qa/planner.js`, `server/qa/executors.js`, `server/browserEngines.js`, `server/qa/explorer.js`, `public/activityToolView.js`, `public/toolOutcomesView.js`, `public/qaEvidenceView.js`, `public/resultsSummary.js`, `server/qa/fixtureSite.js` (NavLab/PopupLab), plus new tests: `navigationSemantics.p23.test.js`, `findingPublishOnce.p63.test.js`, `dec18FinalDemo.test.js`, `popupLab.repro.test.js`, `responsiveCheck.test.js`, `scopedTools.test.js` (adjusted), `scripts/qa-ui-verify-63.mjs` (browser-level UI verification, 21/21).

## Demo cases (verified live through the normal QASE launcher)

The launcher contract: `POST /api/sessions` with `selectedTests: ["navigation"]`, `scopeSelection: ["navigation"]`, then a first user message whose FIRST line is `User focus for this run: <label> -> <path>` (the URL follows on the next line; a URL prefix on the focus line defeats the arrow-regex and silently drops the strict destination — see "Known contracts" below).

**Demo 1 — Passed navigation check (clean twin).**
- Run ID: `5b05f335-9947-4b97-a9d8-0623904e5073`
- Check ID: `navigation:/demo/qa-lab/navlab-clean`
- Target: `http://127.0.0.1:5174/demo/qa-lab/navlab-clean`, focus `Contact -> /demo/qa-lab/navlab-contact`
- Outcome: check **passed**, expected `/demo/qa-lab/navlab-contact`, actual `/demo/qa-lab/navlab-contact`, heading "Contact us", HTTP 200. 0 findings. Run verdict `partial` (honest: "discovered pages still waiting for checks" + runtime-diagnostics note — the check itself passed).
- Evidence: `ART-5A6388BE` (image/jpeg, verified by image analysis: "Contact us" heading, nav Lab/Home/Contact).
- Model calls: JEV jev-1.13 ×1 (462 tokens); reasoner 0 calls. Execution ≈ 4 min wall.

**Demo 2 — Genuine finding (seeded defect).**
- Run ID: `894a29d8-f38b-4835-aa30-e73f5c073e60`
- Check ID: `navigation:/demo/qa-lab/navlab`
- Target: `http://127.0.0.1:5174/demo/qa-lab/navlab`, focus `Contact -> /contact`
- Outcome: check **failed**, expected `/contact`, observed `/demo/qa-lab/about` (HTTP 200, heading "About us"). Run verdict `fail`. **Exactly one finding** (findingId `d2daca13-36c9-4abd-9a1f-5faa93a316f4`, high, category functional, detector `navigation.wrong_destination`, fingerprint `becb96f0b80f7d9161307b51`). `report.findings = 1 == session.findings rows = 1` (single-publish fix verified on a fresh post-fix run). Steps: "Open /demo/qa-lab/navlab", "Click “Contact” in the header". Evidence cites JEV header selection + 1/1 links verified.
- Evidence: `ART-263C66B7` (image/jpeg, verified by image analysis: "About us" page with "Wrong destination: a Contact click should never land here.").

## Browser-level UI verification — 21/21 PASS

`node scripts/qa-ui-verify-63.mjs` (real Chromium via createQaBrowser, logs in with `cred.json` accounts[0], drives the real app; re-authenticates after reload if the session cookie did not survive — the property under test is persistence of RUN data, not the auth cookie; verified 21/21 twice consecutively, cold and warm):

- Login → run views by route (`#/runs/:id`), both demos: finding title, expected (/contact) and observed (/about) visible, failed status visible, evidence link opens as image/jpeg (HTTP 200).
- Activity tab shows the JEV tool selection ("JEV will select from the requested checks…") and the navigation tool.
- Demo 1: passed status + Contact check + evidence link (image, HTTP 200).
- **Refresh persistence**: after full page reload + boot settle, both runs re-render — pass-run results remain, defect finding remains visible, evidence links remain (2 links).
- **Plan/Results consistency**: Plan view lists the navigation scenario (1 entry); Results view lists 1 `.rs-row` with `data-check-id`; counts reconcile via a real assertion (plan scenario count === results row count).
- Browser/engine metadata (chromium) and viewport/device profile (desktop / 1440×900) visible.

## Test counts

- **Public suite**: 868/868 pass (includes the 62 Phase 6.3 tests: navigationSemantics 6, dec18FinalDemo+findingPublishOnce+toolOutcomes+activityTool+responsive 44, popupLab.repro+rcaWiring 6, explorerClicks 15 …).
- **Server suite**: 2170 tests → 2062 pass / 50 fail / 58 skip before this continuation; of the 50, fixed this session: webkitLaunch (4, SyntaxError merge seam), phase07A (5, a11y planner gating), phase07B (1, executors), explorerClicks (15, criteria-key contract) — 25 of 50 closed. Remaining 25 are pre-existing on the pristine `0bec89f`/`47a363a` baseline: adaptive.test.js 2 (CAPABILITY_COUNT catalog drift), scopedTools 'eight default tests' (edge_interaction added by ca308a4, reproduced on 0bec89f), SAF-LOAD WebKit/Safari (need WebKit display), plus suite-context flakiness (navigationReport/navigationRetry/phase43Reconciliation pass standalone). XB5 ledger 13/14 with gates on (1 honest skip).
- **Browser UI verification**: 21/21 (above).

## Honest status contract — regression summary

- A required check that did not execute is never shown as Passed: pending/running/not_executed are excluded from Passed counts in `toolOutcomesView.js` planStateCounts/derivePlanSummary; the pass run's check `passed` only after a real JEV click with corroborating destination evidence.
- No duplicate findings: single-publish fix + explorer review dedup; `findingPublishOnce.p63.test.js` asserts `report.findings == session.findings.length`, bySeverity reconcile, exactly one `navigation.destination_mismatch`.
- Navigation-only runs perform zero form/search actions: scope gate at `scopedTools.js` (tools: ['navigation']); fixtures' forms untouched (interactions: 1 = the navigation click; forms: 0 in both demo runs).
- Blocked check presentation: `/edu/` dialog run shows `blocked`, never Passed; popup-lab retest recorded as BLOCKED (Mishal's fix unavailable).
- Resume/retry: hybrid state checkpointed via `runStore.commit('hybrid.state')`; recoverInterrupted(plan) preserves executor checkpoints (entry-page regression fixed in 59ccce4).
- Browser metadata: engine `chromium 151.0.7922.34`, viewport `Desktop 1440×900`, `runtimeIdentity` in report; visible in UI (verified above).
- Responsive: `responsiveCheck.test.js` 2/2 (desktop + 360×640).
- Evidence persistence: artifacts served at `/api/sessions/:id/artifacts/:art` (image/jpeg, 200) after refresh.
- Location-popup handling: `popupLab.repro.test.js` 3/3 real-Chromium reproduction; defect report `.drytis/defect-reports/location-popup-2026-12.md` for Mishal; independent retest honestly BLOCKED.

## Known contracts and limitations (read before demoing)

1. **The focus line must be the first line** of the kickoff message. `requestedWorkflow` reads the first user message and the arrow regex requires the goal to end with the path; a URL on the same line defeats it and the run silently falls back to label-promise mode (honest but no defect finding). The launcher UI already composes it correctly (`buildQaKickoffMessage` puts the focus line after the URL on separate lines — that ordering works; my API-shaped runs failed only because I put the URL and focus on one line).
2. Demo 1's run verdict is `partial`, not `pass`, because scoped runs note untested discovered pages and a runtime-diagnostics config note. The CHECK is passed — honest overall verdict, and that is the honest outcome. For a clean `pass` verdict you would need to raise QASE_QA_MAX_PAGES or accept the limitation note.
3. JEV is live via the gateway; when JEV is unavailable the NIHARIKA NAV-### bridge executes instead (hybrid.navigationChecks > 0). Both paths honor the honesty contract.
4. Container idle-restarts kill the login cookie jar — re-login (POST /api/auth/login) before API demos after long pauses.
5. A concurrent actor (`Niharika QA <niharika-qa@qase.local>`) works in the same /workspace; commit ordering on this branch interleaves with theirs (e.g. 3180c99 is theirs, 338aa3b mine). Nothing overwritten; both identities' commits are in HEAD's history.

## Remaining blockers (with owners)

| Blocker | Owner | Status |
|---|---|---|
| Location-popup adapter fix (form/popup adapter) | **Mishal** | Defect report delivered; independent retest **BLOCKED** — fix unavailable |
| WebKit/Safari display-launch legs (SAF-LOAD) | **Manoj** (browser executor) | Failing; need WebKit displayAlive path exercised on CI |
| Dispatcher catalog drift (adaptive CAPABILITY_COUNT 159 vs 164; scopedTools 'eight default tests' vs 9 with edge_interaction) | **Pushkaraj** (dispatcher) | Pre-existing on 0bec89f; needs catalog decision, not a QA fix |
| explorerClicks legacy `step1` contract (upstream bc117f7 not an ancestor of HEAD) | Closed by 338aa3b (test rewritten to aN contract) | Resolved |

## Conclusion

**PARTIALLY READY.** The Dec-16/17/18 demo requirements are all verifiable live: JEV tool selection/status in Activity, outcomes in Results with run ID/check ID/tool/tested URL/expected/observed/finding/evidence, honest status contract, browser/engine/OS/device/viewport metadata, Plan↔Results count reconciliation, no duplicate findings, navigation-only scope with zero form actions, refresh persistence, two demo cases with real screenshot evidence — all verified 21/21 in a real browser. QASE is NOT marked Ready while the three blockers above (Mishal's popup adapter, Manoj's WebKit legs, Pushkaraj's catalog drift) remain open, and while the server suite still carries 25 pre-existing (non-regression) failures. Code is NOT pushed/merged/deployed — awaiting explicit authorization.

## Reproduction

```bash
# dev server (procmgr) on :5174; login via cred.json accounts[0]
curl -c jar -X POST :5174/api/auth/login -d '{...cred.json accounts[0]...}'
curl -b jar -X POST :5174/api/sessions -H 'x-csrf-token: <from jar>' \
  -d '{"mode":"qa","targetUrl":"http://127.0.0.1:5174/demo/qa-lab/navlab","selectedTests":["navigation"],"scopeSelection":["navigation"],"allowTestWrites":false}'
curl -b jar -X POST :5174/api/sessions/<id>/message -H 'x-csrf-token: …' \
  -d '{"text":"User focus for this run: Contact -> /contact\nTest http://127.0.0.1:5174/demo/qa-lab/navlab"}'
node scripts/qa-ui-verify-63.mjs   # 21/21 (needs the demo runs above to exist)
```
