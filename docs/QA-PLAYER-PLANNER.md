# QA Player flow and AI planner interface

For the current implementation, case counts and verification steps, see [QASE Player and AI planning](qa-planning/player-architecture.md). The early phases below document the original design.

Phase 0.2 · `integration/qa-ai-planning` · baseline `289c904d8b77a8ec6c734d1865e1089e0fc19f6a`

The Player will keep the launch scope and execute the checks. The AI planner will rank a bounded list of approved case revisions using evidence from an existing browser observation. The first implementation will record its proposal in shadow mode. Phase 0.2 defines the interface and verifies the current path.

## Current flow from launcher to Results

```mermaid
flowchart LR
    A["Start in QA launcher"] --> B["POST session and save launch scope"]
    B --> C["POST kickoff and bind target URL"]
    C --> D["Route QA turn"]
    D -->|Player| E["Open selected views and handle sign-in"]
    D -->|Adaptive| F["Existing adaptive engine"]
    E --> G["Observe pages and select applicable checks"]
    G --> H["Run tools, journeys and suites"]
    H --> I["Review candidates and publish report"]
    I --> J["Reload session and render Results"]
```

| Step | Source | Input and output |
|---|---|---|
| 1. Choose scope | [Launcher](../public/app.js), `qaPlayerRunScope`, `createQaRun` | The dashboard exposes Focused run and Site audit profiles when the server enables Player. It sends the selected check IDs, coverage options, device/browser settings, profile and any authorized test account or case reference to `POST /api/sessions`. Ordinary QA sends the URL and focus in a subsequent kickoff message. The approved signed-in journey has its own launch payload and validation. |
| 2. Save scope | [Session API](../server/app.js), `POST /api/sessions` and `POST /api/sessions/:id/message`. [Player profile rules](../server/qa/player/launchPlan.js) | The server validates inputs, resolves any case through the case service and stores account secrets separately. `createPlayerLaunchPlan` saves check IDs, coverage IDs, the page limit, allowed page tools and suites, allowed site tools, discovery setting and planned views as `session.hybrid.launchPlan`. Focused caps the page count at three or the configured maximum, whichever is lower. Site audit uses the configured maximum. Kickoff binds the target URL and starts the QA turn. |
| 3. Route and launch | [QA router](../server/qa/index.js), `qaEngineFor` and `runQaTurn`. [Player](../server/qa/player/engine.js), `resolveViews` and `runPlayer` | The router preserves the engine of an existing run and uses the selected engine or configured default for a new run. The code defaults to adaptive if Player is neither selected nor configured. Player launches the permitted views, records available views and runtime facts, and verifies authorized sign-in before treating protected content as accessible. An approved signed-in journey takes an early, separate execution path. |
| 4. Observe and choose | [Page observation](../server/qa/player/observe.js), `observePage`. [Tool selection](../server/qa/player/decide.js), `chooseTools` | The page loop opens the saved views subject to browser availability. It checks blockers and collects page features, links, auth observations and a fingerprint from the primary page. Player filters tools against saved scope and applicability. On a scoped run, applicable navigation and forms are kept when JEV scores optional tools. If JEV has no usable decision, prerequisites determine which applicable tools run. |
| 5. Run and collect evidence | [Player tools](../server/qa/player/tools.js), [suites](../server/qa/player/suites.js), [workflow evidence](../server/qa/player/workflowEvidence.js) | Playwright runs checks in the selected views. The Player records tool outcomes and evidence. The ordinary owner journey passes a goal and expectation to the explorer. This path currently loses ordered case steps. Separate read-only journeys can follow already observed links. The suite planner derives candidates from observed pages and Player intersects them with saved suite IDs. Site-wide link checks require the corresponding saved tool. |
| 6. Publish | [Player](../server/qa/player/engine.js), `publicPlayerState` and the `publish` stage. [Report](../server/qa/report.js), `buildReport` | Player opens final model review, links findings to scenario IDs, and uses checks and observations to calculate selected coverage. It stores live summaries as `hybrid.state` events and the report as a `report` event before setting the run to `done`. The report contains the saved launch plan, executed scenarios, selected coverage, findings, evidence and limitations. A finished run can have gaps. |
| 7. Render and refresh | [Run workspace](../public/app.js), `selectSession`. [Evidence view](../public/qaEvidenceView.js), [Results summary](../public/resultsSummary.js) | The dashboard loads `GET /api/sessions/:id`, follows live events and loads the finding/evidence projection from `GET /api/sessions/:id/qa-evidence`. The saved plan panel shows requested scope. Scenario rows use the projected live plan or the saved report. A refresh restores Results from persisted run data. |

**Two records matter for the interface.** `hybrid.launchPlan` is the saved scope. `report.qaEngine.plan.scenarios` describes scheduled or observed execution and its outcomes. A model suggestion will have its own record. Only execution evidence can change an executed scenario or the coverage result.

## Worked examples

| Selected in launcher | What Player admits on this baseline | What to look for in Results |
|---|---|---|
| Focused with Navigation | `navigation` page tool, no suite or link-tool selection. One primary view in the fixture. | The saved panel shows the three-page cap. Navigation tool evidence is attached to the visited page rows. |
| Site audit with Navigation and Responsive | `page_audit`, `navigation`, `interactions`, `hover_menus`, `ui_walk`, `idle_dom`, `reduced_motion`. Saved suite IDs for this fixture are history, dark mode, i18n and performance. | Saved desktop and mobile views plus separate tool and suite outcomes. An allowed tool still needs the right page feature to run. |
| SEO candidate from page inventory | `planSuites` can propose `seo`. The scoped Player profile does not admit that suite through `playerLaunchScope`. | No SEO coverage credit. Adding user-selectable SEO needs a separate scope decision. The planner cannot introduce it. |

## Where the planner connects

Keep the existing entry points. Add a coordinator owned by the normal scoped Player run. Keep the separate approved signed-in journey, adaptive execution and historical runs outside the pilot.

```mermaid
flowchart LR
    S["Saved launch scope"] --> R["Retrieve eligible reviewed cases"]
    O["First eligible existing observation"] --> R
    R --> B["Build rules shortlist"]
    B --> P["Optional text-only ranking"]
    P --> V["Validate ranking against shortlist"]
    V --> T["Persist shadow proposal"]
    B --> E["Player schedules approved work"]
    V -. "Assisted mode after shadow qualification" .-> E
    E --> Q["Per-step evidence and Results"]
```

1. **Capture.** In `runPlayer`, capture a compact snapshot from the existing `testPage` observation, after blocker checks and authentication evidence. Prefer the usable observed entry page or the verified signed-in landing page. Let the Player scheduler choose the observation in a stable order across parallel workers. If the page was captured before sign-in changed the browser state, use a subsequent observation under the verified state or fall back. A bare login wall, refused response or blocking dialog cannot seed protected cases. Use the existing browser tabs and respect the active run deadline.
2. **Shortlist.** Run a deterministic local eligibility filter with authenticated tenant and case access, project/environment constraints where assigned, current reviewed revisions, saved check IDs, applicable features, supported executor and verifiable read-only steps. Pin user-selected cases and mandatory checks independently. Start with up to 12 optional summaries. Confirm availability per view at dispatch. A newly discovered feature can be handled by existing rules without another model call.
3. **Propose.** Give the planner a text-only role with a separate call and time allowance. Start with at most one attempt per run and a proposed five-second cap, clamped to available time. Record actual usage and measure the cap in shadow mode. Preserve JEV action and final review capacity. [Current Player models](../server/qa/player/models.js) deliberately keep the reasoner closed until final review. Reuse transport, redaction and usage accounting through a separate planning adapter. The browser tools must continue to receive their existing execution adapter.
4. **Apply.** Start the ranking after the initial page walk. Shadow mode saves the proposal for comparison. Assisted mode consumes the validated order after the existing journeys, suites and site checks. Only approved optional cases go through the ordered case runner. Required scope, action policies and tool budgets stay with the Player.
5. **Persist.** Save decisions through the Player’s existing run state and report path. Start with a single bounded server-owned proposal checkpoint and expose its sanitized summary to the UI. Keep the model input and raw response out of run artifacts. The adaptive plan-version repository offers a versioning pattern and is a separate path today. Keep replay disabled in comparisons. If a later implementation allows planner results to participate in reuse, bind reuse to case revision, verified view, scope and fresh evidence.

## Proposed planner contract v1

The Player stores the comparison in `report.qaEngine.planning`.

| Boundary | Data and ownership |
|---|---|
| Player → candidate retrieval | Server-owned run context with tenant access, project/environment rules where available, immutable launch scope, observed view keys, role verified by the run, and an observation ID. Use existing case resolution and review rules, including generated-case approval. Add explicit executable eligibility for other case sources. Workbook rows remain drafts until reviewed and mapped. |
| Retrieval → planner input | Schema version, saved check IDs, approved intended focus after redaction, a bounded list of safe feature labels and candidate summaries. Each candidate gets an opaque, request-local ID. A server-only map binds the ID to the actual case ID, approved revision or immutable snapshot, applicable view, prerequisite and supported executor. Avoid raw HTML, arbitrary page text, selectors, credentials, cookies, URLs with query data and screenshots. Labels derived from the page are untrusted data. |
| Planner → validator | A strict JSON object with `version` and `ranked`. Items contain `candidateId` and an approved `reason` code. Order is priority. Accept up to 12 unique IDs from this request. Unknown or repeated IDs, extra fields, invalid shape, or an oversized response trigger deterministic fallback. Accepting a partial ranking preserves the remaining rule order. |
| Validator → Player | Approved ranked IDs plus a server-set decision status and elapsed time. Resolve ordered steps and expected results from the case snapshot before execution. Revalidate revision, role, live page/control, view, origin and effect immediately before dispatch. A changed prerequisite produces a scoped gap or fallback. Only the existing runner and browser can perform an action. |
| Player → Results | The planning summary includes mode, status, approved case and observation references, reasons, duration and model usage. Assisted case rows link case revision, view and step to browser observations and screenshots. A suggestion or missing assertion earns zero pass credit. |

Example model response

```json
{
  "version": 1,
  "ranked": [
    { "candidateId": "c2", "reason": "Search and its clear control were observed." },
    { "candidateId": "c1", "reason": "persistence" }
  ]
}
```

### Decisions and lifecycle

| Condition | Player behavior |
|---|---|
| Planner off, no eligible observation or no eligible cases | Run current rules. Skip the model call. |
| Valid shadow proposal | Save the ranked list and reason. Keep the existing schedule and verdict path. |
| Invalid proposal, unavailable model, insufficient budget, timeout or cancellation | Record the disposition and use the existing deterministic selection when the run can continue. Charge model use to planning. Discard late replies. |
| Interrupted or resumed run | Bind the attempt to a persisted run identity and mode. Claim once before requesting the model. On recovery, reuse a completed compatible proposal for audit or record fallback after an incomplete attempt. Do not call again merely because the browser reopened. Revalidate any future assisted case at dispatch. |
| Unexpected dialog during execution | Capture and classify the current event at action time using the Player’s blocker path. Continue independent work and report affected checks honestly. The initial planner has no authority to dismiss, acknowledge, submit, grant permissions or navigate from a dialog. Runtime recovery is separate from the one-shot ranking call. |

## Acceptance checks for implementation

- Navigation-only launch keeps its selections, one requested primary view, page budget and runtime tool evidence in off and shadow modes. Compare fixture actions and refreshed Results, ignoring IDs and timing that naturally differ between runs.
- A fake provider proposes an unknown case, repeats an ID, adds an action field, returns invalid JSON, or never finishes. The Player records the reason and still runs the deterministic scope. A request is made at most once across concurrent page lanes, stop and resume.
- An approved filter case with two different sets of ordered steps yields two different case/revision bindings. Reopening Results restores the exact executed step and its evidence after refresh. Obsolete revisions, unsupported actions and permission gaps never count as a pass.
- Required navigation and forms survive a low optional score. An optional proposal cannot introduce forms, SEO, extra pages, a new origin, extra views or test writes.
- Initial public sign-in wall, read-only overlay, provider outage and partial browser availability produce honest gaps. The replay-off signed-in journey and adaptive route retain their existing behavior. Confirm planner usage is distinct from JEV and final review usage.

## Phase 0.2 verification

At the pinned baseline, the Chromium launcher fixture returned the saved scope and executed tool evidence through the normal session API and refreshed Results. The test used replay off and fixture JEV responses with reasoning disabled. These runs establish browser behavior for the current Player.

| Local run ID | Profile and saved checks | Pages and views | Browser witness |
|---|---|---|---|
| `cf034d95-6d69-417f-ac56-ec3dad9c89b8` | Focused · navigation | 3 pages · 1504×1003 | Navigation evidence and 0 writes |
| `31b499ee-f31c-4024-b8d2-dbbe841e11da` | Site audit · navigation, responsive | 5 pages · 1504×1003 and 390×844 | Navigation, responsive evidence and 0 writes |

All 10 checks passed across the launcher, Results rendering and model role tests. Reproduce locally with the installed Chromium build.

```powershell
node --test --test-concurrency=2 server/qa/player/launcherScope.browser.test.js public/qaEvidenceView.toolOutcomes.render.test.js server/qa/player/models.test.js
```

## Phase 1 · Reviewed catalog cases

The pilot uses three versioned definitions in [qaPlayerPilotCases.js](../public/qaPlayerPilotCases.js). The normal QA launcher accepts the saved case number. The server resolves the case through the existing case service. The Player checks the approval status, pilot tag, title, ordered step labels, expectation and current record fingerprint. The definitions use synthetic catalog IDs and dates, with the workbook IDs retained for traceability.

| Case | Saved checks | Ordered verification |
|---|---|---|
| USER-005 | Search | Read five item IDs, verify an empty result, clear the search and compare the restored set. |
| USER-006 | Navigation and search | Read the catalog, select Stationery, open P150, then use browser Back and verify the category and two IDs. |
| USER-020 | Search | Read the catalog and apply 10–20 May 2026. Require P150, P200 and P250, including both endpoints. |

Use a disposable catalog and a Player-enabled QA server. The [browser regression](../server/qa/player/pilotCases.browser.test.js) creates its own temporary case library, assigns an emulated Chrome profile and launches each case from **Choose a test case**. It uses the [fixture](../scripts/fixtures/player-pilot-catalog.mjs), replay off, and local responses for JEV, final review and shadow planning. The [runner](../server/qa/player/pilotCases.js) uses the primary selected view, an isolated anonymous context and same-origin read-only requests. Each step records its own expectation, observation, status and available screenshot. It stops on the first mismatch or unresolved step. The case result and wider QA verdict are separate. The report stores the step evidence and the case history records the case outcome.

For a local reproduction, install the project's browser dependencies and run the following from the checkout.

```powershell
node --test server/qa/player/pilotCases.test.js server/qa/player/pilotCases.browser.test.js
```

The browser regression tests each correct workflow and a corresponding faulty catalog. It checks the fixture event order, the stored case outcome, the refreshed Results rows and every step screenshot URL. The fixture records are temporary. To use the cases in another test library, review the definitions against that catalog and create the matching records with the intended environment assignment. The pilot expects the fixture's explicit catalog controls and data.

## Phase 2 · Candidate selection

The [Player](../server/qa/player/engine.js) collects feature signals from the existing page observations. The [selector](../server/qa/player/caseSelection.js) runs once after the initial crawl, before the owner journey, for scoped Player runs with replay off and an observed pilot feature or explicit pilot case. It uses the primary view and scheduler order. A later eligible page in the initial crawl can supply a missing feature. There is no additional browser load or model call for selection.

The supported definitions are the three public, read-only catalog workflows above. The selector requires visible matching controls, an approved manual record, an exact ordered definition and expectation, and a compatible environment. It excludes protected, blocked and unsupported pages. A search-only run can shortlist USER-005 and USER-020. USER-006 also requires navigation. Explicitly selected cases and the entire set of launch checks remain independent of optional ranking. Missing or stale bindings never authorize a substitute.

The [local service](../server/testCaseService.js) lazily indexes tags and invalidates the index after changes to case membership or tags. The [PostgreSQL query](../server/postgres/testCaseRepository.js) filters the active organization and project by tags, review status and environment. The pilot deduplicates equivalent definitions, prefers the explicit case and caps optional references at 12. Each reference includes the case number, definition version, record fingerprint, observed feature, view key and page ID. `report.qaEngine.caseSelection` records the decision and the live projection exposes the same data. The selection has no effect on the existing mandatory tool schedule or verdicts.

Reproduce the [benchmark](../scripts/benchmark-player-case-selection.mjs) with `node scripts/benchmark-player-case-selection.mjs`. It loads isolated synthetic libraries of 100, 1,000 and 10,000 approved records. The sparse workload includes unrelated cases, incompatible records and duplicate definitions. The second workload adds duplicate matches to 10% of the library. The benchmark checks six independent expected selections, including a pinned duplicate, and fails on any missing required ID or unexpected candidate. The initial measurements include reading the local JSON file and building its index. Repeat measurements use the same loaded service. These tests measure retrieval and selection time, excluding browser work, PostgreSQL and model latency.

## Phase 3 · Shadow comparison

Set `QASE_PLAYER_PLANNER=shadow` on the QA server to opt in. With replay off, launch the reviewed USER-006 case on the catalog with all three approved records available. Open **Results → Test plan → Optional case ranking · shadow only**. The rules list USER-005 and USER-020. The AI can suggest a different order. Only USER-006 runs as a reviewed case. Navigation and search still use the original tools.

The [planner](../server/qa/player/casePlanner.js) uses a separate text-only request with a five-second maximum and no retries. The request contains approved descriptions, scoped check names and temporary IDs. The response uses one of four reason codes (`boundary`, `recovery`, `persistence`, `coverage`). The server supplies the displayed explanation. The rules supply the order of any unranked candidates. The claim is saved before dispatch so a resumed run can skip a request whose outcome is unknown.

The Player continues execution while the ranking is pending. `report.qaEngine.planning` records the comparison, status, duration and reported usage separately from JEV and final review. Missing or late rankings leave the original schedule in place. Run `node --test server/qa/player/casePlanner.test.js server/qa/player/pilotCases.browser.test.js` to exercise fallback behavior and compare the browser actions, step evidence, verdict and execution model calls.

## Phase 4 · Assisted execution

Set `QASE_PLAYER_PLANNER=assisted` with replay off. The same public catalog pilot is supported. Select USER-006 to require the filter-and-Back case and include Navigation and Search. The existing checks run first. With all three catalog cases approved for the selected environment, the planner can reorder USER-005 and USER-020. Invalid, stale or unavailable rankings use the current rules order.

The [optional case runner](../server/qa/player/assistedCases.js) rechecks the approved revision, scope, observed page, view and controls before acting. It uses the primary view in isolated anonymous tabs, with up to 30 seconds total inside the remaining run budget. Results shows the suggested and started orders, along with each optional step's expected result, observation and screenshot. A verified optional failure affects the overall verdict. A blocked, inconclusive or unexecuted optional case keeps its own status and adds no required coverage.

## Phase 5 · Live workflow validation

All eight runs passed in Chromium with replay off. The four planner-off and assisted pairs retained the same required checks, outcomes and pinned step screenshot hashes. GLM-5.2 proposed the optional order. JEV verified navigation in the three workflows that selected it. The fixtures recorded no writes. The [saved evidence](qa-planning/phase-5-evidence.json) includes run IDs, coverage, browser events, model calls and step screenshot hashes.

| Workflow | Required scope | Optional execution order |
|---|---|---|
| Inventory search | Search and the pinned clear-search case | Date range |
| Appointments | Navigation, Forms, Search and the pinned date-range case | Filter and Back → Clear search |
| Help center | Navigation and Search | Date range → Clear search → Filter and Back, all on the discovered Articles page |
| Navigation control | Navigation | No optional cases or planner calls |

The [qualification script](../scripts/qualify-player-planning.mjs) starts a disposable local QA server and fixture. Supply an authorized Drytis gateway key through a private environment file and use the installed Playwright Chromium. The script writes run evidence to a temporary folder. Set `QASE_TEST_OUTPUT_DIR` to an existing directory to keep the output in a specific location. The live qualification is separate from the automated fixture regressions.

```powershell
node --env-file=PATH_TO_PRIVATE_ENV --test scripts/qualify-player-planning.mjs
```

## Phase 6.3 · Browser and discovery integration

The baseline is `43bcd0a`. The local integration takes browser scheduling, link response sharing, interaction snapshots, review limits and related tests from the saved Player work. It adapts discovery and read-only checks from Mishal's `2a7c611`. Keep the existing launcher, replay policy and AI planner. The assisted model can reorder only the approved optional candidates.

- Public browser contexts can reuse a live document only after confirming the page, DOM, control values and focus still match. A changed page reloads. This optimization is independent of saved journey replay.
- Secondary views contribute links when they opened the same page. Only the primary view supplies the reviewed case bindings. Menu journeys still require a unique original link, the expected destination, a visible matching heading and fresh screenshot evidence. Blocked navigation and unsuccessful HTTP responses remain incomplete.
- A route such as `#/offers` has a separate browser page identity. A plain section anchor does not. HTTP link probes alone cannot verify a client-side route.
- In a public Site audit with replay off, Forms can add local input limits and Search can add local list filtering. Each uses an anonymous isolated context, blocks writes and prevents network requests during interaction. These optional checks contribute step evidence. They cannot substitute for a missing form or search workflow. Focused runs, pinned cases, sign-in and authorized write workflows stay on their existing paths.
- Cart and quantity actions have no corresponding approved launcher selection. They remain excluded. The separate engine, alternate dashboard, dependency changes and release identity from the other branch are outside this integration.

### Repeat the checks

Run the following from the checkout with the project's Playwright browsers installed.

```sh
node --test --test-concurrency=2 server/qa/player/*.test.js
node scripts/benchmark-player-case-selection.mjs
npm run verify
npm run release:verify
```

Use the Phase 5 qualification script above for the live off/assisted comparison. Require identical saved scope, matching required outcomes and the same pinned screenshot hashes in each pair. Check browser events against the actual returned ranking. The navigation-only control must have zero optional actions. These are local controlled workflows. Their timings do not measure a full public site audit.
