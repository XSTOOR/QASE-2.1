-- Qase PostgreSQL migration 088 (P13-4 · #24992): test-case Edge metadata.
--
-- Audit gap 3 (docs/phase-13-integration-audit.md:166): test_cases carries
-- source/source_run_id/source_url/last_execution/dom_target/generation, but
-- no channel/version/domModule/generationSource QUERYABLE fields — the Edge
-- generation context was only ever visible inside description TEXT.
--
-- Additive, nullable, no backfill: absence = "not recorded" (honest, never
-- zero-filled). Manual cases keep all four NULL. Values are whitelisted and
-- bounded app-side (server/testCaseService.js normalizeTestCaseInput):
--   browser_channel    Edge release channel NAME the case was generated
--                      under ('stable'|'beta'|'dev'|'canary') — null for
--                      non-Edge or unpinned generation.
--   browser_version    real branded-browser version string (max 40 chars).
--   dom_module         the launcher DOM module / Edge module id the case's
--                      evidence came from (max 40 chars).
--   generation_source  the GENERATION_SOURCES vocabulary
--                      (dom|requirement|existing-test-case|a11y-finding|
--                       interaction-evidence|ai-inference).
--
-- These fields describe the GENERATION context only — generated ≠ executed
-- (execution facts stay on last_execution, migration 071).

BEGIN;

ALTER TABLE test_cases
	ADD COLUMN IF NOT EXISTS browser_channel text
		CHECK (browser_channel IS NULL OR browser_channel IN ('stable', 'beta', 'dev', 'canary')),
	ADD COLUMN IF NOT EXISTS browser_version text,
	ADD COLUMN IF NOT EXISTS dom_module text,
	ADD COLUMN IF NOT EXISTS generation_source text
		CHECK (generation_source IS NULL OR generation_source IN (
			'dom', 'requirement', 'existing-test-case', 'a11y-finding',
			'interaction-evidence', 'ai-inference'));

-- P13-8 dashboard filter surface: dom_module partial index (generated cases
-- only; manual rows stay NULL and never match).
CREATE INDEX IF NOT EXISTS test_cases_dom_module_idx
	ON test_cases (organization_id, project_id, dom_module)
	WHERE deleted = false AND dom_module IS NOT NULL;

CREATE INDEX IF NOT EXISTS test_cases_generation_source_idx
	ON test_cases (organization_id, project_id, generation_source)
	WHERE deleted = false AND generation_source IS NOT NULL;

COMMIT;
