-- Qase PostgreSQL migration 061 (Phase 11 Safari · #23425): AI test generation
-- jobs, traceability and review-history entities. All tables are NEW and
-- namespaced ai_* — zero changes to existing tables, zero backfills, fully
-- non-destructive. Every column nullable where absence is legitimate ("not
-- recorded"), never zero-filled. No secrets: context fingerprints only.
--
-- Entities (Phase 11 prompt §suggested DB entities):
--   ai_test_generation_jobs      one row per generation request: async job
--                                lifecycle (pending/running/completed/failed/
--                                cancelled), requested categories, model+prompt
--                                versions, token usage, context fingerprint,
--                                honest error taxonomy.
--   ai_test_case_dom_mappings    element→test-case traceability: selector,
--                                elementId, inspection + snapshot references,
--                                fingerprint, STALE flag (flips when a later
--                                inspection of the same page yields a different
--                                fingerprint).
--   ai_test_review_history       append-only review decisions (reviewer,
--                                decision, note) — one row per decision, never
--                                an overwrite.
--   ai_test_duplicate_matches    duplicate classification evidence per case:
--                                kind (exact/likely/related/requires-review),
--                                matched case numbers, never a merge action.
--   ai_test_generation_metadata  per-job model/prompt/timing metadata for
--                                audit and regression tracking.

BEGIN;

CREATE TABLE IF NOT EXISTS ai_test_generation_jobs (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	run_id text NOT NULL,
	session_id text,
	org bigint,
	project bigint,
	status text NOT NULL
		DEFAULT 'pending'
		CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
	categories text[],
	path text
		CHECK (path IS NULL OR path IN ('llm', 'fallback')),
	context_fingerprint text,
	scope jsonb,
	usage jsonb,
	workflow_risk jsonb,
	issues text[] NOT NULL DEFAULT '{}',
	error jsonb,
	created_by bigint,
	started_at timestamptz,
	completed_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_test_generation_jobs_run_idx
	ON ai_test_generation_jobs (run_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_test_generation_jobs_status_idx
	ON ai_test_generation_jobs (status)
	WHERE status IN ('pending', 'running');

CREATE TABLE IF NOT EXISTS ai_test_case_dom_mappings (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid REFERENCES ai_test_generation_jobs (id) ON DELETE CASCADE,
	case_number text,
	dom_key text,
	element_id text,
	selector text,
	fingerprint text,
	inspection_id text,
	snapshot_id text,
	browser_scope text
		CHECK (browser_scope IS NULL OR browser_scope IN ('chromium', 'firefox', 'webkit')),
	page_url text,
	stale boolean NOT NULL DEFAULT false,
	inspected_at timestamptz,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_test_case_dom_mappings_case_idx
	ON ai_test_case_dom_mappings (case_number);
CREATE INDEX IF NOT EXISTS ai_test_case_dom_mappings_dom_key_idx
	ON ai_test_case_dom_mappings (dom_key);
CREATE INDEX IF NOT EXISTS ai_test_case_dom_mappings_stale_idx
	ON ai_test_case_dom_mappings (stale)
	WHERE stale;

CREATE TABLE IF NOT EXISTS ai_test_review_history (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid REFERENCES ai_test_generation_jobs (id) ON DELETE CASCADE,
	case_number text NOT NULL,
	reviewer text NOT NULL,
	decision text NOT NULL
		CHECK (decision IN ('approved', 'rejected', 'needs_modification', 'needs_clarification')),
	note text,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_test_review_history_case_idx
	ON ai_test_review_history (case_number, created_at DESC);

CREATE TABLE IF NOT EXISTS ai_test_duplicate_matches (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid REFERENCES ai_test_generation_jobs (id) ON DELETE CASCADE,
	case_number text,
	kind text NOT NULL
		CHECK (kind IN ('exact', 'likely', 'related', 'requires-review')),
	matched_case_number text,
	matched_title text,
	evidence jsonb,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_test_duplicate_matches_case_idx
	ON ai_test_duplicate_matches (case_number);

CREATE TABLE IF NOT EXISTS ai_test_generation_metadata (
	id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	job_id uuid REFERENCES ai_test_generation_jobs (id) ON DELETE CASCADE,
	model text,
	prompt_version text,
	generators_version text,
	temperature numeric,
	max_tokens int,
	duration_ms bigint,
	cases_generated int NOT NULL DEFAULT 0,
	cases_persisted int NOT NULL DEFAULT 0,
	created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_test_generation_metadata_job_idx
	ON ai_test_generation_metadata (job_id);

COMMIT;
