# Phase 14 S5 — Deployment Preparation (ticket #22770)

Status: **Completed**. Production rollout NOT performed — STOP gate honored
(no deploy without explicit customer approval). This document is the
operational package: feature flags, migration validation, rollout plan,
rollback procedure, monitoring, and the 17-topic operational documentation.

## 1. Feature flags (independent enable/disable, default OFF)

The DOM Intelligence Engine is entirely opt-in. With every flag unset, the
orchestrator is a null object, no bridge is created, no report section is
rendered, and run behavior is byte-identical to pre-Engine releases (pinned by
`domIntelligence/phase12.browser.test.js` "default OFF" test).

25 distinct flags across 3 modes, verified programmatically in this session
(see §4 validation, check `flag-independence`): enabling ANY single flag
enables exactly that one module and nothing else.

| Module | QA mode | SQA mode | Founder mode |
|---|---|---|---|
| DOM Inspection (03) | `QASE_QA_DOM_INSPECTION` | `QASE_SQA_DOM_INSPECTION` | `QASE_FOUNDER_DOM_INSPECTION` |
| Snapshot/Change (04) | `QASE_QA_DOM_SNAPSHOTS` | `QASE_SQA_DOM_SNAPSHOTS` | `QASE_FOUNDER_DOM_SNAPSHOTS` |
| CSS/Layout (05) | `QASE_QA_LAYOUT_ANALYSIS` | `QASE_SQA_LAYOUT_ANALYSIS` | `QASE_FOUNDER_LAYOUT_ANALYSIS` |
| Accessibility (06) | `QASE_QA_ACCESSIBILITY_ANALYSIS` | `QASE_SQA_ACCESSIBILITY_ANALYSIS` | `QASE_FOUNDER_ACCESSIBILITY_ANALYSIS` |
| Functional/Interaction (07) | `QASE_QA_FUNCTIONAL_TESTS` | `QASE_SQA_FUNCTIONAL_TESTS` | `QASE_FOUNDER_FUNCTIONAL_TESTS` |
| Dynamic DOM/Animation (08) | `QASE_QA_DYNAMIC_TESTS` | `QASE_SQA_DYNAMIC_TESTS` | `QASE_FOUNDER_DYNAMIC_TESTS` |
| Runtime/Network (09) | `QASE_QA_RUNTIME_DIAGNOSTICS` | `QASE_SQA_RUNTIME_DIAGNOSTICS` | `QASE_FOUNDER_RUNTIME_DIAGNOSTICS` |
| AI Test Generation (10) | `QASE_TEST_CASE_AUTOGEN` | — (QA only) | — |
| Bug Detection (11) | `QASE_BUG_DETECTION` | `QASE_SQA_BUG_DETECTION` | `QASE_FOUNDER_BUG_DETECTION` |

Additional tunables (S2): `QASE_MAX_CONCURRENT_RUNS_PER_USER` (default 2),
`QASE_MAX_CONCURRENT_RUNS_PER_PROJECT` (default 4), `QASE_CDP_COMMAND_TIMEOUT_MS`
(8000), `QASE_CDP_MAX_SESSIONS` (24), `QASE_BROWSER_SHUTDOWN_TIMEOUT_MS` (10000).

## 2. Non-destructive DB migration validation (migrations 046–056)

Verified this session by loading the REAL migration set and classifying every
statement:

- **11 DOM-Engine migrations** (046 dom_inspections … 056 audit_log), all
  transactional, all recorded in `qase_schema_migrations` with checksums.
- **Zero data-destroying statements**: no `DROP TABLE`, no `DROP COLUMN`, no
  `TRUNCATE`, no `DELETE FROM`, no `ALTER COLUMN ... TYPE`.
- The `DROP CONSTRAINT IF EXISTS` statements in 052/055 are constraint
  *replacements* (immediately followed by `ADD CONSTRAINT` with a widened
  vocabulary) — existing rows keep existing values; no backfill required.
- Migration runner uses an advisory lock + per-migration `BEGIN/COMMIT` with
  rollback on failure; safe to re-run (`IF NOT EXISTS` throughout, history
  table guards re-application).
- **Recommended order**: apply migrations BEFORE enabling any DOM flag. The
  engine degrades honestly (no persistence, in-memory only) if a table is
  missing — but apply first so persistence is real from the first enabled run.

## 3. Controlled rollout plan (requires explicit approval to execute)

Staging environment: none exists in this deployment topology (single-host
compose). The honest substitute, in order:

1. **Ship dark.** Deploy the release with ALL DOM flags unset. Behavior is
   byte-identical (pinned by tests). Zero user-visible change.
2. **Apply migrations.** `node scripts/migrate.mjs` (transactional, idempotent).
   Verify: `SELECT version FROM qase_schema_migrations ORDER BY version` shows
   046–056.
3. **Pre-deployment validation.** `node scripts/validate-dom-deployment.mjs`
   (new in S5) — health, migration drift, default-off, flag independence,
   report parity. 5/5 must pass (verified 5/5 in this session against the
   live dev service).
4. **Pilot a single module on QA mode.** Enable ONE flag
   (recommend `QASE_QA_DOM_INSPECTION` first — read-only inspection). Run one
   QA session against a known target; review the report section and
   `qa_dom_inspections` rows.
5. **Widen gradually.** Add snapshot → layout → accessibility → runtime →
   dynamic → functional (interaction module last — it acts on the target).
   Each step: one run, one review, one go/no-go.
6. **Bug detection + AI generation last.** These consume the other modules'
   output; enable only after their sources have been observed correct.

## 4. Rollback procedure (tested mechanism, documented steps)

- **Flag rollback (instant, no restart for new runs)**: unset the offending
  flag(s). New runs stop creating the module; existing persisted rows remain
  (additive tables, no impact on other features). For a running container,
  flag changes require a restart to re-read env.
- **Full code rollback**: `compose.yaml` pins `QASE_IMAGE`; redeploy the
  previous image tag. The DOM tables (046–056) are additive and can remain in
  place — the previous code never reads them.
- **Schema rollback**: NOT required for safety (additive only). If the
  customer ever demands removal, do it as a separate approved migration, never
  by hand.
- Backup tags on the git history: `manoj-pre-reset-dev-20261204`,
  `manoj-pre-reset-dev-20261203-b`, plus per-phase merge commits on DEV.

## 5. Production monitoring/alerting (existing overlay + DOM additions)

Existing overlay: `deploy/observability/` — PrometheusRule recording rules
(`qase:http_error_ratio`, latency p95, `QaseApiMetricsAbsent` etc.),
ServiceMonitors, Grafana dashboard; tokens are external Secrets, never in
files. For DOM-Engine-specific monitoring, the Phase 12 orchestrator's
performance manager already exposes per-module timings and process
memory/CPU samples in `session.domIntelligence.performance` per run — the
alert-relevant signals for rollout are:

- `/healthz` failing (existing critical alert applies).
- Runs ending in status `failed` with `session.domIntelligence.error` set —
  visible per-run today; aggregate alerting can be layered onto the existing
  metrics pipeline once a metrics endpoint owner is designated.

## 6. Operational documentation — 17 topics

| # | Topic | Where |
|---|---|---|
| 1 | Architecture & module map | `docs/dom-engine-tracking.md` (top), `docs/dom-intelligence-engine.md` |
| 2 | Per-phase implementation reports | `docs/dom-engine-*.md` (phases 01–14) |
| 3 | Feature flags & enablement order | §1 above |
| 4 | Migration guide 046–056 | §2 above + `server/postgres/migrations/` headers |
| 5 | Rollout plan | §3 above |
| 6 | Rollback procedure | §4 above |
| 7 | Pre-deployment validation | `scripts/validate-dom-deployment.mjs` |
| 8 | Monitoring & alerting | §5 above + `deploy/observability/README.md` |
| 9 | Security controls (SSRF, RBAC, audit, redaction, prompt-injection) | `docs/dom-engine-phase14-audit.md` §S1 + `docs/dom-engine-phase14-s2-benchmarks.md` |
| 10 | Performance limits & benchmarks (real numbers) | `docs/dom-engine-phase14-s2-benchmarks.md` |
| 11 | Compatibility matrix (engines × viewports, honest statuses) | `docs/dom-engine-phase14-s3-compatibility.md` |
| 12 | Testing evidence (unit/integration/E2E/security) | `docs/dom-engine-phase14-s4-testing.md` |
| 13 | QA/SQA/Founder engine integration points | `docs/dom-intelligence-engine.md` + tracking doc Phase 12 section |
| 14 | Evidence & artifact handling | tracking doc Phase 11/12 sections; `server/domIntelligence/reporting.js` |
| 15 | Findings / bug-detection lifecycle | `server/dynamic/findingLifecycle.js` (8 statuses) + tracking doc Phase 09 D |
| 16 | Governance & approval record | tracking doc footer (tickets #22323/#22325); this phase's STOP gate |
| 17 | Known limitations (honest ledger) | tracking doc "Outstanding items" |

No credentials appear in any of these documents.

## 7. Staging deployment validation

No staging environment exists (single-host compose topology — recorded
honestly). The functional equivalent executed and verified this session:

- `node scripts/validate-dom-deployment.mjs http://127.0.0.1:5174` → **5/5
  PASS** (health 200; 56 migrations with 046–056 present; all-off default;
  25-flag independence; report parity).
- Migrations classified non-destructive (§2).
- All S4 test evidence (92/92 + browser suites) runs against the same code.

## STOP gate

S6 (final 30-point production readiness report) is the next approved gate.
No production rollout has been performed or will be performed without
explicit approval.
