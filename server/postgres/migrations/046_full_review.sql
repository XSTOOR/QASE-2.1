-- Qase PostgreSQL migration 046: Full review runs (QA, compliance and Founder
-- review executed together). A Full review owns no engine state: it stores the
-- list of its three child runs and the combined report in one bounded JSON
-- document. Forward-only and additive: existing rows are unchanged.

ALTER TABLE qa_runs
	ADD COLUMN full_review jsonb;

ALTER TABLE qa_runs
	DROP CONSTRAINT qa_runs_mode_valid,
	DROP CONSTRAINT qa_runs_mode_shape;

ALTER TABLE qa_runs
	ADD CONSTRAINT qa_runs_mode_valid
		CHECK (run_mode IN ('qa', 'sqa', 'founder', 'full')),
	ADD CONSTRAINT qa_runs_full_review_object
		CHECK (
			full_review IS NULL
			OR (
				jsonb_typeof(full_review) = 'object'
				AND pg_column_size(full_review) <= 1048576
			)
		),
	ADD CONSTRAINT qa_runs_mode_shape
		CHECK (
			(
				run_mode = 'qa'
				AND sqa_assessment IS NULL
				AND founder_assessment IS NULL
				AND full_review IS NULL
				AND cardinality(sqa_profiles) = 0
			)
			OR (
				run_mode = 'sqa'
				AND sqa_assessment IS NOT NULL
				AND founder_assessment IS NULL
				AND full_review IS NULL
			)
			OR (
				run_mode = 'founder'
				AND founder_assessment IS NOT NULL
				AND sqa_assessment IS NULL
				AND full_review IS NULL
				AND cardinality(sqa_profiles) = 0
			)
			OR (
				run_mode = 'full'
				AND sqa_assessment IS NULL
				AND founder_assessment IS NULL
				AND cardinality(sqa_profiles) = 0
			)
		);
