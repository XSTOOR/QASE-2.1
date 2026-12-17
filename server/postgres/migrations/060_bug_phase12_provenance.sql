-- Qase PostgreSQL migration 060 (Phase 12 · #22881; renumbered from 058): additive bug-provenance
-- columns. Authored during the Phase 12 follow-up; renumbered from 055 to 058
-- because the dynamic-engine line landed 054/055 (dynamic context + taxonomy)
-- and 056 (audit log) on DEV first — migration numbers are global. The bugs table (migration 028) predates Phase 12 and carries only
-- report fields; Phase 12's detection layer needs the bug rows to carry the
-- Phase 12 provenance the reviewer sees. Everything is ADDITIVE and NULLable:
-- hand-created bugs keep working with no changes, NULL means "not set", and
-- existing rows backfill as NULL (never fabricated).
--
-- Columns:
--   fingerprint            finding dedupe key (Phase 11 B already used it in
--                          the local JSON backend; postgres now catches up —
--                          bugs created FROM findings carry the key so later
--                          runs recognize them, matching local behavior).
--   priority               SEPARATE from severity, per Phase 12 spec §9.
--                          low/medium/high/urgent/requires-review; default
--                          'requires-review' = evidence not yet supporting a
--                          priority; set by the human reviewer only.
--   source_module          which module created the bug (finding-review, manual,
--                          …) — never auto-written from detection alone.
--   defect_category        Phase 12 defect category (A–I vocabulary), distinct
--                          from the free-text `category` column.
--   verification_status    the Phase 12 6-class verification outcome snapshot
--                          at promotion time (verified_defect, …).
--   duplicate_ref          JSONB: { kind: 'bug'|'finding', id, label } — a
--                          labeled duplicate reference, never a merge.
--   occurrences            JSONB array (last 50): { findingId, runId, ts,
--                          matchedOn, bugNumber } — append-only occurrence
--                          history when later runs/dedupes link here.
--   first_detected_at      evidence-backed timestamp of the FIRST detection
--                          (min of the linked finding's ts) — NULL when unknown.
--   last_detected_at       same for the most recent occurrence.

BEGIN;

ALTER TABLE bugs
	ADD COLUMN IF NOT EXISTS fingerprint text,
	ADD COLUMN IF NOT EXISTS priority text
		DEFAULT 'requires-review'
		CHECK (priority IN ('low', 'medium', 'high', 'urgent', 'requires-review')),
	ADD COLUMN IF NOT EXISTS source_module text,
	ADD COLUMN IF NOT EXISTS defect_category text,
	ADD COLUMN IF NOT EXISTS verification_status text,
	ADD COLUMN IF NOT EXISTS duplicate_ref jsonb,
	ADD COLUMN IF NOT EXISTS occurrences jsonb NOT NULL DEFAULT '[]'::jsonb
		CHECK (jsonb_typeof(occurrences) = 'array'),
	ADD COLUMN IF NOT EXISTS first_detected_at timestamptz,
	ADD COLUMN IF NOT EXISTS last_detected_at timestamptz;

CREATE INDEX IF NOT EXISTS bugs_fingerprint_idx
	ON bugs (organization_id, project_id, fingerprint)
	WHERE fingerprint IS NOT NULL;

CREATE INDEX IF NOT EXISTS bugs_priority_idx
	ON bugs (organization_id, project_id, priority);

COMMIT;
