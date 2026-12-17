-- Qase PostgreSQL migration 046: DOM Inspection Engine structured results.
-- Authored only; apply through the normal reviewed deployment migration
-- process before enabling DOM inspection persistence in postgres mode.

CREATE TABLE IF NOT EXISTS qa_dom_inspections (
	id uuid PRIMARY KEY,
	organization_id uuid NOT NULL,
	project_id uuid NOT NULL,
	run_id uuid NOT NULL,
	inspection_id text NOT NULL,
	page_url text NOT NULL,
	frame_id text NOT NULL,
	inspection_status text NOT NULL,
	inspection_version text NOT NULL,
	element_id text NOT NULL,
	parent_element_id text,
	tag_name text NOT NULL,
	element_type text NOT NULL,
	attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
	element_text text,
	css_selector text,
	xpath_selector text,
	rect jsonb,
	visibility_state text,
	interaction_state jsonb,
	selector_reliability jsonb,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qa_dom_inspections_run_fk
		FOREIGN KEY (organization_id, project_id, run_id)
		REFERENCES qa_runs (organization_id, project_id, id) ON DELETE CASCADE,
	CONSTRAINT qa_dom_inspections_unique
		UNIQUE (organization_id, project_id, run_id, inspection_id, element_id),
	CONSTRAINT qa_dom_inspections_status_valid CHECK (
		inspection_status IN ('completed', 'partially completed', 'failed', 'skipped')
	),
	CONSTRAINT qa_dom_inspections_tag_present CHECK (char_length(btrim(tag_name)) BETWEEN 1 AND 200),
	CONSTRAINT qa_dom_inspections_type_present CHECK (char_length(btrim(element_type)) BETWEEN 1 AND 100),
	CONSTRAINT qa_dom_inspections_url_size CHECK (char_length(page_url) <= 8192)
);

CREATE INDEX IF NOT EXISTS qa_dom_inspections_run_order
	ON qa_dom_inspections (organization_id, project_id, run_id, inspection_id, element_id);

CREATE INDEX IF NOT EXISTS qa_dom_inspections_status
	ON qa_dom_inspections (organization_id, project_id, run_id, inspection_status);
