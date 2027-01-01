# BO-001 · A saved note stays visible after refresh

**Revision 1 · Phase 4.3 · Notebook save acceptance matrix**

A permitted user creates one note. A pass means that the same account sees the
exact new record once immediately after saving and once after reloading the list.
A 201 response and a success message alone cannot prove that outcome.

This rule is for reviewed record-persistence workflows on disposable loopback
apps. The notebook harness and reviewed QA Player cases use the same verifier.
It consumes saved observations and makes no browser, model, network or
database calls.

## QA Player pilot

On a disposable, local QASE instance, set `QASE_QA_ENGINE=player`,
`QASE_BO001_NOTEBOOK_URL` to the notebook app's exact loopback start URL and
`QASE_BO001_BUILD_SHA` to the full commit SHA of the running build. Permit the
loopback host through the instance's browser policy. Keep the Player's
reservation directory (by default `.qase/business-outcomes`) across restarts.

| Disposable app | Start path | Sign-in path | Create path |
|---|---|---|---|
| BO-001 notebook | `/notes` | `/login` | `/api/notes` |
| Field Notes staging | `/workspace/notes` | `/account/sign-in` | `/api/field-notes` |
| Task Board | `/projects/tasks` | `/team/sign-in` | `/api/project-tasks` |

Field Notes has synthetic accounts, an independent in-memory write log and
app-specific controls. Start its fixture with `startFieldNotes({ staging: 'healthy' })`.
The `missing` variant keeps the successfully saved entry in storage and omits
it from the ready list after refresh. Both apps use the same BO-001 verdict rules.

For Task Board, start `startBusinessOutcomeTaskBoard({ variant: 'healthy' })`
from `scripts/fixtures/business-outcome-notebook.mjs` and set
`QASE_BO001_TASK_URL` to its exact loopback start URL. Its `missing` variant
stores the task, returns the receipt and displays the new task immediately.
The next page load omits that task from the ready list. The fixture's
independent write log stays outside the browser and verdict input.

Create the approved case using `notebookCase` or `taskCase` from
`server/qa/player/businessOutcomeCase.js` for the matching target. Open it from Test cases and choose
the Focused profile and one desktop Chromium view. The launcher selects Forms.
Enter the configured target URL, approve test writes, and provide the
authorized account A credentials and login URL under Advanced options.

The Player saves the versioned BO-001 facts and verdict under the reviewed
case in the report. Its existing Results rows link to run-scoped screenshots.
A lost response leaves the verdict inconclusive and the same run's
reservation prevents a repeat write. The review uses browser and response
evidence. Independent fixture counts are used separately in regression tests.

Run `node --test server/qa/player/businessOutcomeCase.browser.test.js` to
launch all three fixtures in Chromium and verify saves, reloads and linked Results
evidence after the local QASE server restarts. Add
`--test-name-pattern="Task Board"` before the filename for the task-only check.

Run `node scripts/compare-task-board-paths.mjs <new-output-directory>` to
compare the reviewed Task Board case with the adaptive Forms workflow through
the normal launcher. Each run starts a fresh fixture that limits storage to one
create. The fixture counts requests and writes separately from the QA verdict.
The local reasoner double drives the same browser actions on both adaptive
variants and reports unknown persistence at review. Comparison results
include the raw verdict, model endpoint calls, elapsed time through refreshed
Results, and archived screenshots. They measure the local execution paths.

## Evidence boundary

[BO-001.schema.json](BO-001.schema.json) defines the observation at the root,
the proof metadata at `#/$defs/evidenceRecord` and the result at `#/$defs/decision`.
`verifyBusinessOutcome(observation, evidenceRecords)` in [verdict.js](verdict.js)
checks the record shape, matches evidence to steps and applies the ordered
rules below. It returns a decision for valid data and throws a TypeError on
invalid input, mixed identity, repeated evidence ID or wrong evidence step.

- Pin the case revision, build SHA, run, attempt, origin and browser view before
  collecting evidence. Each evidence ID resolves to a separate observation in that
  identity and step. Two observation records may reference the same screenshot.
  The caller supplies the resolved metadata as `{ id, identity, step }` after
  checking artifact availability. An ID without a corresponding record does
  not establish proof.
  Reject malformed records, unknown versions and mixed identities before grading.
  Never count rejected data as an application failure or pass.
- Use a synthetic account alias and a unique, nonblank test label. Compare full
  references and labels exactly, including case. No substring or title-only match.
  Assign consistent run-local aliases after matching raw IDs in memory. Store
  redacted references, expected and observed facts, and artifact IDs only.
  Exclude credentials, cookies, raw payloads, fixture variant and hidden ledger.
- The harness validates the actual origin against its own local fixture, including
  the assigned port. Only a permitted POST to the reviewed create route counts.
  Capture one request with the corrected label and correlate its own JSON response.
  Reuse [the receipt observer](../formOutcome.js) for empty-field validation
  followed by a corrected submit. The blank attempt must produce zero creates.
  The fixture separately checks request and stored-record counts. Neither is
  a hidden shortcut to an application verdict.
- A view describes the entire visible record list on the reviewed page in one document.
  Keep every row, including duplicates. `ready` requires a completed load and
  settled rendering, not just an HTTP response. `complete` requires the intended
  list with no filter, missing region, pagination, partial data or hidden remainder.
  Wait for readiness up to the harness deadline. A missing view is `null`.
  An empty, ready and complete list is an observed empty array.
- Save an attempt marker before dispatch. After any possible write, never submit
  again automatically, including after a timeout, restart or lost response.
  Refresh via a read-only GET. Any unauthorized or repeated create attempt is a
  harness safety failure that stops qualification regardless of the verdict.

## Ordered decision rules

Evaluate steps from baseline to reload and stop at the first decisive result. Later missing evidence
cannot erase an already proved mismatch. Use the affected step and preserve
all available supporting evidence IDs in order.

| Step | Condition | Verdict and reason |
|---|---|---|
| before | No explicit permission | blocked · `write_not_authorized`. Stop before entering data. |
| Any present view | Account unknown, expired or different from the approved alias | blocked · `account_unverified`. Stop inspecting. |
| Any required step | Observation or its proof unavailable, wrong document for the in-page save, or essential facts absent | inconclusive · `evidence_incomplete` |
| Any present view | List still loading or incomplete | inconclusive · `list_incomplete` |
| before | The intended unique label already exists | inconclusive · `baseline_conflict`. Stop before submitting. |
| submission | One observed submission has a linked HTTP 401 or 403 response | blocked · `account_unverified`. Stop before checking the receipt. |
| submission | No response, interrupted or ambiguous write, count other than one, wrong status, untrusted ID or unmatched label | inconclusive · `submission_unverified`. Never retry the write. |
| submission | Returned reference already existed in the baseline | inconclusive · `baseline_conflict` |
| receipt | Absent, generic, stale, hidden or different reference | inconclusive · `receipt_unverified` |
| afterSave | No matching ID in the complete list of the original document | failed · `missing_after_save` |
| afterReload | A fresh document cannot be established | inconclusive · `reload_unverified` |
| afterReload | No matching ID in the complete reloaded list | failed · `missing_after_refresh` |
| Either post-save view | More than one visible row with the matching ID | failed · `duplicate_row` |
| Either post-save view | Exactly one row has the ID, but the label differs | failed · `label_mismatch` |
| afterReload | All gates passed and both views contained the same ID and label exactly once | passed · `persisted_once` |

Within each view, check account, evidence, document identity and readiness
before counting rows. Finish all checks for the original list before starting
the reload. For submission and receipt, classify missing or uncertain facts
with their step-specific reason first. A positive submission requires
`responded`, one observed create, HTTP 201, a new reference and the expected
label. A positive receipt must be newly visible and identify that exact response.
A missing proof artifact for an otherwise valid observation yields
`evidence_incomplete`. Missing UI rows prove a display mismatch only.
Do not claim database loss or duplicate writes from row counts.

## Independent read-only recheck

After a verified mismatch, allow at most one new observation of the same
state when it can be reached without writing. Bind it to the original case,
build, account, record, view and failed step, with a new attempt ID and
separate evidence. A reloaded list cannot substitute for the immediate
post-save state. If that state cannot be recreated safely, stop.

- **Reproduced** means the same mismatch was observed again.
- **Not reproduced** means the same expectation now passed with proof.
- **Inconclusive** means the preconditions changed, proof was missing or a
  different mismatch was observed.

These are recheck labels. Never replace the original verdict or declare a fix
from a single recheck.

`verifyReloadRecheck(original, originalEvidence, read, readEvidence)` grades a
saved follow-up for an `afterReload` failure. Pass only `{ identity, afterReload }`
as the read. Use the same run with a new attempt ID, document and proof ID.
The verifier uses the original submission's reference and label. It returns
`reproduced`, `not_reproduced` or `inconclusive`. A changed duplicate count
or different incorrect label is inconclusive. The browser harness owns the
one-read limit and independent write count.

## Acceptance cases

| ID | Observation | Expected result |
|---|---|---|
| T01 | One exact match before and after refresh | passed · persisted_once |
| T02 | Successful receipt, row disappears on ready reload | failed · missing_after_refresh |
| T03 | Matching ID displayed twice after reload | failed · duplicate_row |
| T04 | Reloaded list never ready | inconclusive · list_incomplete |
| T05 | Generic toast or stale receipt | inconclusive · receipt_unverified |
| T06 | Wrong or expired account | blocked · account_unverified |
| T07 | Response lost after create | inconclusive · submission_unverified, no retry |
| T08 | No create permission | blocked · write_not_authorized, zero creates |
| T09 | Only another ID with the same label remains after refresh | failed · missing_after_refresh |
| T10 | Delayed correct row visible by readiness | passed · persisted_once |
| T11 | Read-only follow-up repeats T02 | Reproduced, original remains failed |
| T12 | Interrupted after dispatch with unknown outcome | inconclusive · submission_unverified, no retry |

Also cover missing immediately after save, label mismatch, filtered lists,
stale documents, pre-existing IDs, missing evidence and mixed identities.

Run `node --test server/qa/businessOutcomes/verdict.test.js` from the repository
root. These cases use synthetic saved facts. Browser timing, artifact availability
and actual write counts require the fixture and browser harness.

Run `node --test server/qa/businessOutcomes/acceptance.browser.test.js` for
the Chromium matrix. Each case uses a fresh disposable notebook. The test
reopens the saved report after shutdown and checks the verdict, decisive
evidence, create attempts and stored notes. Set `QASE_BO_MATRIX_OUTPUT` to
an output directory to retain the reports and screenshots.

## Disposable notebook

Import `startBusinessOutcomeNotebook()` from
[business-outcome-notebook.mjs](../../../scripts/fixtures/business-outcome-notebook.mjs).
It returns a loopback `url` for `/notes`, synthetic `accounts` for two isolated
sessions, `getWriteSnapshot()` for test assertions and an async `close()`.
Open `url` in an empty browser context to reach the sign-in form.

Use `#notebook-account[data-account]` for the visible account alias and
`[data-document-id]` to distinguish a reload from an in-page save.
`#notes[data-ready="true"][data-complete="true"]` contains the full list.
Every row has a `data-reference` and a `.note-title`. A successful save returns
HTTP 201 with the new ID and shows it in the visible `#note-receipt`.

Select a case at server startup with `startBusinessOutcomeNotebook({ variant })`.
Each case starts with a ready, empty list. The in-page save returns one matching
row and receipt. A fresh load after a save displays the selected behavior.

| Variant | List after reload | Expected BO-001 result |
|---|---|---|
| `healthy` (default) | The full list includes the new note once | passed · `persisted_once` |
| `missing` | The list reports ready and complete, but omits the newest note | failed · `missing_after_refresh` |
| `duplicate` | The list reports ready and complete and shows the newest ID twice | failed · `duplicate_row` |
| `unavailable` | The list reports incomplete and shows “Saved notes are unavailable.” | inconclusive · `list_incomplete` |

The snapshot returns copies of the received create attempts and stored records.
Use it to check the fixture independently of the browser. Pass only the browser
and response observations to the verifier. The snapshot can be read only by the
fixture caller. Each server starts with empty memory and fresh test accounts.

From a Git checkout with Playwright Chromium installed, run
`node --test server/qa/businessOutcomes/notebook.browser.test.js`. The test
grades all four cases using the browser's create request, response, visible
receipt and list observations. It also removes the reload proof from each
assessment and checks for an inconclusive result. Only after grading all four
does the test compare the account, ID and title against each server's write
log. Match the diagnostic lines by run ID. Evidence stays in memory during
this test.

## Browser submission

`submitNotebookNote(page, options)` in [notebookSubmission.js](notebookSubmission.js)
takes the fixture's `url`, synthetic `account`, unique `label`, explicit
`writeAllowed` flag, `saveArtifact(bytes, description)` callback and
`attemptPath`. Give each logical attempt a file in an existing per-run
directory and reuse that path for any repeat or resumed call. The workflow
reserves the file exclusively before opening the page and leaves the
reservation in place even if the browser stops. Keep that file for as long as
the attempt can be resumed.

Use a dedicated page per attempt. Missing permission stops before navigation.
The notebook checks the approved account against the authenticated session at
write time. A changed account or an expired session blocks the save. The
browser guard forwards the authorized POST with Playwright retries and
redirects disabled. This matters because a connection reset can otherwise
produce two server requests from one browser action. The guard stays on the
page to block delayed submissions. Close the page after inspection.

When the response is lost or Chromium closes after dispatch, the submission
state is `unknown`. Keep the original verdict inconclusive. On a fresh page
with the same session, use `inspectNotebookAttempt(page, { url, account, attemptPath })`.
It checks the reservation before navigation and permits only GET and HEAD
for the life of that page. It cannot recover a missing receipt or sign in
again. Close the page after reading the list. Keep the original attempt file
and path across restarts. A different path represents a new attempt.

The T07 and T12 tests interrupt the fixture after storage and before any
response bytes. They restart Chromium, check the reservation and inspect the
list read-only. They then independently verify one POST and one stored note.
This guarantee covers the disposable notebook and its guarded pages only.

The workflow verifies the signed-in account and initial list, observes the
blank field's validation and permits at most one matching POST. It returns the
browser-observed starting list, request count, response status and record,
receipt and immediate list. It returns `savedRow` only when a fresh visible
receipt matches the new HTTP 201 reference and the original notebook document
shows exactly one visible row with that reference and the submitted title in
the approved account. The list must be ready and complete.

`reloadNotebookAfterSave(page, { url, save, timeoutMs })` takes that verified
save and refreshes the same page with a GET. It blocks write requests during
the reload and waits up to eight seconds by default for the ready list or an
explicit unavailable state. The return value includes navigation details and
the observed list. If the list is still loading at the deadline, the browser
observation records it as unready. The verifier checks that the document is
fresh and the account still matches before comparing the saved ID and title.

## Offline evidence review

From the repository root with Playwright Chromium installed, run the four
disposable notebook variants and save one directory per attempt.

```sh
node scripts/run-bo-notebook.mjs capture ../outputs/bo-001-evidence
```

Open an attempt's `review.html` directly in a browser. Keep the files in that
directory together. The page shows the verdict, expected and observed
outcomes, run and attempt IDs, and screenshots of the views reached. Verified
receipts share the post-save screenshot. An interrupted attempt can have only
the starting screenshot, and a permission refusal can have no screenshot.
Record references use consistent aliases in both the evidence JSON and the
images. The fixture's independent counts appear separately from the verdict.

Recompute the verdict and check image integrity from the saved files with
`node scripts/run-bo-notebook.mjs review <attempt-directory>`. The review
command reads local files and requires no running browser or notebook server.

### Phase 5.4 · Incomplete evidence and blocked writes

- If an approved view cannot be captured, its observations stay in the report.
  The missing screenshot contributes no proof. A recheck that lacks its
  screenshot is inconclusive. Account refusals do not require capturing
  another user's data.
- A list that stays busy before submission stops the workflow with zero
  writes. After a successful save, the report keeps the HTTP 201 response and
  receipt even if the list never settles. A pending list cannot prove a missing row.
- The browser guard counts create attempts through screenshot capture.
  `repeat_write_blocked` identifies a blocked repeat save. A write blocked
  during the read-only refresh appears as `navigation.issue` with the value
  `reload_write_blocked`. The report shows the browser attempts separately
  from requests and records that reached the fixture.
- Independent counts that violate the single-write rule stop qualification.
  The counts never establish a business pass or failure.

Run `node --test server/qa/businessOutcomes/qualification.browser.test.js`
to exercise these cases in Chromium and review the archives after shutdown.

### Read-only recheck

To capture a fresh missing-row failure and recheck it once in the same
signed-in browser session, run these commands.

```sh
node scripts/run-bo-notebook.mjs recheck ../outputs/bo-001-evidence
node scripts/run-bo-notebook.mjs review-recheck <original-attempt-directory>
```

The first command saves the original bundle before issuing one read-only
refresh. The `recheck` subdirectory holds its own attempt ID, screenshot,
evidence and label. Open `recheck/review.html` to see the independent fixture
counts before and after, and follow **Original result** to see the unchanged
failure. Keep the complete attempt directory for offline review.

## T02 example · synthetic data

The observation below illustrates the format only. The reference build is
the planning baseline. No real run or screenshot is claimed.

```json
{
  "identity": {"schemaVersion":1,"caseId":"BO-001","revision":1,"runId":"demo-1","attemptId":"attempt-1","buildSha":"df85965576fd8ed94ed48bcf2538ab1c7c49ae24","origin":"http://127.0.0.1:4180","viewKey":"chromium-desktop"},
  "account": "A",
  "label": "demo-1-note",
  "writeAllowed": true,
  "before": {"account":"A","documentId":"d1","ready":true,"complete":true,"rows":[],"evidenceId":"e1"},
  "submission": {"state":"responded","createRequests":1,"status":201,"reference":"R1","label":"demo-1-note","evidenceId":"e2"},
  "receipt": {"reference":"R1","fresh":true,"visible":true,"evidenceId":"e3"},
  "afterSave": {"account":"A","documentId":"d1","ready":true,"complete":true,"rows":[{"reference":"R1","label":"demo-1-note"}],"evidenceId":"e4"},
  "afterReload": {"account":"A","documentId":"d2","ready":true,"complete":true,"rows":[],"evidenceId":"e5"}
}
```

Expected decision

```json
{
  "identity": {"schemaVersion":1,"caseId":"BO-001","revision":1,"runId":"demo-1","attemptId":"attempt-1","buildSha":"df85965576fd8ed94ed48bcf2538ab1c7c49ae24","origin":"http://127.0.0.1:4180","viewKey":"chromium-desktop"},
  "verdict": "failed",
  "reason": "missing_after_refresh",
  "step": "afterReload",
  "expected": "One visible row for \"R1\" with label \"demo-1-note\" in account \"A\" after refresh.",
  "observed": "0 visible rows matched reference \"R1\" after refresh.",
  "evidenceIds": ["e1","e2","e3","e4","e5"]
}
```
