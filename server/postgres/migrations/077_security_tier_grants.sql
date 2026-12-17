-- Qase PostgreSQL migration 077 — Security tier grants (DAE F10, #24687).
--
-- Per-project security testing authorization TIERS. The existing single gate
-- (securityAuthorization.confirmed at run admission, appQaSelection.js) stays
-- untouched — this adds a persistent, auditable grant layer on top:
--   passive  — read-only observation (headers, cookies, exposed files,
--              stack traces). DEFAULT once the classic gate is confirmed.
--   active   — non-destructive playbook probes (XSS marker, single-quote
--              SQL indicator, CSRF form inspection). Explicit approval.
--   restricted — cross-account access-control validation (privilege
--              escalation / IDOR between two real test accounts). Never
--              auto-granted; requires named accounts + owner approval.
--
-- Every grant row records WHO approved, WHEN, the exact scope and notes —
-- the full audit trail. A grant can be revoked (revoked_at/revoked_by) but
-- never silently deleted; the latest active row wins.
--
-- Tenant scoping follows the core convention (001/002/053/073/075/076):
-- (organization_id uuid, project_id uuid) + composite FK to projects.

BEGIN;

CREATE TABLE IF NOT EXISTS security_tier_grants (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	tier TEXT NOT NULL CHECK (tier IN ('passive', 'active', 'restricted')),
	-- the grant applies to this site origin ('*' = any origin in the project)
	site_origin TEXT NOT NULL DEFAULT '*',
	approved_by TEXT NOT NULL CHECK (char_length(approved_by) BETWEEN 1 AND 320),
	approved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	notes TEXT CHECK (notes IS NULL OR char_length(notes) <= 2000),
	-- for restricted: the two named test accounts the owner supplied
	account_a TEXT,
	account_b TEXT,
	revoked_at TIMESTAMPTZ,
	revoked_by TEXT,
	source TEXT NOT NULL DEFAULT 'api'
		CHECK (source IN ('api', 'seed', 'migration')),
	CONSTRAINT security_tier_grants_tenant_fk
		FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id) ON DELETE CASCADE,
	CONSTRAINT security_tier_grants_accounts_pair
		CHECK (tier <> 'restricted' OR (account_a IS NOT NULL AND account_b IS NOT NULL))
);

-- Latest active grant per (project, tier, origin) wins; history stays.
CREATE INDEX IF NOT EXISTS security_tier_grants_lookup_idx
	ON security_tier_grants (organization_id, project_id, tier, site_origin, revoked_at, approved_at DESC);

-- Append-only audit view of grant decisions (approvals + revocations).
CREATE INDEX IF NOT EXISTS security_tier_grants_audit_idx
	ON security_tier_grants (organization_id, project_id, approved_at DESC);

COMMIT;
