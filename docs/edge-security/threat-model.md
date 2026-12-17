# QASE Edge DOM — Security Architecture & Threat Model

Phase 14 · P14-2 (#25129) · 2026-12-17 · QASE-2.1

This document is written from the **implemented codebase**, not from intent:
every mitigation cites the file that enforces it, and every open gap names
the Phase 14 ticket that closes it. Residual risks are stated plainly.

---

## 1. Security architecture

### 1.1 Assets

| Asset | Where |
|---|---|
| User accounts, sessions, auth store | `server/auth.js`, `.qase/auth.json` (local) / postgres `users` |
| QA runs, findings, reports | `server/store.js` (local) / `server/postgres/runRepository.js` |
| Evidence artifacts (screenshots, DOM snapshots, video) | `server/artifactStore.js`, `.qase/artifacts/<sessionId>/` |
| Secrets (API keys, vault) | `server/secrets.js` (AES-256-GCM), env-key system |
| Audit log | `server/security/auditLog.js` (ring 5000 + pg sink, migration 056) |
| Config (instance, may hold API keys) | `server/config.js`, /api/config (now developer+ gated) |

### 1.2 Trust boundaries

1. **Public internet → Caddy (TLS edge).** All traffic terminates at Caddy;
   the app is not exposed directly.
2. **Caddy → Node app (localhost:5174).** Authentication middleware
   (`server/app.js:555`): every `/api` route requires a session (401) and a
   CSRF double-submit token for state-changing verbs.
3. **Node app → local browser binaries.** Launch is mediated by
   `createQaBrowser` (`server/qa/browser.js`) and the Edge launch resolver
   (`server/edge/launchResolver.js`); no user-supplied launch args ever
   reach the browser command line.
4. **Node app → target web page (untrusted).** Page content is treated as
   hostile at every layer: redaction, `UNTRUSTED_CONTENT_RULE`, no
   downloads, blocked service workers.
5. **Node app → AI reasoner.** Structured I/O; all prompts carry
   `UNTRUSTED_CONTENT_RULE` (`server/untrustedContent.js`).

### 1.3 RBAC mapping (Edge DOM persona → existing QASE role)

| Prompt persona | QASE role | What they can do |
|---|---|---|
| Edge DOM Viewer | `viewer` | Read runs, findings, bugs, reports; artifact reads (owner-scoped). **Cannot** mutate bugs, create runs, rerun, or change config (#25128 gates). |
| Edge DOM Tester | `developer` | Everything a viewer can, plus run creation, reruns, bug mutations, evidence pairs. |
| Edge DOM Administrator | `owner` / `admin` | Developer + config, environments, security grants, audit-log reads (`app.js:4788`), governance. |
| Security Auditor | `admin` + audit-log access | Reads `/api/audit-log` (owner/admin only) — integrity failures, security-events, evidence-access records. |

Backend enforcement (never frontend-only): `server/security/accessGuard.js`
(EXECUTION_ROLES), `requireDeveloperPlus` (`app.js:3862`),
`requireOperator`, plus store-level owner scoping via the ambient request
actor (`server/requestActor.js`, applied in both store modes).

### 1.4 Layered data protection

1. **Capture-time masking** — `server/qa/redact.js` (pattern-based
   sensitive-value redaction on all QA evidence) and the Safari
   `sensitiveMask.js` layer; fail-closed (an unknown error path redacts).
2. **QA-mode network masking** — `server/networkRuntime/` masking policy
   (bound via diagnostics; a 2026-12 binding bug was fixed in #24929).
3. **Audit-log redaction** — `redactAuditDetail` in
   `server/security/auditLog.js`: sensitive keys become `«redacted»`
   before any record is written, versioned frozen records.
4. **Evidence storage** — artifacts are written `0600`, atomic-rename, with
   path-traversal guards (`safeId`, `safeMetaText`) and — since P14-2 —
   a persisted sha256 integrity digest verified on every read.
5. **Secrets vault** — AES-256-GCM (`server/secrets.js`).

---

## 2. Threat model — the 20 prompt threats

Legend: **Mitigated** (implementation cited) · **Partial** (mitigation exists
but has a named gap) · **Open** (tracked to a ticket).

| # | Threat | Status | Mitigation (file) / Gap (ticket) |
|---|---|---|---|
| T1 | Unauthorized browser launch | Mitigated | All launches flow through authenticated API routes; #25128 added role gates (owner/admin/developer) on `POST /api/sessions`, `POST /api/qa-matrix-runs`, both rerun routes (gate runs *before* any `createQaBrowser` call — `server/networkRuntime/rerunApi.js:25`, `server/edgeDyn/rerunApi.js:142`); concurrency caps in `server/runAdmission.js` (per-user 2, per-project 4, 429) and `QASE_EDGE_MAX_CONCURRENT` (default 2, `server/edge/connectionConfig.js`). |
| T2 | Public CDP / remote-debugging exposure | Mitigated | No remote debugging port is ever opened: all CDP sessions are in-process `page.context().newCDPSession` (bind points: `qa/cdp/connectionManager.js:239`, `dom/cdp.js:102`, `edge/cdpSession.js:106`, `edgeOrchestration/edgeModuleServices.js:562`, `browserMedia.js:118/123`, `edge/initialization.js:135`, `edgeE2eValidation/runner.js:204`). The only outbound CDP connect is BrowserStack (`browserstackProvider.js:204`). A release-gate assertion for "no port bound" is scheduled in #25134 (P14-7). |
| T3 | SSRF / internal network probing via target URL | Partial | `server/browserPolicy.js` (565 lines): scheme allowlist, embedded-credential rejection, IPv4/IPv6 private/reserved/link-local/metadata ranges, DNS resolution checks, local hostname blocks, run-scoped `trustedOrigins`, `QASE_BROWSER_ALLOWED_ORIGINS`/`QASE_BROWSER_ALLOWED_PRIVATE_HOSTS`; dev-only `QASE_ALLOW_PRIVATE_NETWORK`. **Gaps**: no policy-layer redirect revalidation, no port restrictions, verdict-cache TOCTOU window → #25131 (P14-4, verdict-cache TTL). |
| T4 | Prompt injection from page content | Mitigated | `UNTRUSTED_CONTENT_RULE` (`server/untrustedContent.js`) prepended to every AI prompt that touches page content (`qa/explorer.js:208`, `qa/planner.js`, dom-gen, reasoner callers); AI output is advisory-only — it can never confirm findings, set severity, or mutate state (Phase 12 contract). |
| T5 | Unauthorized evidence access | Mitigated | Artifacts are owner-scoped transitively (store-level actor scoping) and auditable: every artifact read writes an `evidence-access` record with an explicit `authorizationDecision` (`app.js` artifact route, #25128). |
| T6 | DoS via repeated browser launches | Mitigated | `runAdmission.js` per-user/per-project caps with honest 429 + Retry-After; `QASE_EDGE_MAX_CONCURRENT` 1–8 (default 2); `QASE_EDGE_ORCH_CONCURRENCY` 3; evidence budget 60 artifacts/24MB per run; #25128 role gates bound privilege, not just rate. |
| T7 | Evidence tampering on disk | Partial (P14-2) | Persisted sha256 digest in every artifact sidecar; `get()` recomputes and a mismatch throws `QASE_ARTIFACT_INTEGRITY` → route returns 404 + `security-event` audit (`artifact-integrity-failure`, DENIED). Legacy sidecar without digest reports `missing-digest` honestly. **Residual**: the digest is unkeyed and co-located with the bytes — an attacker with *sidecar write* access can re-digest tampered bytes. The control defends against byte-level tampering (the commoner case); cryptographic tamper-evidence would need an external digest store. Documented residual §2.1. |
| T8 | Placeholder / fabricated evidence | Mitigated | `artifactStore.save` throws on empty bytes; `saveEvidencePair` removes orphaned half-pairs; Phase 12 evidence vocabulary (`captured/available/absent/failed`) fails closed via `QASE_EVIDENCE_MODE`. |
| T9 | Secrets in logs | Mitigated | CDP log sanitization single-point (`qa/cdp/logging.js`); audit redaction (`auditLog.js`); redaction layers §1.4. Known exception: infra_verifier flags static-tag literal default values for some env keys (pre-existing, being retired per ticket). |
| T10 | Privilege escalation via role confusion | Mitigated | Role changes revoke live sessions in the same transaction (`auth.js` setUserRole); gates are server-side only; invite-only `pilot` cannot be self-granted; `QASE_FORBIDDEN_ROLE` responses are uniform (no oracle). |
| T11 | Path traversal via artifact/session ids | Mitigated | `safeId` regex + `path.basename` guards in `artifactStore.js`; sidecar self-validation on read (`readSidecar`). |
| T12 | CSRF on state-changing routes | Mitigated | Double-submit CSRF on all non-GET/HEAD/OPTIONS (`app.js:555`), verified live in the #25128 matrix (no-CSRF → 403). |
| T13 | Orphaned evidence outliving its run | Mitigated (P14-2) | `artifacts-preview`/`artifacts-purge` governance actions (read-only preview; purge requires `--apply` + `QASE_GOVERNANCE_ACK` + reference id; sha256 deletion manifest; fail-safe existence probe — a failing probe never classifies a run as orphan). |
| T14 | Unvalidated executables / wrong "Edge" | Mitigated | `server/edge/launchResolver.js` resolves Edge channel → local registry executable → honest `edge_not_available` BLOCKED; never relabels Chromium as Edge (brandFacts carry the truth; Phase 10 rules). |
| T15 | User-supplied browser launch args | Mitigated | `createQaBrowser` accepts no user launch args; the only args are the fixed safe set. **Decision closed in #25130**: `--no-sandbox` is retained with written justification + compensating controls — see `docs/edge-security/launch-args-decision.md` (container `cap_drop ALL`, read-only rootfs, ephemeral contexts, deny-list test bans the actually dangerous flags). |
| T16 | Persistent user profiles / personal data | Mitigated | Ephemeral contexts and dedicated temp profiles with retention-based cleanup (`processLifecycle.js` SIGTERM/SIGINT cleanup); no personal profiles by default. |
| T17 | Cross-tenant data bleed | Mitigated | Store-level owner scoping via ambient request actor in both modes; tenancy context on every pg repository; bugs scoped to owner-visible runs (P14-1 decision documented — no schema change needed). |
| T18 | Malicious downloads / service workers | Mitigated | `acceptDownloads: false`, `serviceWorkers: 'block'` in every context (`qa/browser.js:279/291`). |
| T19 | Operational failures reported as success | Mitigated | Honest-status conventions across the platform (BLOCKED with reasons, integrity failures, `no fabrication` rules); error taxonomy consolidation in #25132 (P14-5). |
| T20 | Debug/dev config leaking to production | Partial | `app_debug` env resolution, `QASE_ALLOW_PRIVATE_NETWORK` dev-only, `QASE_EVIDENCE_MODE` fails closed; startup validation of Edge-required config is scheduled in #25133 (P14-6). |

### 2.1 Residual risks (documented, accepted)

1. **Local-mode audit ring** — in local mode the audit log is an in-process
   ring (5000 records) without pg persistence; a hard crash loses recent
   records. Accepted for dev; production runs the pg sink.
2. **SSRF redirect revalidation** — a target that redirects to a private
   address after policy validation has a window before the navigation-block
   layer catches it (`browser.js:214-227` verdict cache). Bounded by the
   blocked-navigation listener; TTL fix in #25131.
3. **`--no-sandbox` default launch args** — **DECIDED, retained** (#25130):
   justified in `docs/edge-security/launch-args-decision.md` with
   compensating controls (cap_drop ALL, read-only rootfs, ephemeral
   contexts, deny-list test). The residual (renderer escape confined to a
   capability-dropped container) is accepted for the documented revisit
   triggers. The production image has no Edge binary at all today
   (see T14 / #25130 → docs/edge-deployment/installation.md).
4. **Unkeyed evidence digests** — the sha256 sidecar digest (T7) lives in
   the same trust domain as the artifact bytes. It defeats plain byte
   tampering but not an attacker who can also rewrite the sidecar. An
   external/append-only digest ledger would close this; accepted residual.
5. **`auth-cleanup`/`runs-purge` idempotency** is pg-scoped; local-mode
   artifacts governance covers the filesystem half (T13) but local runs
   have no lifecycle repository — documented limitation of local mode.
   Note: `artifacts-purge` has NO idempotency key (unlike runs-purge) —
   re-running it after a successful purge is simply a no-op (nothing left
   to remove), but there is no recorded request ledger for it.
6. **Static-tag env literals** — a few env keys carry literal secret
   default values (flagged repeatedly by infra_verifier); they must be
   retired at deploy configuration time.

---

## 3. Change history

- #25128 (P14-1): role gates + evidence-access audit (T1, T5, T10).
- #25129 (P14-2): this document; artifact integrity digests (T7); orphan
  artifact governance (T13).
- #25130 (P14-3): T15 decision closed (launch-args-decision.md); Edge
  deployment compatibility validation
  (server/edge/deploymentCompatibility.js + docs/edge-deployment/);
  Edge-in-deployment guidance (installation.md).
- Planned: #25131 (T3 window), #25132 (T19), #25133 (T20), #25134 (T2 gate assertion), #25135 (final).
