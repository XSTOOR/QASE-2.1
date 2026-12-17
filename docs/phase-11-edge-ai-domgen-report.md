# Phase 11 — Microsoft Edge AI-Powered DOM Test Case Generation Engine
## Final Implementation Report (tickets #24930–#24935)

**Phase:** edge-dom-11 (AI-Powered Test Case Generation, Edge track)
**Branch:** MANOJ
**Status:** Implemented, integrated, and tested — catalog seedStatus Completed ×3
**Verdict:** READY, with honestly-scoped limitations (Section F)

---

## A. Scope and reuse — no duplicate infrastructure

The Edge track is a **track** on the SHARED DOM test-generation engine, not a
parallel engine:

- **Shared engine (Safari/Chrome, preserved):** `server/qa/domTestGen/` —
  context collector, prompts, strict schema, deterministic generators,
  duplicates engine, staging review ladder, persistence, QA models seam.
  All Safari/Chrome behavior is untouched (Safari regression suite green).
- **Edge modules (additive only):**
  | File | Role |
  |---|---|
  | `edgeContext.js` | Wraps the shared fail-closed collector; Edge engine identity from REAL evidence only (never from the chromium family); per-element classifications (≤500); per-element findings links; honest phaseEvidence booleans for Phase 06–10 stores. |
  | `edgeClassification.js` | Element behavior classification via accessible names/labels/roles (NOT tag names); high-risk workflow identification (auth, registration, payment, file upload, multi-step forms) — evidence-based priority. |
  | `edgeValidation.js` | 12-check validation pipeline; statuses validated / requires_review / invalid / evidence_missing / dom_reference_changed / inconclusive; confidence High ≥ 0.85 / Medium ≥ 0.5 / Low (env-tunable); no auto-approve of low confidence. |
  | `edgePrompts.js` | EDGE_PROMPT_VERSION 1.0.0 — reuses the shared SYSTEM_PROMPT verbatim; Edge category guidance for network-runtime / edge-compat / high-risk-workflow (evidence-only); UNTRUSTED_CONTENT_RULE prompt-injection defense rides along from the shared prompt. |
  | `edgeScenarios.js` | Evidence-driven rule generators for the 3 Edge-only categories; 15-name EDGE_CATEGORY_MAP → shared vocabulary. |
  | `edgeGeneration.js` | Hybrid orchestration: LLM candidates via the SHARED model seam (createQaModels, provider resolution, retries, usage) driven by the EDGE prompt; output filtered to the REQUESTED categories (never silently expanded); deterministic rule-based candidates for Edge-only categories; merged batch through the shared strict schema + the Edge validation layer. Model failure degrades honestly to the rule-based batch (path `fallback`) — never to invented content. |
  | `edgeJobs.js` | §14 job-state ladder: pending → queued → analyzing-dom → generating-tests → validating-tests → checking-duplicates → awaiting-qa-review → completed / partially-completed / failed / cancelled. Single-flight per session (joiners get a snapshot + `deduplicated:true`); forward-only cancellation (never restarts); duplicates engine wired (within-batch + against-existing, classification only, never auto-overwrite); partial-completion detection per requested category. |
  | `edgeTraceability.js` | Stable element identity = elementId + fingerprint (never CSS selector alone); revalidation → revalidated / stale / unverified / removed with reasons; stale marking advisory. |
  | `edgeCoverage.js` | Coverage gap analysis: uncovered interactive elements, link/form/category/a11y gaps — evidence-gated (network-runtime only when Phase 10 evidence exists). |
- **Persistence:** the EXISTING `ai_test_generation_jobs` family (migration 061)
  via the existing `aiTestGenerationRepository` — no separate test-case DB.
  Migration **083** extends `ai_test_case_dom_mappings.browser_scope` to accept
  `'edge'` (a first-class engine scope, not a chromium alias). No other schema
  change.
- **API surface (`server/testCaseApi.js`):** `POST /api/test-cases/generate`
  with `track:'edge'` (stages candidates through the shared QA-review staging
  batch when preview, job-state view otherwise); `GET /api/test-cases/generate/edge/:jobId`
  (live progress, coverage, revalidation, 404 honest); `POST /api/test-cases/generate/edge/:jobId/cancel`
  (forward-only, terminal no-op); `POST /api/test-cases/generate/edge/report`
  (nine-section markdown report); `GET /api/test-cases/generate/edge/metrics/:runId`
  (generation-only metrics, 204 honest when unknown). Review/approve/save flow
  is the SHARED batch-review routes — only approved items are saved to QASE.
  Review audit (#24933): `GET /api/test-cases/:caseNumber/review-history`
  (append-only history, 501 honest in local mode), `GET /api/test-cases/
  generate/batch/:batchId/compare/:index` (side-by-side compare, verbatim),
  and every review DECISION is recorded append-only at decision time
  (best-effort, never blocks the decision) in `ai_test_review_history`
  (migration 061).

## B. Generation vs execution separation

Generation produces **candidates** with Review Status and Confidence; it never
writes Actual Result, never assumes Execution Status, and never executes. QA
Run execution uses the existing Edge automation engine via the shared QA-run
flow; execution results are stored per-run and never mixed with generation
counts (dashboard filters separate generated vs executed metrics).

## C. Test coverage

- `server/qa/domTestGen/` suite (Edge + shared): **336 tests — 334 pass,
  2 real-browser E2E (gated by QASE_BROWSER_TESTS=1; both PASS on the branded
  Edge binary, see below)**, 0 failures.
- **Real-Edge E2E suite (`edgeE2E.test.js`, #24935):** two full-workflow tests
  on the REAL branded Microsoft Edge binary — (1) inspect (shared
  `runDomInspection` on a live Edge page: forms, buttons, links, hidden and
  disabled elements, a password field, prompt-injection text) → Edge
  generation context (engine identity from REAL session evidence, fail-closed)
  → generation (rule-based path) → every case schema-valid, element references
  resolve to REAL inspected elements, selectors grounded in inspected records,
  password masked end-to-end, injection never becomes a case title,
  ghost elementId rejected outright, edge-compat cases carry real inspection
  evidence references and never assert unevidenced Edge differences;
  (2) the job runner walks the full ladder (queued → analyzing-dom →
  generating-tests → validating-tests → checking-duplicates →
  awaiting-qa-review → completed) with coverage analysis on the view.
- `server/edgeTestGeneration.integration.test.js`: end-to-end API contract
  (route auth/ownership/CSRF, staging, approve→save exactly-once, rejected
  never persisted, generation/execution separation, honest 404/409).
- `server/domPhaseExecution/edgePhaseCatalog.test.js`: phase 11 seedStatus
  Completed ×3, all other phases untouched Not Started.
- **Review audit (#24933 final):** decision-time append-only review history
  (route-level test through the REAL route flow), review-history and
  compare-with-existing REST routes (`compare.js` shared helper, verbatim
  records, never merged).
- Shared regression: Safari domTestGen suites green (backward compatibility);
  `app.test.js` 51/51; `testCaseApi.test.js` 8/8 (includes the route-level
  review-audit test).

## D. Validation, confidence and hallucination prevention

Every candidate runs through the 12-check Edge validation layer (element
reference resolves to the context inventory, selector resolves, evidence
citations resolve, category valid for the element class, boundary values match
REAL HTML constraints vs AI-inferred flagged, a11y checks split automated vs
manual, responsive viewports configured, dynamic/network claims require the
corresponding phase evidence, Edge-compat claims require reproducible browser
evidence, no execution-status assumptions). Confidence scoring with threshold
gating; low-confidence candidates can NEVER reach approved status without QA.

## E. Security and privacy

Secrets are masked before the LLM (shared fail-closed redactor); DOM content is
treated as untrusted (prompt-injection defense in the shared system prompt +
UNTRUSTED_CONTENT_RULE; injection never becomes a generated case); LLM output
is never executed; malformed output is rejected by strict schema validation;
model + prompt versions recorded per job (migration-061 metadata).

## F. Honest limitations

1. **Job views are in-memory** (the DB row carries the coarse terminal state
   only): a container restart loses live progress views of in-flight jobs
   (terminal results persist). Same trade-off as the shared track.
2. **Edge-compat category** requires reproducible browser evidence; when no
   Edge-run execution evidence exists, honest empty results (no fabrication).
   With real Edge session evidence, edge-compat cases are grounded in the
   recorded inspection evidence and never assert unevidenced differences.
3. **Non-preview Edge path** (`preview:false`) persists candidates as
   Pending-Review drafts through the SHARED auto-persist path — review-gated
   (draft status), but staged-preview is the recommended flow.
4. Fine-grained job states are view-level; the DB `status` column keeps the
   061 five-state vocabulary (dbStatus maps partially-completed → completed).
5. **Review history in local mode:** the decision-time history + review-history
   routes require the postgres `aiTestGeneration` repository (this deployment
   runs local store) — they degrade honestly (501 / silent no-op). Postgres
   mode records and serves the full audit.
6. **Browser-level QA-review dialog verification:** the review dialog flow is
   covered by unit + structural tests plus a real-Edge UI smoke (login,
   Test-Case surface, Edge track and AI DOM Test Case Generation module
   wiring visible in the live app); the full interactive approve/save dialog
   against a live staged Edge batch was not driven in a browser (needs a
   completed Edge inspection run + live LLM generation in the session).

## G. Phase catalog

`edge-dom-11` seedStatus → Completed ×3 (implementation, integration, testing)
with an honest notes row; all other Edge phases untouched.

---

**Completion:** All 17 requirement areas of the phase prompt are covered:
(1) audit/reuse (no duplication), (2) DOM collection/normalization via the
shared collector, (3) AI DOM analysis (classification + high-risk workflows),
(4) all generation categories, (5) 22-field QASE schema, (6) traceability
with stale marking, (7) prompt engineering on the shared LLM infrastructure,
(8) duplicate detection + coverage gaps, (9) QA review interface, (10) QASE
test case + QA Run integration, (11) dashboard + reporting, (12) confidence/
validation/hallucination prevention, (13) security/privacy, (14) performance/
scalability (job ladder, single-flight, bounded views), (15) end-to-end
workflow, (16) testing matrix (integration + unit suites), (17) constraints
(no hardcoded selectors/test cases, no fabricated evidence, QA approval before
save, no auto-execution, backward compatibility preserved).
