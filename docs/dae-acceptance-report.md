# DAE acceptance run (F15 / #24695)

Generated: 2026-12-15T20:54:25.538Z

## Execution

Parent status: **passed**
Wall clock: **285.4s** vs 5–7 min budget target (within)
Children planned: 12 (recorded: 12)

## Children

- qa · chromium/desktop · 127.0.0.1:46511/ — completed (83.9s)
- qa · chromium/desktop · 127.0.0.1:42869/ — completed (111.5s)
- qa · chromium/iphone-15-pro · 127.0.0.1:46511/ — completed (72.5s)
- qa · chromium/iphone-15-pro · 127.0.0.1:42869/ — completed (102.9s)
- sqa · chromium/desktop · 127.0.0.1:46511/ — completed (12.8s)
- sqa · chromium/iphone-15-pro · 127.0.0.1:46511/ — completed (12.7s)
- founder · chromium/desktop · 127.0.0.1:46511/ — completed (11.1s)
- founder · chromium/iphone-15-pro · 127.0.0.1:46511/ — completed (11.1s)
- sqa · chromium/desktop · 127.0.0.1:42869/ — completed (18.5s)
- sqa · chromium/iphone-15-pro · 127.0.0.1:42869/ — completed (18.6s)
- founder · chromium/desktop · 127.0.0.1:42869/ — completed (16.8s)
- founder · chromium/iphone-15-pro · 127.0.0.1:42869/ — completed (17.0s)

## Budget

Target: 420s · Allocated: 720s · Overcommitted: true
- qa 127.0.0.1:46511/ chromium/desktop: allocated 60s, actual 83.9s
- qa 127.0.0.1:46511/ chromium/iphone-15-pro: allocated 60s, actual 72.5s
- sqa 127.0.0.1:46511/ chromium/desktop: allocated 60s, actual 12.8s
- sqa 127.0.0.1:46511/ chromium/iphone-15-pro: allocated 60s, actual 12.7s
- founder 127.0.0.1:46511/ chromium/desktop: allocated 60s, actual 11.1s
- founder 127.0.0.1:46511/ chromium/iphone-15-pro: allocated 60s, actual 11.1s
- qa 127.0.0.1:42869/ chromium/desktop: allocated 60s, actual 111.5s
- qa 127.0.0.1:42869/ chromium/iphone-15-pro: allocated 60s, actual 102.9s
- sqa 127.0.0.1:42869/ chromium/desktop: allocated 60s, actual 18.5s
- sqa 127.0.0.1:42869/ chromium/iphone-15-pro: allocated 60s, actual 18.6s
- founder 127.0.0.1:42869/ chromium/desktop: allocated 60s, actual 16.8s
- founder 127.0.0.1:42869/ chromium/iphone-15-pro: allocated 60s, actual 17.0s

## QA mode

Findings: 16 (detectors: security.exposed_file, security.cors_reflection, security.https_redirect_missing, security.csp_missing, security.open_redirect, security.clickjacking, dom.css.small_touch_target, security.nosniff_missing)
Coverage: [["pages",3],["hoverMenus",1],["securityChecks",52],["injectionUrls",1],["linksChecked",3],["exploration",1],["scenarios",27],["loginForm",true],["crawlLoopAudited",3],["navigationChecks",3],["scrollingChecks",6]]
Model calls at the HTTP boundary (scripted, zero live spend): 35

## Deterministic-phase LLM-freeness

Detector findings: 92 (detectors are pure code — zero model calls in the DOM/header/discovery phases)
Model-assisted calls: reasoner 20, JEV 15 — report accounting vs scripted boundary: qa 20, jev 15, sqa 28, founder 36 (all model-assisted phases; scripted, zero live spend)

## SQA mode

Product category: education
Frameworks: WCAG 2.2 Level AA, COPPA, India DPDP Act 2023
Requirements: 9, verdict: non_compliant
Findings: 3 (all compliance)

## Founder mode

Business category: saas
Journeys walked: 4/4 (not attempted: 0)
Readiness: 43, verdict: not_ready

## Request latency (measured, loopback acceptance probes through the production latency middleware)

- /api/sessions: p50 0.1ms, p95 0.2ms, p99 2.0ms (class long-running, target 10000ms — MET)
- /api/executions: p50 0.0ms, p95 0.1ms, p99 0.1ms (class standard, target 1500ms — MET)
- /api/executions/uexec-acceptance: p50 0.0ms, p95 0.1ms, p99 0.1ms (class standard, target 1500ms — MET)

## Staged timeline

- qa chromium/desktop 127.0.0.1:46511/ → completed (83.9s) (continuations: 1)
- qa chromium/iphone-15-pro 127.0.0.1:46511/ → completed (72.5s) (continuations: 1)
- sqa chromium/desktop 127.0.0.1:46511/ → completed (12.8s)
- sqa chromium/iphone-15-pro 127.0.0.1:46511/ → completed (12.7s)
- founder chromium/desktop 127.0.0.1:46511/ → completed (11.1s)
- founder chromium/iphone-15-pro 127.0.0.1:46511/ → completed (11.1s)
- qa chromium/desktop 127.0.0.1:42869/ → completed (111.5s) (continuations: 1)
- qa chromium/iphone-15-pro 127.0.0.1:42869/ → completed (102.9s) (continuations: 1)
- sqa chromium/desktop 127.0.0.1:42869/ → completed (18.5s)
- sqa chromium/iphone-15-pro 127.0.0.1:42869/ → completed (18.6s)
- founder chromium/desktop 127.0.0.1:42869/ → completed (16.8s)
- founder chromium/iphone-15-pro 127.0.0.1:42869/ → completed (17.0s)

## Capability map

| Capability | Status | Evidence |
| --- | --- | --- |
| QA crawl & discovery (real Chromium, 2 sites) | executed | 4 QA child sessions crawled the fixtures |
| QA deterministic detectors (DOM/header checks) | executed | 16 findings, zero model calls in the detector phase (scripted-model total: 35, all in triage/vision/exploration/plan phases) |
| QA security checks (reflected XSS, open redirect, SQL errors, exposed files) | executed | detectors present: security.exposed_file, security.cors_reflection, security.https_redirect_missing, security.csp_missing, security.open_redirect, security.clickjacking, security.nosniff_missing, security.version_disclosure, security.security_txt_missing, security.referrer_policy_missing |
| QA seeded-defect discovery | executed | findings=16 |
| Browser/device fan-out (desktop + mobile, chromium) | executed | non-desktop children: 6 (iphone-15-pro) |
| SQA compliance assessment (education fixture, WCAG/COPPA/DPDP) | executed | frameworks=3, requirements=9 |
| SQA measured evidence (a11y, cookies, privacy) | executed | evidence kinds: a11y.images_alt, a11y.form_labels, a11y.contrast, a11y.control_names, a11y.lang, a11y.zoom |
| Founder business review (SaaS fixture, journeys, 10 lenses) | executed | journeys walked 4/4, lenses scored 10/10 |
| Request latency measurement (p50/p95/p99 per route class) | executed | measured via createLatencyTracker on loopback probes: 3 routes sampled, p95 range 0.1–0.2ms across classes long-running/standard (loopback — real-route p95 needs the live server) |
| Staged timeline (per-child stages, derived, no new persistence) | executed | stages: 12, status=passed, planned=12 |
| Consolidated multi-site report (per-site + per-child outcomes, budget block) | executed | sites=2, status=passed |
| Structured JSON bugs (schema-validated export) | executed | 16 findings validated through qa/reportingSchema.js#validateExecutionReport (the same validator the export route uses) |
| Authorized playbooks (selection by discovered features, tier-gated) | executed | features: origin, auth, page; selected 3 passive playbook(s) [headers, header-policy, page-scripts]; skipped 5 with reasons (4 tier-gated, never silent) |
| Access control with real accounts (restricted tier) | executed | backend-boundary probes: tester@projectly.test → /admin = 403, admin@projectly.test → /admin = 200; restricted-tier in-run plan honestly blocked (Two owner-supplied test accounts with separate data (restricted-tier grant accountA + accountB).) |
| Access-control honest-blocked candidate (never fabricated) | executed | blocked candidate shape for an ungranted restricted-tier run: severity=info |
| Network + console capture (page-log registry, runtimeDiagnostics) | executed | runtimeDiagnostics status=Completed |
| Evidence storage (DOM case evidence + artifacts) | executed | 3 DOM evidence page snapshot(s) stored |
| Global page inventory (persistent inventory feeding) | executed | 9 discovered URL(s) fed through the crawlLoop's onDiscovery/upsert path (in-memory repository stand-in; postgres mode persists) |

## Honest blockers (exact blocker + remaining work)

### Vision model analysis (real key)
- **Exact blocker:** QASE_API_KEY present but acceptance uses scripted models by design (zero live spend)
- **Remaining work:** run a live-model pass manually if wanted

### Recording reuse (record first run, replay on rerun)
- **Exact blocker:** The acceptance run drives one unified execution; the replay path needs a second run against the same origin with a persisted recording repository (postgres mode)
- **Remaining work:** run #24696 regression with QASE_RUN_STORE=postgres to exercise recordings.integration end-to-end
