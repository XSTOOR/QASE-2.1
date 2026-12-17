# Record and replay a public navigation journey

## From the QASE dashboard

1. Start a public, read-only **QA** run on a local desktop profile with **Navigation** selected. Let the run finish.
2. Open **Results → Record or replay a journey**. The panel appears for a completed QA report with navigation controls. Open it to see whether the original run qualifies.
3. Select a verified starting link and any connected follow-up links. Use **Remove last step** to go back. Choose **Save journey**. This records evidence already collected by QASE. It makes no new visits to the target.
4. Choose **Replay journey**. Check each step’s destination, heading, HTTP status and screenshot. Replay uses a fresh browser and the original desktop profile. It needs no model calls. It has its own execution ID in the original report’s journey history and leaves the original assessment unchanged.
5. If a label changes, open **Update one link label**, choose the step, enter the replacement and retry. The expected path and heading stay locked. A successful replay saves the new revision. Earlier attempts remain available in **Journey history**. Use **New journey** to select another path from the original links.

Only verified public pages with simple same-origin paths, link labels, visible headings and screenshots qualify. Use disposable pages without sensitive data. QASE limits a recording to 20 connected links and a report to 30 saved entries, including replay attempts. The browser allows the planned document visits and same-origin static assets. Other network requests, redirects, ambiguous links within the recorded section or missing evidence can block replay. If the start page times out or returns an error, the attempt remains in Journey history and shows which steps did not run. Signed-in sessions, writes, forms, device farms, mobile profiles and general screen recording are outside this version. Keep dashboard access scoped to the report owner. Journey history and images use the report’s artifact storage and retention.

## Local verification

Run the dashboard fixture with Chromium installed. It supplies a local model stub for the original run. The replay suite uses Firefox. The API tests check permission, evidence and duplicate delivery.

```sh
node --test server/qa/journeyDashboard.browser.test.js server/qa/journeyApi.test.js server/qa/journeyReplay.test.js
```

## Standalone example

Run the local demo from the repository root with Firefox installed for Playwright. Give each demonstration a new output folder so earlier evidence remains intact.

```sh
node scripts/demo-qa-replay.mjs ../outputs/replay-01
node --test server/qa/journeyReplay.test.js
```

The script starts a temporary local site, walks from the home page to Catalog and then to Product details, and closes the site. It reads the saved recording from disk before each replay. It makes no model calls.

| File | What to check |
|---|---|
| `record.json` | Both steps have revision 1 and a verified destination, heading match, response status and local screenshot. |
| `replay.json` | Both step IDs and revisions are unchanged. The new run points to the original run, with its own evidence. |
| `revised.json` | The sample page and the approved label both change from Details to View details. Only the details step advances to revision 2. The expected heading and path stay the same. |

Open the JPEG named by each result's `artifactId`. Each run should have a new run ID and three recorded GET requests. An unchanged page can produce identical screenshot bytes across runs.

The runner requires a trusted, explicit public navigation plan. It accepts one local desktop browser profile at a time. The sample uses static HTML with no external resources, accounts or writes. A missing or ambiguous link, refused request or absent screenshot stops the chain. A wrong visible heading fails its step. An incomplete run cannot replace the saved recording.

This pilot does not automatically change expectations or infer a replacement link. A caller supplies an approved change to the label or section. The dashboard only accepts a label edit. Keep the example evidence local.
