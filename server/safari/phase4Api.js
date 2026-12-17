/**
 * Safari DOM Phase 04 — advanced inspection API surface (ticket #23557).
 *
 * Read-only routes over the Phase 04 payloads persisted by the advanced
 * inspection service (Safari-tagged, phase4 section). Same conventions as
 * the Phase 03 inspection API:
 *
 *   GET /api/safari/dom-inspection/phase4            — latest advanced inspection report (hierarchy, shadow, frames)
 *   GET /api/safari/dom-inspection/phase4/navigation — navigation event history (paginated)
 *   GET /api/safari/dom-inspection/phase4/changes    — dynamic change ledger (paginated)
 *
 * Honesty rules:
 *  - never fabricates: with no Phase 04 inspection on record the endpoints
 *    return an explicit empty state (executed:false), never mock data.
 *  - read-only: execution stays behind the Phase Execution Controller
 *    (/api/dom-phases), which 409s honestly while Phase 02 is blocked.
 *  - GETs: Cache-Control no-store; errors never leak stack traces.
 *  - Read roles: owner/admin/developer/viewer.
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

/** Honest empty body: executed:false, never fabricated data. */
function emptyBody(extra = {}) {
	return {
		executed: false,
		status: 'not_executed',
		reason: 'No Safari Phase 04 advanced inspection has been recorded yet (a real macOS WebDriver endpoint is required to execute it live).',
		...extra
	};
}

/**
 * Route factory.
 * @param {object} deps
 * @param {object|null} deps.inspectionStore — provider with phase4()/phase4Navigation()/phase4Changes().
 * @param {Function} deps.onError — app-level safe error responder.
 */
export function createSafariPhase4Routes({ inspectionStore = null, onError } = {}) {
	return (app) => {

		// ── Latest Phase 04 advanced inspection report (read) ──────
		app.get('/api/safari/dom-inspection/phase4', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase4 !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const data = await inspectionStore.phase4();
				if (!data) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: data.status ?? 'initialized',
					inspectionId: data.inspectionId,
					documentUrl: data.documentUrl ?? null,
					extractedAt: data.extractedAt ?? null,
					phase4: data.phase4
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Navigation event history (read, paginated) ─────────────
		app.get('/api/safari/dom-inspection/phase4/navigation', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase4Navigation !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const rawPage = Number(request.query.page);
				const rawPageSize = Number(request.query.pageSize);
				const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
				const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(MAX_PAGE_SIZE, Math.floor(rawPageSize)) : DEFAULT_PAGE_SIZE;
				const result = await inspectionStore.phase4Navigation({ page, pageSize });
				if (!result) {
					return response.set('Cache-Control', 'no-store').json(emptyBody({ page, pageSize }));
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: 'initialized',
					inspectionId: result.inspectionId,
					page,
					pageSize,
					...result.navigation
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Dynamic change ledger (read, paginated) ────────────────
		app.get('/api/safari/dom-inspection/phase4/changes', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase4Changes !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const rawPage = Number(request.query.page);
				const rawPageSize = Number(request.query.pageSize);
				const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
				const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(MAX_PAGE_SIZE, Math.floor(rawPageSize)) : DEFAULT_PAGE_SIZE;
				const result = await inspectionStore.phase4Changes({ page, pageSize });
				if (!result) {
					return response.set('Cache-Control', 'no-store').json(emptyBody({ page, pageSize }));
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: 'initialized',
					inspectionId: result.inspectionId,
					page,
					pageSize,
					...result.changes
				});
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
