/**
 * Phase 12 T6 — DOM Engine audit artifact association.
 *
 * ONE durable shape for every DOM Engine audit record persisted by the
 * dom_engine executor. Guarantees:
 *
 *  - Orphan prevention: a record is only built from a REAL orchestrator
 *    result (per-module statuses present). A result without module statuses
 *    yields null — nothing is persisted that does not reference the module
 *    results it claims to summarize.
 *  - Association: every record carries the run id, the honest project id
 *    (empty on standalone runs — never invented), the scenario id and the
 *    page URL, so a later reader can trace any artifact back to its run.
 *  - Honest degradation: persistDomAudit never converts a persistence
 *    failure into a success. The caller reports the page run as
 *    partially-completed (at minimum) when the durable evidence is missing.
 */

/** Builds the durable audit record for one page-run of the DOM Engine.
 * @returns {object|null} the record, or null when the orchestrator result
 *   does not carry module statuses (invalid/absent result — persist nothing).
 */
export function domAuditRecord({ runId, projectId, scenarioId, url, result }) {
	if (!result || typeof result !== 'object') return null;
	const modules = result.modules;
	if (!modules || typeof modules !== 'object' || Array.isArray(modules)) return null;
	const moduleIds = Object.keys(modules);
	if (moduleIds.length === 0) {
		// The empty run (no modules selected) is `skipped` — persisting an
		// empty record would be noise; the executor already reports it in
		// evidence. Null = nothing persisted.
		return null;
	}
	return {
		kind: 'dom-engine-audit',
		runId: String(runId ?? ''),
		projectId: String(projectId ?? ''),
		scenarioId: String(scenarioId ?? ''),
		url: String(url ?? ''),
		moduleIds,
		status: result.status ?? 'failed',
		modules,
		reasons: result.reasons ?? {},
		metrics: result.metrics ?? {},
		artifacts: result.artifacts ?? [],
		durationMs: result.metrics?.durationMs ?? null,
		recordedAt: new Date().toISOString()
	};
}

/** Persists a DOM audit record through the run's existing saveArtifact channel.
 * No parallel store: the artifact lands with the run's other evidence via
 * ctx.saveArtifact (JSON body, deterministic file name from the scenario id).
 * @returns {Promise<{artifactId?: string, error?: string}>} — artifactId on
 *   success; error is a short human reason when persistence failed (cap,
 *   throw). Never both.
 */
export async function persistDomAudit(ctx, record, scenarioId) {
	if (!record) return { error: 'no record to persist' };
	if (typeof ctx?.saveArtifact !== 'function') {
		return { error: 'no artifact channel on the run context' };
	}
	const fileName = `dom-engine-${String(scenarioId ?? 'run').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80)}.json`;
	let artifactId;
	try {
		artifactId = await ctx.saveArtifact(JSON.stringify(record, null, 2), fileName, `DOM Engine audit ${record.status} on ${record.url}`);
	} catch (error) {
		return { error: `artifact persistence threw: ${String(error?.message ?? error).split('\n')[0].slice(0, 160)}` };
	}
	if (!artifactId) return { error: 'the run\'s artifact limit is full — the audit record was not persisted' };
	return { artifactId };
}

/**
 * The status the page-run should REPORT after a persistence outcome.
 * A completed scan whose durable evidence could not be saved is
 * partially-completed: the analysis happened, its record did not. Failure to
 * persist never upgrades anything and never silently completes a run that
 * was already honest about being partial/failed.
 * @param {object} result orchestrator result
 * @param {{artifactId?: string, error?: string, skipped?: boolean}} outcome
 * @returns {{ status: string, reason?: string }}
 */
export function degradedStatus(result, outcome) {
	if (outcome?.skipped) return { status: result?.status ?? 'skipped' };
	if (outcome?.error && (result?.status === 'completed')) {
		return { status: 'partially-completed', reason: outcome.error };
	}
	return { status: result?.status ?? 'failed', ...(outcome?.error && !outcome.artifactId ? { reason: outcome.error } : {}) };
}
