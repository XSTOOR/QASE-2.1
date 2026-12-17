/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction API surface
 * (ticket #24036; Prompt 08 §13).
 *
 * Read-only routes over the Phase 08 interaction-run storage
 * (Safari-tagged, interaction-run commits) — same conventions as
 * a11yApi/snapshotApi:
 *
 *   GET /api/safari/interactions            — stored interaction runs (chronological)
 *   GET /api/safari/interactions/:runId     — one run report (steps, evidence refs)
 *   GET /api/safari/interactions/:runId/steps — paginated step records
 *
 * Honesty rules:
 *  - never fabricates: no stored runs → explicit empty state
 *    (executed:false) with the reason.
 *  - read-only: execution stays behind the Phase Execution Controller
 *    (/api/dom-phases), which honestly 409s while Phase 02 is blocked.
 *  - GETs: Cache-Control no-store; errors never leak stack traces.
 *  - roles: owner/admin/developer/viewer.
 */
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;

function authorizeRead(request, response) {
	const role = request?.auth?.role;
	const userId = request?.auth?.userId;
	if (!userId) {
		response.status(401).json({ error: 'Authentication required.' });
		return false;
	}
	if (!READ_ROLES.includes(role)) {
		response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
		return false;
	}
	return true;
}

function emptyBody() {
	return {
		executed: false,
		status: 'not_executed',
		reason: 'No Safari interaction runs have been stored yet (Phase 08 execution requires a real macOS WebDriver endpoint; execution is gated behind the DOM phase controller).',
		runs: [],
		count: 0,
	};
}

/**
 * Route factory.
 * @param {object} deps
 *   - storage: createSafariInteractionStorage instance (optional —
 *     absent ⇒ 503 honest unavailability)
 *   - onError: app-level safe error responder
 */
export function createSafariInteractionRoutes({ storage = null, onError } = {}) {
	return (app) => {

		// ── Stored interaction runs (list) ────────────────────────
		app.get('/api/safari/interactions', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage || typeof storage.list !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INTERACTION_UNAVAILABLE', error: 'The Safari interaction storage is not available in this deployment mode.' });
				}
				const entries = storage.list({
					runId: typeof request.query.runId === 'string' && request.query.runId ? request.query.runId : undefined,
					executionId: typeof request.query.executionId === 'string' && request.query.executionId ? request.query.executionId : undefined,
				});
				if (!entries.length) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					runs: entries,
					count: entries.length,
					stats: typeof storage.stats === 'function' ? storage.stats() : null,
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});

		// ── One interaction run report (detail) ────────────────────
		app.get('/api/safari/interactions/:interactionRunId', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage || typeof storage.get !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INTERACTION_UNAVAILABLE', error: 'The Safari interaction storage is not available in this deployment mode.' });
				}
				const report = storage.get(request.params.interactionRunId);
				if (!report) {
					return response.status(404).json({
						code: 'SAFARI_INTERACTION_RUN_NOT_FOUND',
						error: `No Safari interaction run "${request.params.interactionRunId}" is on record. Nothing is fabricated — runs appear here only after a real Phase 08 execution stores them.`,
					});
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					report,
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});

		// ── Step records for one run (paginated) ───────────────────
		app.get('/api/safari/interactions/:interactionRunId/steps', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!storage || typeof storage.get !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INTERACTION_UNAVAILABLE', error: 'The Safari interaction storage is not available in this deployment mode.' });
				}
				const report = storage.get(request.params.interactionRunId);
				if (!report) {
					return response.status(404).json({
						code: 'SAFARI_INTERACTION_RUN_NOT_FOUND',
						error: `No Safari interaction run "${request.params.interactionRunId}" is on record.`,
					});
				}
				const steps = Array.isArray(report.steps) ? report.steps : [];
				const status = typeof request.query.status === 'string' && request.query.status ? request.query.status : null;
				const filtered = status ? steps.filter(step => step.status === status) : steps;
				const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
				const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(request.query.pageSize ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE));
				const start = (page - 1) * pageSize;
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					interactionRunId: request.params.interactionRunId,
					steps: filtered.slice(start, start + pageSize),
					total: filtered.length,
					unfilteredTotal: steps.length,
					status,
					page,
					pageSize,
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});
	};
}
