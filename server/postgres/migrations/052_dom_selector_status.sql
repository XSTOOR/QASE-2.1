-- Qase PostgreSQL migration 052: DOM Inspection Engine selector statuses +
-- element fingerprints (Phase 03 #22428, includes the #22427 fingerprint
-- columns that were previously model-only and never persisted).
--
-- Additive only: new columns on the existing qa_dom_inspections table from
-- migration 046. Existing rows keep NULL for the new columns, which reads
-- back as "not verified / no fingerprint" — the honest pre-upgrade state.

-- 046 declared id uuid PRIMARY KEY with no default, which made every batched
-- INSERT in persistDomInspection short one value expression; gen_random_uuid()
-- (already used by migrations 025/028/031) fixes that gap additively. The
-- same defect exists on qa_dynamic_events (048), qa_dom_snapshots (047) and
-- qa_runtime_diagnostics (049) — their batched INSERTs in
-- postgres/runRepository.js also list id without a matching value expression.
ALTER TABLE qa_dom_inspections
	ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE qa_dynamic_events
	ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE qa_dom_snapshots
	ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE qa_dom_snapshot_diffs
	ALTER COLUMN id SET DEFAULT gen_random_uuid();
ALTER TABLE qa_runtime_diagnostics
	ALTER COLUMN id SET DEFAULT gen_random_uuid();

ALTER TABLE qa_dom_inspections
	ADD COLUMN IF NOT EXISTS fingerprint text,
	ADD COLUMN IF NOT EXISTS fingerprint_confidence text,
	ADD COLUMN IF NOT EXISTS selector_statuses jsonb;

-- Fingerprints are 32-hex identity hashes (inspectionFingerprint.js) or NULL.
ALTER TABLE qa_dom_inspections
	DROP CONSTRAINT IF EXISTS qa_dom_inspections_fingerprint_shape,
	ADD CONSTRAINT qa_dom_inspections_fingerprint_shape CHECK (
		fingerprint IS NULL OR fingerprint ~ '^[0-9a-f]{32}$'
	);

-- Confidence vocabulary from inspectionFingerprint.js: high / medium / low.
ALTER TABLE qa_dom_inspections
	DROP CONSTRAINT IF EXISTS qa_dom_inspections_fingerprint_confidence_valid,
	ADD CONSTRAINT qa_dom_inspections_fingerprint_confidence_valid CHECK (
		fingerprint_confidence IS NULL
		OR fingerprint_confidence IN ('high', 'medium', 'low')
	);

-- Six-status selector validation vocabulary (selectorStatus.js):
--   valid-unique / valid-multiple / invalid / unstable / unsupported /
--   not-verified. The persisted jsonb shape is
--   {"css":{"status":…},"xpath":{"status":…},"combined":"…"} — the CHECKs
--   therefore look one level INTO each entry (-> 'css' ->> 'status') and at
--   the combined string directly, so they validate the actual stored shape.
ALTER TABLE qa_dom_inspections
	DROP CONSTRAINT IF EXISTS qa_dom_inspections_selector_statuses_valid,
	ADD CONSTRAINT qa_dom_inspections_selector_statuses_valid CHECK (
		selector_statuses IS NULL
		OR (
			(selector_statuses -> 'css' ->> 'status') IS NULL
			OR (selector_statuses -> 'css' ->> 'status') IN ('valid-unique', 'valid-multiple', 'invalid', 'unstable', 'unsupported', 'not-verified')
		)
	);

ALTER TABLE qa_dom_inspections
	DROP CONSTRAINT IF EXISTS qa_dom_inspections_selector_combined_valid,
	ADD CONSTRAINT qa_dom_inspections_selector_combined_valid CHECK (
		selector_statuses IS NULL
		OR (selector_statuses ->> 'combined') IS NULL
		OR (selector_statuses ->> 'combined') IN ('valid-unique', 'valid-multiple', 'invalid', 'unstable', 'unsupported', 'not-verified')
	);

-- Phase 03 (#22429): widen the 046 record-level status CHECK additively for
-- the engine-level lifecycle statuses (cancelled / unsupported). Existing
-- values are untouched; no data migration needed (old rows keep old values).
ALTER TABLE qa_dom_inspections
	DROP CONSTRAINT IF EXISTS qa_dom_inspections_status_valid,
	ADD CONSTRAINT qa_dom_inspections_status_valid CHECK (
		inspection_status IN ('completed', 'partially completed', 'failed', 'skipped', 'cancelled', 'unsupported')
	);

CREATE INDEX IF NOT EXISTS qa_dom_inspections_fingerprint
	ON qa_dom_inspections (organization_id, project_id, run_id, fingerprint)
	WHERE fingerprint IS NOT NULL;
