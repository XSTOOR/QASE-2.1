# DAE Architecture Audit — Dynamic Autonomous DOM Intelligence, Continuous QA, Compliance & Intelligent Security Engine

Audit date: 2026-12-14 · Branch: MANOJ @ `a51013a` · Audit method: read-only repository exploration (researcher sub-agent), verified file-by-file.

This document is the ground truth for the DAE implementation: what exists and is REUSED, what is GENUINELY MISSING and gets built by which ticket. Master spec: `.drytis/specs/dae-master.md`; stage specs: `dae-stage-1-foundations.md` … `dae-stage-5-acceptance.md`.

## 1. What EXISTS and must be reused (never duplicated)

### 1.1 Three testing engines (complete, preserve exactly)
| Engine | Files | Route | UI |
|---|---|---|---|
| QA | `server/qa/engine.js` (≈2,950 lines), catalog `server/qaTestCatalog.data.js` (14 tests + 6 security) | `POST /api/sessions` (app.js:2546, mode 'qa', qaExecutionMode 'hybrid'\|'legacy') | run workspace views |
| SQA | `server/sqa/engine.js` (SQA_ENGINE_VERSION=3, 8 stages open→signin→identify→research→requirements→evidence→test→report), catalog `server/sqa/catalog.js` | `POST /api/sqa/sessions` (app.js:2721) | `public/sqaComplianceView.js` |
| Founder | `server/founder/engine.js` (FOUNDER_ENGINE_VERSION=2, 10 stages), catalog `server/founder/catalog.js` (10 weighted lenses) | `POST /api/founder/sessions` (app.js:2764) | `public/founderReviewView.js`, `founderActions.js` |

Dispatch predicates: `isSqaEngineSession` (sqa/engine.js:72), `isFounderEngineSession` (founder/engine.js:81). All three share: pendingQuestion/vault, findingReview, stop/answer/credentials endpoints, report markdown export (app.js:3574–3603 branches per mode). DOM Intelligence attaches to all three via `server/domIntelligence/orchestration/registry.js` (modes: ['qa','sqa','founder']). **DAE does NOT redefine any of this** — the unified controller (#24636) orchestrates these engines as child runs.

### 1.2 Compliance (deep, measured — SQA engine)
`server/sqa/catalog.js`: 12 baseline frameworks — WCAG 2.2 AA (per-criterion clause refs 1.1.1/1.3.1/1.4.3/1.4.4/1.4.10/2.4.2/2.5.8/3.1.1/4.1.2), GDPR+ePrivacy, HIPAA, PCI-DSS 4.0.1, COPPA, FERPA, DPDP, CCPA, EU AI Act, ADA, OWASP. `baselineFrameworks(product)` picks by region/category/audience; SOC2 agent-selectable via `sqa_select_frameworks` (sqa/tools.js:144). Evidence layer `server/sqa/evidence.js`: deterministic (axe-core a11y + 320px reflow, security headers/cookies/exposed-files, privacy signals at evidence.js:35 — policy/terms/cookie links, consent banner equal-reject, trackers-before-consent, form notices, children/parental consent). Requirement lifecycle: untested/pass/fail/partial/needs_documents/not_applicable, `decidedBy` measured|agent|host (RESULT_STATUSES, sqa/tools.js:17). Non-automatable WCAG criteria tested in-browser via `sqa_a11y_probe` (sqa/tools.js:78–115). DAE adds only the YES/NO/INCONCLUSIVE adapter at the unified layer (#24636); the SQA engine stays as-is.

### 1.3 LLM invoke-when-needed (mature)
`server/qa/models.js` — per-run model layer (reasoner `drytis/claude-opus-4.7` via llm.drytis.ai/v1, JEV via `jevClient.js`), budgets (maxCalls 300, maxTokens 3M), timeouts, retries, circuit breaker, persisted usage survives resume, outage never stops a run. `server/qa/router.js` — per-task routes (planning/exploration/investigation/vision/report → reasoner; verification/classification → JEV), ESCALATION_BAND [0.35, 0.65], deterministic fallback, per-task accounting, decisions log ≤400. Determinism contract: heuristics guarantee reports with no model (`heuristicProduct`, `heuristicLensScore`, `fallbackRecommendations`, `baselineFrameworks`/`fallbackRequirementsFor`). Vision self-check with synthetic digit+colour test (engine.js:1833–1848), failure → honest `limitation('vision self-check')`.

### 1.4 Deterministic DOM intelligence (no LLM)
~150 modules under `server/dom/` — extraction (extract.js: TreeWalker, maxNodes 20000/maxDepth 32), fingerprints, snapshots (snapshot.js), layout (~57 computed props via CDP fallback, properties.js), accessibility, functional, dynamic/animation, viewports (NAMED_PROFILES desktop 1280×800 / laptop 1440×900 / tablet 768×1024 / mobile 375×667), domIntelligence orchestration (registry with modules, dependencies, safeParallel, budgets). UIC engine `server/qa/uiConsistency/` (13 tickets, published). Playwright browser management, CDP sessions, sessions store, screenshots, bug reporting, QA Run orchestration.

### 1.5 Crawling and per-run coverage
`server/qa/crawl.js` (95 lines): `normalizeUrl` (http/https, strips hash), SKIP_PATH (logout/delete/unsubscribe), SKIP_EXTENSION (binaries), `crawlablePath`, `createFrontier` (same-scope, ≤2 URLs per pattern, `pattern()` collapses /:id segments), add/next/restore, maxPages; `checkLinks` HEAD-fallback-GET, internal 404/410/5xx → defect, external broken → low severity. `server/qa/appGraph.js` — per-run pages Map (url → title/role/auth/status/features/forms/depth/discoveredBy), transitions, 24 feature signals, auth detection, `createAppGraph(saved)` restore on resume. Per-run coverage: engine.js:276 `state.coverage`; `untestedAreas()` (engine.js:889); honest limitation at engine.js:872. crawlPass anonymous+signed-in (engine.js:2042–2052).

### 1.6 Deterministic security (no LLM) — headers and cookies
`server/qa/detectors/security.js` (427 lines): `auditOrigin` (line 172) — CSP missing/weak, HSTS, X-Frame-Options/frame-ancestors, X-Content-Type-Options, Referrer-Policy, version disclosure, session cookie flags (Secure/HttpOnly/SameSite), CORS reflection probe, HTTPS redirect, exposed files (13 paths, soft-404 guard), security.txt; non-destructive GET/HEAD/OPTIONS only, SSRF fail-closed `createBrowserPolicy` (#22766) re-gated per redirect. `auditPageSecurity` (line 250+): vulnerable JS libs with CVE refs, client secrets, sourcemaps, CSRF token on POST forms, password-over-HTTP, tabnabbing; ~26 SECURITY_FIX entries with remediation. ZAP passive/active integration `server/qa/zapIntegration.js` (UCB-09) with authorization gating.

### 1.7 Findings funnel, evidence, persistence
`server/qa/findings.js` — canonical candidate() shape, 16 categories, severity enum, fingerprint sha256 (detector|category|scope|selector|engine|key), mergeCandidates dedup. `dedupe.js`, `bugDetection/duplicates.js` (6-class labels). 8-status vocabulary `server/qa/executionStatus.js` + traceability (migration 067). Artifact store (ART-ids). Migrations 001–073 (074 reserved by Push-SQA merge). Postgres services, run repositories, analytics (GET /api/analytics/*). Auth, tenant/project isolation (organization_id + project_id composite FK convention), env-key tool for all configuration.

### 1.8 Vision review (screenshot-only today)
`server/qa/visualReview.js` `reviewVisuals` — sends screenshots + filmstrips (base64 image_url parts) to models.json vision-capable reasoner; JSON issues output, confidence <0.5 dropped (<0.55 filmstrips), cap 0.75, dedup vs known findings. Invoked at engine.js:1457 via `router.decide('vision')`, only if `baseModels.visionAvailable()`; `QASE_REASONER_VISION !== 'false'` gate (models.js:42).

### 1.9 Jev (exists as a small model client — extend, never duplicate)
`server/jevClient.js` — the JEV client wired into qa/router.js as the verification/classification route (routes prefer 'jev' for verification/classification, models.js builds the jev model entry with `QASE_QA_JEV !== 'false'` gate and JEV_API_KEY). DAE's Jev frontend-issue engine (#24627) extends this client via an adapter (`server/qa/jevEngine.js`) and reuses existing deterministic detectors; it does NOT create a second agent.

### 1.10 Replay precedent (partial — pattern to reuse)
`server/qa/domCaseReplay.js` — `replayDomCase` replays reviewer-approved objectives only ("Ready for Execution"), ~12 objective types, fingerprints+revision match, refuses changed procedure/assertion, statuses passed/failed/inconclusive; wired at qa/engine.js:65,1782,1819. `server/qa/testCaseExecution.js` (UCB-10) — 11-field execution record, executionFingerprint dedup. DAE's recording store (#24626) follows this versioned pattern.

## 2. What is GENUINELY MISSING — build map

| # | Gap | Ticket |
|---|---|---|
| 1 | Codified audit document (this file) | #24618 |
| 2 | Persistent page inventory + URL categorization (13 categories; per-run Map today, nothing persists across runs; zero matches for categorizeUrl/pageInventory) | #24619 |
| 3 | QASE's own API latency instrumentation (no timing middleware, no p50/p95/p99 on /api/*, no 300ms target anywhere; target-side latency exists in runtime/slowApi.js, capacityEvidence, deploymentChecks — none apply to QASE's own endpoints) | #24620 |
| 4 | Versioned JSON schema for findings + execution reports (custom validation only, no schemaVersion; versioned schemas exist only for AI test cases in domTestGen/schema.js) | #24621 |
| 5 | General tool registry (browsers/registry.js is browser-only; domIntelligence registry is declarative module metadata, not a permission-controlled execution registry) | #24622 |
| 6 | UIC capability rows missing from published capabilities.js (in stash@{0}, 2 adaptive test failures 159≠164) | #24623 |
| 7 | Continuous crawl-and-test loop (crawl exists as a pass, not a bounded-priority loop with stop conditions and honest partial coverage) | #24624 |
| 8 | Permissions-Policy header check + configurable security policy layer + LLM-zero assertion | #24625 |
| 9 | Recording store + versioned replay + selector recovery (no recording persistence; domCaseReplay replays approved cases only, no DOM-change verdicts) | #24626 |
| 10 | Jev frontend-issue engine (client exists; no Part-10-shaped frontend bug output with evidence requirement) | #24627 |
| 11 | Vision + DOM combined payloads (visualReview sends images only; no DOM/CSS/viewport context, no multi-image guard) | Phase 3 ticket (planned next batch) |
| 12 | Security playbooks + per-scope authorization tiers + multi-account access-control validation (playbooks are text-only focus areas; idor marked 'unsupported'; vault stores one account) | Phase 3 ticket |
| 13 | Versioned AI test plan management | Phase 3 ticket |
| 14 | Unified QA/SQA/Founder controller with parent/child executions | Phase 4 ticket |
| 15 | Multi-site execution with per-site scoping/SSRF guards | Phase 4 ticket |
| 16 | Execution budget scheduler (5–7 min target, measured) | Phase 4 ticket |
| 17 | Unified dashboard + execution APIs | Phase 4 ticket |
| 18 | E2E acceptance run + regression + performance report + publish | Phase 5 tickets |

Phase 3–5 tickets are planned in the stage specs (`.drytis/specs/dae-stage-3-intelligence.md`, `dae-stage-4-unified.md`, `dae-stage-5-acceptance.md`) and will be created on the board as their phase begins, following the same audit→ticket→build→verify cycle.

## 3. Non-negotiable constraints carried into every ticket
1. Never break existing single-mode runs — regression app.test.js 40/40, migrations.test.js 5/5, plus each touched suite.
2. Migrations follow the existing convention; 075+ (074 reserved). Every new table: organization_id uuid + project_id uuid, composite FK per 001/002/053/073.
3. Env-gate new capabilities (QASE_DAE_*), default OFF for anything with cost/risk.
4. Honest statuses (8-ladder); never Passed without real execution; INCONCLUSIVE/BLOCKED when evidence or input is insufficient.
5. Real browsers only; WebKit never labeled Safari; no simulated results.
6. LLM only where reasoning/vision is genuinely needed — via the qa/router.js route pattern; deterministic paths must run with model call count 0.
7. No secrets in logs, reports, or memory. Tenant isolation everywhere.
8. Real-time progress, cancellation, retry via existing activity log / SSE / stop machinery.
9. 300ms target applies to lightweight internal ops only (measured honestly); browser/model/db operations get async ack + progress.
10. Board quirk: tickets ≥ ~#21827 invisible to list_board_tickets; move_ticket works by id. Progress tracker: `/workspace/.drytis/memory/dae-progress.md`.
