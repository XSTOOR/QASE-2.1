/**
 * Persistence adapter for DOM inspection records (Phase 3.5).
 *
 * Local mode (default): persists through the existing runStore commit
 * contract (durable payload on the session, like the other engine
 * checkpoints). Postgres mode: migration 046 adds qa_dom_inspections rows
 * (persistDomInspection/listDomInspections on the postgres run repository,
 * mode-gated — local mode unaffected). Both paths scope every row to
 * organization/project/run. The postgres functions live on the repository
 * factory object (createPostgresRunRepository), so they are re-exported
 * here only as a lazy accessor for callers that hold a repository.
 */

/**
 * @param {object} input { session, runStore, payload }
 * Local: runStore.commit(session, 'dom-inspection', payload) — durable
 * checkpoint.
 */
export async function persistInspection({ session, runStore, payload } = {}) {
	if (!session) throw Object.assign(new Error('DOM inspection persistence needs a session.'), { code: 'DOM_PERSIST_NO_SESSION' });
	if (runStore?.commit) {
		const committed = await runStore.commit(session, 'dom-inspection', { checkpoint: true, inspection: payload });
		if (!Array.isArray(session.domInspections)) session.domInspections = [];
		session.domInspections.push({ inspectionId: payload.inspectionId, status: payload.status?.inspectionStatus, pageUrl: payload.pageUrl, ts: payload.finishedAt });
		if (session.domInspections.length > 100) session.domInspections.shift();
		// DOM Intelligence Phase 10: keep the last few full payloads in
		// memory so the scenario-generation API can read them back without
		// re-inspecting. Bounded; the durable copy is the commit above.
		if (!session.domIntelInspections || typeof session.domIntelInspections !== 'object') session.domIntelInspections = {};
		session.domIntelInspections[payload.inspectionId] = payload;
		const inspectionIds = Object.keys(session.domIntelInspections);
		if (inspectionIds.length > 5) delete session.domIntelInspections[inspectionIds[0]];
		return { mode: 'local', inspectionId: payload.inspectionId, committed: Boolean(committed) };
	}
	throw Object.assign(new Error('No runStore available to persist the DOM inspection.'), { code: 'DOM_PERSIST_NO_STORE' });
}

/** Postgres path: delegates to the repository's batched insert (migration 046). */
export function persistViaRepository(repository) {
	if (!repository?.persistDomInspection) throw Object.assign(new Error('The repository does not support DOM inspection persistence.'), { code: 'DOM_PERSIST_NO_REPOSITORY' });
	return ({ runId, payload }) => repository.persistDomInspection({ runId, payload });
}
