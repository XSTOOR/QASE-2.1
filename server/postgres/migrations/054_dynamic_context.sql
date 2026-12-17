-- Qase PostgreSQL migration 054: Dynamic engine context-complete history
-- (Phase 09 B, #22715). Additive columns only on qa_dynamic_events; every new
-- column is nullable, so old rows and old writers stay valid. Conventions
-- follow migrations 046-053 (tenant-scoped, additive, honest statuses).
--
-- Columns (from the Phase 09 record contract):
--   execution_id / test_run_id     — execution identity (null for pure
--                                     observational cycles)
--   browser_engine / browser_version — engine context honesty (not-verified
--                                     browsers stay null)
--   context_kind / context_id / frame_id — DOM context the event happened in
--   shadow_host_fingerprint        — host descriptor for shadow-resident events
--   prev_state / curr_state        — state-transition summaries (jsonb, no values)
--   trigger_ref                    — interaction reference when triggered
--   verification_status            — per-event verification vocabulary

ALTER TABLE qa_dynamic_events
	ADD COLUMN IF NOT EXISTS execution_id text,
	ADD COLUMN IF NOT EXISTS test_run_id text,
	ADD COLUMN IF NOT EXISTS browser_engine text,
	ADD COLUMN IF NOT EXISTS browser_version text,
	ADD COLUMN IF NOT EXISTS context_kind text,
	ADD COLUMN IF NOT EXISTS context_id text,
	ADD COLUMN IF NOT EXISTS frame_id text,
	ADD COLUMN IF NOT EXISTS shadow_host_fingerprint text,
	ADD COLUMN IF NOT EXISTS prev_state jsonb,
	ADD COLUMN IF NOT EXISTS curr_state jsonb,
	ADD COLUMN IF NOT EXISTS trigger_ref text,
	ADD COLUMN IF NOT EXISTS verification_status text NOT NULL DEFAULT 'unverified',
	ADD COLUMN IF NOT EXISTS run_context jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE qa_dynamic_events
	ADD CONSTRAINT qa_dynamic_events_verification_valid CHECK (
		verification_status IN ('unverified', 'verified', 'not-verified', 'failed verification')
	);

ALTER TABLE qa_dynamic_events
	ADD CONSTRAINT qa_dynamic_events_context_kind_valid CHECK (
		context_kind IS NULL OR context_kind IN ('page', 'frame', 'shadow')
	);

CREATE INDEX IF NOT EXISTS qa_dynamic_events_context
	ON qa_dynamic_events (organization_id, project_id, run_id, context_id);

CREATE INDEX IF NOT EXISTS qa_dynamic_events_execution
	ON qa_dynamic_events (organization_id, project_id, run_id, execution_id);
