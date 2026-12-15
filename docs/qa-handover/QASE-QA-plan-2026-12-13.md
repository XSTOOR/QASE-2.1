> Historical planning document. Use the [current handover](README.md) for the branch, test results and remaining work.

# QASE QA build and demo plan
**13–18 December 2026 · India time · Proposed team commitments**

**Wednesday 16 Dec** — One integrated QA build with a commit ID and a live run from the normal launcher.
**Thursday 17 Dec** — Independent testing and fixes.
**Friday 18 Dec** — Repeat the tests on the final commit and decide what is ready to demonstrate.

**Proposed Friday demo for Abhishek and Zee.** A tester enters one URL, leaves the goal blank, and can see which pages, controls and defects QASE verified. The target is five to six minutes on the agreed workload with no missed required checks. Production release and the full three-mode architecture need separate decisions.

## Why the plan changed

Connecting four tools left an important gap. On 13 Dec we ran a four-link site through the local Chromium launcher with Navigation selected. Both About and Contact opened the same About page. A local stand-in for JEV selected the header in each run. We also repeated the test with the Contact link fixed.

| Case | What the browser did | Saved assessment |
|---|---|---|
| About first, no instructions | Clicked only About | Pass, zero findings |
| Contact first, no instructions | Clicked only Contact | Inconclusive check, zero findings |
| Contact explicitly expected to open `/contact` | Clicked Contact and observed `/about` | Fail, one finding |
| Corrected Contact first, no instructions | Clicked Contact and observed `/contact` | Pass, zero findings |

All four executions finished. **A passing sample hid an untested control.** The earlier 75 passing tests and live JEV choices prove useful pieces. They do not establish complete coverage. The launcher's eight standard selections also bypassed the new four-tool route in a routing check. The default selection was inspected separately from the navigation runs.

**Design rule** — In the broken example, count the four controls and three distinct destinations separately. A URL that was already visited can still be the wrong destination for a second link.

**Performance risk** — The earlier live forms, layout and scroll example recorded three JEV choices and five loads of the same fixture. Measure why each load happens before optimizing it. Preserve necessary reloads and isolated sessions.

## How the engine should work

1. **Plan once.** The reasoner proposes a plan within the user’s selected scope. The engine enforces the saved permissions and device choices. Ask for a plan change only when new information changes the work.
2. **Inspect each page state.** The engine keeps three lists for pages to visit, features and checks to run, and issues with evidence. Collect all eligible routes independently of which link gets clicked first. Reuse a stable page and refresh observations after a meaningful change.
3. **JEV chooses where predefined tools apply.** Give it the permitted tools and observed sections together. It can prioritize checks. If a decision is missing or invalid, keep the affected check open with a reason.
4. **Code runs the steps.** Playwright and DOM tools handle eligible controls without a model call per click. Run independent reads in parallel where safe. Return new routes to the main queue. Keep state-changing actions isolated.
5. **Review and report.** Use measured facts for clear results. Group ambiguous outcomes and labeled screenshots for review. The reasoner summarizes the saved evidence at the end. The engine owns pass counts and coverage.

## Build in parallel

Use one shared result format. Each outcome carries the run ID, check ID, page, section, control, requested profile, actual runtime, expected behavior and its source, observation, status, reason and evidence link. Keep the original status when reopening history. Each owner supplies one working and one failing example.

| Phase | Pushkaraj · engine | Manoj · browser tools | Niharika · UI and independent QA | Mishal · models and workflows |
|---|---|---|---|---|
| **0 · Sun 13** | **0.1** Publish a reproducible integration commit and sample result. | **0.2** Confirm checkout and expected link inventory. | **0.3** Record expected outcomes independently, including the corrected link. | **0.4** Confirm Studio revision, export ability and availability of JEV, reasoning and vision separately. |
| **1 · Mon 14** | **1.1** Connect URL-only launch to one queue. Separate page identity from control identity. Preserve all selected checks. | **1.2** Cover every eligible header, body and footer link. Capture label, destination, heading, response and screenshot. | **1.3** Show tested versus eligible counts and individual evidence. Challenge both link orders. | **1.4** Connect initial planning and the final summary. Set up the live model trace and fixed timing baseline. |
| **2 · Tue 15** | **2.1** Group tool decisions by page. Reuse pages safely, remove repeated work and retain unfinished checks. | **2.2** Check long-page reachability, return position, clipping and overflow at selected widths. Supply labeled screenshots. | **2.3** Verify plain-language findings, popup blockers, Plan and Results after refresh. | **2.4** Handle blocking dialogs before interaction. Exercise empty, invalid and corrected inputs. Group ambiguous navigation and layout evidence for review. |
| **3 · Wed 16** | **3.1** Merge small reviewed patches, freeze one commit and run the default launcher. | **3.2** Verify each eligible control and actual browser dimensions. | **3.3** Match browser events to the plan, report and screenshots. | **3.4** Verify live calls, elapsed time and explicit gaps during a model outage. |

**Monday checkpoint** — One URL, no destination hint. Both link orders record that Contact opened About. All four eligible controls have outcomes. About and Contact are checked separately, while the shared About page is scheduled once. A correct link produces no issue. If this fails, fix discovery and execution before adding other features.

**Tuesday checkpoint** — One live run exercises all four tools on a controlled site. Record calls per page and compare the outcomes. Run a navigation-only case separately and confirm zero form submissions and zero unrequested mobile checks. Record which ordinary checks still use existing executors. Each selected check has exactly one owner. Preserve authentication, search, console, broken-link and media checks alongside the new tools.

**Wednesday cutoff** — Share one candidate SHA, run IDs, known limits and the instructions to reproduce. If the default flow only works with a typed hint, a manual checkbox change or a stub, label it a prototype and flag the gap that day.

## Test and decide

**4 · Thu 17** — **4.1** Mishal runs the controlled site and a separate read-only Drytis run. **4.2** Niharika independently compares expected cases with browser events and Results. **4.3** Manoj fixes browser and interaction defects. **4.4** Pushkaraj fixes queue, timing and retry defects, then records the new commit.

**5 · Fri 18** — **5.1** Someone other than the author retests each fix. **5.2** Pushkaraj runs regressions and checks CI on the exact final commit. **5.3** Mishal repeats the live timing comparison. **5.4** Niharika opens the evidence after refresh. Each owner explains one decision, one browser action and one result.

| Challenge | Evidence needed for Friday |
|---|---|
| Hidden navigation bug | Changing link order leaves coverage and the issue unchanged. No prompt supplies the answer. Flag the Contact → About mismatch with its screenshot and observed heading even without a hint. Keep uncertain intent visible for review. Never infer an exact expected URL from the label alone. A valid redirect and a working Contact page produce no false defect. |
| Coverage and limits | The fixture's known controls and routes reconcile with the report. A second page gets its own checks. Shared menus, loops and retries do not inflate passes. A limit leaves pending items visible and resumable. An unfinished required check prevents a clean Pass. |
| Forms and popups | A blocked page produces no false failures behind the dialog. Field errors and recovery are visible. Any save test uses an authorized disposable fixture, a matching receipt and a count of exactly one after interruption. |
| Layout, runtime and reporting | A short page, a long page and a clipped mobile control have distinct outcomes. Show actual engine and dimensions. Keep seeded JavaScript and essential API failures visible. Retest animation, touch spacing and sitemap fixes. |
| Reliability | JEV or vision unavailable gives a visible reason for any missing evidence. Reopening a result creates no new work. Run IDs, check IDs, counts and evidence agree after refresh. |

**Speed test** — On Monday freeze a versioned test site, the expected pages and controls, one browser profile, the selected checks and the model configuration. Time from Start to a usable saved report. Compare three fresh runs of the starting build with three of the final candidate. Show every duration, coverage, page loads, model calls, model wait and browser time. Use the slowest of the three final runs for the proposed six-minute ceiling. Do not assume a fixed JEV latency. If the starting build misses work, compare the counts alongside elapsed time and withhold a like-for-like speed claim. Record the real Drytis run separately because its content can change.

**Decision** — Demonstrate the full QA target only if the final candidate passes the agreed cases, shows live model use, meets the time target and has no unexplained missing work. If coverage passes but timing misses, show the measured time and mark performance open. If a false Pass, unsafe write or missing required check remains, hold the readiness claim and name its owner.

## Working across different code versions

Starting point checked on 13 Dec — `XSTOOR/QASE-2.1` · `codex/qa-navigation-results` · `b1c132eb1ebf6b5044ccf476945d15e00cb53a52` plus local edits. The commit alone omits the new JEV work. Pushkaraj shares the new integration revision before anyone depends on those files. Each owner returns a base SHA, small branch or patch, changed files, test command and result. Preview-only teammates supply a reproduction and evidence. If an owner lacks code access, pair them with someone who can apply the change that day. Verify the candidate in the actual demo environment.

**If time is tight** — Protect default launch, complete navigation, the four basic tools, trustworthy evidence and timing. Defer UI polish and new browser brands. Escalate missing owners, model access or blocking integration work by Monday. The dates assume four available contributors and three implementation days after setup. If a critical dependency is missing, report the reduced scope that day.

**Keep on the roadmap** — Zee also requested replay after changes and one shared page collection for QA, SQA and Founder. Reusing a saved plan needs fresh evidence for affected checks. Confirm their priority with Abhishek on Sunday. If either is required for Friday, re-estimate before committing. The current Full Review still starts three child runs. Zee allowed parallel device execution later. Physical-device coverage requires separate proof. This QA milestone makes no claim of comprehensive security or compliance testing.
