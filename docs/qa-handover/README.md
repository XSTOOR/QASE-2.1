# QASE QA handover · 16 December 2026

**Start from `XSTOOR/QASE-2.1` on `codex/qa-navigation-results`.** The QA code and tests are in [0bec89f](https://github.com/XSTOOR/QASE-2.1/commit/0bec89f58bad4818d776371ef3d8358149863eb4). Use the branch tip to include this guide and the test references. Record the full SHA of the checkout you actually test.

**The six-minute target is open.** The latest public run took 7:07.379. The gateway returned HTTP 402 for every JEV request. Restore JEV access before starting the timed trials. Local work on fixtures, UI, and login can proceed in parallel.

| What you need | File |
|---|---|
| Retest instructions, last results and remaining issues | [Validation record](validation.md) |
| The 68 check IDs and all 123 public navigation controls | [Reference inventory](reference.md) |
| Original team assignments and subphases | [December 12 plan](QASE-QA-build-and-demo-plan-2026-12-12.md) |
| Revised build, acceptance cases and demo plan | [December 13 plan](QASE-QA-plan-2026-12-13.md) |
| Sprint tasks and proposed owners | [December 14–18 workbook](sprint-2026-12-14-to-18.xlsx) |
| Earlier progress, runs and coverage | [December 14 snapshot](progress-2026-12-14.xlsx) |

The dated plans and workbooks preserve earlier estimates, assignments and branch references. Use this guide and the validation record for the latest results.

## Set up a clean checkout

Use Node 22 or 24 and npm. On Linux, install Playwright's system dependencies as needed. Run the following from a new directory.

```sh
git clone --branch codex/qa-navigation-results --single-branch https://github.com/XSTOOR/QASE-2.1.git
cd QASE-2.1
git rev-parse HEAD
npm ci
npm run install-browser
npm run release:verify
```

Run this focused suite with local fixtures. It includes the normal QA launcher, navigation, browser events, DOM interaction and animation tests, and simulated model failures. The detector subdirectory needs explicit paths when running individual tests.

```sh
node --test --test-concurrency=2 server/qa/navigationArrival.test.js server/qa/lateDialog.test.js server/qa/pageOrder.test.js server/qa/pageTools.test.js server/qa/scopedTools.test.js server/qa/articleNavigation.test.js server/qa/navigationIntent.test.js server/qa/browser.test.js server/qa/detectors/dynamicControls.test.js server/qa/detectors/animationIsolation.test.js server/qa/modelOutage.test.js server/qa/qa.test.js server/qa/detectors/faqSequence.test.js server/qa/detectors/faqTiming.test.js server/qa/detectors/frameTiming.test.js server/qa/detectors/publicFeedback.test.js server/qa/detectors/visualEvidence.test.js server/qa/deviceControls.browser.test.js server/qa/jevLauncher.browser.test.js
```

For the release suite run `npm run verify`. Check the [GitHub Actions workflow](https://github.com/XSTOOR/QASE-2.1/actions) against your full SHA for database, Redis, browser matrix and Docker results. After editing release files, run `npm run release:manifest` and review the manifest diff before committing. Use LF line endings. The release ID identifies a family of builds. Use the Git SHA to distinguish revisions.

## How the QA run works

1. The launcher saves the requested tests, access level, device and viewports. The reasoning model proposes the order of permitted checks. The engine enforces the saved scope during discovery, execution, retry and resume.
2. The engine tracks pages, checks and candidate findings. JEV chooses an eligible tool and section. QASE runs the browser actions through Playwright and inspects the DOM. A model decision alone earns zero passes.
3. Each control keeps its own expected and observed destination, status and evidence. A shared destination can be queued once while several controls still need independent clicks. A moved link needs a unique match before activation. An uncertain click must never be repeated automatically.
4. In eligible public runs, an available worker can prepare the next planned document while JEV completes a decision. Animation rechecks isolate measurements from screenshot work. A dialog dismissal is recorded separately from a new view.
5. The report links evidence to run and check IDs. A required check with inadequate evidence keeps coverage incomplete. On HTTP 402 the affected model backs off immediately while independent browser checks can continue.

| Area | Main entry points |
|---|---|
| Plan, queue, execution, deadlines | [planner](../../server/qa/planner.js), [engine](../../server/qa/engine.js), [executors](../../server/qa/executors.js) |
| Models, permissions and dispatch | [models](../../server/qa/models.js), [page tools](../../server/qa/pageTools.js), [scoped tools](../../server/qa/scopedTools.js) |
| Navigation and discovery | [navigation tool](../../server/qa/navigationTool.js), [destination review](../../server/qa/navigationIntent.js), [UI crawl](../../server/qa/uiCrawl.js), [late dialogs](../../server/qa/lateDialog.js) |
| Runtime and DOM checks | [browser](../../server/qa/browser.js), [interaction detector](../../server/qa/detectors/interactions.js), [timing](../../server/qa/animationTiming.js), [page audit](../../server/qa/detectors/page.js) |
| Evidence, verdict and presentation | [report](../../server/qa/report.js), [Results](../../public/qaEvidenceView.js) |

## Remaining build plan

Proposed owners follow the team plan. Assign a successor for integration and final sign-off when transferring Pushkaraj's tasks.

| Phase | Owner | Work and completion criteria |
|---|---|---|
| 0.1–0.2 · Align the build | Integration owner | Confirm the working SHA on each machine and Studio. Create topic branches from this branch. Exchange the base SHA, changed files, tests, and example run IDs. A deployed preview needs its own revision check. |
| 1.1–1.2 · Restore models | Mishal and gateway admin | Resolve the credit refusal, confirm JEV returns a valid tool choice and GLM returns a plan. Verify both using the same account configuration intended for testing. |
| 2.1–2.3 · Browser checks | Manoj | Repeat the moved-link, duplicate destination and wrong-link fixtures. Recheck the live About header, late dialogs, reduced motion, contrast and screenshot-free animation measurements. Compare actual viewports and runtime names with Results. |
| 3.1–3.3 · UI and independent review | Niharika | Match Plan and Results after refresh. Open per-control evidence and retry links. Reproduce Studio's covering layer and unnamed buttons before and after an authorized onboarding dismissal. Confirm expected behavior with the app owner. |
| 4.1–4.3 · Workflows and integration | Mishal and integration owner | Verify sign-in, search, forms and read-only permissions. On a disposable fixture, match one authorized save to its receipt and verify resume does not duplicate it. Check JavaScript exceptions and failed API requests in Findings after merging. Verify navigation-only scope and the selected viewport. |
| 5.1–5.3 · Timing | Integration owner | Measure browser execution, model wait, findings review and publishing. Investigate the 70-second summary timeout and the reduced-motion load timeout. Preserve every check and evidence link. Repeat three times on the same candidate. |
| 5.4–5.5 · Friday decision | Independent reviewer and merge owner | Recheck fixes on the final SHA, review CI and Docker, compare coverage against the inventory, and present the slowest result plus remaining gaps. |

The original schedule targeted integration on Wednesday December 16, testing on Thursday December 17 and retesting on Friday December 18. The gateway and Studio checks are open dependencies. Track shared QA/SQA/Founder page collection, saved-journey replay, physical devices and dedicated security evaluation separately.

## Merge and demo

For a divergent branch such as `Push-SQA`, review the entire branch difference with the merge owner. Commit `0bec89f` builds on earlier QA work at `23619a5`. Cherry-picking only the final commit can omit those prerequisites. Keep one implementation for viewport selection, retry, Results totals and browser comparison. Preserve the receiving branch's confirmed JavaScript/API reporting and test it with a seeded exception and an HTTP 500.

For the demo, enter a URL with a blank goal. Show the saved selection, a JEV decision, the browser action, and the evidence after refresh. Demonstrate the Contact → About error and its corrected version on a fixture. Finish with the three measured times, verified controls, outstanding gaps and exact SHA.
