-- Qase PostgreSQL migration 054: admin control plane Phase 6 — AI policy
-- model rules on the quota policy table.
--
-- Phase 6 (#21588) stores per-scope model restrictions alongside numeric
-- limits in qase_quota_policies. Migration 050 did not include a model_rules
-- column and required `limits` to hold at least one numeric limit key, but
-- the application supports modelRules-only policies (an org restricting a
-- model without any numeric cap). This migration:
--   1. adds the model_rules jsonb column ({} default);
--   2. replaces the limits-shape CHECK so a policy needs at least one limit
--      key OR at least one model rule;
--   3. replaces limits_nonnegative with a subquery-free jsonpath form (a
--      modelRules-only policy carries an empty limits object, which the
--      jsonpath expression trivially accepts).
--
-- All CHECK expressions use plain jsonb operators / jsonpath only —
-- PostgreSQL rejects subqueries inside CHECK constraints.
--
-- Additive and backward compatible: existing rows keep their behavior; the
-- new column defaults to an empty object (no model restrictions).

ALTER TABLE qase_quota_policies
	ADD COLUMN model_rules jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE qase_quota_policies
	DROP CONSTRAINT qase_quota_policies_limits_shape;

ALTER TABLE qase_quota_policies
	ADD CONSTRAINT qase_quota_policies_limits_shape CHECK (
		jsonb_typeof(limits) = 'object'
		AND pg_column_size(limits) <= 16384
		AND pg_column_size(model_rules) <= 16384
		AND (
			limits ? 'runsPerDay' OR limits ? 'concurrentRuns' OR limits ? 'tokensPerDay'
			OR limits ? 'browserSessions' OR limits ? 'storageBytes' OR limits ? 'aiCallsPerDay'
			OR model_rules != '{}'::jsonb
		)
	);

ALTER TABLE qase_quota_policies
	DROP CONSTRAINT qase_quota_policies_limits_nonnegative;

ALTER TABLE qase_quota_policies
	ADD CONSTRAINT qase_quota_policies_limits_nonnegative CHECK (
		NOT jsonb_path_exists(limits, '$.keyvalue().value.type() == "number" && $.keyvalue().value < 0')
	);

COMMENT ON COLUMN qase_quota_policies.model_rules IS 'Per-scope model restrictions (Phase 6): {model: "deny"} entries; a policy may be modelRules-only with empty limits.';
