> Historical planning document. Use the [current handover](README.md) for the branch, test results and remaining work.

# QASE QA team plan · 12–18 December 2026

**Finish the integrated QA build by Wednesday, 16 December. Use Thursday and Friday for testing, fixes, and retesting. Target a tested build and demo handoff by Friday, 18 December, India time.**

The team agreed to propose Friday to Abhishek. The transcript records his request for a clear deadline within the week. The individual assignments and internal checkpoints below are proposed from the team’s existing responsibilities.

## What Wednesday’s build must do

Starting with one URL, QASE maintains three lists: URLs to visit, features to test, and issues to verify. For each page, live JEV selects a predefined tool and section from the permitted scope. The tool owns the browser steps and captures the result. Newly discovered URLs return to the main queue. Repeated links and shared navigation are deduplicated. Where interpretation is needed, the tool groups observations and screenshots for model review.

The build covers navigation, form validation, scrolling, and layout on the available selected runtimes. Results identify what actually ran, the expected and observed outcomes, and the evidence. The transcript places parallel execution across multiple devices in one session later in the roadmap. Record that separately, along with any physical-device coverage still to qualify.

## Owners and handoffs

### Working across Drytis Studio, local checkouts, and other AI tools

**Verified QA base for parallel development.** Use [`b1c132eb1ebf6b5044ccf476945d15e00cb53a52`](https://github.com/XSTOOR/QASE-2.1/commit/b1c132eb1ebf6b5044ccf476945d15e00cb53a52) on `XSTOOR/QASE-2.1`, branch `codex/qa-navigation-results`. This contains Full Review, the navigation and Plan/Results fix at `9963e18`, the patched dependencies and the device, database and launcher qualification fixes. [GitHub CI and Docker passed](https://github.com/XSTOOR/QASE-2.1/actions/runs/48978325047). The `Push-SQA` tip `11e62e4` has diverged. Review work from that branch as scoped patches.

**Dec 12 local JEV checkpoint.** Probe `7b13555b-e4f1-4de8-838e-610daa39372d` used one live JEV decision. JEV selected header navigation. The local fixture adapter clicked “Contact us” in Chromium and recorded HTTP 200, heading “About us”, actual path `/about` and expected path `/contact`. The shared queue accepted the destination once. This prototype is local. Monday’s check still needs the normal launcher, Manoj’s executor and linked Results.

For the navigation handoff the controller passes `runId`, `checkId`, `sourceUrl`, `tool` and `section`. The adapter returns the same run and check IDs with `label`, `expected`, `actual`, `heading`, HTTP `status`, `verdict`, the screenshot reference and `discoveredUrls`. JEV chooses the section. The executor verifies the outcome.

**Shared team base still pending Studio verification.** The current Studio commit and any Studio-only edits must come from the workspace owner. The eight local detector edits in our checkout also need a separate commit before other teammates can use them. For now, the GitHub commit above is the reproducible base. Record any change to the shared base in the team group.

At kickoff each person sends their environment, repo and branch, current commit (or “preview only”), and whether they can export code. Pushkaraj and Mishal compare the integration checkout with the Studio version and identify any local-only fixes. Share the chosen base commit, an accessible checkout or private source bundle where appropriate, and one example input and expected output. Until then the integration revision is pending.

| Access a teammate has | What they can deliver immediately | How it enters the shared build |
|---|---|---|
| Shared base in Git or imported into Studio | A change to their assigned module and its regression test | Return the branch or patch, base commit, and test command. Pushkaraj applies it and runs the check in the integration checkout. |
| Different code version, with export | An isolated function or fixture using the agreed input and output | Send the diff with its source revision and sample result. Pushkaraj compares it with the current implementation and ports the scoped change. |
| Preview or chat access only | Reproduction steps, working and broken examples, expected outcomes, or UI mockups | A teammate with source access implements the change. The original tester independently repeats the case on the integrated build. |

**First shared example:** For a header link labeled “Contact us” that opens About, Manoj returns the agreed result fields (run ID, check ID, link label, expected and observed destination, outcome, and evidence reference). Niharika renders that exact sample; Mishal independently checks it against the fixture. Pushkaraj runs the same path through live JEV and the normal launcher on Monday. This exercises the boundaries between the four contributions before Wednesday.

| Owner | First handoff that lets others start |
|---|---|
| Pushkaraj | Share the pinned base and the navigation tool input: source URL, selected section, and scope. Connect the result to the existing run and check. |
| Manoj | Share a sample finding from the navigation tool with expected destination `/contact`, actual destination `/about`, observed heading “About us”, and a screenshot reference. Use the same check ID throughout. |
| Niharika | Share the Results view or mockup using Manoj’s sample. Verify the expected destination, actual destination, and evidence all appear together. |
| Mishal | Reply with Studio’s repo, branch, commit SHA, and whether it has uncommitted changes. Also confirm the form/popup cases and live JEV and vision availability without sending credentials. |

For each code handoff, share the starting SHA, branch or patch, changed module, and one test or run ID. For preview-only work, share the preview link, visible build version if available, reproduction steps, expected result, and evidence. Share small changes as they become ready so integration can start before Wednesday.

Assign one editor to each shared integration point. Pushkaraj owns engine dispatch, Manoj the navigation executor, Niharika the Results view, and Mishal the form adapter. Record any overlap before editing. On Tuesday, integrate and run each remaining tool as it arrives. On Wednesday, record one candidate commit. Where an environment is also used for acceptance testing, record which candidate it actually runs. A preview on an unknown revision can still supply exploratory feedback.

| Owner | Build responsibility through Wednesday | Thursday and Friday |
|---|---|---|
| **Pushkaraj · integration lead** | Confirm the integration branch with Mishal. Preserve the tested Drytis detector fixes. Own the URL queue, deduplication, live JEV tool selection, scope enforcement, and dispatch. Integrate all four tools and publish Wednesday’s candidate commit and run ID. | Fix routing, scope, retry, and integration defects. Supply the final tested commit and demo evidence to Abhishek and the merge owner. |
| **Manoj · browser tools** | Own DOM-based navigation and scrolling. Record the clicked label, actual destination, heading, and screenshot. Capture comparable layout screenshots with the actual engine, device profile, and viewport. Give Niharika a sample result early. | Reproduce and fix browser, DOM, and layout issues. Verify actual runtime details, including Edge where available, and report remaining browser coverage. |
| **Niharika · UI and findings** | Own Activity, Plan, and Results presentation. Show the selected tool, check status, plain-language bug description, and linked evidence. Reproduce the location-popup issue and give Mishal the steps and expected behavior. | Independently verify the popup fix, check that working controls behind it receive no false findings, and reopen evidence links on desktop and narrow screens. |
| **Mishal · model integration, forms, and QA coordination** | Confirm the shared code branch and live model availability. Own the form-validation adapter, popup handling, and batched vision review using Manoj’s screenshots. Prepare the acceptance fixtures and expected results while the others build. | Lead test execution and defect triage. Fix form, popup, and model integration issues. Have another owner retest each fix. Record final results and open blockers. |

## Daily checkpoints

### Phase and subphase tracker by owner

Check a subphase off when its output is available to the next owner. A Studio change can be shared as an exported patch with its base revision. A preview-only tester can supply reproduction steps and evidence; name the teammate with source access who will implement the fix.

| Phase | Pushkaraj · integration | Manoj · browser tools | Niharika · UI and evidence | Mishal · forms, models, and test coordination |
|---|---|---|---|---|
| **1 · Align versions, Dec 12–13** | **1.1** Compare Studio and Git with Mishal. Publish the agreed base SHA and account for the local detector fixes. | **1.2** Confirm checkout or export access. Give Niharika and Mishal a sample navigation result with check ID, link label, expected and actual destination, and evidence reference. | **1.3** Confirm UI revision or preview-only access. Map Manoj’s sample to the existing Results fields and flag missing fields. | **1.4** Identify Studio’s revision and export path. Verify live JEV and vision access separately. Prepare correct, wrong, redirected, and ambiguous link cases. |
| **2 · Connect navigation, Mon Dec 14** | **2.1** Start from one URL and record live JEV selecting header navigation. Dispatch the tool and queue new in-scope URLs once. | **2.2** Execute the header check and return actual destination, heading, screenshot, and check ID. Share the first patch. | **2.3** Display the selection in Activity and the outcome in Results. Open the evidence for the same check. | **2.4** Run the seeded cases through the normal launcher. Verify the wrong Contact link produces one finding and the correct link passes. Share the run ID. |
| **3 · Connect remaining tools, Tue Dec 15** | **3.1** Connect forms, scrolling, and layout to the saved scope. Integrate each owner’s patch as it arrives. | **3.2** Deliver scrolling checks and layout screenshots labeled with actual engine and viewport. Hand screenshots to Mishal. | **3.3** Show tool outcomes, blockers, and browser labels. Supply location-popup reproduction steps to Mishal. | **3.4** Deliver form validation, popup handling, and batched visual review. Verify unavailable models or blocked pages produce an explicit gap. |
| **4 · Finish one build, Wed Dec 16** | **4.1** Merge reviewed work and share one candidate SHA and run instructions. | **4.2** Run browser tools against the candidate and verify saved evidence. | **4.3** Compare Plan and Results counts and reopen evidence after refresh. | **4.4** Run the candidate end to end and record its SHA, run ID, live model selection, and blockers. |
| **5 · Test and fix, Thu Dec 17** | **5.1** Fix scope, duplicate execution, and retry issues. | **5.2** Test navigation, scrolling, and layout on the fixture and Drytis; fix executor defects. | **5.3** Retest popup, report clarity, and evidence links on desktop and narrow screens. | **5.4** Coordinate tests, including valid/invalid forms and seeded JavaScript/API errors. Assign each defect with steps, expected and actual results, and evidence. |
| **6 · Retest and deliver, Fri Dec 18** | **6.1** Publish final commit, CI outcome, and ready/blocked decision. Lead handoff. | **6.2** Independently retest assigned fixes and record browser coverage. | **6.3** Walk through one working check and one real finding on the final UI. | **6.4** Verify fixes on the final SHA with a second tester, record open issues, and send the test summary to Pushkaraj. |

**Monday handoff:** one run travels from Pushkaraj’s JEV selection through Manoj’s executor and Niharika’s Results view to Mishal’s independent verification. **Wednesday acceptance:** the four tools run from one identified build; unresolved items are recorded before Thursday’s test pass.

| Date | Work and handoff | Evidence required |
|---|---|---|
| **12–13 Dec · preparation** | Confirm availability, branch, and model access. Pushkaraj and Manoj agree on the tool input and evidence fields. Niharika builds against a sample. Mishal prepares one working and one broken case per tool. | Shared branch name, sample result, fixture list, and named owner for any dependency. |
| **Mon 14 Dec · first integrated run** | Through the normal launcher, start with one URL. Live JEV selects header navigation, Manoj’s tool checks the links, and Niharika’s view shows the outcome. | One run ID showing the model decision, tool execution, and the seeded **Contact us → About us** error. Pushkaraj flags any live-model blocker to Abhishek that day. |
| **Tue 15 Dec · all four tools connected** | Integrate form, scrolling, and layout through the same selection flow. Handle or record blocking popups before testing the page behind them. Check deduplication and model-call counts. | Each tool runs on a fixture. Screenshots retain browser labels. An unavailable model, browser, or blocked page has an explicit outcome. |
| **Wed 16 Dec · build cutoff** | Pushkaraj integrates the reviewed changes. Mishal runs a quick end-to-end check from the normal UI. Record the commit, enabled tools, model configuration, and known limitations. | One reproducible candidate, a real JEV selection, working evidence links, and matching Plan/Results counts. Escalate any unfinished build item on Wednesday. |
| **Thu 17 Dec · test and fix** | Mishal coordinates a full pass on the Wednesday candidate using the controlled fixture and a read-only Drytis run. Assign each reproducible defect to its owner and record the fix commit. | Test log with expected versus observed results, run IDs, runtime details, screenshots, and defect owners. |
| **Fri 18 Dec · retest and hand off** | Independently retest Thursday’s fixes. Rerun regressions and applicable CI on the final commit. Rehearse the normal UI demo and share the results. | Final commit, CI outcome, one verified pass and failure with evidence, open issues, and a clear ready/blocked decision. |

## Thursday and Friday acceptance checklist

- **Navigation:** Correct link passes. Contact routed to About fails once. An intentional redirect passes. An ambiguous label can remain inconclusive. Shared headers and retries do not duplicate findings.
- **Forms and popups:** Empty and invalid inputs produce field-specific evidence. An authorized disposable save creates one record. A blocking dialog is resolved where possible or recorded as blocked.
- **Scrolling and layout:** Reachable, unreachable, and short-page cases give distinct outcomes. A seeded clipped control is tied to the affected runtime and screenshot. Emulated profiles are labeled.
- **Findings and regressions:** Confirm seeded JavaScript and API failures still reach Findings. Preserve the Drytis fixes for animation timing, touch-target spacing, and sitemap origin. Keep the off-screen animation as a warning.
- **Scope and handoff:** Verify navigation-only launches, model outages, resume and retry, evidence after refresh, and Plan/Results agreement. Save elapsed time and model calls. Every owner should be able to demonstrate their part and explain one result.

**Baseline for comparison** — The previous local Drytis run had 26 checks, with 21 passed, zero failed, four inconclusive, and one N/A. It used emulated Chromium and zero model calls. Monday’s checkpoint must demonstrate live selection through the normal launcher.
