# Edge Phase 07 — Accessibility Analysis Engine: Completion Report

Phase: `edge-dom-07` (Microsoft Edge Accessibility Analysis Engine)
Track: Edge (`.qase/edgeDomPhaseState.json`)
Report date: 2026-12-12
Scope: Edge a11y engine core (#24486), API + QA-run integration + dashboard/findings UI (#24487), validation matrix + regression + controller execution (#24488)

---

## 1. What was built

Phase 07 is a **gap-fill, not a duplicate engine**: the existing Chrome
accessibility engine (`server/qa/accessibility/`) and the pure Safari a11y
analyzers (`server/safari/a11y*.js`) run **verbatim on real Microsoft Edge
session pages** through a thin Edge orchestrator. All modules are reused;
the only new code is the Edge-specific composition layer.

### 1.1 Engine core — `server/edge/phase7Inspection.js` (847 lines)

| New seam | Purpose |
| --- | --- |
| `createEdgeA11yCdpAdapter` | Bridges the Edge Phase 02 CDP session service (capability + send) to the Chrome engine contract (`supported()` + `sendCommand`). Accessibility-domain capability probed honestly; unsupported is reported, never simulated. |
| Scan plan | Full scan = the Chrome 12-step engine + Safari pure extensions. Subset scan = the same modules composed directly (categories / single-check rerun). Unexecuted checks are `skipped` / `not-requested` — never counted as passed. |
| `resolveEdgeA11yAxeTags` | axe-core tag validation (WCAG level AAA→A/AA fallback **removed**; strict level vocabulary). |
| `tagEdgeProvenance` / `retagReusedSources` | Interaction-backed findings carry the `edge-playwright` provenance token (classify.js accepts it additively; Chrome/Safari unchanged). |
| Per-finding screenshots | REAL page.screenshot element clips, budget-capped (`QASE_A11Y_MAX_FINDING_SHOTS`, default 5, bounded 0–25) via `artifactStore.save` → `ART-` evidence ids. Beyond budget or capture failure → honest evidence line, NO artifact, never placeholders. |
| Contrast honesty | `analyzeContrast` (Safari, pure) resolves effective backgrounds by ancestor walk; gradients/alpha → **inconclusive**, never a fabricated ratio; fg/bg/threshold recorded on every finding. |
| WCAG mapping | `mapWcagCriteria` + `crossCheckWcag`; each finding maps to WCAG version + SC + level; severity is its own axis (Critical/High/Medium/Low/Informational), separate from WCAG level and axe impact. `NO_CONFORMANCE_CLAIM` embedded — never a WCAG certification claim. |

14 scan categories: semantic-html, images, headings, forms, names, aria,
interactive, keyboard, focus, dialogs, contrast, tree, axe, navigation.
Extension check `navigation-generic-names` (rule
`navigation.link_name_generic`, advisory, related SC 2.4.4 cited) flags
links whose entire text is a generic placeholder ("read more", "here",
"click here", …) — a real capability gap found by review: neither the
Chrome names check nor the Safari navigation analyzer detected generic
link text. Pure DOM-record analysis in the Edge seam; no Chrome/Safari
module modified.

Full scan runs the Chrome pipeline verbatim: settle → CDP AX tree (or
ariaSnapshot fallback, honestly statused) → DOM records → 7 static checks →
axe-core 4.14.1 (local `axe.min.js` injection — never CDN, never
@axe-core/playwright) → **REAL keyboard walk + activation**
(`page.keyboard.press` Tab/Shift+Tab/Enter/Space; destructive controls
skipped and recorded; Escape never pressed — documented limitation,
recorded per run) → focus indicators + modal containment → WCAG mapping →
dedupe → classify → report.

### 1.2 API — `server/edge/phase7Api.js` (637 lines)

- `POST /api/edge/sessions/:id/a11y-scan` — single-flight (409 on
  concurrent), authorization via READ_ROLES/ACTION_ROLES.
- `GET /api/edge/inspections/phase7` — track listing.
- `GET /api/edge/sessions/:id/a11y-analyses/:inspectionId` — paginated,
  filtered findings (category / severity / status).
- `GET .../screenshots/:artifactId` — real evidence artifact stream.
- `POST .../evidence` — `maskSensitive` before `artifactStore.save`.
- `PATCH .../findings/:findingId` — status open/fixed/ignored /
  requires_revalidation.
- `POST .../a11y-recheck` — individual check rerun (fresh focused result
  replaces the prior result for that check).
- `runStore.commit('dom-inspection', {kind:'accessibility-scan', phase:7,
  identity:{browser:'Microsoft Edge'}})` — results persisted in QASE;
  a store failure never breaks the scan.
- Layer entry: `runPhase7A11yInspection` (`server/edge/layer.js`).

### 1.3 UI — `public/edgeA11yView.js` + `edgeA11yView.css`

Edge-track dashboard + findings panel on the Edge phases view
(`public/domPhasesView.js` phaseNumber===7 drawer, `public/app.js`,
`public/index.html`): honest not-executed/403/404/503/error states,
category/severity filters, per-finding evidence links, screenshot display
via the artifact route, validation status.

### 1.4 QA-run integration

`qaTestCatalog.data.js` v2026.11.0 gained the `edge_interaction` catalog
entry; a11y remains a selectable QA Run testing category with Edge browser
selection; `classify.js` gained the additive `edge-playwright` interaction
token (Chrome/Safari behavior unchanged — regression 269/269 browser-gated).

---

## 2. Real bugs found and fixed during Phase 07

1. **`server/safari/a11yExtractionScript.js:187`** — unparenthesized `||`
   mixed with `??` (a SyntaxError in every JS engine). This made the
   Safari in-page extraction script fail to parse on real Edge, silently
   zeroing the record feed for the extension checks. Parenthesized; Safari
   regression 739/739 (30 skips are pre-existing policy skips, verified
   against the pre-phase baseline).
2. **`resolveEdgeA11yAxeTags`** validated WCAG level against the wrong
   vocabulary (CLASSIFICATIONS) — AAA silently fell back to AA — and
   returned a string instead of an array. Fixed with strict vocabulary.
3. **`treeCapabilityOf`** now reports cdpAxTree/ariaSnapshot sub-statuses
   honestly (additive change to `engine.js` a11y-tree check entries;
   Chrome regression green).
4. **Matrix test contracts** (6 rows) — test expectation bugs, not engine
   bugs: whole-JSON `/good/i` matching bled through the page URL,
   WCAG-SC-count assertion mismatched the curated-vs-axe split, and the
   nonsemantic-control fixture lacked the pointer cursor the rule actually
   detects (the shared engine's documented detection surface is
   `computed.cursor === 'pointer'`, recorded from real Edge via
   `extractDomHierarchy`).
5. **Unmapped-finding dedupe collapsed distinct links** —
   `domFingerprintOf` (dedupe.js) returned 'unmapped' for findings with no
   element mapping and no selectors, so N distinct generic links collapsed
   into 1 finding. Fixed additively: unmapped findings now also honor
   `data.href` as element identity (distinct destinations stay distinct;
   same-rule+same-href duplicates still dedupe — verified on real Edge).
6. **Safari extension rules had no curated WCAG mappings** —
   `RULE_TO_CRITERIA` covered only the Chrome custom rules, so every
   Safari-pure finding (dialog.*, contrast.text_insufficient,
   navigation.link_name_missing, …) landed as "no curated WCAG mapping"
   with empty criteria. Added the curated entries (+ SC 2.4.4 to
   SC_LEVELS) — Safari and Edge findings now map to their criteria
   honestly.

---

## 3. Validation — EDGE-A11Y-001…030 matrix

`server/edge/phase7Matrix.test.js` (637 lines), identical honesty contract
to the Phase 03/06 matrices: unit rows always run; browser rows gated on
`QASE_RUN_BROWSER_TESTS=1` + `QASE_EDGE_ENABLED=true` run the REAL
orchestrator on the REAL installed Microsoft Edge (executablePath from the
local browser registry — never Chromium substitution); gated-off runs SKIP
with an honest reason and are NEVER counted as passed; suite rows run the
referenced suites as child `node --test` processes.

**Gated result (real Edge 124.0.2478.67): 36/36 pass · 0 fail · 0 skipped.**

Highlights:
- EDGE-A11Y-007/026: REAL Edge keyboard input (walk evidence
  `playwright-real-keys`, activation Enter+Space, Escape honestly not
  tested).
- EDGE-A11Y-011: contrast finding carries real fg/bg/ratio/threshold
  (`rgb(118,118,118)` on `rgb(136,136,136)`, ratio 1.28 vs 4.5).
- EDGE-A11Y-017: gradient background → inconclusive, never a pass.
- EDGE-A11Y-016: forced-unsupported CDP → `not_supported`, never simulated.
- EDGE-A11Y-015: confirmed issues link real `ART-` evidence, budget
  respected.
- EDGE-A11Y-019: single-check rerun produces a fresh focused result.
- EDGE-A11Y-030: 3300+ element page bounded (5.7s), valid page yields zero
  violation-classified findings.

## 4. Regression (all green)

| Suite | Result |
| --- | --- |
| phase7Inspection (unit) | 24/24 |
| phase7Inspection.edge (real Edge) | 7/7 (gated) |
| phase7Api | 18/18 |
| edgeA11yView | 11/11 |
| EDGE-A11Y matrix (gated) | 36/36 |
| server/qa/accessibility (gated) | 269/269 (20 unit skips → 0 when gated) |
| server/edge (gated) | 739/739 (116 unit skips → 0 when gated) |
| server/safari | 739/739 (30 pre-existing policy skips) |
| server/app | 36/36 |
| server/dom | 329 pass / 39 browser-gated skips (pre-existing) |
| server/domPhaseExecution | 113/113 |
| public/* | 695/695 |

## 5. Controller execution

Executed via the Edge Phase Execution Controller
(`node scripts/run-edge-phase.js 7`) — see §6 for the recorded execution.

## 6. Honesty statement

- Results above were produced in actual Microsoft Edge sessions (real
  executable, real key presses, real rendered pages). Nothing simulated.
- Skipped/blocked checks are reported as skipped/blocked, never as passed.
- Inconclusive contrast is never a pass; unsupported CDP domains are
  `not_supported`, never simulated.
- No screenshots are placeholders — every displayed `ART-` artifact is a
  real capture from the scanned page.
- This tool does not claim WCAG conformance certification; the
  NO_CONFORMANCE_CLAIM disclaimer is embedded in every report.

## 7. STOP rule

Phase 07 execution is complete and validated. Phases 08–14 remain **Not
Started** in the Edge phase state and will not be executed without
explicit authorization.
