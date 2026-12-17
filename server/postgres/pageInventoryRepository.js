/**
 * PostgreSQL persistence for the persistent page inventory (DAE F1, #24619).
 *
 * Follows the repository convention of auditRepository.js: tenant context is
 * trusted (set via RLS config on every client), URLs are pre-normalized by
 * server/qa/crawl.js normalizeUrl (single source of truth), and all writes
 * are bounded and best-effort at the CALLER level — the repository itself
 * reports errors normally; the QA engine wraps feed calls so an inventory
 * failure never fails a run.
 */
import { categorizeUrl, exclusionReason, INVENTORY_STATUSES, summarize } from '../qa/pageInventory.js';

const INVENTORY_SQL_STATUSES = INVENTORY_STATUSES;

function trustTenant({ organizationId, projectId }) {
	if (!organizationId || !projectId) throw new TypeError('Page inventory requires a trusted tenant context.');
	return { organizationId: String(organizationId).toLowerCase(), projectId: String(projectId).toLowerCase() };
}

const clampText = (value, max) => value == null ? null : String(value).slice(0, max);

export function createPostgresPageInventoryRepository({ pool, tenantContext } = {}) {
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

	/** Upsert one discovered URL (idempotent on (tenant, site_origin, url)). */
	async function upsertDiscovered({ siteOrigin, url, category, discoveredBy = 'crawl', sourceRunId = null }) {
		const { normalized, category: derived } = categorizeUrl(url, { origin: siteOrigin });
		if (!normalized) return null;
		const origin = siteOrigin ?? new URL(normalized).origin;
		const reason = exclusionReason(normalized);
		return withClient(async (client) => {
			const result = await client.query(`
				INSERT INTO page_inventory
					(organization_id, project_id, site_origin, url, category, status, exclusion_reason, discovered_by, source_run_id)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
				ON CONFLICT (organization_id, project_id, site_origin, url) DO UPDATE SET
					last_seen_at = now(),
					-- append new discovery sources to the bounded text column
					-- (a comma-joined list; a repeated source is not re-added)
					discovered_by = CASE
						WHEN page_inventory.discovered_by IS NULL THEN EXCLUDED.discovered_by
						WHEN EXCLUDED.discovered_by IS NULL THEN page_inventory.discovered_by
						WHEN page_inventory.discovered_by::text ILIKE '%' || EXCLUDED.discovered_by || '%' THEN page_inventory.discovered_by
						ELSE left(page_inventory.discovered_by || ',' || EXCLUDED.discovered_by, 100)
					END,
					category = COALESCE(EXCLUDED.category, page_inventory.category)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, origin, normalized,
					category ?? derived, reason ? 'excluded' : 'untested', reason,
					clampText(discoveredBy, 100), clampText(sourceRunId, 80)]);
			return result.rows[0] ?? null;
		});
	}

	/** Update a page's testing status (never un-excludes an excluded row). */
	async function markStatus({ siteOrigin, url, status, http = null, runId = null }) {
		if (!INVENTORY_SQL_STATUSES.includes(status)) throw new Error(`invalid inventory status: ${status}`);
		const testTimestamps = status === 'tested' || status === 'failed';
		return withClient(async (client) => {
			const result = await client.query(`
				UPDATE page_inventory SET
					status = CASE WHEN page_inventory.status = 'excluded' AND $4 <> 'excluded'
						THEN page_inventory.status ELSE $4 END,
					last_status_http = COALESCE($5, last_status_http),
					source_run_id = COALESCE($6, source_run_id),
					last_seen_at = now(),
					first_tested_at = CASE WHEN $4 IN ('tested','failed') THEN COALESCE(first_tested_at, now()) ELSE first_tested_at END,
					last_tested_at = CASE WHEN $4 IN ('tested','failed') THEN now() ELSE last_tested_at END
				WHERE organization_id = $1 AND project_id = $2 AND url = $3
					AND (site_origin = $7 OR $7 IS NULL)
				RETURNING *`,
				[tenant.organizationId, tenant.projectId, url, status, http, clampText(runId, 80), siteOrigin ?? null]);
			return result.rows[0] ?? null;
		});
	}

	/** Feed a batch of inventory records from a run (single transaction). */
	async function feed(records) {
		if (!Array.isArray(records) || records.length === 0) return { written: 0 };
		return withClient(async (client) => {
			let written = 0;
			for (const record of records.slice(0, 500)) {
				const { normalized, category } = categorizeUrl(record.url, { origin: record.siteOrigin });
				if (!normalized) continue;
				await client.query(`
					INSERT INTO page_inventory
						(organization_id, project_id, site_origin, url, category, status, exclusion_reason, discovered_by, source_run_id, last_status_http)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
					ON CONFLICT (organization_id, project_id, site_origin, url) DO UPDATE SET
						status = CASE WHEN page_inventory.status = 'excluded' AND EXCLUDED.status <> 'excluded'
							THEN page_inventory.status ELSE EXCLUDED.status END,
						exclusion_reason = COALESCE(EXCLUDED.exclusion_reason, page_inventory.exclusion_reason),
						last_status_http = COALESCE(EXCLUDED.last_status_http, page_inventory.last_status_http),
						source_run_id = COALESCE(EXCLUDED.source_run_id, page_inventory.source_run_id),
						last_seen_at = now(),
						first_tested_at = CASE WHEN EXCLUDED.status IN ('tested','failed') THEN COALESCE(page_inventory.first_tested_at, now()) ELSE page_inventory.first_tested_at END,
						last_tested_at = CASE WHEN EXCLUDED.status IN ('tested','failed') THEN now() ELSE page_inventory.last_tested_at END,
						category = COALESCE(EXCLUDED.category, page_inventory.category)
					RETURNING id`,
					[tenant.organizationId, tenant.projectId, record.siteOrigin ?? new URL(normalized).origin, normalized,
						record.category ?? category, record.status ?? 'untested',
						clampText(record.exclusionReason, 500), clampText(Array.isArray(record.discoveredBy) ? record.discoveredBy[0] : (record.discoveredBy ?? 'crawl'), 100),
						clampText(record.sourceRunId, 80), record.lastStatusHttp ?? null]);
				written += 1;
			}
			return { written };
		});
	}

	/** List inventory rows for a site (or all sites) — bounded, oldest discovery first. */
	async function list({ siteOrigin = null, status = null, category = null, limit = 200 } = {}) {
		return withClient(async (client) => {
			const result = await client.query(`
				SELECT url, site_origin, category, status, exclusion_reason, discovered_by,
					source_run_id, discovered_at, last_seen_at, first_tested_at, last_tested_at, last_status_http
				FROM page_inventory
				WHERE ($1::text IS NULL OR site_origin = $1)
					AND ($2::text IS NULL OR status = $2)
					AND ($3::text IS NULL OR category = $3)
				ORDER BY discovered_at ASC
				LIMIT GREATEST(1, LEAST($4, 1000))`,
				[siteOrigin, status, category, limit]);
			return result.rows;
		});
	}

	/** Honest coverage summary per site (or across all sites). */
	async function coverage({ siteOrigin = null } = {}) {
		const rows = await list({ siteOrigin, limit: 1000 });
		return { siteOrigin, records: rows.length, summary: summarize(rows) };
	}

	return { upsertDiscovered, markStatus, feed, list, coverage };
}
