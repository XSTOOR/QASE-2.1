# QASE Edge DOM — Security Architecture

Phase 14 · P14-2 (#25129) · 2026-12-17 · QASE-2.1

The companion [threat model](./threat-model.md) lists the 20 threats with
per-threat mitigations and gaps; this document describes the architecture
that implements them.

## 1. Browser session security

- **Authorized launches only.** Every browser launch originates from an
  authenticated API route; since P14-1 the run-creating and rerun routes
  require owner/admin/developer (`server/security/accessGuard.js`), and the
  gate executes *before* any browser is constructed.
- **Validated executables.** Edge resolution: channel → registry executable
  → honest `edge_not_available` (`server/edge/launchResolver.js`). No
  Chromium relabeling; branded-binary facts are recorded in runtime facts.
- **No user launch args.** `createQaBrowser` (`server/qa/browser.js`)
  ignores any caller-supplied launch flags; the fixed safe set is the only
  input (see the `--no-sandbox` decision, tracked in #25130).
- **Isolated contexts.** Ephemeral browser contexts per run;
  `serviceWorkers: 'block'`, `acceptDownloads: false`,
  `ignoreHTTPSErrors: false`, `allowWrites` fail-closed.
- **Dedicated temp profiles with cleanup.** `processLifecycle.js` hooks
  SIGTERM/SIGINT; idempotent close honors `QASE_BROWSER_SHUTDOWN_TIMEOUT_MS`;
  non-QASE processes are never terminated (leak checks count only, never
  kill).
- **No personal profiles.** Storage state is per-run; nothing persists user
  identity across runs.

## 2. CDP & remote-debugging isolation

- All CDP work is in-process: `page.context().newCDPSession(...)` (bind
  points listed in the threat model T2). The app never opens a
  remote-debugging port and never accepts inbound CDP.
- Outbound CDP is BrowserStack-only (authenticated provider tunnel).
- Every CDP command is individually guarded (Phase 10 #24929), capability
  validation is honest (`server/edge/cdpCapabilities.js`), and CDP logs are
  sanitized at a single point (`server/qa/cdp/logging.js`).

## 3. RBAC & project isolation

- Roles: `owner`, `admin`, `developer`, `viewer` (+ invite-only `pilot`).
  Persona mapping in the threat model §1.3.
- Enforcement layers: route-level role gates (accessGuard,
  requireDeveloperPlus, requireOperator) → store-level owner scoping via the
  ambient request actor (`server/requestActor.js`) → tenant context on every
  pg repository.
- Security-sensitive actions are audited: config changes, environment
  mutations, security grants, bug mutations, run creation, reruns,
  evidence access, integrity failures (`server/security/auditLog.js`;
  categories `security-event`, `evidence-access`, `config-change`).

## 4. URL policy (SSRF)

`server/browserPolicy.js` validates: scheme allowlist, embedded credentials,
private/reserved/link-local IPv4+IPv6, DNS resolution, local hostnames,
cloud metadata endpoints. Dev-only bypass (`QASE_ALLOW_PRIVATE_NETWORK`);
operator allowlists (`QASE_BROWSER_ALLOWED_ORIGINS`,
`QASE_BROWSER_ALLOWED_PRIVATE_HOSTS`); per-run `trustedOrigins`. Blocked
navigations are logged with a safe URL label (no query-string leakage).

## 5. JavaScript execution & AI prompt-injection protection

- Page content is untrusted input everywhere. AI prompts prepend
  `UNTRUSTED_CONTENT_RULE` (`server/untrustedContent.js`).
- AI output is structured and advisory-only: schema-validated, never
  auto-applied, never able to confirm findings or set severity (Phase 12
  contract).
- No user-controlled JS is executed in page context beyond the platform's
  own collectors (fixed, reviewable code).

## 6. Data protection

See threat model §1.4: capture-time redaction, network masking, audit
redaction, integrity digests on evidence, AES-256-GCM vault. Passwords,
tokens, and payment data are masked on every capture path; failures fail
closed (redact).

## 7. Evidence security

- Storage: `.qase/artifacts/<sessionId>/`, `0600`, atomic rename,
  path-traversal guards, sidecar provenance (execution level, provider,
  device, browser, runtime session).
- Integrity (P14-2): sha256 digest persisted at save; verified on read;
  mismatch → 404 + `security-event` audit; legacy digest-less sidecars read
  as honestly unverified.
- Access: owner-scoped + `evidence-access` audit with authorizationDecision.
- Retention: pg lifecycle repository (runs) + artifacts governance
  (orphans) with preview/ack/manifest discipline.

## 8. Resource limits & availability

Run admission caps (per-user 2 / per-project 4, 429 + Retry-After),
`QASE_EDGE_MAX_CONCURRENT` (2), orchestration concurrency (3), evidence
budget (60 artifacts / 24 MB), `QASE_MUTATION_MAX_IN_FLIGHT` (64). Health:
`/healthz`, `/readyz`, bearer-gated `/metrics` with latency percentiles +
RSS alert. Telegram is the notification channel (alert hooks documented in
P14-6).

## 9. Least privilege

Container posture: `cap_drop ALL`, read-only rootfs in production compose,
non-root execution. App-level least privilege: role gates + scoped
repositories + audit trail on every privileged action.
