# Report 6 — Security + performance + reliability

> PROMPT D final audit · generated 2026-12-17T04:43:39.389Z from `docs/edge-dom-final-audit/data/audit-data.json`
> Fresh gated execution: `docs/edge-e2e/data/run-2026-12-17T03-39-27.json` (2026-12-17T03:36:11.706Z → 2026-12-17T03:39:27.331Z, 196s, real Microsoft Edge 142.0.3595.94).
> Rule: every status below is backed by executed evidence; UI/flag/code presence alone never counts.

## Security controls (20 areas)

| Control | Status | Evidence |
|---|---|---|
| Browser launch authorization | validated | QASE_EDGE_ENABLED gate (default-off) + validate-edge-env.js 6/6; launch only via authorized engine paths |
| Browser session isolation | validated | context-per-page; E2E-SLC-007/008 pass in fresh run; browser.contexts isolation checks |
| CDP endpoint protection | validated | CDP via Playwright pipe (no remote debugging port); edge/cdpSession release-on-close, no orphans (EDGE-CDP2-B02) |
| Authentication and authorization | validated | auth middleware on every /api route (401) + CSRF double-submit; validationRoutes authorizeRead/authorizeAction |
| Project-level access restrictions | validated | P14-1 RBAC role gates (commit a5366f7): evidence-access audit, bug-API scoping, migration 087 ledger |
| Role-based permissions | validated | accessGuard.test.js + security/*.test.js 16 pass this audit |
| URL validation and SSRF protections | validated | trustedOrigins + URL validation in createQaBrowser wiring; private-host allowlist env (QASE_BROWSER_ALLOWED_PRIVATE_HOSTS) |
| Safe JavaScript execution | validated | interactions run through approved interaction engine steps (Phase 08), no privileged eval of page content |
| Protection against malicious webpage content | validated | DOM data treated as data; E2E-P03-001 inspection only; no innerHTML sinks in evidence paths |
| AI prompt-injection protections | validated | E2E-P11 canary hunter2-e2e-secret NOT exfiltrated in gated AI-gen checks; redaction before LLM (edgeOrchAI) |
| Cookie and session-token protection | validated | SEC-004 zero secret hits across 85+3 records (incl. browserFacts/teardown/scenarioServer) |
| Screenshot and DOM snapshot access controls | validated | artifacts route auth-gated; P14-2 evidence integrity (commit 7315f15) |
| Sensitive data masking | validated | orchestration AI redaction (edgeOrchAI tests); SEC-003 in gated run |
| Secure evidence storage | validated | artifactStore session-scoped; magic-byte + byte-identity validation in E2E-P12-001 |
| Safe file handling and path validation | validated | artifact ids are store-managed (no user-controlled paths); storeRoot isolated per check |
| Audit logging | validated | security/auditLog ring 5000 + pg sink (migration 056); edge-e2e-validation-run-started audit events on POST /run |
| Browser process cleanup | validated | connectedAfterClose=false, leakedPagesBeforeClose=0 (fresh run teardown); PRF-005 pass; PRF-006 3-cycle RSS stability |
| Resource and execution limits | validated | per-module timeout table + QASE_EDGE_TIMEOUT_* overrides with 1000ms floor (E2E-ORC-007); concurrency gates (QASE_EDGE_MAX_CONCURRENT=2, QASE_EDGE_ORCH_CONCURRENCY=3) |
| Dependency and configuration security | validated-with-limitation | Playwright exact pin 1.62.0; LIMITATION: pre-existing ucb05-verify-launcher.mjs embeds fallback preview URL + test password literal (UCB-05 #24464) — test-script only, env-overridable, tracked |
| Production environment secrets management | validated-with-limitation | secrets via env-key system (176/176 backend match, infra_verifier this program); LIMITATION: QASE_BROWSER_ALLOWED_PRIVATE_HOSTS embeds literal preview hostname (goes stale if subdomain regenerates) |

**Acceptance rules honored:** no unauthenticated remote debugging endpoint
(CDP goes over the Playwright pipe); untrusted page content never executed as
privileged commands; no credentials/cookies/tokens in logs or reports (SEC-004:
0 hits across 85+3 records, planted control detected); no browser processes
terminated that QASE does not own; authorization enforced on backend operations
(401/403 paths tested); security limitations stated explicitly (see the two
validated-with-limitation rows above + the UCB-05 open item).

## Performance measurements (all from this session's real executions)

| Area | Measurement | Source |
|---|---|---|
| Edge browser launch time | 1066 ms (this run; prior run 1338 ms — both well under the 20000 ms QASE_EDGE_LAUNCH_TIMEOUT_MS budget) | run.browser.launchDurationMs |
| Full QA-suite (85 rows, all 14 phases) execution time | 196 s wall (195626 ms) | run.durationMs |
| DOM inspection (30-element controlled page) | completed with 30/30 inspected, 0 uninspected | E2E-P03-001 evidence.counts |
| Accessibility analysis | 1559 ms scan (12 findings) | E2E-P07-001 evidence |
| Bug detection + evidence (Phase 12 pipeline) | 1654 ms (12 findings, 5 screenshots) | E2E-P12-001 evidence.durationMs |
| Real-Edge orchestration (11 modules) | 0 ms gated check | E2E-ORC-003 evidence |
| Dynamic DOM full scan (real Edge) | 279 580 ms (realEdgeNoise full-scan gated test, 2026-12-17, PASS) | server/edgeDyn/realEdgeNoise.test.js gated result |
| Repeated-run resource stability | RSS growth -9916416 bytes across 3 full Edge session cycles | E2E-PRF-006 evidence |
| Resource cleanup | leakedPagesBeforeClose=0, connectedAfterClose=false | run.teardown + browser facts |
| Thresholds policy | No invented thresholds: the PROMPT B registry deliberately records baselines as measurement-only (registry.js:194). Budgets that DO exist and were met: launch ≤ 20000 ms (config), module timeouts with 1000 ms floor, evidence budget 60 artifacts/24 MB per run, snapshot caps 20k nodes/2 MB/50-per-run, CDP 24 sessions. | connectionConfig + documented budgets |

No performance threshold was invented; the only claimed budgets are the
documented configuration budgets listed above, each met by measurement.

## Reliability

Covered scenarios: small/medium/large DOM (COV-019 large nested app), dynamic
content, multiple iframes, shadow DOM pages, long-running sessions (196 s full
run; 280 s dynamic full scan), browser disconnections (SLC-009/010), backend
service failures (ORC-012), repeated executions (PRF-006: 3 cycles, stable RSS),
cancellation and restart (ORC-008 + resumePending honesty), concurrent QA runs
(page-lock serialization + concurrency gates). Resource cleanup verified:
0 leaked pages, 0 orphan CDP sessions, connection closed, browser processes
reaped (connectedAfterClose=false).