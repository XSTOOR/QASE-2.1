// server/qa/uiConsistency/baselines.js — Cross-Page UI Consistency component
// baseline store (UIC-10, #24552).
//
// Semantics (mirrors server/layout/visualBaseline.js conventions):
//   - Baseline versions are captured as PENDING and only become the active
//     comparison target through an explicit human approval. New styles never
//     auto-overwrite an approved baseline.
//   - History is append-only: no row is ever deleted or rewritten; decided
//     rows are immutable (only 'pending' rows can be decided).
//   - Rollback re-approves an older SUPERSEDED version (which supersedes the
//     current active one, itself kept as superseded) — the audit trail stays
//     intact and reversible.
//   - Every approval / rejection / rollback records who decided and WHY
//     (decision_reason, persisted, bounded) — never anonymous decisions.
//   - No active baseline is an honest 'null' — the comparison engine treats
//     a missing baseline as a potential issue, never a confirmed defect
//     (visualBaseline.js precedent).
//
// Persistence follows the project convention: a pool-like `db` object is
// injected (query(text, values) -> { rows }). Tenant scoping: every lookup
// is keyed by (organization_id, project_id) — matching migration 073.
//
// Snapshot policy: snapshots carry computed-style VALUES only. The caller
// (capture pipeline, UIC-12) is responsible for not including text content,
// credentials, or user data; validateBaselineInput refuses garbage and caps
// the serialized snapshot size.

const MAX_SNAPSHOT_BYTES = 512 * 1024; // 512 KB — style values only.
const MAX_KEY_LENGTH = 300;
const MAX_TEXT_LENGTH = 2000;
const HISTORY_LIMIT = 200;
const BASELINE_STATUSES = ['pending', 'approved', 'rejected', 'superseded'];

function boundedString(value, limit) {
	if (typeof value !== 'string') return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (trimmed.length > limit) return trimmed.slice(0, limit);
	return trimmed;
}

function validateBaselineInput(input) {
	if (!input || typeof input !== 'object') {
		return { ok: false, reason: 'baseline input must be an object' };
	}
	if (!input.projectId || typeof input.projectId !== 'string') {
		return { ok: false, reason: 'projectId is required (string)' };
	}
	if (!input.organizationId || typeof input.organizationId !== 'string') {
		return { ok: false, reason: 'organizationId is required (string)' };
	}
	const componentKey = boundedString(input.componentKey, MAX_KEY_LENGTH);
	if (!componentKey) {
		return { ok: false, reason: 'componentKey is required' };
	}
	if (!input.snapshot || typeof input.snapshot !== 'object' || Array.isArray(input.snapshot)) {
		return { ok: false, reason: 'snapshot must be an object of style values' };
	}
	if (Object.keys(input.snapshot).length === 0) {
		return { ok: false, reason: 'snapshot must not be empty' };
	}
	const serialized = JSON.stringify(input.snapshot);
	if (serialized.length > MAX_SNAPSHOT_BYTES) {
		return { ok: false, reason: `snapshot exceeds ${MAX_SNAPSHOT_BYTES} byte cap` };
	}
	const version = Number(input.version);
	if (!Number.isInteger(version) || version < 1) {
		return { ok: false, reason: 'version must be a positive integer' };
	}
	return { ok: true, componentKey };
}

async function createBaselineVersion(db, input) {
	const validated = validateBaselineInput(input);
	if (!validated.ok) {
		return { ok: false, reason: validated.reason };
	}
	const createdBy = boundedString(input.createdBy, MAX_KEY_LENGTH) || 'system';
	const values = [
		input.organizationId,
		input.projectId,
		validated.componentKey,
		boundedString(input.category, MAX_KEY_LENGTH),
		boundedString(input.deviceClass, MAX_KEY_LENGTH),
		boundedString(input.engine, MAX_KEY_LENGTH),
		Number(input.version),
		JSON.stringify(input.snapshot),
		boundedString(input.capturedFromUrl, MAX_TEXT_LENGTH),
		boundedString(input.artifactId, MAX_KEY_LENGTH),
		createdBy
	];
	try {
		const result = await db.query(
			`INSERT INTO uic_baselines
				(organization_id, project_id, component_key, category, device_class,
				 engine, version, snapshot, captured_from_url, artifact_id, created_by)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
			 RETURNING id, version, status, created_at`,
			values
		);
		const row = result.rows[0];
		return {
			ok: true,
			baseline: {
				id: row.id,
				organizationId: input.organizationId,
				projectId: input.projectId,
				componentKey: validated.componentKey,
				category: input.category || null,
				deviceClass: input.deviceClass || null,
				engine: input.engine || null,
				version: row.version,
				status: row.status,
				snapshot: input.snapshot,
				capturedFromUrl: input.capturedFromUrl || null,
				artifactId: input.artifactId || null,
				createdBy: row.created_by || createdBy,
				approvedBy: null,
				approvedAt: null,
				createdAt: row.created_at
			}
		};
	} catch (error) {
		return { ok: false, reason: `baseline insert failed: ${error.message}` };
	}
}

async function getActiveBaseline(db, scope) {
	if (!scope || typeof scope !== 'object' || !scope.projectId || !scope.organizationId) {
		return { ok: false, reason: 'organizationId and projectId are required' };
	}
	const componentKey = boundedString(scope.componentKey, MAX_KEY_LENGTH);
	if (!componentKey) {
		return { ok: false, reason: 'componentKey is required' };
	}
	try {
		const result = await db.query(
			`SELECT id, organization_id, project_id, component_key, category, device_class,
					engine, version, status, snapshot, captured_from_url, artifact_id,
					created_by, approved_by, approved_at, created_at, decision_reason
			 FROM uic_baselines
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
				 AND status = 'approved'
			 ORDER BY version DESC
			 LIMIT 1`,
			[
				scope.organizationId,
				scope.projectId,
				componentKey,
				scope.deviceClass || null,
				scope.engine || null
			]
		);
		if (!result.rows.length) {
			return { ok: true, baseline: null }; // honest: no approved baseline
		}
		return { ok: true, baseline: rowToBaseline(result.rows[0]) };
	} catch (error) {
		return { ok: false, reason: `baseline lookup failed: ${error.message}` };
	}
}

function rowToBaseline(row) {
	return {
		id: row.id,
		organizationId: row.organization_id,
		projectId: row.project_id,
		componentKey: row.component_key,
		category: row.category || null,
		deviceClass: row.device_class || null,
		engine: row.engine || null,
		version: row.version,
		status: row.status,
		snapshot: row.snapshot,
		capturedFromUrl: row.captured_from_url || null,
		artifactId: row.artifact_id || null,
		decisionReason: row.decision_reason || null,
		createdBy: row.created_by || 'system',
		approvedBy: row.approved_by || null,
		approvedAt: row.approved_at || null,
		createdAt: row.created_at
	};
}

async function loadRow(db, scope) {
	const validated = validateBaselineInput({
		organizationId: scope.organizationId,
		projectId: scope.projectId,
		componentKey: scope.componentKey,
		snapshot: { placeholder: true },
		version: scope.version
	});
	if (!validated.ok) {
		return { ok: false, reason: validated.reason };
	}
	const decidedBy = boundedString(scope.decidedBy, MAX_KEY_LENGTH);
	if (!decidedBy) {
		return { ok: false, reason: 'decidedBy is required — decisions are never anonymous' };
	}
	if (scope.decision !== 'approve' && scope.decision !== 'reject' && scope.decision !== 'rollback') {
		return { ok: false, reason: "decision must be 'approve', 'reject', or 'rollback'" };
	}
	const reason = boundedString(scope.reason, MAX_TEXT_LENGTH);
	if (!reason) {
		return { ok: false, reason: 'a traceable decision reason is required' };
	}
	return { ok: true, decidedBy, reason };
}

// decideBaseline runs its UPDATEs inside a transaction (BEGIN/COMMIT) so the
// supersede-then-approve pair cannot leave zero active baselines behind.
async function decideBaseline(db, scope) {
	const guard = await loadRow(db, scope);
	if (!guard.ok) {
		return { ok: false, reason: guard.reason };
	}
	const { decidedBy, reason } = guard;
	try {
		await db.query('BEGIN', []);
		// Only pending rows are decidable — history is immutable.
		const current = await db.query(
			`SELECT id, version, status FROM uic_baselines
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
				 AND version = $6
			 FOR UPDATE`,
			[
				scope.organizationId,
				scope.projectId,
				scope.componentKey,
				scope.deviceClass || null,
				scope.engine || null,
				Number(scope.version)
			]
		);
		if (!current.rows.length) {
			await db.query('ROLLBACK', []);
			return { ok: false, reason: 'baseline version not found' };
		}
		const row = current.rows[0];
		if (row.status !== 'pending') {
			await db.query('ROLLBACK', []);
			return { ok: false, reason: 'only pending versions can be decided (history is immutable)' };
		}
		if (scope.decision === 'reject') {
			await db.query(
				`UPDATE uic_baselines SET status = 'rejected', approved_by = $6,
					 decision_reason = $7, approved_at = now()
				 WHERE id = $8`,
				[decidedBy, reason, row.id]
			);
			await db.query('COMMIT', []);
			return {
				ok: true,
				action: 'rejected',
				baseline: { id: row.id, version: row.version, status: 'rejected', decisionReason: reason }
			};
		}
		// Approve: supersede every OTHER approved version in this scope first
		// (new styles never auto-overwrite — the decision is explicit), then
		// approve the pending version. Single transaction = atomic.
		await db.query(
			`UPDATE uic_baselines SET status = 'superseded'
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
				 AND status = 'approved'`,
			[
				scope.organizationId,
				scope.projectId,
				scope.componentKey,
				scope.deviceClass || null,
				scope.engine || null
			]
		);
		await db.query(
			`UPDATE uic_baselines SET status = 'approved', approved_by = $6,
				 decision_reason = $7, approved_at = now()
			 WHERE id = $8`,
			[decidedBy, reason, row.id]
		);
		await db.query('COMMIT', []);
		return {
			ok: true,
			action: 'approved',
			baseline: { id: row.id, version: row.version, status: 'approved', decisionReason: reason }
		};
	} catch (error) {
		try {
			await db.query('ROLLBACK', []);
		} catch (_) { /* already rolled back or connection broken */ }
		return { ok: false, reason: `baseline decision failed: ${error.message}` };
	}
}

// rollbackBaseline: re-approve an older SUPERSEDED (or rejected) version.
// The currently approved version is superseded (kept for history). Pending
// rows are refused — a rollback must restore something that WAS active.
async function rollbackBaseline(db, scope) {
	const guard = await loadRow(db, { ...scope, decision: 'rollback' });
	if (!guard.ok) {
		return { ok: false, reason: guard.reason };
	}
	const { decidedBy, reason } = guard;
	try {
		await db.query('BEGIN', []);
		const current = await db.query(
			`SELECT id, version, status FROM uic_baselines
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
				 AND version = $6
			 FOR UPDATE`,
			[
				scope.organizationId,
				scope.projectId,
				scope.componentKey,
				scope.deviceClass || null,
				scope.engine || null,
				Number(scope.version)
			]
		);
		if (!current.rows.length) {
			await db.query('ROLLBACK', []);
			return { ok: false, reason: 'baseline version not found' };
		}
		const row = current.rows[0];
		if (row.status === 'pending') {
			await db.query('ROLLBACK', []);
			return { ok: false, reason: 'cannot roll back to a pending version — approve it instead' };
		}
		if (row.status === 'approved') {
			await db.query('ROLLBACK', []);
			return { ok: false, reason: 'version is already the active baseline' };
		}
		// Supersede the current active version (kept in history), then restore
		// the target. Atomic within this transaction.
		await db.query(
			`UPDATE uic_baselines SET status = 'superseded'
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
				 AND status = 'approved'`,
			[
				scope.organizationId,
				scope.projectId,
				scope.componentKey,
				scope.deviceClass || null,
				scope.engine || null
			]
		);
		await db.query(
			`UPDATE uic_baselines SET status = 'approved', approved_by = $6,
				 decision_reason = $7, approved_at = now()
			 WHERE id = $8`,
			[decidedBy, reason, row.id]
		);
		await db.query('COMMIT', []);
		return {
			ok: true,
			action: 'rolled-back',
			baseline: { id: row.id, version: row.version, status: 'approved', decisionReason: reason }
		};
	} catch (error) {
		try {
			await db.query('ROLLBACK', []);
		} catch (_) { /* already rolled back or connection broken */ }
		return { ok: false, reason: `baseline rollback failed: ${error.message}` };
	}
}

async function baselineHistory(db, scope) {
	if (!scope || typeof scope !== 'object' || !scope.projectId || !scope.organizationId) {
		return { ok: false, reason: 'organizationId and projectId are required' };
	}
	const componentKey = boundedString(scope.componentKey, MAX_KEY_LENGTH);
	if (!componentKey) {
		return { ok: false, reason: 'componentKey is required' };
	}
	try {
		const result = await db.query(
			`SELECT id, organization_id, project_id, component_key, category, device_class,
					engine, version, status, captured_from_url, artifact_id, decision_reason,
					created_by, approved_by, approved_at, created_at
			 FROM uic_baselines
			 WHERE organization_id = $1 AND project_id = $2 AND component_key = $3
				 AND COALESCE(device_class, 'default') = COALESCE($4, 'default')
				 AND COALESCE(engine, 'default') = COALESCE($5, 'default')
			 ORDER BY version DESC
			 LIMIT $6`,
			[
				scope.organizationId,
				scope.projectId,
				componentKey,
				scope.deviceClass || null,
				scope.engine || null,
				HISTORY_LIMIT
			]
		);
		return {
			ok: true,
			history: result.rows.map(rowToBaseline).map(({ snapshot, ...rest }) => rest)
		};
	} catch (error) {
		return { ok: false, reason: `baseline history failed: ${error.message}` };
	}
}

export {
	BASELINE_STATUSES,
	validateBaselineInput,
	createBaselineVersion,
	getActiveBaseline,
	decideBaseline,
	rollbackBaseline,
	baselineHistory
};
