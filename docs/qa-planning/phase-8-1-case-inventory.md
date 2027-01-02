# Phase 8.1 QA case inventory

Audited build `e4145382973fe27b7ca34cd77760d6661417d3a6` on the separate `feature/qa-business-outcomes-8-1` branch.

## Verified counts

| Source | Collected | Approved | Runnable | Executed |
| --- | ---: | ---: | ---: | ---: |
| Shared workbook | 158 documented cases | 0 marked Approved | 3 have separate Player adaptations | 3 adaptations verified in Chromium |
| QA Player at the audited revision | 5 predefined workflow definitions | 5 approved fixture definitions | 5 on their supported targets | 5 definitions with saved browser evidence |

The workbook and Player rows overlap. Three Player definitions use the workbook IDs `USER-005`, `USER-006`, and `USER-020`. The other two definitions use the BO-001 rule for notebooks and tasks. Notebook and Field Notes exercise the same notebook definition.

### Workbook

Source workbook `QASE-functional-suites-100.xlsx`, tab `Cases`, rows 6–220. SHA-256 `7ad992021a3625e90ad237ee8dc1ebbebe975be67496576e0724720d8761db4a`.

- 100 functional USER cases, 40 API drafts, and 18 NET, UI, and QA cases. The latter three groups have six documented cases each.
- 152 drafts and 6 cases in review. Every documented case has a case ID, title, scenario key, steps, and expected result. No row meets the workbook's approval criteria.
- 57 additional rows contain only a reserved ID, an owner, and a reviewer. The 158 documented cases have unique IDs and normalized scenario keys. This check covers exact keys.
- The approved catalog adaptations use deterministic fixture data and their own ordered steps. In particular, the date-range adaptation checks both boundaries and excludes out-of-range items. The workbook's additional expectation for clearing the date filter has no execution proof from that run.

### Player

- The catalog runner verifies the approved case record against the versioned definition, target controls, and saved scope. See [pilot definitions](../../public/qaPlayerPilotCases.js) and the [catalog runner](../../server/qa/player/pilotCases.js).
- BO-001 uses approved notebook and Task Board definitions with an exact configured target, a focused Forms run, an authorized account, and permission for a single test write. See the [business outcome runner](../../server/qa/player/businessOutcomeCase.js).
- For execution credit, the completed run must identify the case and definition revision, record a browser-observed outcome, and link evidence from the same run. The fixture case numbers can recur in independent stores. The case, revision, and run identify the execution.
- BO-001's case-library records have no `lastExecution.runId` in these fixtures. Its completed Results and linked screenshots establish execution. The [existing case inventory command](../../scripts/audit-player-cases.mjs) checks stored catalog matches and presence of run IDs. Use the run record and artifact to verify actual execution.

## Verification

The [catalog browser suite](../../server/qa/player/pilotCases.browser.test.js) and [business outcome browser suite](../../server/qa/player/businessOutcomeCase.browser.test.js) passed 10 of 10 tests against disposable local applications using Chromium. The inventory unit suite passed 2 of 2. The catalog used local model stubs. BO-001 made no model calls. Replay was off for the counted executions.

| Definition and target | Healthy run | Seeded failure run |
| --- | --- | --- |
| USER-005 on Catalog | `e665bbd1-40c8-4cc0-855e-f3e832f6b779` | `eff20dac-b33b-4509-8c6c-fed15bbf4d40` |
| USER-006 on Catalog | `13977dc1-fb2a-4b4d-a700-a51bbcd59d4f` | `61c52807-7851-49bd-b1fb-c1f207552187` |
| USER-020 on Catalog | `0344cd3b-a240-4907-98a1-8f5b8fda7d49` | `2a96fd5b-1ab6-48c4-80f9-09cd01ab1d65` |
| BO-001 notebook on Notebook | `a7d58978-d280-46c8-af3b-b5c56f2f518d` | `105fbddc-cb5b-4861-8972-9820f6325c3d` |
| BO-001 notebook on Field Notes | `b9ff2a38-1f53-48ad-8e9b-2ce84540feca` | `51f8696f-d852-4bda-bd8b-93625b831491` |
| BO-001 task on Task Board | `43c10f45-5484-4f05-b6fd-bf69820043b7` | `89854037-ff40-465d-984d-7b8962a89fc2` |

The evidence inventory found 22 case executions with a verified outcome across 16 runs. These comprised 10 required catalog executions, six optional catalog executions, and six BO-001 executions. Two additional BO-001 interruption checks ended Incomplete and are excluded from verified outcomes. The six definitive BO-001 runs each made one write, verified against the fixture's independent write tracking.

The team-wide figure of 2,000+ cases remains unverified. The shared workbook and local fixture stores do not establish production library totals. Reconciling that figure requires the complete project case export and stable source IDs, review status, and links to saved run evidence.

The frozen demo branch and tag remained at `ce06a5ddea4049e6063e10aa32bc27e1ba3f9e7a`. The demo ZIP's SHA-256 matched `69a9473cb89a851b1aa0645dcd9ac06fd7ebdfafb356eb55257cf2bbb7d99754` after the audit.
