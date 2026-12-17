/**
 * PostgreSQL bug repository (migration 020). Same contract as the local JSON
 * backend in bugService.js. Tenant-scoped via RLS set_config, mirroring
 * testCaseRepository.js.
 */
// Phase 12 (#22881): additive provenance columns (migration 058). All NULLable
// — hand-created bugs keep working unchanged; NULL means "not set", never
// fabricated. fingerprint mirrors the Phase 11 B local-JSON behavior.
const BUG_PROVENANCE_COLUMNS = [
	'fingerprint', 'priority', 'source_module', 'defect_category',
	'verification_status', 'duplicate_ref', 'occurrences',
	'first_detected_at', 'last_detected_at'
];

const BUG_COLUMNS = [
	'bug_number', 'title', 'description', 'severity', 'status', 'category',
	'expected', 'actual', 'steps', 'environment_id', 'environment_snapshot',
	'execution_level', 'linked_run_id', 'linked_test_case_id', 'evidence',
	'created_at', 'updated_at',
	...BUG_PROVENANCE_COLUMNS
];

function requireTenant(tenant) {
	if (!tenant?.organizationId || !tenant?.projectId) {
		throw new Error('A tenant context (organizationId, projectId) is required.');
	}
	return tenant;
}

function json(value) {
	return value === undefined || value === null ? null : JSON.stringify(value);
}

/** Coerce an ISO string / Date / epoch-ms to a timestamptz param (or NULL). */
function tsOrNull(value) {
	if (value === undefined || value === null || value === '') return null;
	if (value instanceof Date) return value.toISOString();
	const num = Number(value);
	if (Number.isFinite(num) && num > 0 && String(value).trim() === String(num)) {
		return new Date(num).toISOString();
	}
	return String(value);
}

/**
 * Shape + bound the occurrence list (append-only history, last 50, mirroring
 * the finding-side dedupe contract). Unknown shapes are dropped, never
 * fabricated.
 */
function normalizeOccurrences(list) {
	if (!Array.isArray(list)) return [];
	const out = [];
	for (const entry of list.slice(-50)) {
		if (!entry || typeof entry !== 'object') continue;
		const occurrence = {
			findingId: typeof entry.findingId === 'string' ? entry.findingId.slice(0, 128) : undefined,
			runId: typeof entry.runId === 'string' ? entry.runId.slice(0, 128) : undefined,
			ts: tsOrNull(entry.ts) ?? undefined,
			matchedOn: Array.isArray(entry.matchedOn)
				? entry.matchedOn.map(key => String(key).slice(0, 32)).filter(Boolean).slice(0, 4)
				: undefined,
			bugNumber: typeof entry.bugNumber === 'string' ? entry.bugNumber.slice(0, 16) : undefined
		};
		out.push(occurrence);
	}
	return out;
}

export function createPostgresBugRepository(pool, { tenantContext } = {}) {
	/**
	 * Append one occurrence to a bug's history WITHOUT touching any other field
	 * (status, severity, priority, assignment untouched — pure append, spec §7:
	 * never auto-delete/overwrite/merge). Fails soft (returns null) when the bug
	 * or the append's INSERT fails.
	 */
	async function appendOccurrenceTo(tenant, bugNumber, occurrence) {
		const resolved = requireTenant(tenant ?? tenantContext);
		const client = await pool.connect();
		try {
			await client.query('BEGIN');
			await withTenant(client, resolved);
			const current = await client.query(
				`SELECT occurrences, last_detected_at FROM bugs WHERE bug_number = $1 AND organization_id = $2 AND project_id = $3 FOR UPDATE`,
				[String(bugNumber), resolved.organizationId, resolved.projectId]
			);
			const row = current.rows[0];
			if (!row) { await client.query('ROLLBACK'); return null; }
			const next = normalizeOccurrences([...(row.occurrences ?? []), occurrence]);
			const ts = tsOrNull(occurrence?.ts);
			const result = await client.query(
				`UPDATE bugs SET occurrences = $1::jsonb, last_detected_at = COALESCE($2, last_detected_at), updated_at = now()
				 WHERE bug_number = $3 AND organization_id = $4 AND project_id = $5 RETURNING ${BUG_COLUMNS.join(', ')}`,
				[json(next), ts, String(bugNumber), resolved.organizationId, resolved.projectId]
			);
			await client.query('COMMIT');
			return rowToBug(result.rows[0]);
		} catch (error) {
			await client.query('ROLLBACK').catch(() => {});
			throw error;
		} finally {
			client.release();
		}
	}

	async function withTenant(client, tenant) {
		const resolved = requireTenant(tenant);
		await client.query("SELECT set_config('qase.organization_id', $1, true)", [resolved.organizationId]);
		await client.query("SELECT set_config('qase.project_id', $1, true)", [resolved.projectId]);
	}

	/** Next BUG-XXXX number inside the tenant. */
	async function nextBugNumber(client, tenant) {
		const result = await client.query(
			`SELECT bug_number FROM bugs
			 WHERE organization_id = $1 AND project_id = $2
			   AND bug_number ~ '^BUG-[0-9]+$'`,
			[tenant.organizationId, tenant.projectId]
		);
		let max = 0;
		for (const row of result.rows) {
			max = Math.max(max, Number(row.bug_number.slice(4)));
		}
		return `BUG-${String(max + 1).padStart(4, '0')}`;
	}

	function rowToBug(row) {
		if (!row) return null;
		return {
			id: row.id,
			bugNumber: row.bug_number,
			title: row.title,
			description: row.description,
			severity: row.severity,
			status: row.status,
			category: row.category,
			expected: row.expected,
			actual: row.actual,
			steps: row.steps ?? [],
			environmentId: row.environment_id,
			environmentSnapshot: row.environment_snapshot,
			executionLevel: row.execution_level,
			linkedRunId: row.linked_run_id,
			linkedTestCaseId: row.linked_test_case_id,
			evidence: row.evidence ?? [],
			// Phase 12 (#22881) provenance — additive, nullable.
			fingerprint: row.fingerprint ?? null,
			priority: row.priority ?? null,
			sourceModule: row.source_module ?? null,
			defectCategory: row.defect_category ?? null,
			verificationStatus: row.verification_status ?? null,
			duplicateRef: row.duplicate_ref ?? null,
			occurrences: row.occurrences ?? [],
			firstDetectedAt: row.first_detected_at?.toISOString?.() ?? row.first_detected_at ?? null,
			lastDetectedAt: row.last_detected_at?.toISOString?.() ?? row.last_detected_at ?? null,
			createdAt: row.created_at?.toISOString?.() ?? row.created_at ?? null,
			updatedAt: row.updated_at?.toISOString?.() ?? row.updated_at ?? null
		};
	}

	return {
		async list(tenant, filters = {}) {
			const resolved = requireTenant(tenant ?? tenantContext);
			const client = await pool.connect();
			try {
				await withTenant(client, resolved);
				const clauses = [];
				const params = [];
				if (filters.search) {
					params.push(`%${String(filters.search).toLowerCase()}%`);
					clauses.push(`(lower(bug_number) LIKE $1 OR lower(title) LIKE $1)`);
				}
				if (filters.status) {
					params.push(String(filters.status).toLowerCase());
					clauses.push(`status = $${params.length}`);
				}
				if (filters.severity) {
					params.push(String(filters.severity).toLowerCase());
					clauses.push(`severity = $${params.length}`);
				}
				if (filters.environmentId) {
					params.push(String(filters.environmentId));
					clauses.push(`environment_id = $${params.length}`);
				}
				// Phase 12 (#22881): priority is a first-class filter, separate
				// from severity. Hand-created bugs without a priority never match
				// (SQL NULL != anything) — honest, not fabricated.
				if (filters.priority) {
					params.push(String(filters.priority).toLowerCase());
					clauses.push(`priority = $${params.length}`);
				}
				if (filters.fingerprint) {
					params.push(String(filters.fingerprint));
					clauses.push(`fingerprint = $${params.length}`);
				}
				// Phase 12 (#22884): per-run report surface — only this run's
				// confirmed bugs (the review-confirm linkage).
				if (filters.linkedRunId) {
					params.push(String(filters.linkedRunId));
					clauses.push(`linked_run_id = $${params.length}`);
				}
				const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
				const result = await client.query(
					`SELECT ${BUG_COLUMNS.join(', ')} FROM bugs ${where}
					 ORDER BY bug_number`,
					params
				);
				return result.rows.map(rowToBug);
			} finally {
				client.release();
			}
		},
		async get(tenant, bugNumber) {
			const resolved = requireTenant(tenant ?? tenantContext);
			const client = await pool.connect();
			try {
				await withTenant(client, resolved);
				const result = await client.query(
					`SELECT ${BUG_COLUMNS.join(', ')} FROM bugs WHERE bug_number = $1`,
					[String(bugNumber)]
				);
				return rowToBug(result.rows[0] ?? null);
			} finally {
				client.release();
			}
		},
		async create(tenant, input) {
			const resolved = requireTenant(tenant ?? tenantContext);
			const client = await pool.connect();
			try {
				await withTenant(client, resolved);
			const bugNumber = await nextBugNumber(client, resolved);
			const result = await client.query(
				`INSERT INTO bugs (bug_number, title, description, severity, status, category,
					expected, actual, steps, environment_id, environment_snapshot,
					execution_level, linked_run_id, linked_test_case_id, evidence,
					fingerprint, priority, source_module, defect_category,
					verification_status, duplicate_ref, occurrences,
					first_detected_at, last_detected_at)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11::jsonb,$12,$13,$14,$15::jsonb,
					$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23,$24)
				 RETURNING ${BUG_COLUMNS.join(', ')}`,
				[
					bugNumber,
					input.title,
					input.description ?? null,
					input.severity ?? 'medium',
					input.status ?? 'open',
					input.category ?? null,
					input.expected ?? null,
					input.actual ?? null,
					json(input.steps ?? []),
					input.environmentId ?? null,
					json(input.environmentSnapshot),
					input.executionLevel ?? null,
					input.linkedRunId ?? null,
					input.linkedTestCaseId ?? null,
					json(input.evidence ?? []),
					// Phase 12 (#22881) provenance: additive, caller-supplied only.
					input.fingerprint ?? null,
					// Priority default is 'requires-review' at the SQL level; the
					// repository passes the caller's value (undefined → SQL
					// default applies because the param is DEFAULT'd, but the
					// INSERT lists it — so normalize undefined → 'requires-review').
					input.priority ?? 'requires-review',
					input.sourceModule ?? null,
					input.defectCategory ?? null,
					input.verificationStatus ?? null,
					json(input.duplicateRef),
					json(normalizeOccurrences(input.occurrences)),
					tsOrNull(input.firstDetectedAt),
					tsOrNull(input.lastDetectedAt)
				]
			);
			return rowToBug(result.rows[0]);
			} finally {
				client.release();
			}
		},
		async update(tenant, bugNumber, patch) {
			const resolved = requireTenant(tenant ?? tenantContext);
			const client = await pool.connect();
			try {
				await withTenant(client, resolved);
				const sets = [];
				const params = [];
				const push = (column, value) => {
					params.push(value);
					sets.push(`${column} = $${params.length}`);
				};
				if (patch.title !== undefined) push('title', patch.title);
				if (patch.description !== undefined) push('description', patch.description);
				if (patch.severity !== undefined) push('severity', String(patch.severity).toLowerCase());
				if (patch.status !== undefined) push('status', String(patch.status).toLowerCase());
				if (patch.category !== undefined) push('category', patch.category);
				if (patch.expected !== undefined) push('expected', patch.expected);
				if (patch.actual !== undefined) push('actual', patch.actual);
				if (patch.steps !== undefined) { params.push(json(patch.steps)); sets.push(`steps = $${params.length}::jsonb`); }
				// Phase 12 (#22881): additive provenance fields are updatable
				// (review workflow sets priority, duplicate refs, detected-at
				// range), fingerprint preserved — PATCH never erases the dedupe
				// key (mirror of the local backend's guard).
				if (patch.priority !== undefined) push('priority', String(patch.priority).toLowerCase());
				if (patch.sourceModule !== undefined) push('source_module', patch.sourceModule);
				if (patch.defectCategory !== undefined) push('defect_category', patch.defectCategory);
				if (patch.verificationStatus !== undefined) push('verification_status', patch.verificationStatus);
				if (patch.duplicateRef !== undefined) { params.push(json(patch.duplicateRef)); sets.push(`duplicate_ref = $${params.length}::jsonb`); }
				// Occurrences are APPEND-ONLY: the repository accepts the full
				// new array (already merged by the caller via
				// appendBugOccurrence), but never shrinks below what exists.
				if (patch.occurrences !== undefined) {
					const current = await client.query(
						'SELECT jsonb_array_length(occurrences) AS count FROM bugs WHERE bug_number = $1',
						[String(bugNumber)]
					);
					const existing = Number(current.rows[0]?.count ?? 0);
					const next = normalizeOccurrences(patch.occurrences);
					if (next.length < existing) {
						throw new Error('Bug occurrences are append-only — a PATCH may not shrink the occurrence history.');
					}
					params.push(json(next)); sets.push(`occurrences = $${params.length}::jsonb`);
				}
				if (patch.firstDetectedAt !== undefined) { params.push(tsOrNull(patch.firstDetectedAt)); sets.push(`first_detected_at = $${params.length}`); }
				if (patch.lastDetectedAt !== undefined) { params.push(tsOrNull(patch.lastDetectedAt)); sets.push(`last_detected_at = $${params.length}`); }
				if (patch.fingerprint !== undefined) push('fingerprint', patch.fingerprint);
				params.push(new Date().toISOString());
				sets.push(`updated_at = $${params.length}`);
				params.push(String(bugNumber));
				const result = await client.query(
					`UPDATE bugs SET ${sets.join(', ')} WHERE bug_number = $${params.length}
					 RETURNING ${BUG_COLUMNS.join(', ')}`,
					params
				);
				return rowToBug(result.rows[0] ?? null);
			} finally {
				client.release();
			}
		},
		async remove(tenant, bugNumber) {
			const resolved = requireTenant(tenant ?? tenantContext);
			const client = await pool.connect();
			try {
				await withTenant(client, resolved);
				const result = await client.query(
					`DELETE FROM bugs WHERE bug_number = $1 RETURNING ${BUG_COLUMNS.join(', ')}`,
					[String(bugNumber)]
				);
				return rowToBug(result.rows[0] ?? null);
			} finally {
				client.release();
			}
		},
		// Phase 12 (#22881): append-only occurrence history on the bug side.
		async appendOccurrence(tenant, bugNumber, occurrence) {
			return appendOccurrenceTo(tenant, bugNumber, occurrence);
		}
	};
}
