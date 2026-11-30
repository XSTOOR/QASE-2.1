-- Qase PostgreSQL migration 051: DOM case generation (Push-SQA).
-- test_cases.generation jsonb + active-key unique index for DOM-generated
-- cases; renumbered from 046 on the Push-SQA line to avoid a version
-- collision with 046_dom_inspections on this line.
ALTER TABLE test_cases ADD COLUMN IF NOT EXISTS generation jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS test_cases_active_dom_key
  ON test_cases (organization_id, project_id, (generation->>'key'))
  WHERE NOT deleted AND generation IS NOT NULL;
