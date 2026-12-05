# QA engine

QA mode runs on a host-orchestrated engine in `server/qa/`. Deterministic
detectors do the measuring, the reasoning model explores user journeys and
reviews screenshots, and JEV verifies and grades every candidate before it
becomes a finding. Every run ends with a published report and a fix prompt
for each finding — model outages, phase errors and user stops become report
limitations, never stuck runs.

## Why it replaced the hybrid runtime

The previous hybrid QA runtime drove one CleanSlate SDK loop and gated every
model tool call through a scenario ledger. Runs ended in `interrupted` or
`awaiting_input` whenever a gate fired: no progress in three SDK segments,
a missing JEV usage receipt, a discovery timeout, an expired 24-hour model
qualification, an uncertain action or a budget question. Detection depended
on the model choosing the right fixed checks, so layout, animation and
security defects were rarely reported. The engine inverts this: the host runs
a fixed, complete test plan and uses models only where judgement helps.

## Pipeline (adaptive architecture)

The engine observes the application before it plans anything. Nothing in it is
application specific: what gets tested follows from what it finds.

| Stage | What happens | Module |
| --- | --- | --- |
| `observe` | Open the target; record DOM features, accessibility snapshot, console/network counts, sign-in entry points (password form, two-step identifier form, sign-in links, SSO, CAPTCHA/MFA) and a screenshot. **No plan exists yet.** | `engine.js`, `appGraph.js`, `signin.js` |
| `signin` | When sign-in exists (or an account was supplied): use the vault account, asking once through the secure card if none was given; handle identifier-first sign-in; verify the session by opening the next page; MFA/CAPTCHA pause for a person and are never bypassed | `signin.js`, `engine.js` |
| `discover` | Crawl public pages in a **signed-out** context, then the signed-in area, into the application graph (pages, features, transitions, auth state, roles). A signed-in page that bounces to sign-in triggers re-authentication (bounded by `QASE_QA_MAX_REAUTH`) and a retry | `crawl.js`, `appGraph.js`, `engine.js` |
| `plan` | Scenarios = graph × capability registry (`planner.js`), plus user journeys the reasoner proposes from the graph summary; a deterministic journey when the reasoner fails | `planner.js`, `capabilities.js` |
| `execute` | Scenarios run by priority (access control and core flows first, visual review last). Each scenario is checkpointed. After every scenario the plan is re-derived from the graph; new pages, features, roles or sessions add scenarios and record a **revision** | `engine.js`, `executors.js`, detectors |
| `triage` | Merge duplicates, verify with JEV, **threshold 0.70**: JEV verdicts from 0.50 up to 0.70 get the brain's second opinion, grade severity | `triage.js`, `router.js` |
| `publish` | Capability coverage for all 154 categories (including DOM integrity and idle animations), the **completion gate**, findings with fix guidance, the 25-section report | `capabilities.js`, `completionGate.js`, `report.js` |

Stages share the remaining budget (`STAGE_SHARE`); scenarios share the
execute budget (journeys and visual review get larger slices). Time spent
waiting for the owner is not counted. A user stop, budget end or error marks
every scenario that did not run as `not_executed` with the reason, and
`triage` and `publish` still run.

### Application graph and plan

`session.hybrid.graph` holds pages (`discoveredBy`: observe / crawl /
signed-in / explore; `auth`: public / signed-in / protected), per-page
features (search, filter, sort, pagination, table, forms, upload, media,
menus, dialogs, manifest, websocket, restricted…), transitions, auth state
and roles. `session.hybrid.plan` holds scenarios
(`{ id, unit, title, targets, capabilities, priority, state, reason, origin, revision }`)
and every revision with its trigger. Pages reached only by a journey join the
graph unaudited and get a `page_audit` scenario in the next revision.

### Capability registry (154 categories)

`capabilities.js` lists every category with applicability (a graph feature),
access (public / signed-in), executor units, safety class, evidence,
pass/fail criteria, recovery and support (`executed`, `partial` with a note,
or `unsupported` with the prerequisite that would make it runnable). Coverage
states are `passed`, `failed`, `blocked`, `inconclusive`, `not_applicable`,
`unsupported` and `not_executed`. A category is `passed` only when one of
its executors actually ran; writes, destructive tests, load tests, payments,
MFA/CAPTCHA and SSO are `unsupported` until the owner authorizes them.

DOM integrity (`dom` group) is checked three ways: the page audit inspects
the built DOM (controls nested in controls, nested forms, list items outside
lists, aria/label references to missing ids, focusable content inside
`aria-hidden`, unknown roles, DOM size and depth); the `dom_idle` unit leaves
a page untouched and records DOM churn, infinite animations on hidden or
off-screen elements and animation-frame loops while nothing moves
(`detectors/dom.js`); and the interaction runner snapshots the DOM around
each menu or dialog (new duplicate ids or dangling references when it opens)
and opens and closes it three more times to catch DOM leaks.

### Completion gate

`completionGate.js` decides `complete` / `partial` / `blocked` from recorded
state only: target loaded, observation before planning, graph and plan
exist, every scenario terminal and executed, non-pass states explained,
authentication resolved (signed in or a recorded reason), no unexecuted
category marked passed, every finding has an observed result and evidence,
triage ran. A model saying "testing is complete" (the explorer's `finish`)
ends only that journey; it never satisfies a gate check. A clean verdict
becomes `partial` when the gate is not `complete`.

### Hybrid routing

`router.js` wraps the model client. Planning, exploration, visual review and
report writing go to the reasoner; verification goes to JEV; uncertain JEV
verdicts escalate to the reasoner; when a model is unavailable the router
falls back (JEV → reasoner → deterministic) and logs why. Every decision and
its token cost per task is kept in `hybrid.routing` and shown in report
sections 23–24.

## What it detects

Every detector returns *candidates* in one shape (`findings.js`): detector,
category, severity, confidence, title, URL, viewport, selector, expected,
actual, evidence, steps, fix guidance and an optional screenshot artifact.

**Layout and visual** — text overlapping text (measured on text line boxes,
not element boxes), controls covered by other elements (via
`elementFromPoint`), text hidden behind opaque elements, clipped text,
text spilling out of buttons/badges, horizontal overflow per viewport (using
the real device width), large fixed overlays, broken and distorted images,
content that stays invisible after scrolling into view, missing viewport meta.
Screenshots are annotated with a highlight box.

**Interaction and animation** — dead controls, toggles that open nothing,
stale `aria-expanded`, panels that open off-screen, behind other content, or
clipped by an `overflow: hidden` ancestor, animations that never finish
(panel left semi-transparent), slow animations (≥1 s), animated layout
properties, dropped frames during an animation, scrollbar jumps when an
overlay opens, dialogs that keep focus behind them, Escape that does not
close overlays, hover submenus that close before the pointer reaches them,
motion that ignores `prefers-reduced-motion`, layout shift during load (CLS).
Three frames of every interaction are captured for the visual reviewer.

**Forms** — empty required data sent without validation, silent rejection,
malformed emails accepted, password fields typed in plain text.

**Accessibility** — controls without accessible names, unlabeled fields,
missing alt text, contrast below WCAG thresholds, missing `lang`, disabled
zoom, small touch targets (WCAG 2.5.8 spacing exception applied), duplicate
ids, focus and Escape handling above.

**Content, console, network, performance** — `undefined`/`NaN`/`[object
Object]`/template placeholders in the UI, lorem ipsum, blank pages, missing
titles and headings, broken in-page anchors, uncaught exceptions, console
errors, failed API and asset requests, broken internal/external links, slow
LCP/load, long main-thread tasks, page weight.

**Security (non-destructive)** — CSP missing/weak, HSTS, clickjacking
(frame-ancestors / X-Frame-Options), `nosniff`, Referrer-Policy, version
disclosure, session cookie flags, CORS origin reflection (with credentials),
HTTP served without redirect, exposed files (`.git`, `.env`, backups,
`server-status`, `phpinfo`, … verified by content signature, soft-404 aware),
public source maps, secrets in client JavaScript (AWS, Stripe, GitHub,
OpenAI/Anthropic keys …, redacted in the report), vulnerable client libraries
(jQuery, AngularJS, Lodash, Bootstrap, Moment, Handlebars, DOMPurify),
reflected XSS and script-context reflection using an inert `<qase-probe>`
marker, DOM XSS through the URL fragment, error-based SQL injection
indicators (single quote only), open redirects on sign-in/redirect routes,
missing CSRF tokens (indicator), credentials over HTTP, debug output and
stack traces. No probe executes script, changes data or attempts to
authenticate.

**AI exploration** — the reasoner gets a compact page observation (refs for
interactive elements, visible text, recent errors) and tools: `click`,
`type`, `select`, `press`, `navigate`, `scroll`, `back`, `look` (screenshot),
`report_issue`, `finish`. It focuses on behaviour: wrong results, broken
flows, counters that do not update, edge-case input. Destructive labels are
refused and writes are blocked by the browser layer.

## JEV drives, the reasoner thinks

AI journeys run with **JEV as the hands and the reasoning model as the brain**
(`QASE_QA_DRIVER=jev`, the default; `jevDriver.js`, `explorer.js`):

- **Brain, once per screen** (`purpose: 'screen'`): on the first screen and
  whenever an action opens a new one (URL change, dialog, or four or more new
  elements), and after at most 8 actions on the same screen, the reasoner gets
  the marked screenshot, the observation and the RESULT of every action JEV
  took since its last review. It reports the real defects it sees (they enter
  triage like any explorer finding), and sets the screen's test goal, the
  controls to focus on, the values to type and what each control should do.
- **JEV, every action** (`purpose: 'action'`): one Decisions call per step with a
  `choice` among options QASE built from the observed DOM — click a control,
  type the brain's value (or a safe default for the field type; never a
  password), choose a select option, press Escape on a pop-up, scroll, go back
  — plus `review` (hand back to the brain) and `finish`. The same call asks a
  `noul` question: did the previous action behave as a user would expect? A
  probability under 0.3 sends the brain to look at once (JEV's chosen next
  action waits and runs afterwards).
- Options never include destructive controls, off-site links, covered
  controls or password fields, and every option runs through the explorer's
  own tool runner: write blocking, aimed presses, result diffs and loop
  detection all apply.
- JEV cannot write text, so it never invents values or URLs; the reasoner
  never clicks.
- If JEV is unavailable at the start, or stops answering mid-journey, the
  reasoner drives the remaining steps and the report says so. If the
  reasoner is unavailable, JEV tests without screen reviews (a limitation).
- JEV budget: `QASE_QA_JEV_CALLS` (600) with `QASE_QA_JEV_TRIAGE_RESERVE` (30)
  calls that actions never spend, so findings can always be verified.
- Efficiency rules (from a measured run where 41% of brain reviews were
  avoidable): a `#anchor` jump on the same page is not a new screen; JEV is
  not asked about an action the brain has just reviewed; header, navigation
  and footer buttons are offered once per run, and navigation links only to
  pages the journey has not visited; the brain is told what it already
  reported in the journey and never reports it again.
- `settle` waits for the scroll position to stop moving as well as the DOM
  and network, so a screenshot never shows a smooth scroll mid-way (a source
  of false "anchor scrolls to the wrong section" reports).
- Reports of one defect in different words ("Sticky header overlaps FAQ
  heading", "Sticky nav overlaps anchored cards") merge before verification
  (`sameDefect` in `findings.js`), so the defect is judged once with all of
  its evidence and places.
- JEV's verification question asks whether a candidate is **true**, not how
  severe it is (impact is graded separately), so a real but minor problem
  such as a missing security header is kept with a low severity instead of
  falling under the threshold.

## Models

`models.js` wraps both models with timeouts, retries for 408/409/425/429/5xx,
a circuit breaker (three consecutive failures disable a model for the run)
and per-run call/token caps.

- **Reasoner**: OpenAI-compatible `chat/completions` (default
  `drytis/claude-opus-4.7` at `https://llm.drytis.ai/v1`), with native tool
  calls and `image_url` parts for vision.
- **JEV**: TypeSafe Decisions (`jev-1.13`). Each candidate gets a `noul`
  question ("is this a genuine user-impacting defect?") and a `score`
  question (impact 0–4). Answers are validated individually; a missing usage
  receipt never discards valid answers.

Keys: `QASE_REASONER_API_KEY` / `JEV_API_KEY`, falling back to the account's
configured key / `QASE_API_KEY`. Neither model is required.

## The conversation

The engine talks in the run conversation (`role: 'agent'`):

| Message kind | When | Rendered by |
| --- | --- | --- |
| `qa-step` | Start of the run and the end of every phase: what was tested, how many possible issues (by category) | `public/qaConversation.js` (markdown) |
| `qa-finding` | After triage, one per confirmed finding (most severe first, up to 15); id `qaf-<findingId>` | finding card: severity, page, viewports, screenshot, Copy fix prompt, Details |
| `qa-report` | Last message; id `qa-report-<ts>` | report card: verdict, counts, summary, what was not tested, PDF, all fix prompts |

Messages carry only id, role, kind and text, so they survive the PostgreSQL
store unchanged; the cards read the finding and report from the session.

### Asking for a test account

When no test account was given at launch and the site has a sign-in form
(`hasLoginForm` in `signin.js`: a visible password field in a form with a
submit control, or next to a "Sign in"/"Log in" button), the engine sets
`session.pendingQuestion = { kind: 'qa_credentials', … }`, moves the run to
`awaiting_input` and waits on `record.qaAnswer`:

- `POST /api/sessions/:id/credentials` stores the account in the run vault and
  resumes the engine, which signs in (one write window) and continues signed in;
- `POST /api/sessions/:id/answer`, or a chat reply such as "skip", continues
  with public pages only. A password typed into the chat is never accepted;
- no answer within `QASE_QA_CREDENTIAL_WAIT_MINUTES` (10) continues public-only;
- a failed sign-in is reported and asked once more;
- after a server restart the question is still pending; answering it resumes
  the run from its last completed phase.

Scheduled/matrix runs (`session.matrixRunId`) never ask.

## Avoiding false positives

QASE blocks writes and off-site navigations while testing. Their side effects
are not defects, so:

- interaction tests skip controls whose click tried to leave the site or send
  data, and never grade spinners or other infinite animations;
- explorer findings observed right after a blocked request carry
  `data.harness` and a low confidence; JEV and the reasoner get `HARNESS_NOTE`
  (`triage.js`) with every verification;
- an icon button inside a field (show password, clear) is an adornment, not an
  element covering the field;
- low contrast is re-measured on rendered pixels; claims the pixels disprove
  (pseudo-element, gradient or image backgrounds) are dropped;
- the same automated finding on several pages is merged into one finding that
  lists every page.

## Triage rule

Threshold `T` = `QASE_QA_JEV_THRESHOLD` (0.70), band `B` = `QASE_QA_JEV_BAND` (0.50):

```
JEV probability ≥ T          → finding
B ≤ JEV probability < T      → the brain gives a second opinion; finding only if it is ≥ T
JEV probability < B          → dismissed
JEV unavailable              → the brain verifies, same threshold
no verifier                  → detector confidence (model issues: 0.85 × own) must reach T
```

The verifier's probability decides: a high-confidence detector cannot outvote
a JEV verdict that the defect is not real. Each finding records the
probability that decided it (`score`) and the threshold. Model-sourced candidates take
the verifier's severity; a detector's measured severity may drop one step, and
rises one step only when the verifier rates it at least two steps higher. Dismissed candidates are listed in the report
(`report.qaEngine.dismissed`) so nothing is silently dropped.

The verdict is deterministic: `blocked` if the target never loaded, `fail`
with any critical/high finding, `pass_with_issues` with other findings,
`partial` when a coverage-affecting phase did not finish, otherwise `pass`.

## Safety

- **Scope**: top-level navigation stays on the target origin plus
  `QASE_BROWSER_ALLOWED_ORIGINS`; blocked navigations answer HTTP 204 so the
  tab keeps its state.
- **Private networks**: every browser request and every server-side probe goes
  through the shared `browserPolicy` (SSRF protection). Allow approved
  internal targets with `QASE_BROWSER_ALLOWED_PRIVATE_HOSTS`.
- **Read-only**: during interaction every non-GET request is blocked (GraphQL
  queries excepted) and form POST navigations are always blocked, unless the
  owner enabled "Allow test data writes". The test-account sign-in submit is
  the only other write, inside a 10-second window.
- **Credentials**: the test account is stored in the run's encrypted vault
  (`server/secrets.js`) and resolved only at the keyboard in `signin.js`.
  All candidates and findings pass through `redact()`.
- Service workers are blocked so routing sees all traffic.

`server/qa/browser.test.js` locks these properties in.

## Persistence and resume

State lives in `session.hybrid` (version 2, `architecture: "adaptive"`; the PostgreSQL column
`qa_runs.hybrid_qa` from migration 043 stores it, see `hybridPersistence.js`).
Per-finding details that the findings table has no columns for (fix guidance,
selector, viewports, screenshot) are kept in `hybrid.findingDetails` and
re-attached on load. After a process restart `runResume.js` hands
interrupted QA runs straight back to the engine, which skips completed
stages and resumes the plan: a scenario that was running is re-queued when it
is read-only and marked `inconclusive` (never replayed) when it could have
side effects. Runs created by the previous hybrid runtime (version 1) remain
readable; continuing one starts the engine.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `QASE_QA_MAX_MINUTES` | 15 | Run budget (phases share the remaining time; waiting for the owner is not counted) |
| `QASE_QA_ASK_CREDENTIALS` | true | `false`: never ask for a test account |
| `QASE_QA_CREDENTIAL_WAIT_MINUTES` | 10 | How long the agent waits for the sign-in answer |
| `QASE_QA_MAX_PAGES` | 12 | Pages crawled and audited |
| `QASE_QA_VIEWPORT_PAGES` | 5 | Pages re-audited on extra viewports |
| `QASE_QA_INTERACTION_PAGES` | 4 | Pages whose toggles and animations are tested |
| `QASE_QA_TRIGGERS_PER_PAGE` | 8 | Controls tested per page and viewport |
| `QASE_QA_EXPLORE_STEPS` | 30 | Reasoner exploration steps |
| `QASE_QA_VISUAL_SHOTS` | 8 | Screenshots sent for visual review |
| `QASE_QA_REASONER_TOKENS` / `_CALLS` | 600000 / 80 | Reasoner caps |
| `QASE_QA_DRIVER` | jev | `jev`: JEV chooses every action, the reasoner reviews each screen; `reasoner`: the reasoner does both |
| `QASE_QA_JEV_THRESHOLD` | 0.70 | JEV probability at which a candidate becomes a finding |
| `QASE_QA_JEV_BAND` | 0.50 | JEV verdicts from here up to the threshold get the brain's second opinion |
| `QASE_QA_JEV_CALLS` / `QASE_QA_JEV_TRIAGE_RESERVE` | 600 / 30 | JEV call cap, and calls kept for verification |
| `QASE_QA_REASONER`, `QASE_QA_JEV` | true | Set `false` to disable a model |
| `QASE_REASONER_MODEL`, `QASE_REASONER_BASE_URL`, `QASE_REASONER_VISION` | Opus / Drytis gateway / true | Reasoner endpoint |
| `QASE_QA_MAX_ARTIFACTS` | 120 | Screenshots saved per run |
| `QASE_QA_JOURNEYS` | 3 | User journeys the reasoner may plan |
| `QASE_QA_MAX_SCENARIOS` | 200 (80 with `QASE_QA_ORDER=unit`) | Upper bound on planned scenarios (all revisions) |
| `QASE_QA_ORDER` | `page` | `page`: no up-front map. The start page is opened, security and quick site-wide checks run (headers, redirects, injection probes, storage, permissions), then the start page is tested completely (audit, layouts on other viewports, its own menus/tabs/panels, forms, menus, search, keyboard, idle DOM, then a journey on it). The next page is taken from the links and screens found so far and tested completely, and so on, up to `QASE_QA_MAX_PAGES` or the page share of the run. Each page gets at least 90 s (150 s for the first): fewer pages fully tested rather than all half-done; pages not reached are reported. Then journeys across pages, the link check, performance and the rest, the visual review. `unit`: the previous order (full map with UI walk, then each kind of check across all pages) |
| `QASE_QA_PARALLEL` | 3 | Checks of one page (and the quick site-wide checks) run in this many parallel tabs; the journey is one of them, and only one journey runs at a time. 1 runs them one after another |
| `QASE_QA_PAGE_JOURNEY_STEPS` | 14 | Step limit of a journey on one page (journeys across pages use `QASE_QA_EXPLORE_STEPS`) |
| `QASE_QA_PAGE_SHARE` | 0.7 | Share of the execute time spent page by page (0.3–0.9); the rest is kept for site-wide checks and cross-page journeys |
| `QASE_QA_MAX_REAUTH` | 3 | Re-authentications after session expiry per run |

## Testing it

- `npm test` includes `server/qa/*.test.js`: model layer, triage, report,
  fix prompts, crawl rules, browser safety, and end-to-end engine runs against
  the **QA Lab** with models simulated at the HTTP boundary (full run, both
  models failing, user stop, unreachable target, test-account sign-in).
- `server/qa/adaptive.test.js` covers the registry (exactly 140 categories,
  every field present), coverage states, planning and replanning, resume
  safety, the completion gate (including a false completion claim), routing
  and escalation. `server/qa/adaptive.integration.test.js` runs the engine in
  a real browser against the **Projectly** workspace app with a scripted
  reasoner and JEV stub: two-step sign-in, session expiry and
  re-authentication, protected routes, seeded defects, a stop after planning,
  and a wrong password.
- `server/qa/fixtureWorkspace.js` ("Projectly", under `/workspace/` in the
  QA Lab) is a multi-page app with two-step sign-in, member/admin roles, a
  signed-out-readable reports page, search with an unescaped echo, filters,
  sorting, pagination that fails on page 3, an unvalidated create form with
  a file input, a failing stats API and sessions that expire after
  `QASE_LAB_SESSION_HITS` page loads. `WORKSPACE_DEFECTS` lists what the
  engine must find.
- The QA Lab (`server/qa/fixtureSite.js`) is a seeded-defect site;
  `SEEDED_DEFECTS` lists every planted defect and the detector expected to
  find it. Outside production it is served at `/demo/qa-lab/`. `/clean` is a
  defect-free control page for false-positive checks.
- `npm run qualify:qa-live [-- https://your-staging-site]` runs the engine
  with the real model keys (capped), prints the seeded-defect scorecard and
  model usage, and writes JSON results and fix prompts to
  `test-results/qa-live/`.

## Adding a detector

1. Write a function that returns `candidate({...})` objects (see
   `findings.js`). Give it a stable `detector` id (`area.kind`), a
   `data.key` that identifies the same defect across viewports, a realistic
   `confidence`, and `fix` guidance written for a developer.
2. Add it as an executor unit (`executors.js` for new browser checks, or a
   unit in `engine.js`), plan it in `planner.js` from the graph feature it
   needs, and map its detector ids to categories in `capabilities.js`.
3. Plant the defect in `fixtureSite.js`, add it to `SEEDED_DEFECTS`, and make
   sure `/clean` still produces no page-level findings.

## Phase 1 QA features (Dec 2026)

- **Your workflow (signed-in testing).** The "What should work?" text on the launch form becomes the first check of the run (`server/qa/workflow.js`). It starts on the signed-in page when the run signs in, follows the steps with the full journey budget, then reloads the final page in a new tab and asks the reasoning model, on that screenshot, whether the workflow completed and whether saved data is still shown. A workflow that saves data needs "Allow test data writes"; without it the check is **Blocked** with that reason.
- **Results summary.** The Results tab opens on every check as Passed, Failed or Blocked (`public/resultsSummary.js`), each with what was checked, why it was blocked, its duration, the issues it produced and their screenshots. Coverage, plan, stages and model details sit under "Technical details".
- **One-click bug retest.** `POST /api/sessions/:id/findings/:findingId/retest` (`server/qa/retest.js`) re-checks one finding, read-only: the same security or page check where one exists, otherwise the reasoning model compares the old and new screenshots. The result (Fixed, Still broken, Could not confirm) is stored on the finding and sets its status. Security findings are retested without screenshots; active probes (open redirect, injection) need a new run.

## Phase 2 QA features (Dec 2026)

- **Cross-browser comparison.** `GET /api/matrix-runs/:id/comparison` (`server/qa/crossBrowser.js`) lines up the same checks across the browsers of a multi-browser run. The run's results board shows a check × browser grid (Pass / Fail / Blocked), differences first, with an "Only differences" filter (`public/crossBrowserView.js`).
- **Animation checks** (`server/qa/detectors/animation.js`, run with the interaction check on every page): `motion.stuck_loader` (a spinner, skeleton, progress bar or aria-busy region still showing 7 s after the page went quiet; pages without loaders do not wait) and `motion.invisible_click_blocker` (an invisible layer on top of real controls, on load or left behind after a menu or dialog closes). Broken transitions were already covered by `motion.animation_unfinished`, `opens_behind`, `slow_animation` and `janky_animation`. The registry now has 154 categories.

## QA benchmark

`npm run qa:benchmark` runs the QA engine on the QA Lab (`server/qa/fixtureSite.js`, 34 seeded defects plus the defect-free `/clean` page) and scores it (`server/qa/benchmark.js`): seeded defects found and missed, false findings on `/clean`, other findings to review, run time and tokens. Each result is saved to `reports/benchmarks/` and compared with the last run that used the same models; `--fail-on-regression` exits 1 when a defect found last time is now missed. It uses the models in `.env`; without them it measures the automated checks only and says so.

Baseline (3 Dec 2026, automated checks only, no models): 32/34 found (94.1%), 0 false findings, 2.4 min. The two misses (`motion.dead_control`, `forms.no_validation`) are low-confidence candidates that need model verification, so they are expected to be found with models on.

## Browser coverage

- Engines: Chromium, Firefox and WebKit (Safari engine) through Playwright. Every check runs in all three except the heap-memory check, which needs Chromium's DevTools protocol and is reported as *not applicable* (not a coverage gap) in Firefox and Safari. Firefox and Safari also lack some timing APIs (Safari: layout shift, LCP, long tasks; Firefox: layout shift, long tasks); the run says which were not measured instead of letting them pass silently.
- Cancelled requests are never reported as failures in any engine (Chromium `net::ERR_ABORTED`, Firefox `NS_BINDING_ABORTED`, WebKit "cancelled"), including QASE's own blocked writes.
- Safari on macOS skips links on a plain Tab; the keyboard check presses Option+Tab there, as Safari users do.
- WebKit on Linux runs under a virtual display (Xvfb). A stale display lock is detected and replaced, and a WebKit launch that fails is retried once with a fresh display; a second failure names the fix (`npx playwright install --with-deps webkit`). The slow-connection check now runs everywhere: Chromium throttles at the network layer, Firefox and WebKit hold every request 400 ms.
- Branded browsers (Chrome, Edge, Opera, Brave) run their real installed binary on Chromium. QASE looks in the Linux locations, the Mac `/Applications` bundles and the Windows `Program Files` folders, or in `QASE_BROWSER_PATH_<BRAND>` (for example `QASE_BROWSER_PATH_EDGE`). When a brand is not installed the run is labelled as emulated, never as the real browser.
- DuckDuckGo cannot be automated and is not offered; its engines are covered by Safari (WebKit) and Edge.
- `npm run qa:browsers` runs the QA benchmark in every browser this machine can run and prints them side by side (found, false findings, minutes), listing any seeded defect found in some browsers but missed in others. `npm run qa:benchmark -- --browser firefox` runs one browser and compares it with its previous run; `npm run qa:benchmark -- --device "Pixel 8"` runs it on any catalog phone or tablet (its viewport, density, touch and user agent).

## Devices

Every catalog device emulates its real CSS viewport and pixel density (`server/environmentCatalog.js`): Android phones use their own sizes (Pixel 8 412×915 @2.625, Galaxy S21 360×800 @3 …), not a shared placeholder, and no device lists physical panel pixels as its viewport. Desktops use their own resolution, density and touch screen too (a Windows QHD desktop runs at 2560×1440, a MacBook at 1440×900 @2, a touch laptop has touch). A test in `environmentCatalog.test.js` keeps every viewport plausible.

Screenshots wider than 1600 device pixels (retina desktops, QHD) are captured in CSS pixels, so the model and the live view get page-sized images; phones keep device resolution so small text stays legible.

On a phone, a page wider than the screen (a common mobile defect) widens the layout viewport, and Playwright's own scroll then pans only the visual viewport, so presses landed on the wrong element and every control below the first screen went untested. QASE scrolls the page itself before each press (`server/qa/viewportAlign.js`), and the interaction check presses with a tap on touch devices.

## DOM change detection

Every control the interaction check opens is bracketed by page snapshots (`server/qa/detectors/domChange.js`): visible headings, text, links, buttons, images and form fields outside the control and its panel, with their positions and field values, before the click, while it is open and after Escape closes it. Findings: `dom.page_shift_on_open` (an overlay moves most of the page underneath, usually a removed scrollbar; only judged for overlays, since accordions push content down by design), `dom.content_lost_on_open` (unrelated content disappears; not judged for modal dialogs, which may hide the page) and `dom.state_lost_after_close` (closing scrolls the page away by 200 px or more, clears typed field values or leaves content missing). Registry: 154 categories.
