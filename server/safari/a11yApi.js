/**
 * Safari DOM Phase 07 — accessibility scan API surface (ticket #23887).
 *
 * Read-only routes over the Phase 07 payloads persisted by the a11y
 * service (Safari-tagged, phase7 section). Same conventions as Phase 03/04:
 *
 *   GET /api/safari/a11y            — latest accessibility scan report (§7 schema)
 *   GET /api/safari/a11y/findings   — findings (paginated, filterable by severity)
 *   GET /api/safari/a11y/checks     — per-check statuses (Passed/Failed/Needs Manual Review)
 *
 * Honesty rules:
 *  - never fabricates: with no Phase 07 scan on record the endpoints return
 *    an explicit empty state (executed:false), never mock data.
 *  - read-only: execution stays behind the Phase Execution Controller
 *    (/api/dom-phases), which honestly 409s while Phase 02 is blocked.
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

function emptyBody() {
	return {
		executed: false,
		status: 'not_executed',
		reason: 'No Safari Phase 07 accessibility scan has been recorded yet (a real macOS WebDriver endpoint is required to execute it live).',
		capability: 'accessibility-tree-inspection: not_supported by Safari WebDriver — findings come from DOM-based analysis, real keyboard interactions and axe-core when a live session exists.'
	};
}

/**
 * Route factory.
 * @param {object} deps
 * @param {object|null} deps.inspectionStore — provider with phase7().
 * @param {Function} deps.onError — app-level safe error responder.
 */
export function createSafariA11yRoutes({ inspectionStore = null, onError } = {}) {
	return (app) => {

		// ── Latest accessibility scan report (read) ───────────────
		app.get('/api/safari/a11y', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase7 !== 'function') {
					return response.status(503).json({ code: 'SAFARI_A11Y_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const payload = await inspectionStore.phase7();
				if (!payload) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					scanId: payload.inspectionId ?? payload.scanId ?? null,
					pageUrl: payload.pageUrl ?? null,
					safariVersion: payload.safariVersion ?? null,
					scanStatus: payload.summary?.scanStatus ?? payload.status ?? 'partially-completed',
					summary: payload.summary ?? null,
					treeCapability: payload.treeCapability ?? null,
					noConformanceClaim: payload.report?.no_conformance_claim ?? null
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});

		// ── Findings (paginated, severity filter) (read) ──────────
		app.get('/api/safari/a11y/findings', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase7 !== 'function') {
					return response.status(503).json({ code: 'SAFARI_A11Y_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const payload = await inspectionStore.phase7();
				if (!payload) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				const severity = typeof request.query.severity === 'string' ? String(request.query.severity).toLowerCase() : null;
				const page = Math.max(1, Number.parseInt(request.query.page ?? '1', 10) || 1);
				const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Number.parseInt(request.query.pageSize ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE));
				const all = Array.isArray(payload.findings) ? payload.findings : (payload.report?.findings ?? []);
				const filtered = severity
					? all.filter(f => String(f.severity ?? '').toLowerCase() === severity)
					: all;
				const start = (page - 1) * pageSize;
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					scanId: payload.inspectionId ?? payload.scanId ?? null,
					findings: filtered.slice(start, start + pageSize),
					total: filtered.length,
					unfilteredTotal: all.length,
					severity,
					page,
					pageSize
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});

		// ── Per-check statuses (read) ─────────────────────────────
		app.get('/api/safari/a11y/checks', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!inspectionStore || typeof inspectionStore.phase7 !== 'function') {
					return response.status(503).json({ code: 'SAFARI_A11Y_UNAVAILABLE', error: 'The Safari inspection store is not available in this deployment mode.' });
				}
				const payload = await inspectionStore.phase7();
				if (!payload) {
					return response.set('Cache-Control', 'no-store').json(emptyBody());
				}
				const checks = payload.checks ?? (payload.report?.check_status_three ?? null);
				response.set('Cache-Control', 'no-store').json({
					executed: true,
					scanId: payload.inspectionId ?? payload.scanId ?? null,
					checks,
					checksExecuted: payload.summary?.checksExecuted ?? null,
					checksBlocked: payload.summary?.checksBlocked ?? null
				});
			} catch (error) {
				onError?.(error, request, response);
			}
		});
	};
}
