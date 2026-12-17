# Phase 6 — DOM-Based Accessibility Testing Engine

Phase 6 adds an accessibility auditing engine to QASE: a DOM + accessibility-tree inspection layer (CDP + Playwright), 38 custom static checks, axe-core 4.14.1 integration, keyboard/focus interaction testing, WCAG criterion mapping, evidence-based classification and severity, duplicate-detection, and a structured audit report — all wired into the existing QA run mode and the SQA compliance mode.

## Module map (`server/qa/accessibility/`)

| Module | Responsibility |
| --- | --- |
| `a11yTree.js` | Accessibility tree inspection: Playwright `ariaSnapshot` + CDP `Accessibility.getFullAXTree` (capability-gated), normalized nodes, ignored-node handling |
| `elementMap.js` | DOM↔AX join (exact via `backendDOMNodeId`, no positional fallback), per-element identity for findings |
| `htmlSanitize.js` | HTML-snippet + plain-text evidence sanitization (no values, no PII, no tokens, 500-char cap) |
| `finding.js` | Shared finding shape; `toCandidateInput` (QA candidate bridge incl. the dedupe merge key) |
| `checksCommon.js` | Shared check plumbing |
| `names.js` / `images.js` / `forms.js` / `headings.js` / `landmarks.js` / `aria.js` / `interactive.js` | 38 custom static checks (Req 2–7, 10) |
| `axe.js` | axe-core injection (local file, never CDN), tag resolution, result normalization, timeout/error handling |
| `keyboard.js` | Tab/Shift-Tab walk, activation checks (Enter/Space — Escape deliberately never pressed to avoid dismissing live UI, recorded per-run; bounded, destructive controls skipped), focus-trap detection |
| `focus.js` | Focus-indicator visibility (in-page `getComputedStyle` probe), modal focus containment/restoration |
| `wcag.js` | Curated SC table, custom-rule mapping, axe-tag parsing, no-conformance-claim disclaimer |
| `classify.js` | 5 classifications + severity from actual user impact (axe impact is one input) |
| `dedupe.js` | Fingerprint (projectId|url|DOM fingerprint|rule|WCAG SC|title), consolidation, bug-workflow duplicate guard |
| `signatures.js` | Page signature + rescan control (`QASE_A11Y_SCAN_EVERY`) |
| `engine.js` | 12-step pipeline, scan statuses, persistScan hook |
| `report.js` | Structured audit report (§4) |

## Integration

- **QA runs:** `EXECUTORS.accessibility` (server/qa/executors.js) scans the planner's top key pages; candidates flow through `candidate()` → triage → findings like every other detector, deduplicated so one defect = one bug report. Scans are associated per project (Drytis-integration id when present) / run / page / step.
- **SQA mode:** read-only `sqa_a11y_probe` tool (server/sqa/tools.js, SQA prefix only — never exposed to Founder) returns compact per-finding rows with WCAG criteria as measured evidence.
- **Artifacts:** each scan can persist via `ctx.saveArtifact` (`a11y-<stepId>-<scanId>.json`).

## Configuration (all optional, safe defaults)

| Env | Default | Meaning |
| --- | --- | --- |
| `QASE_A11Y_AXE` | on (`'false'` disables) | axe-core scan |
| `QASE_A11Y_AXE_TAGS` | `wcag2a,wcag2aa,wcag21a,wcag21aa,wcag22aa` | axe rule set (WCAG 2.0/2.1/2.2) |
| `QASE_A11Y_KEYBOARD` | on | keyboard walk + activation checks |
| `QASE_A11Y_FOCUS` | on | focus-indicator + modal containment checks |
| `QASE_A11Y_SCAN_EVERY` | `run` | `always` / `run` / number (rescan every N scans) |

## Validation

- Unit + integration: `node --test server/qa/accessibility/` (269 test functions; 249 pass / 20 honest browser-gated skips)
- Real-browser suites (incl. the §9 validation matrix): `QASE_RUN_BROWSER_TESTS=1 node --test server/qa/accessibility/ server/sqa/a11yProbe.test.js` (271/271 pass)
- The engine is covered by `npm run verify` (recursive `server/**/*.test.js` inventory; test fixtures stay under the credential-scanner thresholds so the gate stays green).
- Misconfiguration guard: `QASE_A11Y_AXE_TAGS` values are validated against the axe 4.14.1 tag registry (`validateAxeTags`); a typo'd tag set (which would silently run zero rules) fails the axe check honestly with `unknown tags` instead of reporting a hollow `completed`.

## Known limitations

- **Cross-origin iframes:** CDP `Accessibility.getFullAXTree` and the DOM join only cover the main frame plus same-process frames; cross-origin iframe content appears in the AX tree only as generic container nodes. Findings inside cross-origin iframes are not detected (honest absence, not a clean-pass claim).
- **Shadow DOM:** open shadow roots are walked by the DOM hierarchy extraction where Phase 3 supports it; closed shadow roots are invisible to both DOM and AX inspection.
- **Browser-version differences:** the CDP Accessibility domain is Chromium-only. On Firefox/WebKit the engine degrades to the `ariaSnapshot` path with fewer node properties, and the keyboard/focus checks still run (they are engine-independent). CDP capability gating is honest per-run.
- **axe heuristics:** axe findings are always `potential_violation` (axe cannot judge context/intent); `incomplete` results are `inconclusive`. Human review remains the path to "verified".
- **Keyboard testing bounds:** the Tab walk is capped (~40 presses) and activation checks are bounded to 3 non-destructive controls; very long or deeply-nested focus orders may be partially walked (recorded honestly).
- **No conformance claim:** the report states WCAG criteria related to findings; it never claims WCAG conformance or certification for a target site.
- **Redundancy note:** `server/dom/cdp.js` (DEV) is a pre-existing parallel CDP manager; Phase 6 uses Phase 2's `browser.cdp` exclusively and does not refactor it.
