/**
 * PostgreSQL test-case repository (migration 017). Same contract as the local
 * JSON backend in testCaseService.js. Tenant-scoped via RLS set_config, mirroring
 * environmentRepository.js.
 */
import { randomUUID } from 'node:crypto';

const CASE_COLUMNS = [
	'case_number', 'title', 'description', 'steps', 'expected', 'tags', 'environment_ids', 'deleted',
	'source', 'source_run_id', 'source_url', 'review_status', 'reviewed_by', 'reviewed_at', 'review_note', 'dom_target', 'last_execution',
	// P13-4 (#24992, migration 088): generation-context columns.
	'browser_channel', 'browser_version', 'dom_module', 'generation_source'
];

function requireTenant(tenant) {
	if (!tenant?.organizationId || !tenant?.projectId) {
		throw new Error('A tenant context (organizationId, projectId) is required.');
	}
	return tenant;
}

export function createPostgresTestCaseRepository(pool, { tenantContext } = {}) {
	async function withTenant(client, tenant) {
		const resolved = requireTenant(tenant);
		await client.query("SELECT set_config('qase.organization_id', $1, true)", [resolved.organizationId]);
		await client.query("SELECT set_config('qase.project_id', $1, true)", [resolved.projectId]);
	}

	async function transaction(tenant, work) {
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await withTenant(client, tenant);
			const result = await work(client);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK').catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	/** Next TC-XXXX number inside the tenant. */
	async function nextCaseNumber(client, tenant) {
		const result = await client.query(
			`SELECT case_number FROM test_cases
			 WHERE organization_id = $1 AND project_id = $2
			   AND case_number ~ '^TC-[0-9]+$'`,
			[tenant.organizationId, tenant.projectId]
		);
		let max = 0;
		for (const row of result.rows) {
			max = Math.max(max, Number(row.case_number.slice(3)));
		}
		return `TC-${String(max + 1).padStart(4, '0')}`;
	}

	return {
		async list(tenant, filters = {}) {
			const resolved = requireTenant(tenant ?? tenantContext);
			return transaction(resolved, async client => {
				const clauses = ['deleted = false'];
				const params = [resolved.organizationId, resolved.projectId];
				if (filters.search) {
					params.push(`%${String(filters.search).toLowerCase()}%`);
					clauses.push(`(lower(case_number) LIKE $3 OR lower(title) LIKE $3)`);
				}
				if (filters.tag) {
					params.push(String(filters.tag).toLowerCase());
					clauses.push(`$${params.length} = ANY(tags)`);
				}
				if (filters.anyTags) {
					params.push(filters.anyTags);
					clauses.push(`tags && $${params.length}::text[]`);
				}
				if (filters.environmentId) {
					params.push(String(filters.environmentId));
					clauses.push(`$${params.length} = ANY(environment_ids)`);
				}
				if (filters.source) {
					params.push(String(filters.source));
					clauses.push(`source = $${params.length}`);
				}
				if (filters.sourceRunId) {
					params.push(String(filters.sourceRunId));
					clauses.push(`source_run_id = $${params.length}`);
				}
				if (filters.reviewStatus) {
					params.push(String(filters.reviewStatus));
					clauses.push(`review_status = $${params.length}`);
				}
				// P13-4 (#24992, migration 088): generation-context filters.
				if (filters.browserChannel) {
					params.push(String(filters.browserChannel));
					clauses.push(`browser_channel = $${params.length}`);
				}
				if (filters.domModule) {
					params.push(String(filters.domModule));
					clauses.push(`dom_module = $${params.length}`);
				}
				if (filters.generationSource) {
					params.push(String(filters.generationSource));
					clauses.push(`generation_source = $${params.length}`);
				}
				const result = await client.query(
					`SELECT * FROM test_cases
					 WHERE organization_id = $1 AND project_id = $2 AND ${clauses.join(' AND ')}
					 ORDER BY case_number ASC`,
					params
				);
				return result.rows;
			});
		},
		async get(tenant, caseNumber) {
			const resolved = requireTenant(tenant ?? tenantContext);
			return transaction(resolved, async client => {
				const result = await client.query(
					'SELECT * FROM test_cases WHERE organization_id = $1 AND project_id = $2 AND case_number = $3 AND deleted = false',
					[resolved.organizationId, resolved.projectId, String(caseNumber)]
				);
				return result.rows[0] ?? null;
			});
		},
		async create(tenant, input) {
			const resolved = requireTenant(tenant ?? tenantContext);
			return transaction(resolved, async client => {
				await client.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [resolved.organizationId, resolved.projectId]);
				const caseNumber = await nextCaseNumber(client, resolved);
				const params = [randomUUID(), resolved.organizationId, resolved.projectId, caseNumber,
					input.title, input.description ?? null,
					JSON.stringify(input.steps ?? []), input.expected ?? null,
					input.tags ?? [], input.environmentIds ?? [],
					input.source === 'auto' ? 'auto' : 'manual',
					input.sourceRunId ?? null, input.sourceUrl ?? null,
					input.generation ? JSON.stringify(input.generation) : null,
					input.reviewStatus ?? 'approved', input.reviewedBy ?? null,
					input.reviewedAt ?? null, input.reviewNote ?? null,
					input.domTarget ? JSON.stringify(input.domTarget) : null,
					// P13-4 (#24992, migration 088): generation context (null for
					// manual cases; values whitelisted app-side).
					input.browserChannel ?? null, input.browserVersion ?? null,
					input.domModule ?? null, input.generationSource ?? null];
				const result = await client.query(
					`INSERT INTO test_cases (id, organization_id, project_id, case_number, title, description, steps, expected, tags, environment_ids, source, source_run_id, source_url, generation, review_status, reviewed_by, reviewed_at, review_note, dom_target, browser_channel, browser_version, dom_module, generation_source)
					 VALUES (${params.map((_, i) => `$${i + 1}`).join(', ')})
					 RETURNING *`,
					params
				);
				return result.rows[0];
			});
		},
		async update(tenant, caseNumber, patch) {
			const resolved = requireTenant(tenant ?? tenantContext);
			return transaction(resolved, async client => {
				const assignments = [];
				const params = [resolved.organizationId, resolved.projectId, String(caseNumber)];
				const push = (column, value) => {
					params.push(value);
					assignments.push(`${column} = $${params.length}`);
				};
				if (patch.generation) push('generation', JSON.stringify(patch.generation));
				if (patch.title !== undefined) push('title', patch.title);
				if (patch.description !== undefined) push('description', patch.description);
				if (patch.expected !== undefined) push('expected', patch.expected);
				if (patch.steps !== undefined) push('steps', JSON.stringify(patch.steps));
				if (patch.tags !== undefined) push('tags', patch.tags);
				// Review lifecycle (migration 050): status + reviewer + note.
				if (patch.reviewStatus !== undefined) push('review_status', patch.reviewStatus);
				if (patch.reviewedBy !== undefined) push('reviewed_by', patch.reviewedBy);
				if (patch.reviewedAt !== undefined) push('reviewed_at', patch.reviewedAt);
				if (patch.reviewNote !== undefined) push('review_note', patch.reviewNote);
				if (patch.domTarget !== undefined) push('dom_target', patch.domTarget ? JSON.stringify(patch.domTarget) : null);
				// UCB-10 (#24469, migration 071): last stamped execution record.
				if (patch.lastExecution !== undefined) push('last_execution', patch.lastExecution ? JSON.stringify(patch.lastExecution) : null);
				// P13-4 (#24992, migration 088): generation-context updates
				// (server-stamped only — the public PATCH deletes these keys).
				if (patch.browserChannel !== undefined) push('browser_channel', patch.browserChannel);
				if (patch.browserVersion !== undefined) push('browser_version', patch.browserVersion);
				if (patch.domModule !== undefined) push('dom_module', patch.domModule);
				if (patch.generationSource !== undefined) push('generation_source', patch.generationSource);
				if (Array.isArray(patch.addEnvironmentIds) || Array.isArray(patch.removeEnvironmentIds)) {
					const additions = patch.addEnvironmentIds ?? [];
					const removals = patch.removeEnvironmentIds ?? [];
					params.push(additions, removals);
					assignments.push(`environment_ids = (
						SELECT COALESCE(array_agg(DISTINCT env_id), '{}')
						FROM (
							SELECT UNNEST(environment_ids) AS env_id FROM test_cases
							WHERE organization_id = $1 AND project_id = $2 AND case_number = $3
							UNION SELECT UNNEST($${params.length - 1}::text[])
							EXCEPT SELECT UNNEST($${params.length}::text[])
						) combined
					)`);
				}
				push('updated_at', new Date());
				let versionClause = '';
				if (patch.previousVersion !== undefined) {
					params.push(patch.previousVersion);
					versionClause = " AND (generation->>'version')::int = $" + params.length;
				}
				const result = await client.query(
					`UPDATE test_cases SET ${assignments.join(', ')}
					 WHERE organization_id = $1 AND project_id = $2 AND case_number = $3 AND deleted = false${versionClause}
					 RETURNING *`,
					params
				);
				if (patch.previousVersion !== undefined && !result.rows.length) throw Object.assign(new Error('Case changed during review. Refresh the case.'), {code:'QASE_TESTCASE_INVALID'});
				return result.rows[0] ?? null;
			});
		},
		async remove(tenant, caseNumber) {
			const resolved = requireTenant(tenant ?? tenantContext);
			return transaction(resolved, async client => {
				const result = await client.query(
					`UPDATE test_cases SET deleted = true, updated_at = CURRENT_TIMESTAMP
					 WHERE organization_id = $1 AND project_id = $2 AND case_number = $3 AND deleted = false
					 RETURNING *`,
					[resolved.organizationId, resolved.projectId, String(caseNumber)]
				);
				return result.rows[0] ?? null;
			});
		}
	};
}
