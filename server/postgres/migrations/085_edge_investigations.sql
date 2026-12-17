-- Qase PostgreSQL migration 085 (PROMPT C · C2, ticket #25047): Edge DOM
-- failure investigation records. Two additive tables — nothing existing is
-- modified or deleted (non-destructive).
--
-- edge_investigations          ONE row per investigation (INV-XXXX) with the
--                              full 30+ field record as jsonb payload plus
--                              a set of promoted query columns (status,
--                              phase, category, priority). History and
--                              revalidations live in jsonb arrays (append-only
--                              by convention, mirroring edge_orchestrations 084).
--                              The ORIGINAL failure evidence block is immutable:
--                              the application never rewrites it.
--
-- edge_investigation_events    Append-only audit trail (status transitions,
--                              analysis updates, revalidation appends).
--                              INSERT-only by convention.
--
-- No tenant columns: project-global tooling state like edge_orchestrations;
-- role gates authorize at the API layer.

BEGIN;

CREATE TABLE IF NOT EXISTS edge_investigations (
	id text PRIMARY KEY,
	created_at timestamptz NOT NULL DEFAULT now(),
	updated_at timestamptz NOT NULL DEFAULT now(),
	status text NOT NULL DEFAULT 'New'
		CHECK (status IN ('New', 'Investigation Pending', 'Investigating', 'Root Cause Identified',
			'Fix In Progress', 'Fix Implemented', 'Regression Testing', 'Revalidation Required',
			'Verified', 'Resolved', 'Reopened', 'Blocked', 'Cannot Reproduce', 'Deferred')),
	priority text NOT NULL DEFAULT 'requires-review'
		CHECK (priority IN ('requires-review', 'low', 'medium', 'high', 'urgent')),
	affected_phase text NOT NULL,
	failure_category text NOT NULL,
	failure_fingerprint text,
	original_qa_run_id text,
	failed_test_case_id text,
	execution_id text,
	related_bug_id text,
	assigned_user text,
	payload jsonb NOT NULL
		CHECK (jsonb_typeof(payload) = 'object')
);

CREATE INDEX IF NOT EXISTS edge_investigations_status_idx ON edge_investigations (status);
CREATE INDEX IF NOT EXISTS edge_investigations_phase_idx ON edge_investigations (affected_phase);
CREATE INDEX IF NOT EXISTS edge_investigations_fingerprint_idx ON edge_investigations (failure_fingerprint);

CREATE TABLE IF NOT EXISTS edge_investigation_events (
	id bigserial PRIMARY KEY,
	investigation_id text NOT NULL REFERENCES edge_investigations (id) ON DELETE CASCADE,
	at timestamptz NOT NULL DEFAULT now(),
	actor text NOT NULL DEFAULT 'system',
	event text NOT NULL,
	from_status text,
	to_status text,
	note text,
	evidence text
);

CREATE INDEX IF NOT EXISTS edge_investigation_events_inv_idx ON edge_investigation_events (investigation_id, id);

COMMIT;
