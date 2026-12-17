-- Qase PostgreSQL migration 075 — Persistent page inventory
-- (DAE F1, #24619): a per-project, per-site-origin global inventory of
-- discovered pages with their testing status, so coverage is cumulative and
-- honest across runs and engine restarts. Never reports complete coverage
-- while eligible pages remain untested — the API layer enforces that.
--
-- URL normalization/dedup is delegated to server/qa/crawl.js normalizeUrl
-- (single source of truth, never re-implemented in SQL). destructive /
-- logout / binary URLs are stored as 'excluded' with a reason rather than
-- dropped, so the inventory explains WHY a page is not testable.
--
-- Tenant scoping follows the core convention (001/002/053/073):
-- (organization_id uuid, project_id uuid) + composite FK to projects.

BEGIN;

CREATE TABLE IF NOT EXISTS page_inventory (
	id BIGSERIAL PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	site_origin TEXT NOT NULL,
	url TEXT NOT NULL,
	category TEXT NOT NULL DEFAULT 'unknown'
		CHECK (category IN ('homepage', 'internal', 'external', 'auth',
			'registration', 'dashboard', 'admin', 'form', 'api',
			'media', 'static', 'error', 'unknown')),
	status TEXT NOT NULL DEFAULT 'untested'
		CHECK (status IN ('discovered', 'untested', 'in_progress',
			'tested', 'failed', 'blocked', 'excluded', 'duplicate')),
	exclusion_reason TEXT,
	discovered_by TEXT,
	source_run_id TEXT,
	discovered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
	first_tested_at TIMESTAMPTZ,
	last_tested_at TIMESTAMPTZ,
	last_status_http INT,
	CONSTRAINT page_inventory_tenant_fk
		FOREIGN KEY (organization_id, project_id)
		REFERENCES projects (organization_id, id) ON DELETE CASCADE,
	CONSTRAINT page_inventory_reason_bounded
		CHECK (exclusion_reason IS NULL OR char_length(exclusion_reason) <= 500),
	CONSTRAINT page_inventory_excluded_only_with_reason
		CHECK (status <> 'excluded' OR exclusion_reason IS NOT NULL)
);

-- One row per normalized URL per site per project.
CREATE UNIQUE INDEX IF NOT EXISTS page_inventory_url_unique
	ON page_inventory (organization_id, project_id, site_origin, url);

-- The untested queue lookup (eligible pages awaiting a run).
CREATE INDEX IF NOT EXISTS page_inventory_untested_idx
	ON page_inventory (organization_id, project_id, site_origin, status, discovered_at);

COMMIT;
