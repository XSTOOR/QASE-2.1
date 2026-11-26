-- Qase PostgreSQL migration 049: usage counters and quota policies.
--
-- Platform usage rollups: one row per tenant-scope per UTC day. Written by
-- the usage capture path (post-execution, post-AI-call), read by the admin
-- usage/analytics APIs. Counter-only: rows are created with INSERT and
-- updated with UPSERT (both allowed — this is not an append-only ledger).
--
-- Token usage detail continues to live in qa_runs.token_usage
-- (migration 014); this table is the pre-aggregated rollup the admin
-- dashboard queries, keyed by model so cost estimation per model is a
-- single index scan.

CREATE TABLE qase_usage_records (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	scope text NOT NULL,
	user_id uuid,
	usage_date date NOT NULL,
	runs_started int NOT NULL DEFAULT 0,
	runs_completed int NOT NULL DEFAULT 0,
	runs_failed int NOT NULL DEFAULT 0,
	runs_cancelled int NOT NULL DEFAULT 0,
	input_tokens bigint NOT NULL DEFAULT 0,
	output_tokens bigint NOT NULL DEFAULT 0,
	ai_calls int NOT NULL DEFAULT 0,
	ai_failures int NOT NULL DEFAULT 0,
	storage_bytes bigint NOT NULL DEFAULT 0,
	model_breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_usage_records_org_fk FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE CASCADE,
	CONSTRAINT qase_usage_records_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
	CONSTRAINT qase_usage_records_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
	CONSTRAINT qase_usage_records_scope_allowed CHECK (scope IN ('user', 'project', 'organization', 'platform')),
	CONSTRAINT qase_usage_records_scope_shape CHECK (
		(scope = 'user' AND user_id IS NOT NULL)
		OR (scope <> 'user' AND user_id IS NULL)
	),
	CONSTRAINT qase_usage_records_date_shape CHECK (usage_date >= date '2024-01-01'),
	CONSTRAINT qase_usage_counters_nonnegative CHECK (
		runs_started >= 0 AND runs_completed >= 0 AND runs_failed >= 0 AND runs_cancelled >= 0
		AND ai_calls >= 0 AND ai_failures >= 0
		AND input_tokens >= 0 AND output_tokens >= 0 AND storage_bytes >= 0
	),
	CONSTRAINT qase_usage_counters_logical CHECK (
		runs_completed + runs_failed + runs_cancelled <= runs_started
		AND ai_failures <= ai_calls
	),
	CONSTRAINT qase_usage_records_breakdown_shape CHECK (
		jsonb_typeof(model_breakdown) = 'object'
		AND pg_column_size(model_breakdown) <= 65536
	)
);

CREATE UNIQUE INDEX qase_usage_records_scope_day_key ON qase_usage_records (scope, usage_date, organization_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX qase_usage_records_org_day_idx ON qase_usage_records (organization_id, usage_date DESC);
CREATE INDEX qase_usage_records_project_day_idx ON qase_usage_records (project_id, usage_date DESC);

COMMENT ON TABLE qase_usage_records IS 'Per-scope-per-day usage rollups (runs, tokens by model, storage) feeding admin usage analytics and quota enforcement.';

-- Quota policies: which limits apply to which scope. Limits are read by
-- execution start, AI gateway and browser-session allocation; enforcement
-- is deny-and-audit at the point of use. Scope identity is validated by
-- application code (FKs are intentionally nullable: a platform-wide policy
-- has no tenant ids).

CREATE TABLE qase_quota_policies (
	id uuid PRIMARY KEY,
	scope text NOT NULL,
	organization_id uuid,
	project_id uuid,
	user_id uuid,
	limits jsonb NOT NULL,
	updated_by_admin_id uuid,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_quota_policies_org_fk FOREIGN KEY (organization_id) REFERENCES organizations (id) ON DELETE CASCADE,
	CONSTRAINT qase_quota_policies_project_fk FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE,
	CONSTRAINT qase_quota_policies_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
	CONSTRAINT qase_quota_policies_scope_allowed CHECK (scope IN ('user', 'project', 'organization', 'platform')),
	CONSTRAINT qase_quota_policies_scope_shape CHECK (
		(scope = 'user' AND user_id IS NOT NULL)
		OR (scope = 'project' AND project_id IS NOT NULL)
		OR (scope = 'organization' AND organization_id IS NOT NULL)
		OR (scope = 'platform' AND organization_id IS NULL AND project_id IS NULL AND user_id IS NULL)
	),
	CONSTRAINT qase_quota_policies_limits_shape CHECK (
		jsonb_typeof(limits) = 'object'
		AND pg_column_size(limits) <= 16384
		AND (limits ? 'runsPerDay' OR limits ? 'concurrentRuns' OR limits ? 'tokensPerDay'
			OR limits ? 'browserSessions' OR limits ? 'storageBytes' OR limits ? 'aiCallsPerDay')
	),
	CONSTRAINT qase_quota_policies_limits_nonnegative CHECK (
		NOT EXISTS (
			SELECT 1 FROM jsonb_each_text(limits) AS entry(key, value)
			WHERE value ~ '^-?[0-9]+$' AND (entry.value)::bigint < 0
		)
	),
	CONSTRAINT qase_quota_policies_updated_by_fk FOREIGN KEY (updated_by_admin_id) REFERENCES qase_admins (id)
);

CREATE UNIQUE INDEX qase_quota_policies_scope_key ON qase_quota_policies (
	scope,
	COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid),
	COALESCE(project_id, '00000000-0000-0000-0000-000000000000'::uuid),
	COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid)
);

COMMENT ON TABLE qase_quota_policies IS 'Per-scope resource limits (runs, concurrency, tokens, browser sessions, storage); enforced deny-and-audit at point of use.';
