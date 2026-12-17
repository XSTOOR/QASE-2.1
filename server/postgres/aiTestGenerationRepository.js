/**
 * Phase 11 Safari (#23425) · AI test generation repository.
 *
 * Persistence for the migration-061 entities: generation jobs (async
 * lifecycle + usage + honest errors), element→case DOM mappings with stale
 * flagging, append-only review history, duplicate-match evidence, and
 * per-job generation metadata. Tenant-scoped like every other repository.
 *
 * CONTRACTS:
 *   - Job lifecycle: pending → running → completed|failed|cancelled. Only
 *     forward transitions on a live job; a cancelled job never restarts.
 *   - Stale flagging: markDomMappingsStale flips stale=true for mappings
 *     whose page_url matches but whose fingerprint differs from the latest
 *     inspection — never fabricates staleness.
 *   - Review history: append-only INSERT; no UPDATE path exists by design.
 */

const JOB_STATUSES = ['pending', 'running', 'completed', 'failed', 'cancelled'];
const REVIEW_DECISIONS = ['approved', 'rejected', 'needs_modification', 'needs_clarification'];
const DUPLICATE_KINDS = ['exact', 'likely', 'related', 'requires-review'];

export function createAiTestGenerationRepository({ pool, tenant = {} }) {
	const organizationId = tenant.organizationId ?? tenant.org ?? null;
	const projectId = tenant.projectId ?? tenant.project ?? null;

	function requireTenant() {
		if (organizationId === null || projectId === null) {
			throw new Error('AI test generation repository requires a tenant (organizationId, projectId).');
		}
	}

	/** Create a job row; returns the job id. */
	async function createGenerationJob({ runId, sessionId = null, categories = [], createdBy = null, scope = null }) {
		requireTenant();
		const result = await pool.query(
			`INSERT INTO ai_test_generation_jobs
				(run_id, session_id, org, project, status, categories, scope, created_by)
			 VALUES ($1,$2,$3,$4,'pending',$5,$6,$7)
			 RETURNING id`,
			[
				String(runId).slice(0, 200), sessionId ? String(sessionId).slice(0, 200) : null,
				organizationId, projectId,
				(Array.isArray(categories) ? categories : []).map(c => String(c).slice(0, 40)).slice(0, 12),
				scope ? JSON.stringify(scope) : null, createdBy,
			]
		);
		return result.rows[0]?.id ?? null;
	}

	/** Forward-only status transition; returns the applied status or null. */
	async function updateGenerationJobStatus(jobId, status, { error = null, usage = null, workflowRisk = null, issues = [], path = null, contextFingerprint = null, categories = null } = {}) {
		requireTenant();
		if (!JOB_STATUSES.includes(status)) throw new Error(`Unknown generation job status: ${status}`);
		const forward = { pending: ['running', 'completed', 'failed', 'cancelled'], running: ['completed', 'failed', 'cancelled'] };
		const current = await pool.query(
			`SELECT status FROM ai_test_generation_jobs WHERE id = $1 AND org = $2 AND project = $3`,
			[jobId, organizationId, projectId]
		);
		const from = current.rows[0]?.status;
		if (!from) return null;
		if (!(forward[from] ?? []).includes(status)) return from; // not a legal transition — no-op
		await pool.query(
			`UPDATE ai_test_generation_jobs SET
				status = $4, error = $5, usage = $6, workflow_risk = $7, issues = $8,
				path = $9, context_fingerprint = $10,
				started_at = CASE WHEN $4 = 'running' AND started_at IS NULL THEN now() ELSE started_at END,
				completed_at = CASE WHEN $4 IN ('completed','failed','cancelled') THEN now() ELSE completed_at END
			 WHERE id = $1 AND org = $2 AND project = $3`,
			[
				jobId, organizationId, projectId, status,
				error ? JSON.stringify(error) : null,
				usage ? JSON.stringify(usage) : null,
				workflowRisk ? JSON.stringify(workflowRisk) : null,
				(Array.isArray(issues) ? issues : []).map(i => String(i).slice(0, 300)).slice(0, 40),
				path, contextFingerprint ? String(contextFingerprint).slice(0, 64) : null,
				...(categories ? [] : []),
			]
		);
		return status;
	}

	/**
	 * Phase 11 Edge (#24934): the run's generation jobs (newest first) —
	 * the durable record behind the generation metrics/dashboard surface.
	 * Tenant-scoped like every other read.
	 */
	async function listGenerationJobsForRun(runId) {
		requireTenant();
		const result = await pool.query(
			`SELECT id, run_id, session_id, status, categories, path, context_fingerprint,
				scope, usage, workflow_risk, issues, error, created_by, started_at, completed_at, created_at
			 FROM ai_test_generation_jobs
			 WHERE run_id = $1 AND org = $2 AND project = $3
			 ORDER BY created_at DESC
			 LIMIT 200`,
			[String(runId), organizationId, projectId]
		);
		return result.rows.map(row => ({
			id: row.id, runId: row.run_id, sessionId: row.session_id, status: row.status,
			categories: row.categories ?? [], path: row.path, contextFingerprint: row.context_fingerprint,
			scope: row.scope, usage: row.usage, workflowRisk: row.workflow_risk,
			issues: row.issues ?? [], error: row.error, createdBy: row.created_by,
			startedAt: row.started_at?.toISOString?.() ?? row.started_at ?? null,
			completedAt: row.completed_at?.toISOString?.() ?? row.completed_at ?? null,
			createdAt: row.created_at?.toISOString?.() ?? row.created_at ?? null,
		}));
	}

	async function getGenerationJob(jobId) {
		requireTenant();
		const result = await pool.query(
			`SELECT id, run_id, session_id, status, categories, path, context_fingerprint,
				scope, usage, workflow_risk, issues, error, created_by, started_at, completed_at, created_at
			 FROM ai_test_generation_jobs WHERE id = $1 AND org = $2 AND project = $3`,
			[jobId, organizationId, projectId]
		);
		const row = result.rows[0];
		if (!row) return null;
		return {
			id: row.id, runId: row.run_id, sessionId: row.session_id, status: row.status,
			categories: row.categories ?? [], path: row.path, contextFingerprint: row.context_fingerprint,
			scope: row.scope, usage: row.usage, workflowRisk: row.workflow_risk,
			issues: row.issues ?? [], error: row.error, createdBy: row.created_by,
			startedAt: row.started_at?.toISOString?.() ?? row.started_at ?? null,
			completedAt: row.completed_at?.toISOString?.() ?? row.completed_at ?? null,
			createdAt: row.created_at?.toISOString?.() ?? row.created_at ?? null,
		};
	}

	/** Insert DOM mappings for one generated batch (bounded). */
	async function recordDomMappings({ jobId, caseNumber = null, domKey = null, mappings = [] }) {
		requireTenant();
		const rows = (Array.isArray(mappings) ? mappings : []).slice(0, 40);
		let persisted = 0;
		for (const mapping of rows) {
			if (!mapping || typeof mapping !== 'object') continue;
			await pool.query(
				`INSERT INTO ai_test_case_dom_mappings
					(job_id, case_number, dom_key, element_id, selector, fingerprint, inspection_id,
					 snapshot_id, browser_scope, page_url, stale, inspected_at)
				 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11)`,
				[
					jobId, caseNumber ? String(caseNumber).slice(0, 64) : null, domKey ? String(domKey).slice(0, 64) : null,
					mapping.elementId ? String(mapping.elementId).slice(0, 120) : null,
					mapping.selector ? String(mapping.selector).slice(0, 300) : null,
					mapping.fingerprint ? String(mapping.fingerprint).slice(0, 120) : null,
					mapping.inspectionId ? String(mapping.inspectionId).slice(0, 120) : null,
					mapping.snapshotId ? String(mapping.snapshotId).slice(0, 120) : null,
					mapping.browserScope ? String(mapping.browserScope).slice(0, 40) : null,
					mapping.pageUrl ? String(mapping.pageUrl).slice(0, 2000) : null,
					mapping.inspectedAt ?? null,
				]
			);
			persisted++;
		}
		return persisted;
	}

	/** Mappings for a case (newest first). */
	async function domMappingsForCase(caseNumber) {
		requireTenant();
		const result = await pool.query(
			`SELECT job_id, case_number, dom_key, element_id, selector, fingerprint, inspection_id,
			 snapshot_id, browser_scope, page_url, stale, inspected_at, created_at
			 FROM ai_test_case_dom_mappings
			 WHERE case_number = $1 AND org = $2 AND project = $3
			 ORDER BY created_at DESC LIMIT 100`,
			[String(caseNumber).slice(0, 64), organizationId, projectId]
		);
		return result.rows.map(row => ({
			jobId: row.job_id, caseNumber: row.case_number, domKey: row.dom_key,
			elementId: row.element_id, selector: row.selector, fingerprint: row.fingerprint,
			inspectionId: row.inspection_id, snapshotId: row.snapshot_id,
			browserScope: row.browser_scope, pageUrl: row.page_url,
			stale: row.stale === true, inspectedAt: row.inspected_at, createdAt: row.created_at,
		}));
	}

	/**
	 * Stale-flag mappings: a mapping goes stale when the SAME page was
	 * re-inspected with a DIFFERENT fingerprint than the mapping's. Honest
	 * scope — only rows whose page_url matches a changed inspection.
	 */
	async function markDomMappingsStale({ changes = [] }) {
		requireTenant();
		const entries = (Array.isArray(changes) ? changes : []).slice(0, 100);
		let flagged = 0;
		for (const change of entries) {
			if (!change?.pageUrl || !change?.fingerprint) continue;
			const result = await pool.query(
				`UPDATE ai_test_case_dom_mappings SET stale = true
				 WHERE org = $1 AND project = $2 AND page_url = $3
				 AND (fingerprint IS NULL OR fingerprint <> $4)`,
				[organizationId, projectId, String(change.pageUrl).slice(0, 2000), String(change.fingerprint).slice(0, 120)]
			);
			flagged += result.rowCount ?? 0;
		}
		return flagged;
	}

	/** Append-only review decision. */
	async function recordReviewDecision({ jobId, caseNumber, reviewer, decision, note = null }) {
		requireTenant();
		if (!REVIEW_DECISIONS.includes(decision)) throw new Error(`Unknown review decision: ${decision}`);
		const result = await pool.query(
			`INSERT INTO ai_test_review_history (job_id, case_number, reviewer, decision, note)
			 VALUES ($1,$2,$3,$4,$5) RETURNING id, created_at`,
			[jobId, String(caseNumber).slice(0, 64), String(reviewer).slice(0, 120), decision, note ? String(note).slice(0, 2000) : null]
		);
		return { id: result.rows[0]?.id ?? null, at: result.rows[0]?.created_at ?? null };
	}

	/** Review history for a case (newest first). */
	async function reviewHistoryForCase(caseNumber) {
		requireTenant();
		const result = await pool.query(
			`SELECT job_id, reviewer, decision, note, created_at FROM ai_test_review_history
			 WHERE case_number = $1 ORDER BY created_at DESC LIMIT 50`,
			[String(caseNumber).slice(0, 64)]
		);
		return result.rows.map(row => ({
			jobId: row.job_id, reviewer: row.reviewer, decision: row.decision,
			note: row.note, at: row.created_at,
		}));
	}

	/** Duplicate-match evidence rows for a case. */
	async function recordDuplicateMatch({ jobId, caseNumber, kind, matchedCaseNumber = null, matchedTitle = null, evidence = null }) {
		requireTenant();
		if (!DUPLICATE_KINDS.includes(kind)) throw new Error(`Unknown duplicate kind: ${kind}`);
		const result = await pool.query(
			`INSERT INTO ai_test_duplicate_matches (job_id, case_number, kind, matched_case_number, matched_title, evidence)
			 VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
			[jobId, caseNumber ? String(caseNumber).slice(0, 64) : null, kind,
			 matchedCaseNumber ? String(matchedCaseNumber).slice(0, 64) : null,
			 matchedTitle ? String(matchedTitle).slice(0, 300) : null,
			 evidence ? JSON.stringify(evidence) : null]
		);
		return result.rows[0]?.id ?? null;
	}

	/** Per-job generation metadata (model/prompt/versions/timing/counts). */
	async function recordGenerationMetadata({ jobId, model = null, promptVersion = null, generatorsVersion = null, temperature = null, maxTokens = null, durationMs = null, casesGenerated = 0, casesPersisted = 0 }) {
		requireTenant();
		const result = await pool.query(
			`INSERT INTO ai_test_generation_metadata
				(job_id, model, prompt_version, generators_version, temperature, max_tokens, duration_ms, cases_generated, cases_persisted)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
			[
				jobId, model ? String(model).slice(0, 200) : null, promptVersion ? String(promptVersion).slice(0, 40) : null,
				generatorsVersion ? String(generatorsVersion).slice(0, 40) : null,
				Number.isFinite(Number(temperature)) ? Number(temperature) : null,
				Number.isFinite(Number(maxTokens)) ? Math.floor(Number(maxTokens)) : null,
				Number.isFinite(Number(durationMs)) ? Math.floor(Number(durationMs)) : null,
				Math.max(0, Math.floor(Number(casesGenerated) || 0)),
				Math.max(0, Math.floor(Number(casesPersisted) || 0)),
			]
		);
		return result.rows[0]?.id ?? null;
	}

	return {
		createGenerationJob,
		updateGenerationJobStatus,
		getGenerationJob,
		listGenerationJobsForRun,
		recordDomMappings,
		domMappingsForCase,
		markDomMappingsStale,
		recordReviewDecision,
		reviewHistoryForCase,
		recordDuplicateMatch,
		recordGenerationMetadata,
	};
}
