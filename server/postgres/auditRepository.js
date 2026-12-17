/**
 * PostgreSQL persistence for the append-only audit log (Phase 14 §3.8,
 * ticket #22766). Companion to server/security/auditLog.js — the in-process
 * audit log hands frozen records to the sink implemented here.
 *
 * Insert-only: this repository never issues UPDATE or DELETE on audit_log.
 * Records are already redacted before they arrive (auditLog.buildAuditRecord
 * enforces that); the repository additionally clamps text lengths to the
 * migration's CHECK constraints so a malformed record degrades to a safe
 * insert error, never unredacted persistence.
 */

const UNTRUSTED_CONTEXT_KEYS = ['body', 'headers', 'params', 'query', 'request', 'tenant', 'tenantId'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function trustedTenantContext(value) {
	if (!value || typeof value !== 'object' || !Object.isFrozen(value)) {
		throw new TypeError('Audit storage requires a frozen trusted tenant context.');
	}
	for (const key of UNTRUSTED_CONTEXT_KEYS) {
		if (Object.hasOwn(value, key)) {
			throw new TypeError('Audit storage rejects request-supplied tenant context.');
		}
	}
	return Object.freeze({
		organizationId: String(value.organizationId ?? '').toLowerCase(),
		projectId: String(value.projectId ?? '').toLowerCase(),
	});
}

function clamp(value, max) {
	return value == null ? null : String(value).slice(0, max);
}

/**
 * Creates the audit-log sink + query surface.
 *
 * `sink(record)` — used by createAuditLog — inserts one row; never throws
 * into the request path (the in-process log records the failure).
 * `listAuditRecords` — newest-first read with the same filters the local
 * log exposes, for the admin audit view.
 */
export function createPostgresAuditRepository({ pool, tenantContext } = {}) {
	if (!pool || typeof pool.connect !== 'function') {
		throw new TypeError('A PostgreSQL pool with connect() is required.');
	}
	const tenant = trustedTenantContext(tenantContext);

	async function withClient(work) {
		const client = await pool.connect();
		try {
			await client.query(
				"SELECT set_config('qase.organization_id', $1, true), set_config('qase.project_id', $2, true)",
				[tenant.organizationId, tenant.projectId]
			);
			return await work(client);
		} finally {
			client.release();
		}
	}

	return {
		version: '1.0.0',
		sink(record) {
			return withClient(async client => {
				await client.query(
					`INSERT INTO audit_log
						(user_id, project_id, category, operation, resource_type, resource_id,
						 outcome, authorization_decision, detail, organization_id)
						VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10)`,
					[
						clamp(record?.userId, 128),
						clamp(record?.projectId, 128),
						clamp(record?.category, 64),
						clamp(record?.operation, 128),
						clamp(record?.resourceType, 64),
						clamp(record?.resourceId, 256),
						clamp(record?.outcome, 32),
						clamp(record?.authorizationDecision, 256),
						JSON.stringify(record?.detail ?? {}),
						tenant.organizationId,
					]
				);
			});
		},
		listAuditRecords({ limit = 100, category = null, userId = null, projectId = null } = {}) {
			const bounded = Math.min(Math.max(1, Number(limit) || 100), 500);
			const clauses = [];
			const params = [];
			if (category) { params.push(clamp(category, 64)); clauses.push(`category = $${params.length}`); }
			if (userId) { params.push(clamp(userId, 128)); clauses.push(`user_id = $${params.length}`); }
			if (projectId) { params.push(clamp(projectId, 128)); clauses.push(`project_id = $${params.length}`); }
			const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
			return withClient(async client => {
				const result = await client.query(
					`SELECT id, recorded_at, user_id, project_id, category, operation,
						 resource_type, resource_id, outcome, authorization_decision, detail
					FROM audit_log ${where}
					ORDER BY recorded_at DESC
					LIMIT ${bounded}`,
					params
				);
				return result.rows.map(row => ({
					auditId: row.id,
					at: row.recorded_at,
					userId: row.user_id,
					projectId: row.project_id,
					category: row.category,
					operation: row.operation,
					resourceType: row.resource_type,
					resourceId: row.resource_id,
					outcome: row.outcome,
					authorizationDecision: row.authorization_decision,
					detail: row.detail ?? {},
				}));
			});
		},
	};
}
