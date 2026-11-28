# Admin Control Plane — Migrations 047–052

Part of the QASE 2.1 Enterprise Admin Control Plane (project 3542).
Spec: `.drytis/specs/admin-control-plane-phase-3-database.md`.

## Schema ownership

| Version | File | Tables | Notes |
| --- | --- | --- | --- |
| 047 | `047_admin_identity.sql` | `qase_admins`, `qase_admin_sessions`, `qase_admin_mfa_provisional`, `qase_admin_login_attempts` | Platform-level, no tenant RLS (design decision in the phase spec: admin identity is platform-plane state; the isolation boundary is `requireAdminSession` + RBAC). Restored as 047 after the DEV merge renumbering (ticket #21670). |
| 048 | `048_admin_audit.sql` | `qase_admin_audit_events`, `qase_admin_approval_requests` | Audit ledger is append-only **by SQL construction**: a `BEFORE UPDATE OR DELETE` trigger raises an exception, so no future bug can rewrite history. Approvals: forward-only lifecycle CHECKs, `no_self_decision`, executor identity columns. |
| 049 | `049_platform_config.sql` | `qase_platform_settings`, `qase_feature_flags` | Key/value with `value_type`-match CHECK; feature flags are default-deny. |
| 050 | `050_usage_quotas.sql` | `qase_usage_records`, `qase_quota_policies` | Per-scope/day usage rollups; quota limits with scope-shape CHECKs. Tenant FKs to `organizations`/`projects`/`users`. |
| 051 | `051_admin_notifications.sql` | `qase_admin_notifications`, `qase_admin_notification_reads` | Notifications + per-admin read markers. |
| 052 | `052_admin_identity_parity.sql` | (additive columns on `qase_admins`) | `display_name`, `mfa_attempts`/`mfa_attempts_at`, `recovery_attempts`/`recovery_attempts_at`, `login_attempt_at` — exactly the columns the Postgres identity store needs to mirror the LOCAL backend's behavior (MFA 3-strike, recovery 5-strike, login 5-strike lockouts, all 15 min). |

Migration 046 (`046_dom_inspections.sql`) belongs to the DOM Inspection Engine (ticket #21670/#21545), not the admin plane.

The migration chain is **forward-only** (checksummed, advisory-locked, transactional DDL per migration). There is no automatic `migrate:down`.

## Reverse / rollback paths

The migration runner (`server/postgres/migrations.js`, `npm run db:migrate`) never
edits history: every applied version is recorded with a SHA-256 checksum and a
later run refuses a changed file. Rolling back is therefore a **manual,
reviewed operation**, documented per migration:

- **047 admin identity** — Reverse: `DROP TABLE qase_admin_login_attempts, qase_admin_mfa_provisional, qase_admin_sessions, qase_admins CASCADE;` then delete rows `version >= 47` from `qase_schema_migrations`. Data impact: destroys admin accounts, sessions, and MFA state; the local-JSON backend (`.qase/admin/admins.json`) is unaffected, so a rollback to local mode keeps admin logins working. Destructive — requires a governance approval.
- **048 admin audit & approvals** — Reverse: `DROP TABLE qase_admin_approval_requests; DROP FUNCTION qase_admin_audit_events_guard(); DROP TABLE qase_admin_audit_events CASCADE;` **Audit history is legal evidence**: dropping the ledger requires a legal-hold check and a governance approval first. Export before dropping (the admin API provides `/api/admin/audit/export`).
- **049 platform config** — Reverse: `DROP TABLE qase_feature_flags, qase_platform_settings CASCADE;` Settings revert to code defaults when the table is absent; no data loss beyond configured overrides.
- **050 usage & quotas** — Reverse: `DROP TABLE qase_quota_policies, qase_usage_records CASCADE;` Usage analytics re-derives from `qa_runs.token_usage` (migration 014); quota enforcement reverts to defaults. No tenant data is destroyed.
- **051 notifications** — Reverse: `DROP TABLE qase_admin_notification_reads, qase_admin_notifications CASCADE;` Ephemeral UI state, safe to drop.
- **052 identity parity columns** — Reverse: `ALTER TABLE qase_admins DROP COLUMN IF EXISTS display_name, DROP COLUMN IF EXISTS mfa_attempts, DROP COLUMN IF EXISTS mfa_attempts_at, DROP COLUMN IF EXISTS recovery_attempts, DROP COLUMN IF EXISTS recovery_attempts_at, DROP COLUMN IF EXISTS login_attempt_at;` (the two CHECKs drop automatically with their columns). Do this only together with 047 — the Postgres identity store requires these columns; dropping them while running the store in postgres mode breaks login.

After any manual reversal, delete the matching rows from `qase_schema_migrations`
(`DELETE FROM qase_schema_migrations WHERE version IN (...)`) in the same
transaction, and record the reversal in the audit ledger.

## Apply order & verification

```
QASE_RUN_STORE=postgres QASE_DATABASE_URL=... npm run db:migrate
```

- Empty schema and existing 001–046 chains both apply cleanly (per-migration
  transactions; a failure mid-chain rolls that migration back and leaves the
  chain consistent).
- `server/postgres/migrations.test.js` pins the full expected chain (1–52) and
  exercises ordering, checksum rejection, and rollback semantics against a fake
  client.
- `server/postgres/adminAuthIntegration.test.js` runs the full identity
  lifecycle against a real database when `QASE_TEST_DATABASE_URL` is set
  (non-superuser, no BYPASSRLS), and is skipped otherwise.

## Tenant isolation

- Admin-own tables (047, 048) carry **no RLS** by design: they hold no tenant
  data and are reachable only through the admin services behind
  `requireAdminSession` + RBAC.
- Tenant-referencing tables (050) carry FKs to `organizations`/`projects`/`users`
  and are read through the same tenant-context pattern as every other QASE
  repository (`set_config('qase.organization_id', ...)`); cross-tenant reads are
  possible only through the deliberate admin read paths, which are audited.

## 053_admin_retry_link (Phase 5, #21587)

**Forward:** `ALTER TABLE qa_runs ADD COLUMN IF NOT EXISTS retried_from_run_id text;` — nullable traceability column for admin-initiated retry replays (origin run may be purged by retention; no FK by design, same philosophy as matrix_run_id).

**Reverse (rollback):** `ALTER TABLE qa_runs DROP COLUMN IF EXISTS retried_from_run_id;`
**Data impact:** drops retry-linkage traceability only; runs and events are untouched.
**Governance:** schema change via the admin control plane plan (#21587); apply under the standard migration change process.
**Local-mode fallback:** column is postgres-only; the local store persists `retriedFromRunId` on the session record directly. No action needed locally.
