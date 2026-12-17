-- Qase PostgreSQL migration 086: Unified interaction runs (#25073 Phase 1).
-- Authored only; apply through the normal reviewed deployment migration
-- process (npm run db:migrate) before enabling interaction persistence in
-- postgres mode. Mirrors the DOM inspection/snapshot table conventions.

CREATE TABLE IF NOT EXISTS qa_interaction_runs (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	interaction_run_id text NOT NULL,
	execution_id text,
	engine text NOT NULL,
	target_url text NOT NULL,
	mode text NOT NULL DEFAULT 'qa',
	interaction_status text NOT NULL,
	steps_total integer NOT NULL DEFAULT 0,
	steps_passed integer NOT NULL DEFAULT 0,
	steps_failed integer NOT NULL DEFAULT 0,
	steps_error integer NOT NULL DEFAULT 0,
	steps_refused integer NOT NULL DEFAULT 0,
	steps_skipped integer NOT NULL DEFAULT 0,
	summary jsonb NOT NULL DEFAULT '{}'::jsonb,
	restrictions jsonb NOT NULL DEFAULT '[]'::jsonb,
	notes jsonb NOT NULL DEFAULT '[]'::jsonb,
	payload jsonb NOT NULL DEFAULT '{}'::jsonb,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_interaction_runs_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_interaction_runs_unique
		UNIQUE (organization_id, project_id, run_id, interaction_run_id),
	CONSTRAINT qa_interaction_runs_status_valid CHECK (
		interaction_status IN ('completed', 'partially completed', 'failed', 'environment_not_available', 'aborted')
	),
	CONSTRAINT qa_interaction_runs_steps_nonneg CHECK (
		steps_total >= 0 AND steps_passed >= 0 AND steps_failed >= 0
		AND steps_error >= 0 AND steps_refused >= 0 AND steps_skipped >= 0
	),
	CONSTRAINT qa_interaction_runs_url_size CHECK (char_length(target_url) <= 8192)
);

CREATE INDEX IF NOT EXISTS qa_interaction_runs_order
	ON qa_interaction_runs (organization_id, project_id, run_id, interaction_run_id);

CREATE INDEX IF NOT EXISTS qa_interaction_runs_engine
	ON qa_interaction_runs (organization_id, project_id, run_id, engine);

CREATE TABLE IF NOT EXISTS qa_interaction_steps (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	interaction_run_id text NOT NULL,
	step_id text NOT NULL,
	step_index integer NOT NULL DEFAULT 0,
	verb text NOT NULL,
	locator jsonb,
	frame text NOT NULL DEFAULT 'main',
	step_status text NOT NULL,
	input_value text,
	expected text,
	timings jsonb,
	evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
	failure_classification text,
	reason text,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_interaction_steps_run_fk
		FOREIGN KEY (organization_id, project_id, run_id, interaction_run_id)
		REFERENCES qa_interaction_runs (organization_id, project_id, run_id, interaction_run_id)
		ON DELETE CASCADE,
	CONSTRAINT qa_interaction_steps_unique
		UNIQUE (organization_id, project_id, run_id, interaction_run_id, step_id),
	CONSTRAINT qa_interaction_steps_status_valid CHECK (
		step_status IN ('Passed', 'Failed', 'Error', 'Skipped', 'Refused', 'Blocked', 'Pending')
	),
	CONSTRAINT qa_interaction_steps_verb_present CHECK (char_length(btrim(verb)) BETWEEN 1 AND 100)
);

CREATE INDEX IF NOT EXISTS qa_interaction_steps_order
	ON qa_interaction_steps (organization_id, project_id, run_id, interaction_run_id, step_index);
