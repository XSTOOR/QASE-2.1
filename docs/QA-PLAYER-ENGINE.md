# QA player engine

The default engine for QA runs since 14 Dec 2026. Code: `server/qa/player/`.
The earlier adaptive engine (`server/qa/engine.js`) is still there: set
`QASE_QA_ENGINE=adaptive` to use it for new runs. A run keeps the engine it started with.

## Page-driven mode

Set `QASE_PLAYER_PAGE_DRIVEN=true` in the server environment for new player runs.
The mode is saved with the run. Leaving the variable unset keeps the existing
planner for new runs. The adaptive engine is a separate option.

1. **Discover.** The first visit opens the submitted URL concurrently in the selected
   views. There is no separate planning visit. Each view supplies navigation,
   content and login signals. The player keeps query parameters and hash routes
   such as `#/cart`, drops ordinary anchors and rejects URLs containing credentials.
   The default budget is 30 distinct URLs. A verified sign-in can trigger a second
   visit to a protected URL. Reports distinguish replay, sampling and untested links.
2. **Select checks.** JEV chooses from eligible tools, page categories and observed
   read-only goals. Required checks always run. Search, media and WebSocket checks
   can run when the feature appears. The player reuses those results when assembling
   suite evidence. Origin checks run once. Link checks and cross-page comparisons
   use the accumulated page list. Specialist suites use the primary profile.
3. **Handle accounts.** A login gate pauses new work until other page tasks finish.
   The secure account handler prompts at most once. Skipping leaves public testing
   active and records a coverage gap. After sign-in each selected view must display
   a logout control or reach the configured expected URL without another sign-in
   challenge. Signed-in page checks stay on that verified browser lane. A read-only
   journey interrupted by a login gate can restart once in the verified session.
4. **Act together.** The owner's requested journey takes priority. JEV chooses one
   action per step. Each view matches a unique live control by label, role, input
   type and link destination. A missing or ambiguous control, timeout or refused
   navigation stops that view. The others continue. The journey trace records
   step ID, engine, viewport, timestamps and result. If a background write is
   blocked during a plain link click, the player records the refusal and
   continues to content verification only when a new top-level GET succeeds
   at the exact same-origin destination and the page has readable text.
   A refused navigation or blocked save still leaves a gap. Write-enabled journeys run
   in one view to avoid repeating submissions. JEV outages leave unsupported
   journeys unconfirmed while eligible rule-based checks continue.
5. **Review.** The first reasoning request occurs during verification. A vision
   probe gates screenshot review. Screenshots queued for layout comparison have
   a 32 MiB memory budget. A journey needs evidence in every requested view to
   pass. A save workflow also needs persistence evidence. Partial results cannot
   replace a complete comparison baseline.

The URL budget controls discovery. Journeys, specialized checks and verification
may revisit pages. A state change at the same URL is observed within the journey.
The player does not enumerate every possible client-side state. Repeated layout
sampling still opens all selected views in page-driven mode.

### Preview and model usage

The preview follows the first selected browser and size. Other views still run their checks.
Pages enter the preview queue in dispatch order. A background tab cannot take over an
open page. When that page finishes, the preview follows the oldest active page.
A journey returns to the primary browser even if another worker finished the last page.
Actions wait for all participating views before the next decision. The dashboard
shows the journey as awaiting review while the crawl resumes.

In Results, open **Technical details → Models used** to see calls and reported input
and output tokens per purpose. JEV handles tool selection, navigation label matching,
journey actions and candidate verification. The configured reasoning model handles
the vision check, journey evidence, screenshot comparisons, visual review,
escalations and report writing when needed. There is no startup planning call in
page-driven mode. The separate default planner mode below has different timing.

For a public demo, set `QASE_PLAYER_PUBLIC_ONLY=true` and
`QASE_QA_ASK_CREDENTIALS=false`. The browser blocks HTTP methods other than GET,
HEAD and OPTIONS. The player excludes active security tests and runs the link check
as its only site-wide tool. Use a public URL without credentials. Server-side
changes and authenticated workflows are outside this demo scope.

### Optional dependency evidence

`QASE_PLAYER_DEPENDENCY_REPORT` points to a local JSON file supplied by the
operator, up to 8 MiB. Set `origin` to the exact scheme, hostname and port of the
tested site. Set `lockfile` to its npm package-lock v2 or v3 object and
`advisories` to an array of OSV records with CVE or GHSA IDs. The importer
compares exact runtime versions with the records' explicit npm
`affected[].versions` lists. It skips development dependencies, links and
withdrawn records. A single unambiguous introduced/fixed interval can supply
fix guidance. Range-only records and unknown versions remain unverified.
The inventory describes the supplied build. It cannot establish what is deployed
or whether an affected component is reachable. No advisory lookup runs remotely.

### Local regression checks

Run `node --test server/qa/player/*.test.js` with Playwright's Chromium, Firefox
and WebKit installed. The integration fixtures use loopback servers and simulated
model responses. The three-browser Pricing fixture delays Chromium and omits the
control in WebKit. Inspect the trace and the coverage gap together. The sign-in
fixture checks skip and authorized paths. The budget fixture offers 31 URLs.
Before enabling by default, compare both modes on the same fixture with replay
disabled and check elapsed time, model usage, missed defects and false positives.

### Business and form checks

JEV can select four additional checks in the existing page decision. Each selected
check runs only in eligible views, in a fresh isolated context with a 15-second
limit. The player blocks writes during loading and blocks network requests during
the interaction. A blocked fetch, XHR or navigation makes the result inconclusive.
These checks exercise local behavior and do not verify persistence on the server.

| Tool | What the player verifies |
| --- | --- |
| `case_boundaries` | Up to five eligible empty fields and 20 inputs per view. Required values, lengths, numeric limits, email and URL formats, Unicode and whitespace where applicable. |
| `case_filter` | A known term narrows a local list, an unmatched term shows feedback and clearing restores the original order. |
| `case_cart` | A single unambiguous Add to cart, bag or basket control increases the visible count by one. |
| `case_quantity` | For the first supported row with a matching initial total, increase quantity by one and restore it. Check the line total after each change using integer minor units. |

The results group steps by outcome and show the page, view, expectation and observation.
A failed assertion enters normal finding verification. An observation alone never
counts as a pass. Ambiguous controls, discounts and unsupported price formats limit coverage.

## Default planner mode

| Part | Job | Calls per run |
|---|---|---|
| **Engine (our code)** | Opens every page in every selected browser × screen, clears pop-ups, reads the page, runs tools, queues new links, keeps the lists | — |
| **Tools (our code)** | Each tool does one check and returns findings (`tools.js`) | — |
| **JEV** | Per page, one request: which optional tools are worth running here (one yes/no per tool) | 1 per page, plus 1 per page with menus (link labels) |
| **Vision model** | Per page, one request with the screenshot from every view side by side | 1 per page (only with 2+ views and a model that passed the vision self-check) |
| **Reasoning model** | The plan before testing (priorities and pages to test first), and the written summary at the end | 2 |

JEV and the reasoning model only decide; the tools do the work. If JEV is down, each tool's
prerequisite decides (no form → no form tool), so testing never stops on a model outage.

### The default loop

Three lists drive the run: **pages to visit** (starts with the target; grows with every link
found), **findings**, and **features** seen on each page. Pages run `QASE_PLAYER_PARALLEL`
at a time (default based on available cores). For each page:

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

Then the run continues in this order:

1. **Animation filmstrips** captured while clicking get one visual review pass (vision model).
2. **Journeys**: the owner's (**What should work?**) first, then up to `QASE_PLAYER_JOURNEYS`
   (default 2) that the reasoning model proposed in its plan. JEV picks every click
   (`explorer.js`); the owner's journey is checked after a reload on a screenshot (`workflow.js`).
   Screens a journey reaches that the loop never saw are tested like any other page.
3. **Specialised suites** (`suites.js` → `executors.js`), aimed at the pages where they apply
   (see the list below). Replayed with the pages when the whole site is unchanged.
4. **Site-wide tools**, once. every finding goes through the usual verification
(`triage.js`), and the usual report is written. Findings, the PDF, Full review and the UI work as before.

## Speed rules (from real drytis.com runs)

- **Scheduler:** new links wake the scheduler at once, so the second page starts while the first is
  still being tested. `QASE_PLAYER_PARALLEL` pages run together (default by CPU count).
- **Same layout, light pass:** pages under one parent path (`/blog/*`, `/legal/*`) whose layout
  signature (element types and classes, not text) matches two fully tested siblings get the page
  audit and security checks in the first view only. The report names them and the pages they match.
- **Click-through stops when barren:** discovery by clicking stops after 3 pages in a row reveal no
  screen without a link. It produces no findings itself; single-page apps keep it running.
- **Own tabs run alongside:** click-through, menu-link check, reduced motion and injection probes run
  beside the tools that share the page. Forms run in a private context (so only their own blocked
  submissions count) but in sequence: typing beside the interactions check made its opens-behind
  measurement miss a seeded defect.
- **Replay:** unchanged pages and, for an unchanged site, the suites reuse the last result.
- **Browser lanes:** each parallel page slot has its own browser per engine (sign-in copied to each),
  so screenshot work spreads over cores instead of queueing in one GPU process.
- **Leak checks:** opening and closing a control three more times to find memory leaks is limited
  to 6 per run; leaks belong to components, which a site reuses.
- **Visual review needs proven vision:** it runs only after the model read the test image.

## Report quality

- **One issue, one finding:** the same check with the same wording except the example, seen in 3+
  places, is published once with every place listed.
- **Third parties named:** a failing request to another company's service says whose it is and ranks low.
- **Since the last run:** every report states new, fixed and still-open issues compared with the last
  completed run of the same site; new findings carry a "New" tag in the Findings list.
- **AI outages stated:** if the reasoning model or JEV cannot be used (for example HTTP 402 from the
  model gateway), the chat says so at once and the report lists what was missing as a result.
- **Live preview:** the preview shows the page being tested in the first view.
- **Same problem, one finding, whatever the wording:** titles that differ only by page, URL, quoted
  example, file name, count ("1 image has" / "3 images have") or measured value ("CLS 0.16") are one
  finding. A browser console line or network failure that repeats a check's finding (mixed content,
  a broken image) is dropped. An AI finding that restates a check ("Missing viewport scaling on mobile")
  is folded into that check's finding; several AI wordings of one topic (ads covering content) are one.
- **Pop-ups:** a dialog or a layer covering the page is a blocking pop-up; an in-page notice ("Warning!
  This is a demo website") is content. A pop-up that cannot be closed is noted once, with its pages.
  Close controls that are plain text ("Close", "No thanks") are found too.
- **Journeys are checked, not trusted:** a planned journey passes only when the reasoning model,
  reading the steps and what the page did after each, confirms the goal was reached. Otherwise it is
  "not confirmed", with the reason, and is not reported as a site bug (the agent may have failed).
  A journey whose problem verification rejected is not shown as failed. Journeys that would sign in
  with credentials are never planned.
- **Single-page apps:** admin-route checks first request a path that cannot exist; a route that
  returns the same page is not reported as open. Routes with a known format (phpinfo, .git/config,
  server-status, actuator, GraphQL) must show it.
- **The clicking agent** keeps a dialog its click opened (it is the result, not a pop-up to close) and
  can type into a single-line field and press Enter (to-do boxes, chat boxes, button-less search).
  Styled checkboxes and radios (an invisible input over a label) are listed, named after their row.

## Tools

Page tools: `page_audit` (layout, accessibility, console, performance; every view),
`ui_walk` (clicks through buttons, tabs and menus: finds screens without links and panels/dialogs),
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

Tools marked `independent` (their own tabs or plain requests: `ui_walk`, `navigation`,
`reduced_motion`) run alongside the tools that share the page. Interactions reload the page first,
so earlier tools (scrolling, open menus) do not hide its controls. `toolMs` on each page record
shows how long every tool took.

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
| `QASE_PLAYER_PAGE_DRIVEN` | off | Enable page-driven discovery and concurrent journey actions |
| `QASE_PLAYER_DEPENDENCY_REPORT` | unset | Local owner-supplied evidence file for page-driven runs |
| `QASE_PLAYER_TOOL_SECONDS` | 150 | Per-check time budget |
| `QASE_PLAYER_PAGE_SECONDS` | 300 | Per-page tool budget |
| `QASE_QA_MAX_MINUTES` | 15 | Run time limit; pages not reached are listed in the report |
| `QASE_PLAYER_MAX_PAGES` | 30 | Pages queued per run; more are reported, not tested |
| `QASE_PLAYER_PARALLEL` | 3 on 8+ cores, 2 on 4–7, 1 below | Pages tested at the same time (each opens one tab per view) |
| `QASE_PLAYER_JOURNEYS` | 2 | Additional journeys chosen by the planner or JEV (0–5), after the owner’s |
| `QASE_PLAYER_SUITES` | on | `false` = skip the specialised suites |
| `QASE_REPLAY` | on | `false` = always test every page |
| `QASE_REPLAY_DIR` | `.qase/replay` | One JSON file per site |
| `QASE_REPLAY_MAX_DAYS` | 14 | Stored results older than this are not reused |

The report names checks that time out. Page opening and cleanup have a separate allowance.

## Measured on drytis.com (MacBook, Chrome desktop + mobile, AI models refused with HTTP 402)

| Run | Pages | Time | Notes |
|---|---|---|---|
| First player run (6 views) | 26 | 10.3 min | before the fixes below |
| Same, 2 views | 26 | 12.2 min | first page ran alone for 3.5 min |
| After scheduler, light pass, lighter reloads | 26 | 8.7 min | replay off |
| + click-through stop, leak budget, browser lanes | 26 | **5.8 min** | replay off; same 14 findings |
| Re-run, replay on (before lanes) | 26 | 5.8 min | 18 pages unchanged |

Pages stage alone: 593 s → 254 s. The single biggest gain was **browser lanes**: headless Chrome
draws every screenshot in one GPU process per browser, which sat at 100% of one core while the Mac
was 74% idle; each parallel page slot now has its own browser.

## Measured (QASE's seeded-defect test site, sandbox, simulated models)

- 8 pages × 3 views, every check and suite: 84 s, 56 findings, 7 JEV tool requests. Every seeded
  defect the earlier engine was required to find is found.
- Same site again, unchanged: 4 s (pages and suites replayed).
- Models down: the run completes from the tools' own rules.

## UI bugs versus design (from re-checking every drytis.com finding by hand)

Of the six AI visual findings on drytis.com, none was a real UI bug: five were the site's floating
header over content scrolled beneath it (screenshots taken part-way down the page, one of them
attached to the wrong page), and one was the intentionally translucent mobile menu caught mid-animation.
A seventh came from a /login page the site never links to (the plan guessed it). The rules now:

- **One list of what is design, used everywhere** (`server/qa/visualRules.js`): every vision prompt and
  every verification prompt is told that fixed/sticky headers over scrolled content, glass panels,
  decorative overlaps, layout and style choices and error-page wording are not defects.
- **Screenshots from the top of the page** for the visual review.
- **Overlap needs a measurement.** An AI claim that something overlaps or covers something else is
  published only if a measured check (text boxes and what is on top at each point) found an overlap on
  the same page. The measured checks already ignore a fixed header over scrolled content; a new one
  reports the real case, text hidden under a fixed header at the very top of the page.
- **Animations are judged by their settled last frame.**
- **Evidence matches the finding:** a merged finding that takes another occurrence's screenshot takes
  that occurrence's page too.
- **Guessed pages are not tested:** the plan's priority paths are queued only if they exist.
- **One page at two addresses** (/solutions and /solutions/, or a canonical) does not "share its title".

drytis.com after the change: 14 findings, all from measured checks (security headers, contrast,
touch-target size, a missing in-page anchor, performance), no AI visual false positives.

## Second review: every finding on every site re-verified (16 Dec, afternoon)

Each site was re-run on the current build with replay off, every finding was checked against the live
site, and each false positive was fixed at its source, with a test built from the real case.

| False positive (site) | Cause | Fix |
|---|---|---|
| "no viewport tag / no language / no title" on /basic_auth (the-internet) | the browser's 401 "Not authorized" response was audited as a page | error and sign-in responses are not audited; 401/403 count as protected pages; 5xx pages are still read for leaks |
| "Text is hidden behind another element" (demoqa sidebar) | measured while the sidebar or an ad was still moving | overlap, clipping, contrast and overflow must still be there 1.2 s later |
| "Layout jumps while the page loads (CLS 0.26 at 14 s)" (the-internet) | QASE's own scripted scrolling counted as the page loading | only shifts up to 3 s after the load event count |
| "Add opens a panel cut off by the screen edge" (demoqa) | compared with 390 px while the phone laid the wide page out at 623 px | measured against the real layout width (the wide page is its own finding) |
| "Page scrolls sideways at 390px" (TodoMVC) | no viewport tag, so a phone zooms out and nothing scrolls | not measured on pages without a responsive viewport tag (the missing tag is reported) |
| "Book table columns cut off" (demoqa, AI) | the table scrolls sideways inside its container | AI "cut off" claims need a measured overflow on that page; design rules name scrolling tables |
| "Images are much larger than displayed: WB.svg" (demoqa) | an SVG has no pixel size | SVGs are never "oversized" |
| "External links open in a new tab without rel=noopener" (all) | obsolete: every current browser applies noopener | only rel="opener" is reported |
| "2 pages share the title" for page 1 and page 2 of a listing (books) | pagination | paginated pages may share their listing's title |
| "Inconsistent spacing before colon" (demoqa, agent) | an opinion | the design rules apply to every AI-reported finding, with punctuation and spacing style named |
| "Root URL returns 404" (TodoMVC, agent) | the agent typed demo.playwright.dev/, an address the app never links to | an AI-reported "not found" at an address nothing on the site links to is dropped (broken links come from the link check) |
| Contrast "1.87:1" for a 2.48:1 colour pair (books) | screen pixels under-state anti-aliased text | the WCAG colour ratio is reported; pixels only confirm |

Kept after checking, because they are real: the demo-banner text cropped on phones (demoqa, AI), the
repeated product description (books, agent), the "Dragabble"/"Permananet" typos (demoqa), ads covering
menu links (demoqa, measured), stretched images, missing labels and names, duplicate ids, security
headers, mixed content and outdated libraries.

Findings after the review (same sites, current build): drytis.com 20 → 12, demoqa 34 → 21,
the-internet 26 → 21, books 15 → 13, TodoMVC 13 → 11; every remaining finding was checked and is real.

## Validated on public test sites (MacBook, Chrome desktop + mobile, AI models on, 16 Dec 2026)

Each fix below came from reading a real report, not from a test written in advance.

| Site | Time | Findings | What the run exposed, and the fix |
|---|---|---|---|
| books.toscrape.com (30 pages) | 8.6 → 4.4 min | ~50 → 21 | 24 repeated mixed-content console lines (grouped, then dropped as echoes); a demo banner taken for an unclosable pop-up on every page (in-page notices are content); `/x/index.html` pages not sharing a template (fixed) |
| the-internet.herokuapp.com (30 pages) | 4.8 → 6.8 min* | 31 → 28 | a planned journey signed in with the demo credentials (credential journeys banned); a text-only "Close" not clicked (found); broken images reported three ways (one finding) |
| demo.playwright.dev/todomvc | 2.8 → 2.0 min | 12 → 11 | a journey "passed" after one step (independent goal check); the agent could not add a to-do (type + Enter offered) |
| demoqa.com (30 pages) | 11.3 min | 36 (before fixes) | **critical false alarm "/phpinfo.php is open"** on a single-page app (fallback probe + signatures); the agent closed the "Add" dialog its own click opened (kept); 6 ungrouped CLS findings and 5 AI wordings of "ads cover content" (grouped) |
| drytis.com (30 pages, after all fixes) | 6.8 min | 20 | no regressions; journeys that did not reach their goal are now "not confirmed" instead of a false pass; a page-level finding ("3 pages share the title") was being re-grouped into broken English (kept as worded) |
| testphp.vulnweb.com | — | — | refused connections from this network; reported as blocked, and pages that could not be opened are no longer counted as tested |

\* run alongside another site, with replay of 26 unchanged pages.

## Third review: different kinds of site (17 Dec 2026)

Every doubtful finding was re-checked on the live site in a browser before deciding whether it was the
engine or the site.

| Site | Kind | What the run exposed, and the fix |
|---|---|---|
| gov.uk (30 pages) | large content site | a run hung 19 min on one page (every check, page, journey, suite and site step now has a time limit and is noted when stopped); history check compared typed addresses, not where the browser landed; failed analytics/ad requests (google.co.in ga-audiences) and their console echoes reported as site bugs; consent banner worded "Reject additional cookies" not closed, so its removal counted as layout shift |
| developer.mozilla.org | docs site | a breadcrumb scrolled out of its sideways-scrolling bar reported as "cannot be clicked" (visible-part geometry); a two-line teaser clamped on purpose reported as "text cut off" (whole-line clamp is design) |
| automationexercise.com | shop with ads | the tester's laptop sleeping mid-run produced script, image and style errors (discarded and said so); Google ad slots: ad-only animation and sandboxed ad errors dropped, ad-caused overflow and covering labelled low; a grouped sentence read "covered by ;"; on a later run the server answered **HTTP 403** to the test browser and the run *passed* with 1 page (now a blocked run with the reason); one bug in the new network-drop filter crashed a run (fixed, and a failing false-alarm filter now leaves a note instead of failing the run) |
| saucedemo.com | login wall | correct: asked for an account, tested the public page when told to skip; header findings confirmed live |
| example.com | single page | findings real (the page was redesigned and has no h1); a planned journey that only leaves the site is no longer attempted |
| todomvc.com (30 pages) | many SPA frameworks | "no visible heading" on the Lit example, whose h1 is inside a web component (shadow DOM now searched); "no h1" and "no visible h1" both reported (one); the squashed mobile logo, 404 links, missing `lang` and 1.69:1 footer contrast are real |
| news.ycombinator.com (30 pages) | dense, strict CSP | **~100 false console errors**: the contrast check decoded its screenshot inside the page, which the site's image CSP blocks (now decoded in Node; the check was also silently failing there); upvote arrows named by an inner `title` reported as unnamed; grouped lists read "/item, /item, /item" (query kept). Real: 2.9:1 white-on-orange header, login page without a `<title>`, duplicate comment ids, tight targets that fail WCAG 2.5.8's spacing rule |

## Known limits

- Sign-in is done once in the first browser; other browsers test the public pages.
- Replay keys on page structure: a text-only change (same tags) reuses the stored result. Turn
  replay off (`QASE_REPLAY=false`) when a run must re-test everything.
- The clicking agent has no double-click or drag: in-place editing that opens on double-click (TodoMVC)
  and drag-and-drop journeys end "not confirmed", never as a false pass.
- In default planner mode, planned journeys need the reasoning model; without it only the owner's journey runs (JEV drives it).

## Everything the QA agent tests

Each line is a check with its own finding type (`detector` id in brackets).

**Page audit, on every page in every selected browser and screen** (`page.*`)
- Layout: overlapping text, controls covered by other elements, text hidden or cut off, text
  overflowing its box, sideways scrolling, a layer blocking the page, content hidden on a screen
  size, small touch targets, layout shift while loading.
- Images: broken, distorted, missing alt text.
- Content: broken text (`undefined`, `NaN`, `[object Object]`), placeholder copy (lorem ipsum),
  blank page, missing title, links to anchors that do not exist.
- Accessibility: low colour contrast (verified), controls with no name, fields with no label,
  missing page language, zoom disabled, missing viewport tag, duplicate ids, invalid nesting,
  form inside a form, list items outside a list, broken ARIA references, focusable elements hidden
  from screen readers, invalid roles, an excessive number of elements.
- Errors and speed: console errors, JavaScript errors, failed requests, error pages (4xx/5xx), slow
  load, heavy page, long tasks that freeze the page.

**Visual** (vision model): every page's screenshots on every screen in one request (layout broken on
one device, unreadable or placeholder text); animation filmstrips (`player.layout_review`, `visual.*`).

**Navigation**: menu, header and footer links open a working page (`player.nav_broken`) and the page
their label promises (`player.nav_mismatch`, JEV); every link on the site (`links.broken`); sub-menus
that close when the mouse moves to them (`motion.submenu_hover_gap`).

**Menus, toggles, tabs, dialogs, carousels** (`motion.*`, `dom.*`): does nothing when clicked, opens
behind other content, opens off-screen, cut off by its container, slow, janky or unfinished animation,
animating layout properties, Escape does not close it, focus not moved into a dialog, aria-expanded
out of date, expanded with no content, page jumps when it opens (scrollbar), content lost when it
opens, state lost after closing, invalid page structure after opening, elements left behind after
closing, invisible layers blocking clicks, loaders that never finish.

**Idle and motion**: endless animation loops, the page changing on its own while idle, animation
off-screen, the reduced-motion setting ignored.

**Forms** (never submitted): no validation, invalid email accepted, password shown in plain text,
silent rejection with no message.

**Click-through** (`ui_walk`): screens reachable only by buttons, and every panel, tab and dialog.

**Journeys** (JEV clicks): your **What should work?** journey, checked after a reload
(`workflow`); up to 2 journeys planned by the reasoning model; issues found on the way
(`agent.exploration`).

**Security, non-destructive**
- Per page: mixed content, secrets in the page source (`security.client_secret`), DOM XSS, reflected
  XSS and SQL errors from harmless probes on URL parameters and search forms, stack traces,
  vulnerable libraries, source maps, forms posting insecurely, reverse tabnabbing, missing CSRF token,
  password over HTTP.
- Site: CSP missing or weak, HSTS, HTTPS redirect, clickjacking, nosniff, referrer policy, cookie
  flags, CORS reflection, exposed files (`.env`, `.git` …), version disclosure, `security.txt`,
  open redirects on sign-in and redirect routes.
- Access: API endpoints that answer without a session (`player.api_no_auth`), admin, internal and
  debug routes open to anyone (`player.admin_route_open`), signed-in pages visible when signed out
  (`authz.protected_page_public`), pages refused to the account without an explanation (`authz.role_*`).

**Specialised suites** (`suites.js`)
- Keyboard: invisible focus, no focus at all, keyboard traps, heading levels skipped, no main
  landmark, no skip link.
- History: back and forward land on the wrong page or state.
- Persistence: content changes after a reload; the session is lost in a new tab.
- Offline: uncaught errors when the connection drops.
- Slow network: unusable or endless loading on slow 3G; a third-party failure breaking the page.
- Performance: slow server response, render-blocking files, static files not cached, no compression,
  oversized images.
- Memory: memory that keeps growing while controls are used.
- Storage: tokens or secrets in browser storage; storage errors.
- SEO: duplicate titles, missing descriptions, public pages hidden from search.
- Languages: missing language, untranslated text keys.
- Media: audio/video that fails to load, sound on autoplay, missing captions.
- Permissions: camera, location or notification prompts on page load.
- WebSockets: live connections that fail.
- Dark mode: unreadable text in dark mode.
- Search: no empty-results message; the search lost on reload or back.
- PWA: invalid or incomplete web-app manifest.

**Every finding** is verified (JEV, plus the reasoning model for borderline ones) before it is
published, and comes with steps to reproduce, expected vs actual, the screens it happened on, and a fix.
