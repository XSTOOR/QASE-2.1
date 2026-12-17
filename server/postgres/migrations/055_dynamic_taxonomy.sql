-- Qase PostgreSQL migration 055: Dynamic engine taxonomy + finding lifecycle
-- (Phase 09 D, #22753). Additive columns only on qa_dynamic_events plus one
-- CHECK-constraint reconciliation (safe: old rows still satisfy the new
-- superset CHECK).
--
-- 1. dynamic_class CHECK extended: the original 7 classes plus the 7 new
--    Phase 09 D honesty categories. The old constraint is dropped and
--    re-added with the full 14-value list. Every pre-055 row (048/054
--    writers) satisfies the new constraint — the 7 original values are a
--    subset — so the ALTER is non-destructive and history is preserved.
-- 2. finding_lifecycle: the 8-status verification lifecycle (Phase 09 D),
--    NOT NULL with a legacy-safe default ('detected') so old rows and old
--    writers keep working.
-- 3. evidence_stages: jsonb — the stages at which evidence exists for this
--    event (before / animation-start / completion, honest null when none).

-- (1) Reconcile the class CHECK to the full vocabulary.
ALTER TABLE qa_dynamic_events DROP CONSTRAINT IF EXISTS qa_dynamic_events_class_valid;

ALTER TABLE qa_dynamic_events
	ADD CONSTRAINT qa_dynamic_events_class_valid CHECK (
		dynamic_class IN (
			'Expected Dynamic Change',
			'Unexpected DOM Change',
			'Animation Defect',
			'Rendering Defect',
			'Performance Observation',
			'Informational',
			'Inconclusive',
			'Unexpected Element Disappearance',
			'Animation Timeout',
			'UI Stability Timeout',
			'Stuck Loading Indicator',
			'Incomplete Dynamic Content',
			'Requires Verification',
			'Unsupported/Not Tested'
		)
	);

-- (2) + (3) Additive columns.
ALTER TABLE qa_dynamic_events
	ADD COLUMN IF NOT EXISTS finding_lifecycle text NOT NULL DEFAULT 'detected',
	ADD COLUMN IF NOT EXISTS evidence_stages jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE qa_dynamic_events
	ADD CONSTRAINT qa_dynamic_events_finding_lifecycle_valid CHECK (
		finding_lifecycle IN (
			'detected',
			'potential issue',
			'requires verification',
			'verified defect',
			'expected behavior',
			'false positive',
			'not reproducible',
			'unsupported'
		)
	);

-- Index for lifecycle filtering in reports.
CREATE INDEX IF NOT EXISTS qa_dynamic_events_lifecycle
	ON qa_dynamic_events (organization_id, project_id, run_id, finding_lifecycle);
