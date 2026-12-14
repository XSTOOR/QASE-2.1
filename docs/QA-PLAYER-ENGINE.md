# QA player engine

The default engine for QA runs since 14 Dec 2026. Code: `server/qa/player/`.
The earlier adaptive engine (`server/qa/engine.js`) is still there: set
`QASE_QA_ENGINE=adaptive` to use it for new runs. A run keeps the engine it started with.

## Who does what

| Part | Job | Calls per run |
|---|---|---|
| **Engine (our code)** | Opens every page in every selected browser × screen, clears pop-ups, reads the page, runs tools, queues new links, keeps the lists | — |
| **Tools (our code)** | Each tool does one check and returns findings (`tools.js`) | — |
| **JEV** | Per page, one request: which optional tools are worth running here (one yes/no per tool) | 1 per page, plus 1 per page with menus (link labels) |
| **Vision model** | Per page, one request with the screenshot from every view side by side | 1 per page (only with 2+ views and a model that passed the vision self-check) |
| **Reasoning model** | The plan before testing (priorities and pages to test first), and the written summary at the end | 2 |

JEV and the reasoning model only decide; the tools do the work. If JEV is down, each tool's
prerequisite decides (no form → no form tool), so testing never stops on a model outage.

## The loop

Three lists drive the run: **pages to visit** (starts with the target; grows with every link
found), **findings**, and **features** seen on each page. Pages run `QASE_PLAYER_PARALLEL`
at a time (default 2). For each page:

1. Open it in every view at once (one browser per engine, one context per screen).
2. Clear pop-ups (`blockers.js`): cookie banners and tours are closed with their own
   non-committal buttons; pop-ups that need a value first ("Enter your location") get a
   neutral sample (`New York`, `10001`…). A pop-up that still blocks the page is named in
   the report, and functional findings under it are not reported as bugs.
3. Observe (`observe.js`, no model): links by region (header/nav/footer/body), forms, inputs,
   widgets, animation, same-origin API calls, and a structural fingerprint.
4. Replay check (`replay.js`): same fingerprint and same views/sign-in as the last run →
   reuse the stored findings and skip the tools.
5. JEV picks tools (`decide.js`), then they run in a fixed order: read-only checks first,
   clicking and typing last.
6. Queue new in-scope links; logout/delete links and file downloads are never followed.

Then, if the owner described a journey under **What should work?**, it is followed once:
JEV picks each click (`explorer.js`), and after a reload the reasoning model checks the result on a
screenshot (`workflow.js`), the same verification as the earlier engine. Then the site-wide tools run once, every finding goes through the usual verification
(`triage.js`), and the usual report is written. Findings, the PDF, Full review and the UI work as before.

## Tools

Page tools: `page_audit` (layout, accessibility, console, performance; every view),
`page_security`, `layout_review` (cross-device, one vision request), `navigation` (menu/footer
links: status + JEV checks each destination matches its label), `interactions`, `hover_menus`,
`forms` (empty/malformed input; never submitted), `idle_dom`, `reduced_motion`, `injection`
(harmless XSS/SQL-error probes on URL parameters and GET forms), `api_authz`.

Site tools: `origin_security` (headers, cookies, CORS, exposed files), `open_redirects`,
`links`, `admin_routes`.

**Authorization checks** (the class of bug behind the workspace incident: an admin endpoint
open to non-admins):
- `api_authz`: when signed in, every same-origin GET API call the page made is requested again
  with no session. Data in the answer → finding (critical for user/order/payment/admin paths).
- `admin_routes`: common admin, internal and debug routes requested anonymously.

All tools are non-destructive: GET/HEAD only, forms never submitted, writes blocked by the
browser unless the owner allowed test writes. Destructive or attack testing (writing with other
users' IDs, privilege escalation with a second role, fuzzing) is **not** done and needs explicit
authorization from the site owner before it is added.

To add a tool: add an object to `PAGE_TOOLS` or `SITE_TOOLS` with `id`, `label`, `scope`,
`question` (what JEV is asked), `applies(obs, ctx)` (prerequisite) and `run(ctx)` returning
`{ candidates, tested, evidence }`, and put its id in `TOOL_ORDER` in `engine.js`.

## Browsers and screens

The launcher's **Test on** picker sends `qaViews: [{ engine, size }]` (every ticked browser ×
every ticked screen, up to 6; the API accepts up to 8 and also `device` ids from the catalogue).
Without it: the run's browser at desktop, tablet and mobile. Chrome covers Edge and Brave (same
engine). Screens are emulated sizes, not real devices. The signed-in area is tested in the first
browser only.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `QASE_QA_ENGINE` | `player` | `adaptive` = earlier engine for new runs |
| `QASE_QA_MAX_MINUTES` | 15 | Run time limit; pages not reached are listed in the report |
| `QASE_PLAYER_MAX_PAGES` | 30 | Pages queued per run; more are reported, not tested |
| `QASE_PLAYER_PARALLEL` | 2 | Pages tested at the same time (each opens one tab per view) |
| `QASE_REPLAY` | on | `false` = always test every page |
| `QASE_REPLAY_DIR` | `.qase/replay` | One JSON file per site |
| `QASE_REPLAY_MAX_DAYS` | 14 | Stored results older than this are not reused |

There is no per-page time limit: a page is tested completely or the run says it was not reached.

## Measured (QASE's seeded-defect test site, sandbox, simulated models)

- 8 pages × 3 views: 34 s, 42 findings, 7 JEV tool requests.
- Same site again, unchanged: 4 s (every page replayed).
- Models down: the run completes from the tools' own rules.

## Known limits

- Sign-in is done once in the first browser; other browsers test the public pages.
- Replay keys on page structure: a text-only change (same tags) reuses the stored result. Turn
  replay off (`QASE_REPLAY=false`) when a run must re-test everything.
- Only the journey the owner describes is followed end to end; the engine does not invent other
  multi-page journeys (sign up → checkout) on its own. The plan steers which pages come first.
