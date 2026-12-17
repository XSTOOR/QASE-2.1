/**
 * Safari DOM inspection API (Phase 03 · ticket #23535).
 *
 * Read-only surface for Safari DOM inspection results, mounted under the
 * same /api auth+CSRF gate in app.js (house style: safari/api.js and
 * domPhaseExecution/api.js route factories):
 *
 *   GET /api/safari/dom-inspection          — latest inspection summary (or honest empty state)
 *   GET /api/safari/dom-inspection/elements — paginated element records (or honest empty state)
 *   GET /api/safari/dom-inspection/restrictions — restriction ledger (or honest empty state)
 *
 * Honesty rules:
 *  - never fabricates data: with no Safari inspection on record the
 *    endpoints return an explicit empty state with status fields
 *    (executed: false), never mock records.
 *  - read-only: execution stays behind the Phase Execution Controller
 *    API (/api/dom-phases/3/execute), which honestly 409s while the
 *    dependency (Phase 02 / macOS endpoint) is blocked.
 *  - GETs: Cache-Control no-store; errors never leak stack traces.
 *  - Read roles: owner/admin/developer/viewer — same gate as the
 *    connection API.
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
		reason: 'No Safari DOM inspection has been recorded yet (a real macOS WebDriver endpoint is required to execute Phase 03 live).',
		...extra
	};
}

/**
 * Route factory.
 * @param {object} deps
 * @param {object|null} deps.inspectionStore — { latest(), elements({page,pageSize}), restrictions() } provider (read-only).
 * @param {Function} deps.onError — app-level safe error responder.
 */
export function createSafariInspectionRoutes({ inspectionStore = null, onError } = {}) {
	return (app) => {

		// ── Latest inspection summary (read) ─────────────────────
		app.get('/api/safari/dom-inspection', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.latest !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const latest = await inspectionStore.latest();
				if (!latest) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: latest.status ?? 'initialized',
					inspection: {
						inspectionId: latest.inspectionId ?? null,
						documentUrl: latest.documentUrl ?? latest.pageUrl ?? null,
						extractedAt: latest.extractedAt ?? latest.finishedAt ?? null,
						elementCount: latest.elementCount ?? (Array.isArray(latest.records ?? latest.elements) ? (latest.records ?? latest.elements).length : null),
						restrictionCount: latest.restrictionCount ?? (Array.isArray(latest.restrictions) ? latest.restrictions.length : null),
						summary: latest.summary ?? null,
						selectorSummary: latest.selectorSummary ?? null
					}
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Element records (read, paginated) ────────────────────
		app.get('/api/safari/dom-inspection/elements', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.elements !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const rawPage = Number(request.query.page);
				const rawPageSize = Number(request.query.pageSize);
				const page = Number.isFinite(rawPage) && rawPage > 0 ? Math.floor(rawPage) : 1;
				const pageSize = Number.isFinite(rawPageSize) && rawPageSize > 0 ? Math.min(MAX_PAGE_SIZE, Math.floor(rawPageSize)) : DEFAULT_PAGE_SIZE;
				const result = await inspectionStore.elements({ page, pageSize });
				if (!result) {
					return response.set('Cache-Control', 'no-store').json(emptyBody({ page, pageSize }));
				}
				const elements = result.elements ?? [];
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: result.status ?? 'initialized',
					inspectionId: result.inspectionId ?? null,
					page,
					pageSize,
					total: result.total ?? elements.length,
					elements
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Restriction ledger (read) ────────────────────────────
		app.get('/api/safari/dom-inspection/restrictions', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.restrictions !== 'function') {
					return response.status(503).json({ code: 'SAFARI_INSPECTION_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const restrictions = await inspectionStore.restrictions();
				if (!restrictions) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				const list = Array.isArray(restrictions) ? restrictions : (restrictions.restrictions ?? []);
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					status: restrictions.status ?? 'initialized',
					inspectionId: restrictions.inspectionId ?? null,
					restrictions: list,
					count: list.length
				});
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
