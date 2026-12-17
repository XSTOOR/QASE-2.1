import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	loadMigrations,
	MIGRATION_ADVISORY_LOCK_KEY,
	runPostgresMigrations
} from './migrations.js';

class FakeClient {
	constructor({ applied = [], failOnMigration } = {}) {
		this.applied = applied.map(row => ({ ...row }));
		this.failOnMigration = failOnMigration;
		this.calls = [];
		this.released = false;
	}

	async query(text, values) {
		this.calls.push({ text, values });
		if (text.startsWith('SELECT version, name, checksum')) {
			return { rows: this.applied.map(row => ({ ...row })) };
		}

		const migrationMatch = text.match(/Qase PostgreSQL migration (\d{3})/);
		if (migrationMatch && Number(migrationMatch[1]) === this.failOnMigration) {
			throw new Error(`simulated migration ${this.failOnMigration} failure`);
		}

		if (text.startsWith('INSERT INTO qase_schema_migrations')) {
			this.applied.push({ version: values[0], name: values[1], checksum: values[2] });
		}
		return { rows: [] };
	}

	async release() {
		this.released = true;
	}
}

class FakePool {
	constructor(options) {
		this.client = new FakeClient(options);
		this.connectCalls = 0;
	}

	async connect() {
		this.connectCalls++;
		return this.client;
	}
}

function statements(client) {
	return client.calls.map(call => call.text);
}

test('loads the checked migration set in numeric order', async () => {
	const migrations = await loadMigrations();
	assert.deepEqual(migrations.map(migration => migration.version),
		[1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45,
			// 046-051: DOM engine line — inspections, snapshots, dynamic events,
			// runtime diagnostics, scenario review, Push-SQA case generation
			// (renumbered from 046 to avoid a version collision).
			46, 47, 48, 49, 50, 51,
			// 052: DOM selector six-status vocabulary + fingerprints (#22428).
			52,
			// 053: Accessibility Analysis Engine (Phase 07.B).
			53,
			// 054: Dynamic engine context-complete history (Phase 09 B, #22715).
			54,
			// 055: Dynamic engine taxonomy + finding lifecycle (Phase 09 D, #22753).
			55,
			// 056: Append-only audit log (Phase 14 S1, #22766).
			56,
			// 057: DOM Intelligence module selection (PROMPT A §11, #22953).
			57,
			// 059: DOM execution analytics summary (Phase 13.4; authored as
			// 054, renumbered twice to clear the 057 collision).
			59,
			// 060: Phase 12 bug provenance (additive columns on bugs; authored
			// as 055, renumbered for the same reason).
			60,
			// 061: AI test generation jobs/mappings/review/duplicate/metadata
			// entities (Phase 11 Safari, #23425).
			61,
			// 062: DOM Phase Execution Controller state (Prompt 01, #23200).
			62,
			// 063: Safari defect detection entities (Phase 12 Safari S7,
			// #23506). Authored as 062, renumbered after the DEV merge put
			// the PEC migration at 062 (ticket #23554).
			63,
			// 064: Network & Runtime Validation subcategory selection
			// (Phase 10N, #24353) — additive jsonb on qa_runs + matrix_runs.
			64,
			// 065: Edge Dynamic DOM & Animation subcategory selection
			// (Phase 09, #24366) — additive jsonb on qa_runs + matrix_runs.
			65,
			// 066: DOM phase execution track column + Edge track rows
			// (PROMPT 01 Edge, #24338) — renumbered from 064 after the DOM
			// merge: both branches authored a 064; network_runtime_selection
			// keeps 064, the Edge track becomes 066.
			66,
			// 067: Finding traceability + unified execution status columns
			// (UCB-03, #24462) — additive nullable columns on qa_findings.
			67,
			// 068: Cross-browser fan-out engines (UCB-05, #24464) —
			// additive jsonb on qa_runs + matrix_runs.
			68,
			// 069: Backend & Database validation selection (UCB-08, #24467) —
			// additive jsonb on qa_runs.
			69,
			// 070: API expectations (UCB-10, #24469) — additive jsonb on
			// qa_runs + matrix_runs (explicit expectations; NULL = derived
			// baseline).
			70,
			// 071: Test-case last execution record (UCB-10, #24469) —
			// additive jsonb on test_cases (11-field execution block).
			71,
			// 072: Cross-Page UI Consistency selection (UIC-01, #24543) —
			// additive jsonb on qa_runs + matrix_runs.
			72,
		// 073: UI Consistency baselines (UIC-10, #24552) — versioned,
		// approval-gated baseline store with history and rollback.
		73,
		// 075: Persistent page inventory (DAE F1, #24619) — cumulative
		// per-project discovered/tested/untested page records.
		// 074 is reserved by the Push-SQA merge (053_admin_retry_link
		// renumbered there); MANOJ skips it by convention.
		75, 76,
	// 077: Security tier grants (DAE F10, #24687) — per-project
	// passive/active/restricted authorization tiers with a full
	// approval/revocation audit trail.
	77,
	// 078: Unified executions (DAE F11, #24688) — one parent execution
	// coordinating the existing QA/SQA/Founder engines as child runs,
	// with per-site child groups (F12 multi-site).
	78,
	// 079: Versioned AI test plan store (DAE Part 17, #24689) — immutable
	// plan snapshots per (project, site, run), one version per recorded
	// revision. Same immutability contract as qa_recordings (076).
	79,
	// 080: Unified execution staged timeline (DAE F19, #24693) — one
	// nullable jsonb column on unified_executions for the derived
	// staged-timeline document written at parent completion.
	80,
	// 081: qa_runs retry link (053_admin_retry_link materialized, #24895) —
	// the retried_from_run_id column runRepository.js reads/writes was only
	// a documented manual ALTER in docs/admin-migrations.md; this makes it
	// a numbered, idempotent migration.
	81,
	// 082: Edge Dynamic DOM run options (Phase 09 completion, #24914) —
	// additive jsonb OBJECT columns on qa_runs + matrix_runs (clamped
	// run-level options; NULL = engine defaults).
	82,
	// 083: AI test-generation browser scope gains 'edge' (Phase 11 Edge,
	// #24932) — CHECK-constraint extension on ai_test_case_dom_mappings.
	83,
	// 084: Edge DOM central-orchestration persistence (Prompt A · O5,
	// #24974) — additive edge_orchestrations tables.
	84,
	// 085: Edge DOM failure investigation records (PROMPT C · C2,
	// #25047) — additive edge_investigations tables.
	85,
	// 086: Unified interaction runs (#25073 Phase 1) — additive
	// qa_interaction_runs table. Filename renamed from the dash form
	// 086-interaction-runs.sql to the validator-required underscore form
	// during C5 #25050 review (the dash name broke the migration loader).
	86,
	// 087: Edge release channel pin (P13-2 #24990) — additive nullable
	// browser_channel column on qa_runs.
	87,
			// 088: Test-case Edge metadata (P13-4 #24992) — additive nullable
			// browser_channel/browser_version/dom_module/generation_source columns
			// on test_cases (queryable generation context; generated ≠ executed).
			88,
			// 089: Per-case execution history (P13-5 #24993) — append-only
			// test_case_executions table: durable 11-field execution records
			// with Table A mapped status, raw module status, generation context
			// copy, and original↔rerun linkage.
			89, 90]);
	// #14631: migration 030 must stay DDL-only. The profile alias algorithm
	// (buildProfileId) cannot be replicated in SQL without collisions — a
	// data-mutating backfill here would abort the migration chain on any
	// populated environments table.
	const profileAlias = migrations.find((migration) => migration.version === 30);
	assert.ok(profileAlias, 'migration 30 missing');
	assert.ok(!/\bUPDATE\b/.test(profileAlias.sql), 'migration 030 must not contain UPDATE statements');
	assert.deepEqual(migrations.map(migration => migration.name), [
		'identity_tenancy',
		'run_domain',
		'events_import_rls',
		'drytis_identity_sessions',
		'distributed_execution',
		'operational_correlation',
		'data_lifecycle',
		'sqa_assessment',
		'founder_review',
		'drytis_product_integration',
		'first_party_auth_profiles',
		'account_settings',
		'run_timing',
		'token_usage',
		'finding_status',
		'run_pause',
		'run_feedback',
		'run_engine_device',
		'run_cohort',
		'run_feedback_column',
		'qa_test_selection',
		'security_authorization',
		'environments',
		'device_catalog',
		'test_cases',
		'cross_platform_catalog',
		'device_runtime',
		'bugs',
		'test_case_provenance',
		'environment_profile_id',
		'matrix_runs',
		'qa_runs_matrix_link',
		'matrix_item_evidence',
		'matrix_item_fixtures',
		'run_scope_selection',
		'matrix_item_retry_count',
		'password_resets',
		'password_reset_otp',
		'recovery_codes',
		'founder_project_state',
		'feedback_mode',
		'partial_qa_verdict',
		'hybrid_qa_state',
		'actor_bootstrap_visibility',
		'founder_action_state',
		'dom_inspections',
		'dom_snapshots',
		'dynamic_events',
		'runtime_diagnostics',
		'dom_scenario_review',
		'dom_case_generation',
		'dom_selector_status',
		'accessibility_scans',
		'dynamic_context',
		'dynamic_taxonomy',
		'audit_log',
		'dom_module_selection',
		'dom_analytics',
		'bug_phase12_provenance',
		'ai_test_generation',
		'dom_phase_execution',
		'safari_defect_detection',
		'network_runtime_selection',
		'edge_dyn_selection',
		'edge_dom_phase_track',
		'finding_traceability',
		'cross_browser_engines',
		'backend_db_selection',
		'api_expectations',
		'test_case_last_execution',
	'ui_consistency_selection',
	'uic_baselines',
	'page_inventory',
	'qa_recordings',
	'security_tier_grants',
	'unified_executions',
	'qa_plan_versions',
	'unified_execution_timeline',
	'qa_runs_retry_link',
	'edge_dyn_run_options',
	'edge_testgen_browser_scope',
	'edge_orchestrations',
	'edge_investigations',
	'interaction_runs',
		'qa_runs_browser_channel',
		'test_case_edge_metadata',
		'case_execution_history',
		'full_review'
	]);
	// PHASE 09 (#24366): migration 065 — additive jsonb selection columns on
	// qa_runs + matrix_runs, array CHECK, no sensitive columns, no DML.
	// Mirrors migration 064 exactly.
	const migration065 = migrations.find((migration) => migration.version === 65);
	assert.ok(migration065, 'migration 065 missing');
	assert.match(migration065.sql, /ALTER TABLE qa_runs/);
	assert.match(migration065.sql, /ADD COLUMN IF NOT EXISTS edge_dyn_selection jsonb/);
	assert.match(migration065.sql, /ALTER TABLE matrix_runs/);
	assert.match(migration065.sql, /jsonb_typeof\(edge_dyn_selection\) = 'array'/);
	assert.doesNotMatch(migration065.sql, /\bDROP\b|\bTRUNCATE\b|\bUPDATE\b/, 'migration 065 must be additive only');
	assert.doesNotMatch(migration065.sql, /password|token|secret/i, 'no sensitive columns');
	// PHASE 09 completion (#24914): migration 082 — additive jsonb OBJECT
	// columns (run-level clamped options) on qa_runs + matrix_runs, object
	// CHECK, no sensitive columns, no DML. Mirrors 065 but object-shaped.
	const migration082 = migrations.find((migration) => migration.version === 82);
	assert.ok(migration082, 'migration 082 missing');
	assert.match(migration082.sql, /ALTER TABLE qa_runs/);
	assert.match(migration082.sql, /ADD COLUMN IF NOT EXISTS edge_dyn_run_options jsonb/);
	assert.match(migration082.sql, /ALTER TABLE matrix_runs/);
	assert.match(migration082.sql, /jsonb_typeof\(edge_dyn_run_options\) = 'object'/);
	assert.doesNotMatch(migration082.sql, /\bDROP\b|\bTRUNCATE\b|\bUPDATE\b/, 'migration 082 must be additive only');
	assert.doesNotMatch(migration082.sql, /password|token|secret/i, 'no sensitive columns');
	// PHASE 10N (#24353): migration 064 — additive jsonb selection columns on
	// qa_runs + matrix_runs, array CHECK, no sensitive columns, no DML.
	const migration064 = migrations.find((migration) => migration.version === 64);
	assert.ok(migration064, 'migration 064 missing');
	assert.match(migration064.sql, /ALTER TABLE qa_runs/);
	assert.match(migration064.sql, /ADD COLUMN IF NOT EXISTS network_runtime_selection jsonb/);
	assert.match(migration064.sql, /ALTER TABLE matrix_runs/);
	assert.match(migration064.sql, /jsonb_typeof\(network_runtime_selection\) = 'array'/);
	assert.doesNotMatch(migration064.sql, /\bDROP\b|\bTRUNCATE\b|\bUPDATE\b/, 'migration 064 must be additive only');
	assert.doesNotMatch(migration064.sql, /password|token|secret/i, 'no sensitive columns');
	for (const migration of migrations) {
		assert.match(migration.checksum, /^[0-9a-f]{64}$/);
	}
	// 053: accessibility scans + findings (Phase 07.B) — same conventions as
	// 046-048: tenant-scoped FK to qa_runs CASCADE, status enum WITH SPACES,
	// UNIQUE dedup, honest comparison markers.
	const migration053 = migrations.find((migration) => migration.version === 53);
	assert.ok(migration053, 'migration 053 missing');
	assert.match(migration053.sql, /CREATE TABLE IF NOT EXISTS qa_accessibility_scans/);
	assert.match(migration053.sql, /CREATE TABLE IF NOT EXISTS qa_accessibility_findings/);
	assert.match(migration053.sql, /REFERENCES qa_runs \(organization_id, project_id, id\) ON DELETE CASCADE/);
	assert.match(migration053.sql, /scan_status IN \('completed', 'partially completed', 'failed', 'skipped'\)/);
	assert.match(migration053.sql, /comparison_status IN \('present', 'resolved', 'reappeared', 'first seen'\)/);
	// 054: DOM execution analytics summary (Phase 13.4) — one bounded counts
	// row per run × module; no payloads in the DB. Authored as 054, shipped as
	// 057 after the dynamic-engine line took 054/055 and the security phase
	// took 056 on DEV.
	const migration057 = migrations.find((migration) => migration.version === 59);
	assert.ok(migration057, 'migration 059 (dom analytics) missing');
	assert.match(migration057.sql, /CREATE TABLE IF NOT EXISTS qa_dom_analytics/);
	assert.match(migration057.sql, /REFERENCES qa_runs \(organization_id, project_id, id\) ON DELETE CASCADE/);
	assert.match(migration057.sql, /UNIQUE \(organization_id, project_id, run_id, module_id\)/);
	assert.match(migration057.sql, /dom_status IN \('not run', 'started', 'completed', 'partially completed', 'failed', 'skipped', 'cancelled'\)/);
	// 058: Phase 12 bug provenance — additive NULLable columns on bugs, priority
	// CHECK vocabulary, occurrence history as JSONB array, indexes on the
	// tenant-scoped fingerprint/priority lookups. Never overwrites existing rows.
	const migration058 = migrations.find((migration) => migration.version === 60);
	assert.ok(migration058, 'migration 060 (bug provenance) missing');
	assert.match(migration058.sql, /ALTER TABLE bugs/);
	assert.match(migration058.sql, /ADD COLUMN IF NOT EXISTS fingerprint text/);
	assert.match(migration058.sql, /ADD COLUMN IF NOT EXISTS priority text\s+DEFAULT 'requires-review'/);
	assert.match(migration058.sql, /priority IN \('low', 'medium', 'high', 'urgent', 'requires-review'\)/);
	assert.match(migration058.sql, /ADD COLUMN IF NOT EXISTS occurrences jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
	assert.match(migration058.sql, /CREATE INDEX IF NOT EXISTS bugs_fingerprint_idx/);
	assert.doesNotMatch(migration058.sql, /\bUPDATE\s+bugs\b/, 'migration 058 must be additive only (no backfill writes)');
	assert.doesNotMatch(migration058.sql, /password|token|secret/i, 'no sensitive columns');
	// 062: DOM Phase Execution Controller state (Prompt 01, #23200) — one state
	// row per phase (three separate sub-statuses), append-only execution
	// history with INSERT-only convention. (Authored as 059 before the DEV
	// renumber: dom_analytics 059 / bug_phase12_provenance 060 /
	// ai_test_generation 061 landed first.)
	const migration062 = migrations.find((migration) => migration.version === 62);
	assert.ok(migration062, 'migration 062 missing');
	assert.match(migration062.sql, /CREATE TABLE IF NOT EXISTS dom_phase_state/);
	assert.match(migration062.sql, /phase_number integer PRIMARY KEY/);
	assert.match(migration062.sql, /implementation_status text NOT NULL DEFAULT 'Not Started'/);
	assert.match(migration062.sql, /testing_status text NOT NULL DEFAULT 'Not Started'/);
	assert.match(migration062.sql, /primary_status text NOT NULL DEFAULT 'Not Started'/);
	assert.match(migration062.sql, /CREATE TABLE IF NOT EXISTS dom_phase_executions/);
	assert.match(migration062.sql, /execution_id uuid PRIMARY KEY/);
	assert.match(migration062.sql, /REFERENCES dom_phase_state \(phase_number\) ON DELETE RESTRICT/);
	assert.match(migration062.sql, /requested_action text NOT NULL/);
	assert.doesNotMatch(migration062.sql, /\bDROP\b|\bTRUNCATE\b/, 'migration 062 must be additive only');
	assert.doesNotMatch(migration062.sql, /password|token|secret/i, 'no sensitive columns');
	// 066: Edge DOM phase track (#24339, Prompt 01) — track discriminator with
	// 'safari' backfill, composite PKs (track, phase_number), additive-only
	// over the 062 tables (ALTER ... ADD COLUMN + constraint swaps; the only
	// DROPs are constraint/index drops for the composite re-keys).
	// Renumbered from 064 to 066 by the DOM merge (both branches authored a
	// 064; Phase 10N's network_runtime_selection keeps 064).
	const migration066 = migrations.find((migration) => migration.version === 66);
	assert.ok(migration066, 'migration 066 missing');
	assert.match(migration066.sql, /ADD COLUMN IF NOT EXISTS track text NOT NULL DEFAULT 'safari'/);
	assert.match(migration066.sql, /CHECK \(track IN \('safari', 'edge'\)\)/);
	assert.match(migration066.sql, /ADD CONSTRAINT dom_phase_state_pkey PRIMARY KEY \(track, phase_number\)/);
	assert.match(migration066.sql, /FOREIGN KEY \(track, phase_number\)/);
	assert.doesNotMatch(migration066.sql, /DELETE FROM dom_phase_state|DELETE FROM dom_phase_executions/, 'no row data deleted');
	assert.doesNotMatch(migration066.sql, /password|token|secret/i, 'no sensitive columns');
	assert.match(migration053.sql, /UNIQUE \(organization_id, project_id, run_id, scan_id, finding_id\)/);
	assert.match(migration053.sql, /UNIQUE \(organization_id, project_id, run_id, scan_id\)/);
	// Findings cascade with their scan (delete scan → findings go too).
	assert.match(migration053.sql, /REFERENCES qa_accessibility_scans \(organization_id, project_id, run_id, scan_id\) ON DELETE CASCADE/);
	// 055: dynamic taxonomy + finding lifecycle (Phase 09 D, #22753) — the
	// CHECK reconciliation is additive-only (old 7 values remain valid), new
	// columns are nullable-with-default, lifecycle CHECK uses the 8 statuses.
	const migration055 = migrations.find((migration) => migration.version === 55);
	assert.ok(migration055, 'migration 055 missing');
	assert.match(migration055.sql, /DROP CONSTRAINT IF EXISTS qa_dynamic_events_class_valid/);
	for (const cls of ['Unexpected Element Disappearance', 'Animation Timeout', 'UI Stability Timeout', 'Stuck Loading Indicator', 'Incomplete Dynamic Content', 'Requires Verification', 'Unsupported/Not Tested']) {
		assert.ok(migration055.sql.includes(`'${cls}'`), `migration 055 must list class '${cls}'`);
	}
	assert.match(migration055.sql, /ADD COLUMN IF NOT EXISTS finding_lifecycle text NOT NULL DEFAULT 'detected'/);
	assert.match(migration055.sql, /ADD COLUMN IF NOT EXISTS evidence_stages jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
	for (const status of ['detected', 'potential issue', 'requires verification', 'verified defect', 'expected behavior', 'false positive', 'not reproducible', 'unsupported']) {
		assert.ok(migration055.sql.includes(`'${status}'`), `migration 055 must list lifecycle status '${status}'`);
	}
	assert.match(migrations[1].sql, /next_event_sequence bigint NOT NULL DEFAULT 0/);
	assert.match(migrations[1].sql, /secret_names text\[\] NOT NULL/);
	assert.match(migrations[2].sql, /FORCE ROW LEVEL SECURITY/);
	assert.match(migrations[2].sql, /current_setting\('qase\.organization_id', true\)/);
	assert.match(migrations[2].sql, /current_setting\('qase\.project_id', true\)/);
	assert.match(migrations[3].sql, /CREATE TABLE qase_auth_sessions/);
	assert.match(migrations[4].sql, /FOR UPDATE SKIP LOCKED|CREATE TABLE qa_execution_jobs/);
	assert.match(migrations[5].sql, /ADD COLUMN correlation_id uuid/);
	assert.match(migrations[6].sql, /CREATE TABLE qase_lifecycle_requests/);
	assert.match(migrations[6].sql, /CREATE TABLE qa_run_legal_holds/);
	assert.match(migrations[6].sql, /CREATE TABLE qa_run_legal_holds \([\s\S]*?id uuid PRIMARY KEY/);
	assert.match(migrations[6].sql, /qa_run_legal_holds_reference_unique[\s\S]*organization_id, project_id, run_id, reference_id/);
	assert.match(migrations[6].sql, /CREATE TABLE qase_run_cleanup/);
	assert.match(migrations[6].sql, /request_reference_id text NOT NULL/);
	assert.match(migrations[6].sql, /attestation_reference_id text/);
	assert.match(migrations[6].sql, /cleanup attestation reference may only be set on completion/);
	assert.match(migrations[6].sql, /CREATE TABLE qase_lifecycle_events/);
	assert.match(migrations[6].sql, /CREATE TABLE qase_erasure_tombstones/);
	assert.match(migrations[6].sql, /qase_lifecycle_events_append_only/);
	assert.match(migrations[6].sql, /CREATE TRIGGER qa_runs_restore_suppression/);
	assert.match(migrations[6].sql, /FOREIGN KEY \(organization_id, project_id, run_id\)[\s\S]*ON DELETE RESTRICT/);
	assert.match(migrations[6].sql, /FORCE ROW LEVEL SECURITY/);
	assert.match(migrations[6].sql, /qa_runs_purge_candidates/);
	assert.match(migrations[7].sql, /ADD COLUMN run_mode text NOT NULL DEFAULT 'qa'/);
	assert.match(migrations[7].sql, /ADD COLUMN sqa_assessment jsonb/);
	assert.match(migrations[7].sql, /qa_runs_sqa_shape/);
	assert.match(migrations[8].sql, /ADD COLUMN founder_assessment jsonb/);
	assert.match(migrations[8].sql, /run_mode IN \('qa', 'sqa', 'founder'\)/);
	assert.match(migrations[8].sql, /qa_runs_mode_shape/);
	assert.match(migrations[9].sql, /ADD COLUMN drytis_integration jsonb/);
	assert.match(migrations[9].sql, /CREATE TABLE qase_drytis_request_nonces/);
	assert.match(migrations[9].sql, /requested_by_actor_type text NOT NULL DEFAULT 'user'/);
	assert.match(migrations[9].sql, /requested_by_actor_type IN \('system', 'service'\)/);
	assert.match(migrations[9].sql, /FORCE ROW LEVEL SECURITY/);
	assert.doesNotMatch(migrations[9].sql, /source_content|file_content|access_token|private_key/i);
	assert.match(migrations[10].sql, /ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash/);
	assert.match(migrations[10].sql, /CREATE TABLE qase_user_profiles/);
	assert.match(migrations[10].sql, /CREATE TABLE qase_memory_entries/);
	assert.match(migrations[10].sql, /FORCE ROW LEVEL SECURITY/);
	assert.match(migrations[12].sql, /run_timing|started_at/);
	assert.match(migrations[13].sql, /ALTER TABLE qa_runs ADD COLUMN IF NOT EXISTS token_usage jsonb/);
	assert.match(migrations[13].sql, /qa_runs_token_usage_object/);
	assert.match(migrations[14].sql, /ALTER TABLE qa_findings ADD COLUMN IF NOT EXISTS status text/);
	assert.match(migrations[14].sql, /qa_findings_status_enum/);
	assert.match(migrations[14].sql, /CHECK \(status IN \('open', 'in_progress', 'fixed', 'wont_fix'\)\)/);
	assert.match(migrations[14].sql, /qa_findings_status_note_size/);
	assert.match(migrations[14].sql, /qa_findings_status_at_positive/);
	assert.match(migrations[14].sql, /UPDATE qa_findings SET status = 'open' WHERE status IS NULL/);
	assert.match(migrations[20].sql, /ADD COLUMN selected_tests text\[\]/);
	assert.match(migrations[20].sql, /qa_runs_selected_tests_valid/);
	assert.match(migrations[24].sql, /CREATE TABLE IF NOT EXISTS test_cases/);
	assert.match(migrations[24].sql, /test_cases_number_unique UNIQUE \(organization_id, project_id, case_number\)/);
	assert.match(migrations[24].sql, /ALTER TABLE qa_runs\s+ADD COLUMN IF NOT EXISTS test_case_id text/);
	assert.match(migrations[24].sql, /CREATE POLICY test_cases_tenant_isolation ON test_cases/);
	assert.match(migrations[34].sql, /ADD COLUMN IF NOT EXISTS scope_selection jsonb/);
	assert.match(migrations[34].sql, /qa_runs_scope_selection_values/);
	assert.match(migrations[36].sql, /CREATE TABLE qase_auth_password_resets/);
	assert.match(migrations[37].sql, /ADD COLUMN IF NOT EXISTS kind/);
	assert.match(migrations[36].sql, /token_hash char\(64\) NOT NULL/);
	assert.match(migrations[36].sql, /FORCE ROW LEVEL SECURITY/);
	assert.doesNotMatch(migrations[36].sql, /token text|reset_token text/i);
	assert.match(migrations[38].sql, /CREATE TABLE qase_auth_recovery_codes/);
	assert.match(migrations[38].sql, /code_hash char\(64\) NOT NULL/);
	assert.match(migrations[38].sql, /FORCE ROW LEVEL SECURITY/);
	assert.doesNotMatch(migrations[38].sql, /code text(?!.*hash)/i);
	assert.match(migrations[39].sql, /founder_project_state/);
});

test('applies pending migrations in order and records them with parameters', async () => {
	const pool = new FakePool();
	const result = await runPostgresMigrations(pool);
	const sql = statements(pool.client);
	const migrationOrder = sql
		.map(statement => statement.match(/Qase PostgreSQL migration (\d{3})/)?.[1])
		.filter(Boolean);

	assert.equal(pool.connectCalls, 1);
		assert.deepEqual(migrationOrder, ['001', '002', '003', '004', '005', '006', '007', '008', '009', '010', '011', '012', '013', '014', '015', '016', '017', '018', '019', '020', '021', '022', '023', '024', '025', '026', '027', '028', '029', '030', '031', '032', '033', '034', '035', '036', '037', '038', '039', '040', '041', '042', '043', '044', '045', '046', '047', '048', '049', '050', '051', '052', '053', '054', '055', '056', '057', '059', '060', '061', '062', '063', '064', '065', '066', '067', '068', '069', '070', '071', '072', '073', '075', '076', '077', '078', '079', '080', '081', '082', '083', '084', '085', '086', '087', '088', '089', '090']);
		assert.deepEqual(result.applied.map(migration => migration.version), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
		assert.equal(result.currentVersion, 90);
		assert.equal(result.applied.length, 88);
		assert.equal(sql.filter(statement => statement === 'BEGIN').length, 88);
		assert.equal(sql.filter(statement => statement === 'COMMIT').length, 88);
	assert.equal(sql.filter(statement => statement === 'ROLLBACK').length, 0);

		const records = pool.client.calls.filter(call => call.text.startsWith('INSERT INTO qase_schema_migrations'));
			assert.equal(records.length, 88);
	assert.match(records[0].text, /VALUES \(\$1, \$2, \$3\)/);
	assert.deepEqual(records.map(record => record.values.slice(0, 2)), [
		[1, 'identity_tenancy'],
		[2, 'run_domain'],
		[3, 'events_import_rls'],
		[4, 'drytis_identity_sessions'],
		[5, 'distributed_execution'],
		[6, 'operational_correlation'],
		[7, 'data_lifecycle'],
		[8, 'sqa_assessment'],
		[9, 'founder_review'],
		[10, 'drytis_product_integration'],
		[11, 'first_party_auth_profiles'],
		[12, 'account_settings'],
		[13, 'run_timing'],
		[14, 'token_usage'],
		[15, 'finding_status'],
		[16, 'run_pause'],
		[17, 'run_feedback'],
		[18, 'run_engine_device'],
		[19, 'run_cohort'],
		[20, 'run_feedback_column'],
		[21, 'qa_test_selection'],
		[22, 'security_authorization'],
		[23, 'environments'],
		[24, 'device_catalog'],
		[25, 'test_cases'],
		[26, 'cross_platform_catalog'],
		[27, 'device_runtime'],
		[28, 'bugs'],
		[29, 'test_case_provenance'],
		[30, 'environment_profile_id'],
		[31, 'matrix_runs'],
		[32, 'qa_runs_matrix_link'],
		[33, 'matrix_item_evidence'],
		[34, 'matrix_item_fixtures'],
		[35, 'run_scope_selection'],
		[36, 'matrix_item_retry_count'],
		[37, 'password_resets'],
		[38, 'password_reset_otp'],
		[39, 'recovery_codes'],
		[40, 'founder_project_state'],
		[41, 'feedback_mode'],
		[42, 'partial_qa_verdict'],
		[43, 'hybrid_qa_state'],
		[44, 'actor_bootstrap_visibility'],
		[45, 'founder_action_state'],
		[46, 'dom_inspections'],
		[47, 'dom_snapshots'],
		[48, 'dynamic_events'],
		[49, 'runtime_diagnostics'],
		[50, 'dom_scenario_review'],
		[51, 'dom_case_generation'],
		[52, 'dom_selector_status'],
		[53, 'accessibility_scans'],
		[54, 'dynamic_context'],
		[55, 'dynamic_taxonomy'],
		[56, 'audit_log'],
		[57, 'dom_module_selection'],
		[59, 'dom_analytics'],
		[60, 'bug_phase12_provenance'],
		[61, 'ai_test_generation'],
		[62, 'dom_phase_execution'],
		[63, 'safari_defect_detection'],
		[64, 'network_runtime_selection'],
		[65, 'edge_dyn_selection'],
		[66, 'edge_dom_phase_track'],
		[67, 'finding_traceability'],
		[68, 'cross_browser_engines'],
		[69, 'backend_db_selection'],
		[70, 'api_expectations'],
		[71, 'test_case_last_execution'],
		[72, 'ui_consistency_selection'],
		[73, 'uic_baselines'],
		[75, 'page_inventory'], [76, 'qa_recordings'], [77, 'security_tier_grants'],
		[78, 'unified_executions'],
		[79, 'qa_plan_versions'],
		[80, 'unified_execution_timeline'],
		[81, 'qa_runs_retry_link'],
		[82, 'edge_dyn_run_options'],
		[83, 'edge_testgen_browser_scope'],
		[84, 'edge_orchestrations'],
		[85, 'edge_investigations'],
		[86, 'interaction_runs'],
		[87, 'qa_runs_browser_channel'],
		[88, 'test_case_edge_metadata'],
		[89, 'case_execution_history'],
		[90, 'full_review']
	]);
	assert.deepEqual(pool.client.calls[0].values, [MIGRATION_ADVISORY_LOCK_KEY]);
	assert.match(sql[0], /pg_advisory_lock/);
	assert.match(sql.at(-1), /pg_advisory_unlock/);
	assert.equal(pool.client.released, true);
});

test('does no transactional work when every migration is already applied', async () => {
	const migrations = await loadMigrations();
	const pool = new FakePool({
		applied: migrations.map(({ version, name, checksum }) => ({ version, name, checksum }))
	});
	const result = await runPostgresMigrations(pool);
	const sql = statements(pool.client);

		assert.deepEqual(result, { applied: [], currentVersion: 90 });
	assert.equal(sql.includes('BEGIN'), false);
	assert.equal(sql.some(statement => statement.startsWith('INSERT INTO qase_schema_migrations')), false);
	assert.match(sql.at(-1), /pg_advisory_unlock/);
	assert.equal(pool.client.released, true);
});

test('rejects a changed checksum before beginning a migration', async () => {
	const migrations = await loadMigrations();
	const pool = new FakePool({
		applied: [{
			version: migrations[0].version,
			name: migrations[0].name,
			checksum: '0'.repeat(64)
		}]
	});

	await assert.rejects(runPostgresMigrations(pool), /checksum mismatch/);
	const sql = statements(pool.client);
	assert.equal(sql.includes('BEGIN'), false);
	assert.match(sql.at(-1), /pg_advisory_unlock/);
	assert.equal(pool.client.released, true);
});

test('rolls back a failed migration, unlocks, and releases the client', async () => {
	const pool = new FakePool({ failOnMigration: 2 });

	await assert.rejects(runPostgresMigrations(pool), /simulated migration 2 failure/);
	const sql = statements(pool.client);
	assert.equal(sql.filter(statement => statement === 'BEGIN').length, 2);
	assert.equal(sql.filter(statement => statement === 'COMMIT').length, 1);
	assert.equal(sql.filter(statement => statement === 'ROLLBACK').length, 1);
	assert.deepEqual(pool.client.applied.map(row => row.version), [1]);
	assert.match(sql.at(-1), /pg_advisory_unlock/);
	assert.equal(pool.client.released, true);
});

test('migration 090 adds Full review runs without changing existing ones', async () => {
	const { readFileSync } = await import('node:fs');
	const sql = readFileSync(new URL('./migrations/090_full_review.sql', import.meta.url), 'utf8');
	assert.match(sql, /ADD COLUMN full_review jsonb/);
	assert.match(sql, /run_mode IN \('qa', 'sqa', 'founder', 'full'\)/);
	assert.match(sql, /run_mode = 'full'\s+AND sqa_assessment IS NULL\s+AND founder_assessment IS NULL/);
	assert.doesNotMatch(sql, /DROP COLUMN|DELETE FROM|UPDATE qa_runs/);
});

test('an existing Full review 046 history stops before any DOM migration runs', async () => {
	const applied = (await loadMigrations()).filter(m => m.version < 46);
	applied.push({ version: 46, name: 'full_review', checksum: 'a'.repeat(64) });
	const pool = new FakePool({ applied });
	await assert.rejects(runPostgresMigrations(pool), /migration 46 name mismatch/);
	assert.ok(!statements(pool.client).includes('BEGIN'));
});
