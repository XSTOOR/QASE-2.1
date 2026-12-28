# QASE Player and AI planning

**For Mishal · integration/qa-ai-planning · changes on top of 1c5a251**

The Player owns browser execution. Saved scope and browser observations determine which checks are eligible. The optional AI planner can change the order of reviewed cases. It cannot add actions, approve a case or award a pass.

**What the branch proves.** Three reviewed catalog workflows have ordered runners. A fresh Chromium check verified nine steps across their working variants and caught the three corresponding seeded defects. The reported collection of 2,000+ cases still needs reconciliation with the team's case store. The three workflows are specific to the catalog fixture. Other websites can receive ordinary QA checks without executing any of those three workflows.

## From Start to Results

```mermaid
flowchart TD
    A[QA launcher] --> B[Resolve case and save scope, permissions and views]
    B --> C{QA engine}
    C -->|Adaptive| D[Adaptive engine]
    C -->|Player| E{Approved signed-in journey?}
    E -->|Yes| F[Separate signed-in runner]
    E -->|No| G[Observe pages and run eligible checks]
    G --> H[Match approved records to observed controls]
    H --> I[Run pinned case or owner journey and required checks]
    H --> J[Optional ranking in shadow or assisted mode]
    I --> K{Assisted and time remains?}
    J -.-> K
    K -->|Yes| L[Revalidate and run optional cases in order]
    K -->|No| M[Review evidence and publish Results]
    L --> M
    F --> N[Signed-in journey evidence and report]
```

| Stage | Where to look | What to verify |
|---|---|---|
| Launch | [Dashboard](../../public/app.js), [session API](../../server/app.js), [launch plan](../../server/qa/player/launchPlan.js) | The server resolves a pinned case and its environment. The saved plan limits the checks, tools, suites and views. Focused permits up to three pages. Site audit defaults to 30. |
| Routing | [QA router](../../server/qa/index.js), [Player](../../server/qa/player/engine.js), [signed-in runner](../../server/qa/player/signedInJourney.js) | Check which engine ran. An approved signed-in journey uses its own path. The reviewed catalog pilot requires a public read-only run. |
| Page execution | [Observation](../../server/qa/player/observe.js), [tool selection](../../server/qa/player/decide.js), [local checks](../../server/qa/player/cases.js) | Playwright drives browsers and collects evidence. JEV helps choose applicable tools and guide exploratory actions. If JEV is unavailable, rules can continue eligible work. Record any decisions that remain unverified. Secondary views can contribute links. The primary view supplies reviewed-case observations. |
| Case selection | [Definitions](../../public/qaPlayerPilotCases.js), [selector](../../server/qa/player/caseSelection.js), [runner](../../server/qa/player/pilotCases.js) | With replay off and a saved plan, the selector looks for an unblocked public 2xx page, selected checks and matching features. It requires an approved, current, non-generated record with the correct pilot tag, steps, title, expected result and environment. It deduplicates by definition and excludes the required case from optional work. |
| Ranking | [Planner](../../server/qa/player/casePlanner.js), [assisted execution](../../server/qa/player/assistedCases.js) | One text-only request can rank up to 12 optional candidates, with a maximum five-second request window. The current library limits that further. The engine saves a checkpoint and validates returned IDs. Optional execution follows required work within the remaining deadline, capped at 30 seconds. A stale binding cannot authorize a changed case. |
| Evidence | [Models](../../server/qa/player/models.js), [screenshots](../../server/qa/player/screenshotReview.js), [Results](../../public/qaEvidenceView.js) | Vision reviews sampled screenshots when configured. The text reasoner reviews findings and prepares the report. Compare saved scope, actual steps, observations, screenshots and limitations after refresh. A finished run may still have coverage gaps. |

### What the switches change

Use `QASE_QA_ENGINE=player` and explicitly set `QASE_REPLAY=false` for fresh comparisons. Hold the target, checks, environment, credentials policy and pinned record constant.

| QASE_PLAYER_PLANNER | Required work | Optional work |
|---|---|---|
| `off` | Runs normally | No AI ranking or optional reviewed execution |
| `shadow` | Runs normally | Saves a proposal for comparison only |
| `assisted` | Runs first | Uses the validated ranking, with rules order as fallback. Check the actual started list for skips. |

Turning the planner off does not disable JEV or final model review. The GLM-5.2 text review now requests concise structured output to reduce truncation. An HTTP 402 from JEV still requires a gateway resolution.

For matched performance comparisons only, set `QASE_PLAYER_AUDIT_URLS` to a JSON array of unique absolute same-origin page URLs including the start URL. The saved page cap still applies. The override affects the discovery queue on unsigned, read-only Site audits. It is not a network allowlist. Remove it for normal discovery. Excluded pages remain visible as limitations.

## How to count cases

Keep these numbers separate. They overlap and cannot be added.

| Evidence | Count | Meaning |
|---|---:|---|
| Team spreadsheet at review | 158 | 152 drafts and six in review. The spreadsheet includes 40 API drafts. No automated import from that sheet was found. |
| [QA launcher catalog](../../server/qaTestCatalog.data.js) | 15 | 13 marked available and two unavailable. These are categories. A catalog flag alone does not establish a Player execution path. |
| Versioned reviewed Player definitions | 3 | USER-005 clears an empty search in three steps. USER-006 restores a filter with Back in four. USER-020 checks date boundaries in two. |
| Fresh browser fixture | 3 working, 3 broken variants | The test creates three approved records through the API. All working variants passed, and all broken variants failed as expected. These are the same three designs. |
| Team's reported 2,000+ | Unverified | No matching source collection or active case-store snapshot was available in the integration checkout. A repository test count, generated benchmark row or stored run ID cannot establish workflow coverage. |

Automatic matching requires the fixture's `data-qa-pilot-catalog="v1"` marker, ready results and specific controls. A normal search input can trigger generic filtering checks without matching a reviewed workflow. A separate non-pilot case can supply a title and expected outcome to the [owner journey](../../server/qa/workflow.js). That does not guarantee ordered execution of every saved step. [Generated cases](../../server/testCaseService.js) have independent evidence, permission and risk checks.

### Reconcile the actual team library

1. Record the tested commit, project, environment and export time. Use a complete, authorized `GET /api/test-cases` JSON response from that project or a local `.qase/test-cases.json` snapshot. Keep the export private and outside Git.
2. Run the read-only [inventory](../../scripts/audit-player-cases.mjs) from the repository root. It sends no requests and prints only counts and built-in definition IDs.

```sh
node scripts/audit-player-cases.mjs
node scripts/audit-player-cases.mjs /path/to/private-case-export.json
```

3. Without an export, `store: null` means unknown. With an export, compare active case numbers, approval status, generated rows, last-run references, matching records and distinct definitions. A last-run reference may represent a blocked or stale run. The matching count is before environment, page and runtime checks.
4. To prove execution, map each source ID to its QASE case number and revision. Match it to a saved run, view, ordered steps and artifacts. For the pilot, inspect `report.qaEngine.plan.scenarios` entries with `unit: reviewed_case`, `reviewedCase.steps`, and `report.qaEngine.planning.execution.started` when present. Count each verified definition once. Report failed, blocked, skipped and inconclusive outcomes separately. Reconcile generated cases and other execution paths separately.

## Repeat the checks

Use the repository's Node version, installed dependencies and Playwright Chromium. The [browser regression](../../server/qa/player/pilotCases.browser.test.js) starts a disposable catalog, uses controlled model responses and exercises the normal launcher and refreshed Results. It does not spend live gateway credits.

```sh
node --test server/qa/player/caseInventory.test.js server/qa/player/caseSelection.test.js server/qa/player/cases.test.js
node --test server/qa/player/pilotCases.browser.test.js
node --test server/qa/player/launcherScope.browser.test.js server/qa/player/models.test.js
node scripts/benchmark-player-case-selection.mjs
npm run release:verify
```

In the assisted check, USER-006 finishes before USER-020 and USER-005. An invalid ranking restores USER-005 then USER-020. Verify the nine step screenshots, the per-case history and the negative case where an optional failure changes the overall verdict. The [earlier live comparison](phase-5-evidence.json) is separate from these controlled tests.

The selector benchmark uses synthetic stores of 100, 1,000 and 10,000 rows. Each size returned three distinct candidates in the all-features scenario, with zero required misses across the six scenarios in each workload. It measures selection only.

**Performance reference.** The previous fixed-route drytis.com run on the working changes took 580.5 seconds from Start to refreshed Results. It reached all 30 planned routes with replay off. Its 40 scenarios included zero reviewed catalog cases. JEV returned HTTP 402, the assessment was partial and the six-minute goal remains unproven. Repeat with all three model services healthy and compare the same routes, checks, views and evidence before claiming a speed gain.
