/**
 * Edge Phase 04 inspection API — QASE integration (#24458).
 *
 * Routes (mounted inside the /api auth+CSRF gate in app.js, next to the
 * Phase 02 connection routes):
 *
 *   GET  /api/edge/inspections/phase4                    — latest Phase 04 report (read-only)
 *   POST /api/edge/sessions/:id/inspect-phase4           — run the Phase 04 inspection on a LIVE session
 *
 * Honesty rules (mirrors edge/api.js and safari/phase4Api.js):
 *  - GET returns the honest not-executed state when no inspection is on
 *    record — never fabricated data.
 *  - POST requires owner/admin/developer roles (audited denials), a live
 *    session, and runs the REAL inspection through the composed layer.
 *    There is no second automation framework and no second session manager.
 *  - The report stores only the in-memory latest record (bounded by the
 *    phase controller's evidence artifacts for durable copies — the
 *    controller remains the execution surface for phase lifecycle).
 *  - Errors are surfaced verbatim through the safe error responder.
 *  - No secrets: the report's URLs are already redacted by the underlying
 *    monitors (qa/redact.js) and attributes by dom/properties.js.
 */

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

/**
 * @param {object} options
 * @param {object} [options.edgeLayer]  the composed Edge layer facade (or null → honest 503)
 * @param {object} [options.auditLog]   shared audit log (best-effort)
 * @param {Function} [options.onError]  app-level safe error responder
 * @param {number} [options.maxReports] bound of retained reports (default 10)
 */
export function createEdgePhase4Routes({ edgeLayer = null, auditLog = null, onError, maxReports = 10 } = {}) {

	// In-memory latest reports (per session id, newest first, bounded).
	const reports = new Map();

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	function actorOf(request) {
		const identity = request?.auth ?? {};
		return String(identity.email ?? identity.userId ?? 'unknown').slice(0, 128);
	}

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_PHASE4_FORBIDDEN', error: 'Authentication is required to run a Phase 04 inspection.' });
			return false;
		}
		if (!ACTION_ROLES.includes(role)) {
			audit({ action: 'edge-phase4-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_PHASE4_FORBIDDEN', error: `This action is limited to ${ACTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(role)) {
			response.status(403).json({ code: 'EDGE_PHASE4_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'EDGE_UNAVAILABLE',
			error: 'The Edge layer is not available in this deployment mode (QASE_EDGE_ENABLED).',
		});
	}

	function storeReport(sessionId, report) {
		const list = reports.get(sessionId) ?? [];
		list.unshift(report);
		if (list.length > maxReports) list.length = maxReports;
		reports.set(sessionId, list);
	}

	function latestReport(request) {
		const requested = String(request?.query?.sessionId ?? '').trim();
		if (requested) {
			const list = reports.get(requested);
			return list?.[0] ?? null;
		}
		// No session filter: the newest report across sessions.
		let newest = null;
		for (const list of reports.values()) {
			const candidate = list?.[0];
			if (candidate && (!newest || String(candidate.extractedAt ?? '') > String(newest.extractedAt ?? ''))) newest = candidate;
		}
		return newest;
	}

	return (app) => {

		// ── Latest Phase 04 report (read-only, honest empty state) ──
		app.get('/api/edge/inspections/phase4', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!edgeLayer) { unavailable(response); return; }
				response.set('Cache-Control', 'no-store');
				const report = latestReport(request);
				if (!report) {
					response.status(200).json({
						executed: false,
						status: 'not_executed',
						reason: 'No Edge Phase 04 inspection has been recorded yet. Execute the inspection on a live Edge session (POST /api/edge/sessions/:id/inspect-phase4) — this surface never fabricates data.',
					});
					return;
				}
				response.status(200).json({
					executed: true,
					inspectionId: report.inspectionId,
					status: report.status,
					documentUrl: report.documentUrl,
					extractedAt: report.extractedAt,
					sessionId: report.sessionId,
					phase4: report.phase4,
				});
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_PHASE4_READ_FAILED', error: 'The Phase 04 report could not be read.' });
			}
		});

		// ── Run the Phase 04 inspection on a live session (roles, audited) ──
		app.post('/api/edge/sessions/:id/inspect-phase4', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!edgeLayer) { unavailable(response); return; }
				const sessionId = String(request.params.id ?? '').slice(0, 64);
				const limits = (request.body && typeof request.body.limits === 'object' && request.body.limits) || {};
				const outcome = await edgeLayer.runPhase4Inspection({ sessionId, limits, cdp: request.body?.cdp !== false });
				audit({ action: 'edge-phase4-inspection', actor: actorOf(request), sessionId, outcome: outcome.code });
				if (!outcome.ok) {
					const map = {
						EDGE_PHASE4_SESSION_NOT_FOUND: 404,
						EDGE_PHASE4_SESSION_INACTIVE: 409,
						EDGE_PHASE4_FAILED: 500,
					};
					response.status(map[outcome.code] ?? 502).json({ code: outcome.code, error: outcome.reason });
					return;
				}
				storeReport(sessionId, outcome.report);
				response.status(200).json({
					code: 'EDGE_PHASE4_COMPLETED',
					inspectionId: outcome.report.inspectionId,
					status: outcome.report.status,
					sessionId,
				});
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_PHASE4_FAILED', error: 'The Phase 04 inspection could not run.' });
			}
		});
	};
}
