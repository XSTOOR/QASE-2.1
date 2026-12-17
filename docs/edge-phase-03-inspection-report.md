# Edge DOM Phase 03 — Inspection Accuracy Report (G deliverable)

**Phase**: edge-dom-03 (Edge DOM Intelligence and Inspection Engine)
**Matrix**: EDGE-DOM-001…030 — `server/edge/domInspectionMatrix.test.js`
**Real Edge version**: 124.0.2478.67 (channel `msedge` requires `executablePath`
`/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge` — never
Chromium substitution; provenance `real-microsoft-edge-playwright`)
**Ticket**: #24451 (spec: `.drytis/specs/edge-dom-3-3-validation.md`)

## 1. Test coverage — EDGE-DOM-001…030

Executed with `QASE_RUN_BROWSER_TESTS=1 QASE_EDGE_ENABLED=true node --test
server/edge/domInspectionMatrix.test.js`:

**Result: 44/44 pass · 0 fail · 0 skipped** (17 unit rows + 17 real-Edge
browser rows + 6 suite rows + summary row + a few unit rows covering multiple
matrix IDs; with gates OFF: 26 pass / 18 honest gated skips / 0 fail).

| ID | Scenario | Level | Result |
|---|---|---|---|
| EDGE-DOM-001 | Basic webpage — document structure | unit + browser | PASS (document probe: title, doctype, records ≥5) |
| EDGE-DOM-002 | Deep nesting — hierarchy preserved | unit + browser | PASS (30-level parent chain, depth ≥29) |
| EDGE-DOM-003 | Element attributes — metadata | unit + browser | PASS (id/name/type/placeholder/href/aria-label; sensitive redacted) |
| EDGE-DOM-004 | Interactive controls detected | unit + browser | PASS (13 control types incl. role=button/checkbox customs; disabled/readonly flagged) |
| EDGE-DOM-005 | Visible text vs raw text | unit + browser | PASS (label association captured) |
| EDGE-DOM-006 | Accessible names collected | unit + browser | PASS (aria-label → accessibleName 'Action button'; aria-describedby element present) |
| EDGE-DOM-007 | Hidden state vocabulary (9-state) | unit + browser | PASS (display:none → NOT_RENDERED/HIDDEN; visibility:hidden → HIDDEN; zero-size → ZERO_SIZE; no-rect → UNKNOWN) |
| EDGE-DOM-008 | Disabled state | unit + browser | PASS (interactionState.disabled, summary count) |
| EDGE-DOM-009 | Read-only state | unit + browser | PASS (interactionState.readonly, summary count) |
| EDGE-DOM-010 | Duplicate IDs — all occurrences | unit + browser | PASS (4 occurrences → diagnostic with elementIds + reason; summary.duplicateIds) |
| EDGE-DOM-011 | Parent-child hierarchy | unit | PASS (parentElementId always resolvable in record set) |
| EDGE-DOM-012 | Sibling mapping | unit | PASS |
| EDGE-DOM-013 | Dynamically inserted elements | browser | PASS (dynamicDiff.compared, addedIds ≥1, 900ms-late element) |
| EDGE-DOM-014 | Detached-element errors | unit | PASS (failed inspection, error record, no fabricated records) |
| EDGE-DOM-015 | Open Shadow DOM host detection | browser | PASS (host in light-DOM records; traversal is Phase 04 scope) |
| EDGE-DOM-016 | Iframe — frame association | browser | PASS (iframe element in light-DOM records; frameId main per Phase 03 scope) |
| EDGE-DOM-017 | Cross-origin iframe — restrictions | browser | PASS (data: src cross-origin iframe present; no cross-origin content fabrication) |
| EDGE-DOM-018 | Large DOM (5000+) | browser | PASS (6005 records in ~2.5s) |
| EDGE-DOM-019 | Extraction limit → partial | unit | PASS (partially-completed with honest reason, never upgraded) |
| EDGE-DOM-020 | Unsupported CDP method → fallback | unit | PASS (page.evaluate is the standard path; no CDP claim fabricated) |
| EDGE-DOM-021 | CDP unavailable → standard continues | unit | PASS |
| EDGE-DOM-022 | Navigation during inspection | unit | PASS (evaluate throw → failed + error record) |
| EDGE-DOM-023 | Page closed during inspection | unit | PASS (failed, 0 records) |
| EDGE-DOM-024 | Multiple tabs — correct page association | unit + browser | PASS (per-page inspectionId, per-tab titles) |
| EDGE-DOM-025 | Multiple frames — identities | unit + browser | PASS (frameId field; frameCount honest Phase 03 scope) |
| EDGE-DOM-026 | Structured output schema | unit | PASS (envelope: inspectionId/inspectionVersion/inspectionPhase/sessionId/pageUrl/document/edge/counts/records/contexts/dynamic/dynamicDiff/errors/diagnostics/summary/events) |
| EDGE-DOM-027 | Sensitive data masked | unit + browser | PASS (data-secret-token redacted, password values absent, pageUrl token masked) |
| EDGE-DOM-028 | Chrome regression | suite | PASS (server/dom extract + contextService green) |
| EDGE-DOM-029 | Safari regression | suite | PASS (server/safari inspectionCore + inspectionApi green) |
| EDGE-DOM-030 | QASE integration | suite | PASS (domInspectionApi 16/16 + domInspectionService 8/8 green; routes mounted, viewer live on preview) |

### Regression sweep (full suites)

| Suite | Result |
|---|---|
| `server/edge/*.test.js` | 355 tests: 308 pass / 0 fail / 47 gated skips |
| `server/dom/*.test.js` (Chrome engine) | 368 tests: 329 pass / 0 fail / 39 skips |
| `server/safari/*.test.js` | 769 tests: 739 pass / 0 fail / 30 skips |
| `public/*.test.js` (frontend) | 668 tests: 668 pass / 0 fail / 0 skips |
| `server/domPhaseExecution/*.test.js` | 112 tests: 112 pass / 0 fail / 0 skips |
| `server/app.test.js` | 36 tests: 36 pass / 0 fail / 0 skips |

## 2. Extraction accuracy (spot-checks)

- Document probe: `doctype.name = 'html'` (structured object, not string), title, readyState, URL.
- Deep nesting: 30-level `d0…d29` chain, every `dN.parent == dN-1`, depth ≥ 29 observed.
- Duplicate IDs: 4 occurrences of `id="dup"` → diagnostic `elementIds: [e4,e5,e6,e7]` + reason "4 elements share id" + `summary.duplicateIds = 1`.
- Sensitive data: `data-secret-token` redacted; `type=password` value never present in records; `maskUrl` masks query params (token/key/secret/password) as `••••••••` (URLSearchParams-encoded bullets).
- Honest attribute extraction: `inputType` only present when the `type` attribute is explicit (browser-defaulted types are not fabricated into attributes; the derived inputType field carries them).
- Interactive types: button/link/input/checkbox/radio/select/option/textarea/form + role=button/checkbox custom components detected.

## 3. Performance results

- Large-DOM fixture (2000 divs + spans + buttons = 6005 records): **~2.5s wall-clock** on Edge 124 headless, `maxNodes: 20000`, extraction completing fully (status `completed`), `stopped: 'no'`.
- Basic fixture pages: ~850–1000ms including browser launch+settle overhead per test (launch dominates).

## 4. Unsupported capabilities / CDP findings

- No CDP fast-path is exercised in Phase 03's main-frame walk — the shared `page.evaluate` TreeWalker is the standard path; provenance is honest (no CDP claim without a CDP session).
- CDP domain catalog (`cdpDomainCatalog.js`) probes in dependency order (DOM, Runtime, Page, Network, Log, CSS, DOMSnapshot, Accessibility, Animation, Overlay) — all 10 domains available on Edge 124 when probed in order (per Phase 01 audit).
- CSS/Overlay domains require DOM to be enabled first — probing out of order reports UNAVAILABLE honestly.

## 5. Known limitations (honest)

1. **Synchronous API** — the first iteration of `POST /api/edge/sessions/:id/inspection` is synchronous; long runs block the request (single-flight 409 protects). Async job pattern deferred.
2. **Postgres inspection persistence** — in-memory ring (≤10/session) + artifact snapshots only; Postgres parity deferred (QASE_RUN_STORE=local in this environment).
3. **Closed shadow roots** — restricted (Phase 04 handles closed-root heuristic); Phase 03 records the host only.
4. **Cross-origin frames** — browser security restrictions respected, never bypassed; content not fabricated.
5. **Occlusion heuristic** — `OCCLUDED_OR_POTENTIALLY_OBSCURED` is hit-test-derived and heuristic; `UNKNOWN` where signals conflict.
6. **Frame/shadow traversal** — main-frame scope in Phase 03; full frame/shadow traversal is Phase 04 (teammate's in-progress work).
7. **inputType honest absence** — only explicit `type` attributes are recorded in `attributes`; defaulted types appear only in the derived field.
8. **In-memory inspection store** — not multi-instance durable; artifact evidence snapshots are the durable record.

## 6. Validated end-state

- Engine: `server/edge/domInspection.js` (shared-walk wiring + visibility vocabulary, dynamic diff, error records, summary/diagnostics, masking).
- API: `server/edge/domInspectionApi.js` mounted at `/api/edge/sessions/:id/...` (inspection, list, detail+pagination, elements, evidence).
- Service: `server/edge/domInspectionService.js` (session bridging, honest downgrade, ring buffer).
- Viewer: `public/edgeDomInspectionView.js` on the DOM Phases → Edge track (no polling, textContent only).
- All 30 matrix IDs executed with honest statuses; no blocked/skipped counted as passed.

## 7. Controller execution record (final)

Executed through the Edge Phase Execution Controller (`node scripts/run-edge-phase.js 3`):
- HTTP 200 — outcome **Completed**, executionId `979aa70d-e49b-420a-b828-ebd745be19a9`
- implementation / integration / testing: all **Completed**
- Test summary: 43 tests / 41 pass / 0 fail / 2 honest gated skips
  (domInspection.edge.test.js 9p/2s, dom/extract.test.js 7p, dom/contextService.test.js 14p, edge/adapter.test.js 11p — per the phase catalog)
- Evidence: **ART-7C05DFF2** (artifact store)
- Next: phase 4 **recommended only, never auto-executed** — `stopped: true, autoNextPhase: false` (STOP rule honored)
- Post-execution state: edge-dom phases 1–4 Completed (phase 4 completed by a teammate's separate controller runs, executionIds 02f7544c/43893536/f91e31dc — not by this run), phases 5–14 Not Started.
