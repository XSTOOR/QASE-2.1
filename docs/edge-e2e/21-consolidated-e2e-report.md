# Deliverable 21 — Consolidated E2E report

> Generated from the real full-suite execution `docs/edge-e2e/data/run-2026-12-17T02-11-00.json`
> (started 2026-12-17T02:07:43.856Z, finished 2026-12-17T02:11:00.130Z, 196s, 85 scenario rows).
> Browser: real Microsoft Edge (/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge), Edg/142.0.0.0, X11; Linux x86_64.
> Every status below is read from the run — nothing is hand-entered.

## A. Summary (counts per status — no success percentage, by design)

| Status | Count |
|---|---|
| Passed | 84 |
| Not Supported | 1 |

Total scenario rows: 85.

## B. Phase validation statuses

| Phase | Name | Status | Passed/Total |
|---|---|---|---|
| edge-dom-02 | Browser connection and automation | Passed | 14/14 |
| edge-dom-03 | DOM inspection | Passed | 7/7 |
| edge-dom-04 | Shadow DOM and iframe inspection | Passed | 8/8 |
| edge-dom-05 | DOM snapshots and change detection | Passed | 4/4 |
| edge-dom-06 | CSS and layout analysis | Passed | 2/2 |
| edge-dom-07 | Accessibility analysis | Passed | 4/4 |
| edge-dom-08 | Interaction testing | Passed | 3/3 |
| edge-dom-09 | Dynamic DOM and animation testing | Passed | 5/5 |
| edge-dom-10 | Network and runtime validation | Passed | 4/4 |
| edge-dom-11 | AI-based DOM test generation | Passed | 5/5 |
| edge-dom-12 | Bug detection and evidence collection | Passed | 2/2 |
| edge-dom-13 | QASE workflow integration | Passed | 6/6 |
| edge-dom-14 | End-to-end validation | Partially Passed | 20/21 |

## C. Compatibility

{
  "browserName": "Microsoft Edge",
  "browserChannel": null,
  "browserVersion": "142.0.3595.94",
  "userAgent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/142.0.0.0 Safari/537.36 Edg/142.0.0.0",
  "operatingSystem": "Linux",
  "executablePath": "/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge",
  "connectionStatus": "Connected (real branded Edge)",
  "cdpCapabilities": null,
  "launchDurationMs": 1338
}

## D. Failed scenarios

None — no scenario recorded Failed, Error, or Timed Out in this run.

## The one Not Supported

- **E2E-CXE-002** Safari engine architecture untouched (unit-level) — **Not Supported** — webdriver_not_available: no remote WebDriver endpoint configured on this host; Safari cannot be validated here (phase edge-dom-14, coexistence, 0ms).