# Phase 11 — Microsoft Edge AI-Powered DOM Test Case Generation Engine · Architecture Audit

Ticket #24918. Audit of the existing QASE architecture before the Edge AI
test-generation engine implementation. This is the "document missing
capabilities and dependencies before implementation" deliverable.

## 1. Existing QASE AI services and LLM integration — REUSABLE

| Component | Path | Verdict |
| --- | --- | --- |
| Provider/model selection + fallback | `server/qa/models.js` (`qaModelSettings`, `createQaModels` with retries/backoff/circuit breaker/timeouts/budget guards/AbortSignal) | Reuse as-is. No new LLM seam. |
| Reasoner resolution (env overrides, config, provider gating) | `server/qa/domTestGen/service.js` `resolveModelSettings()` | Reuse as-is. |
| Prompt-injection defense | `server/untrustedContent.js` `UNTRUSTED_CONTENT_RULE` (appended to every prompt carrying page content) | Reuse as-is. |
| Sensitive-data redaction | `server/qa/redact.js` (redactText/redactUrl), `server/dom/properties.js` (valueMustBeRedacted, isSensitiveAttributeName) | Reuse as-is; the context collector is already fail-closed on redaction errors. |
| Usage capture | `applyUsage` + `runStore.commit(session, 'usage')` | Reuse as-is. |
| Model-error taxonomy | `service.js` `classifyModelError` (429/408/401/403/5xx) | Reuse as-is. |

**Decision**: Edge generation goes through the same `createDomTestGenerationService`
pipeline; no separate Edge LLM service is created.

## 2. Safari DOM test generation functionality — REUSABLE, EXTENDED

The Safari Phase 11 pipeline (`server/qa/domTestGen/`, shipped in f6f5ac3)
already implements the full Phase-11 flow the prompt asks for:

- `context.js` — normalized, token-budgeted, fail-closed-redacted DOM context
  from stored evidence (inspections, a11y, findings, snapshots, dynamic,
  runtime, cross-browser). Handles large DOMs via prioritization + budget
  summarization.
- `prompts.js` v1.1.0 — structured prompts per category with hard
  evidence-only rules; strict JSON output contract.
- `schema.js` — strict response validation; selector/elementId resolved
  against the context inventory (hallucinated references rejected).
- `scenarios.js` — deterministic evidence-only draft generators for all 11
  categories (fallback + gap-closing + unit-testable).
- `duplicates.js` — multi-attribute similarity, 5 classifications, never
  auto-deletes.
- `expectedResult.js` — confidence scoring + risk classification +
  review-forcing.
- `persist.js` — persists through the EXISTING test-case service, generation-key
  idempotency, exact-duplicate skips.
- `staging.js` — preview-before-save review batches (approve/reject/edit/bulk).
- `service.js` — model invocation, single-flight, cancellation, fallback.
- `evaluation.js`, `workflowRisk.js` — honest metrics + high-risk workflow
  identification from evidence only.

**Decision**: Edge = an Edge track on this pipeline. `browserScope` gains the
real Edge engine identity recorded by Edge sessions; the context gains
per-element classification and per-element findings links. Safari behavior is
preserved (additive-only changes; regression suites stay green).

## 3. Chrome DOM test generation — SHARED CORE

Chrome uses the shared `server/dom/*` engine and the same domTestGen pipeline
(engineId `chromium`). No Chrome-specific work is needed beyond regression
verification.

## 4. Microsoft Edge browser session management — PRESENT

`server/edge/` (sessionManager, adapter, availability, connectionConfig,
domInspection*, snapshot*, phase4–7Inspection, interactionRunService, CDP
capability layer). Edge sessions record `browserName: 'Microsoft Edge'`,
`launchedEngineId: 'edge'`, branded-binary runtime facts.

## 5–10. Edge inspection / CSS / a11y / interaction / dynamic / network engines — PRESENT

- Edge DOM inspection: `server/edge/domInspection*.js` — persists inspection
  payloads in the shared `qa_dom_inspections` shape (elements with elementId,
  selectors, fingerprint, interactionState, attributes) carried on the session
  as `session.domIntelInspections`/`domInspections`.
- CSS/layout: `server/edge/phase6Inspection.js` + `server/layout/`.
- Accessibility: `server/edge/phase7Inspection.js` + axe-core injection.
- Interaction: `server/edge/interactionRunService.js` + evidence.
- Dynamic DOM: Phase 09 `server/edgeDyn/` — reports stashed as
  `session.domIntelPhaseReports.edgeDynamic` with real browser brand in
  `runContext`.
- Network/runtime: Phase 10 — `session.domIntelPhaseReports.networkRuntime`,
  `server/networkRuntime/`.
- Findings from all phases flow into `session.findings`.

**Gap identified**: the existing context collector does not expose
per-element findings links, element-level viewport/rect info, or the
`edgeDynamic` store; and it maps Edge sessions to engineId `chromium`
(losing the Edge brand). Phase 11 P1 extends the context with these
(additively) via `edgeContext.js`/`edgeClassification.js`.

## 11. Test case creation, storage, editing, execution APIs — REUSABLE

`server/testCaseApi.js` (`/api/test-cases` CRUD, review, evidence),
`server/testCaseService.js`, `server/postgres/testCaseRepository.js`,
`test_cases` table (025 + 050 review lifecycle + 051 generation key),
`public/testCaseView.js`. Generation API surface already exists:
`POST /api/test-cases/generate` (+ preview, cancel, batch review, save) via
`serviceFactory` single-flight wiring.

## 12. QA Run and test suite management — REUSABLE

`server/qa/engine.js`, runStore commits, `qa_runs`/`qa_findings`, artifact
store evidence. Run association for generated cases uses `sourceRunId`.

## 13. AI prompt management and model selection — REUSABLE

`domTestGen/prompts.js` (versioned), `qaModelSettings` provider resolution.
Edge-specific category prompts extend the same module family (P2) without
duplicating the system prompt rules.

## 14. Duplicate detection and classification — REUSABLE/EXTENDED

`domTestGen/duplicates.js` (title/action/selector/page/fingerprint/expected
similarity; Exact/Likely/Related/Unique/Requires Review). P3 extends
classification with existing-case references and new-scenario-for-element
distinction.

## Missing capabilities (to build in P1–P6)

1. Edge-context builder with element classification + per-element findings
   links + Edge engine identity (P1).
2. Edge category generators (button/link/form/positive/negative/boundary/
   responsive/a11y/dynamic/network/Edge-compat) and prompts (P2).
3. Job taxonomy extension (analyzing/generating/validating/checking-duplicates
   progress states), traceability with stale revalidation surfaced in review
   (P3).
4. Edge review UI + QA Run association (P4).
5. Dashboard + reports (P5).
6. E2E matrix + completion report + publish (P6).

## Data-structure compatibility

The Edge track reuses the EXACT Safari/Chrome context shape (pages →
elements with elementId/selector/fingerprint/interactionState). Category
vocabulary and schema are extended additively. No new test-case store; no
second AI infra; no duplicate repos.
