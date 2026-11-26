-- Qase PostgreSQL migration 048: platform settings and feature flags.
--
-- Versioned key-value platform configuration for the admin control plane.
-- Every change records who changed it and from/to values in the audit
-- ledger (application-level). Keys are dot-namespaced (e.g.
-- 'auth.registration', 'execution.concurrency'), validated by the admin
-- settings service before write; the schema only enforces shape.

CREATE TABLE qase_platform_settings (
	key text PRIMARY KEY,
	value jsonb NOT NULL,
	value_type text NOT NULL,
	description text,
	updated_by_admin_id uuid,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_platform_settings_key_shape CHECK (key ~ '^[a-z0-9]+(\.[a-z0-9]+)+$' AND char_length(key) <= 128),
	CONSTRAINT qase_platform_settings_value_shape CHECK (
		jsonb_typeof(value) IN ('object', 'array', 'string', 'number', 'boolean')
		AND pg_column_size(value) <= 65536
	),
	CONSTRAINT qase_platform_settings_value_type_allowed CHECK (value_type IN ('boolean', 'number', 'string', 'json')),
	CONSTRAINT qase_platform_settings_value_type_matches CHECK (
		(value_type = 'boolean' AND jsonb_typeof(value) = 'boolean')
		OR (value_type = 'number' AND jsonb_typeof(value) = 'number')
		OR (value_type = 'string' AND jsonb_typeof(value) = 'string')
		OR (value_type = 'json' AND jsonb_typeof(value) IN ('object', 'array'))
	),
	CONSTRAINT qase_platform_settings_description_shape CHECK (description IS NULL OR char_length(description) <= 512),
	CONSTRAINT qase_platform_settings_updated_by_fk FOREIGN KEY (updated_by_admin_id) REFERENCES qase_admins (id)
);

COMMENT ON TABLE qase_platform_settings IS 'Platform-level configuration managed from /api/admin/settings; high-risk changes require an approval first.';

CREATE INDEX qase_platform_settings_updated_idx ON qase_platform_settings (updated_at DESC);

-- Feature flags: boolean, default-deny (a flag not present or disabled
-- means OFF). Overrides are per-flag; the same flag may be evaluated
-- globally or per tenant by application code, but state is stored here
-- only for the global/platform plane.

CREATE TABLE qase_feature_flags (
	name text PRIMARY KEY,
	enabled boolean NOT NULL DEFAULT false,
	description text,
	updated_by_admin_id uuid,
	updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
	CONSTRAINT qase_feature_flags_name_shape CHECK (name ~ '^[a-z0-9]+(\.[a-z0-9_]+)+$' AND char_length(name) <= 128),
	CONSTRAINT qase_feature_flags_description_shape CHECK (description IS NULL OR char_length(description) <= 512),
	CONSTRAINT qase_feature_flags_updated_by_fk FOREIGN KEY (updated_by_admin_id) REFERENCES qase_admins (id)
);

CREATE INDEX qase_feature_flags_enabled_idx ON qase_feature_flags (enabled) WHERE enabled;

COMMENT ON TABLE qase_feature_flags IS 'Platform feature flags, default-deny; per-tenant evaluation happens in application code.';
