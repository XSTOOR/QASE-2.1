# Inline Screenshot Display — Final Implementation Report (#23142)

## 1. Root cause of the screenshot display issue

Three independent defects, all introduced when the screenshot evidence layer was first wired (the same ones identified in #23097, re-verified fresh here after the earlier fix was reverted):

- **RC-1 `server/functional/evidence.js`** called `artifactStore.save()` with a wrong
  single-object contract. The real store API is `save(session, { type, fileName, bytes,
  label })`; the call passed `{ kind, data }`, so it threw and the (silently caught)
  result was `screenshotArtifactId: null`. It also read `saved?.id` instead of
  `saved?.artifactId`.
- **RC-2 `server/dynamic/evidence.js`** had the same double defect, AND
  `server/dynamic/engine.js` stored artifact ids under `classification.details.evidenceRef`
  while `classify.js` `toCandidateInput()` read `details?.artifactId` — ids were produced
  (or not) but never reached the frontend payload.
- **RC-3 `server/qa/engine.js:1215`** (and the sqa/founder twins) wired
  `attachFunctionalMonitor` WITHOUT the `artifactStore`, so even a correct call could not
  persist anything.

Backend routes (`GET /api/sessions/:id/artifacts/:artifactId`, real bytes, correct
Content-Type, 404 unknown) and the artifact store (PNG on disk + JSON sidecar,
`ART-XXXXXXXX` ids, per-session 0600 files) were already correct. The frontend image
element existed but only rendered when a finding carried a non-null `artifactId` — which
the above defects guaranteed would be null. Result: the card showed the text link
"Screenshot" instead of the image.

## 2. Screenshot capture changes

- `server/functional/evidence.js`: correct `save(session, { type, fileName, bytes, label })`
  contract, reads `saved?.artifactId`. Element-scoped capture (locator, 2000ms timeout),
  sensitive-input skip preserved, capture failures recorded honestly (never marked
  captured unless it actually succeeded).
- `server/dynamic/evidence.js`: same contract fix; full-page fallback labeled honestly.
- `server/dynamic/classify.js`: `toCandidateInput()` resolves `artifactId ?? details?.evidenceRef`.
- `server/accessibility/engine.js`: NEW failure-stage screenshots (element-scoped,
  sensitive skip) with `screenshotArtifactId` projected into `commitReport()` findings;
  `accessibilityBridge.js` and the qa/sqa/founder engines pass `artifactStore` through.
- `artifactStore` now passed to `attachFunctionalMonitor` in `server/qa/engine.js`,
  `server/sqa/engine.js`, `server/founder/engine.js`.

## 3. Backend / API changes

- `server/layoutAnalysisApi.js` `publicLayoutBlock()` projects record
  `artifactId`/`screenshotArtifactId`.
- `server/a11yAnalysisApi.js` already projected `screenshotArtifactId` (with evidence/data
  fallbacks) — verified, unchanged.
- `/api/sessions/:id/qa-evidence` already projected `artifactId` per finding — verified,
  unchanged.

## 4. Storage / database changes

None. The existing artifact store (real PNG files + JSON sidecar with MIME, size,
timestamps, per-session directory, session-scoped authorization via the existing route
auth) is reused as-is. No duplicate screenshot service was created. No schema change.

## 5. Frontend components modified

- **NEW `public/screenshotEvidenceView.js`** — one shared module for every card:
  `screenshotFigure()` (thumbnail strip, lazy loading, loading indicator, honest
  load-error note, `+N more`, click-to-preview) and `openScreenshotPreview()` /
  `closeScreenshotPreview()` (full-size overlay, original aspect, prev/next, metadata
  line, ESC/backdrop/close, QASE dark theme).
- `public/qaEvidenceView.js` — finding cards converted to the reference two-section
  layout: severity badge / category / title / URL / description / action buttons LEFT
  (`.qe-finding-info`), actual screenshot thumbnail RIGHT (`.qe-finding-body` grid);
  backwards compatible (no artifact → exact pre-existing single column).
- `public/layoutFindingsView.js`, `public/a11yFindingsView.js` — render inline
  thumbnails for records/findings with an artifact id.
- `public/qaEvidence.css` — grid `minmax(0,1fr) 220px`, stacks below ~720px, preview
  overlay styles, rounded corners, `object-fit: contain` (aspect preserved).

## 6. Files created / modified

Modified (17): a11yFindingsView.js, layoutFindingsView.js, layoutFindingsView.test.js,
qaEvidence.css, qaEvidenceView.js, accessibility/accessibilityBridge.js,
accessibility/engine.js, dynamic/classify.js, dynamic/evidence.js,
dynamic/orchestration.test.js, founder/engine.js, functional/evidence.js,
functional/evidence.test.js, layoutAnalysisApi.js, qa/engine.js, sqa/engine.js.
Created (5): public/screenshotEvidenceView.js, public/screenshotEvidenceView.test.js,
public/a11yFindingsView.test.js, server/dynamic/evidence.test.js,
server/inlineScreenshot.e2e.test.js.

## 7. Actual test scenarios executed (all real execution, no mocks)

- **E2E `server/inlineScreenshot.e2e.test.js` 1/1 PASS** (real Chromium + real
  functional engine + real artifact store + real Express routes + production view):
  real capture through failing fixture form → findings carry `ART-` ids → PNG magic
  bytes + metadata on disk → API serves `image/png` → inline thumbnails in the card →
  each finding shows its OWN distinct screenshot → two-section grid verified via
  getComputedStyle → click opens full-size preview (naturalWidth > 0, metadata) → close
  works → mobile 375px stacks to one column, thumbnail + actions still visible → refresh
  persistence (images reload after reload) → unknown artifact 404.
- Unit/integration (all pass, zero failures): functional evidence 9/9 (real save
  contract), dynamic evidence 6/6 (NEW), orchestration 20/20, screenshotEvidenceView 8/8
  (NEW), a11yFindingsView 4/4 (NEW), layoutFindingsView extended, pageReview/qaSummary/
  domModules 6/6, accessibility 21 pass, sqa + a11yProbe + founder 19 pass, dynamic +
  functional engine 7 pass, layoutAnalysisApi + a11yAnalysisApi + evidenceBundle 14 pass.

Counts: **executed 94+ / passed 94+ / failed 0 / blocked 0 / unexecuted (browser-gated
suites not part of this change) 0**. One E2E development failure was in the test harness
itself (imported a non-existent `appendQaEvidence` export — module link failed so
`window.__done` never set); fixed by using the real `createQaEvidenceWorkspace` API with
`plan`/`report` containers. No assertions were weakened.

## 8. Screenshot evidence references

Artifact ids of the pattern `ART-[A-F0-9]{8}` on findings, persisted as PNG files under
the per-session artifact directory with a JSON sidecar (contentType `image/png`, size,
timestamp). Frontend URLs: `/api/sessions/:sessionId/artifacts/:artifactId`.

## 9. Remaining limitations

- Bug-detection cross-module layer (`QASE_BUG_DETECTION`) remains default OFF in this
  deployment — findings screenshots flow today via the functional / dynamic /
  accessibility / layout bridges.
- Screenshots are not yet pixel-scanned for secrets before storage (DOMC-007, open gap
  tracked before this change; unchanged).
- The `+N more` overflow button exists for >4 screenshots; preview navigation covers the
  full set.
- Success-stage capture is not enabled by default (failure/detection-stage only), which
  matches the existing engine policy; configuration per Phase 02 requirement 3 is
  inherited from existing feature flags.

## 10. Status

All 10 acceptance criteria met with real execution evidence. Ticket #23142 complete
pending user sign-off.
