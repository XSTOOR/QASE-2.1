/**
 * PostgreSQL persistence for security tier grants (DAE F10, #24687).
 *
 * Same convention as pageInventoryRepository.js / auditRepository.js: the
 * tenant context is TRUSTED (RLS set_config on every borrowed client), all
 * queries parameterized. The table (migration 077) is append-only by
 * convention: a revocation is a NEW row (revoked_at set) plus the prior
 * active row being marked revoked — grant history is never deleted.
 */
const TIERS = Object.freeze(['passive', 'active', 'restricted']);

function trustTenant({ organizationId, projectId }) {
	if (!organizationId || !projectId) throw new TypeError('Security tier grants require a trusted tenant context.');
	return { organizationId: String(organizationId).toLowerCase(), projectId: String(projectId).toLowerCase() };
}

const clampText = (value, max) => value == null ? null : String(value).slice(0, max);

const rowToGrant = row => row && {
	id: Number(row.id),
	tier: row.tier,
	siteOrigin: row.site_origin,
	approvedBy: row.approved_by,
	approvedAt: row.approved_at?.toISOString?.() ?? row.approved_at ?? null,
	notes: row.notes ?? null,
	accountA: row.account_a ?? null,
	accountB: row.account_b ?? null,
	revokedAt: row.revoked_at?.toISOString?.() ?? row.revoked_at ?? null,
	revokedBy: row.revoked_by ?? null,
	source: row.source
};

export function createPostgresSecurityGrantRepository({ pool, tenantContext } = {}) {
	if (!pool || typeof pool.connect !== 'function') throw new TypeError('A PostgreSQL pool with connect() is required.');
	const tenant = trustTenant(tenantContext);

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

	/** Record an approval. Idempotent: an identical ACTIVE grant is returned as-is. */
	async function approve({ tier, siteOrigin = '*', approvedBy, notes = null, accountA = null, accountB = null, source = 'api' }) {
		if (!TIERS.includes(tier)) throw new TypeError(`Unknown security tier '${String(tier)}'.`);
		if (typeof approvedBy !== 'string' || !approvedBy.trim()) throw new TypeError('approvedBy is required.');
		if (tier === 'restricted' && (!accountA || !accountB)) throw new TypeError('The restricted tier requires two named test accounts.');
		if (tier === 'restricted') {
			const validA = typeof accountA === 'string' && accountA.trim();
			const validB = typeof accountB === 'string' && accountB.trim();
			if (!validA || !validB) throw new TypeError('The restricted tier requires two non-empty named test accounts.');
			if (accountA === accountB) throw new TypeError('The restricted tier requires two DIFFERENT test accounts.');
		}
		return withClient(async (client) => {
			// Idempotence: an identical active grant is returned unchanged.
			const existing = await client.query(`
				SELECT * FROM security_tier_grants
				WHERE organization_id = $1 AND project_id = $2
					AND tier = $3 AND site_origin = $4
					AND approved_by = $5 AND revoked_at IS NULL
				ORDER BY approved_at DESC LIMIT 1`,
				[tenant.organizationId, tenant.projectId, tier, siteOrigin, approvedBy]);
			if (existing.rows.length) return rowToGrant(existing.rows[0]);
			const result = await client.query(`
				INSERT INTO security_tier_grants
					(organization_id, project_id, tier, site_origin, approved_by, notes, account_a, account_b, source)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, tier, siteOrigin,
					approvedBy, clampText(notes, 2000), clampText(accountA, 320), clampText(accountB, 320), source]);
			return rowToGrant(result.rows[0]);
		});
	}

	/** Revoke the LATEST active grant for a tier (and origin). History stays. */
	async function revoke({ tier, siteOrigin = '*', revokedBy }) {
		if (!TIERS.includes(tier)) throw new TypeError(`Unknown security tier '${String(tier)}'.`);
		if (typeof revokedBy !== 'string' || !revokedBy.trim()) throw new TypeError('revokedBy is required.');
		return withClient(async (client) => {
			const result = await client.query(`
				UPDATE security_tier_grants SET revoked_at = now(), revoked_by = $5
				WHERE id = (
					SELECT id FROM security_tier_grants
					WHERE organization_id = $1 AND project_id = $2
						AND tier = $3 AND site_origin = $4 AND revoked_at IS NULL
					ORDER BY approved_at DESC LIMIT 1
				)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, tier, siteOrigin, revokedBy]);
			return result.rows[0] ? rowToGrant(result.rows[0]) : null;
		});
	}

	/** The effective ACTIVE grant for a tier (latest approval, origin-specific first, then '*'). */
	async function activeGrant({ tier, siteOrigin = null }) {
		if (!TIERS.includes(tier)) return null;
		return withClient(async (client) => {
			const params = [tenant.organizationId, tenant.projectId, tier];
			const originFilter = siteOrigin ? 'AND site_origin = $4' : "AND site_origin = '*'";
			if (siteOrigin) params.push(siteOrigin);
			const result = await client.query(`
				SELECT * FROM security_tier_grants
				WHERE organization_id = $1 AND project_id = $2 AND tier = $3
					AND revoked_at IS NULL AND ${originFilter}
				ORDER BY approved_at DESC LIMIT 1`, params);
			if (result.rows.length) return rowToGrant(result.rows[0]);
			if (!siteOrigin) return null;
			// Origin-specific miss → fall back to the project-wide grant.
			const wildcard = await client.query(`
				SELECT * FROM security_tier_grants
				WHERE organization_id = $1 AND project_id = $2 AND tier = $3
					AND site_origin = '*' AND revoked_at IS NULL
				ORDER BY approved_at DESC LIMIT 1`,
				[tenant.organizationId, tenant.projectId, tier]);
			return wildcard.rows.length ? rowToGrant(wildcard.rows[0]) : null;
		});
	}

	/** Full audit trail (approvals + revocations), newest first, bounded. */
	async function history({ tier = null, limit = 100 } = {}) {
		return withClient(async (client) => {
			const params = [tenant.organizationId, tenant.projectId];
			let filter = '';
			if (tier) { if (!TIERS.includes(tier)) throw new TypeError(`Unknown security tier '${String(tier)}'.`); params.push(tier); filter = 'AND tier = $3'; }
			params.push(Math.max(1, Math.min(500, Math.floor(Number(limit) || 100))));
			const result = await client.query(`
				SELECT * FROM security_tier_grants
				WHERE organization_id = $1 AND project_id = $2 ${filter}
				ORDER BY approved_at DESC LIMIT $${params.length}`, params);
			return result.rows.map(rowToGrant);
		});
	}

	return { approve, revoke, activeGrant, history, TIERS: [...TIERS] };
}
