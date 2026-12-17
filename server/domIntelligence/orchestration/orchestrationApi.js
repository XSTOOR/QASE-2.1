/**
 * Orchestration execution history API (Prompt A §15, O6 #23626).
 *
 * Read-only, honest surface over the EXISTING runStore sessions — no new
 * tables, no new execution machinery. Each execution entry is projected by
 * orchestrationReport.js from session.domIntelligence, which only the
 * central orchestrator stamps: unstamped runs never appear (all module
 * flags OFF → the dashboard shows its empty state, never fabricated rows).
 *
 * ROUTES
 *  - GET /api/dom-orchestration/history?limit=&executionId=&runId=
 *        Execution history (newest first), filtered + detail fetch.
 *  - GET /api/dom-orchestration/history/count
 *        Small count body for badge-style totals.
 *  - GET /api/dom-orchestration/executions/:executionId
 *        Full consolidated report (buildOrchestrationReport shape) for one
 *        execution — per-module ACTUAL results, findings, warnings,
 *        evidence ids, performance, dependency notes.
 *
 * HONESTY CONTRACT
 *  - Only sessions carrying real orchestration data are returned; an empty
 *    history is returned as { executions: [] } with reason, never mocked.
 *  - Detail requests for unknown executionIds 404 honestly.
 *  - Role-gated read: owner/admin/developer/viewer (same READ_ROLES
 *    convention as the Safari inspection API); auth required.
 *  - No sensitive data: the report projection is already redaction-safe
 *    (counts, ids, reasons); target URLs are the user's own run inputs.
 */
import { buildOrchestrationReport, listOrchestrationHistory } from './orchestrationReport.js';

const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

function clampLimit(raw) {
	const parsed = Number(raw);
	if (!Number.isSafeInteger(parsed) || parsed < 1) return 50;
	return Math.min(parsed, 100);
}

/** @returns {boolean} true when the route may proceed (error written otherwise). */
function authorizeRead(request, response) {
	if (!request?.auth?.userId) {
		response.status(401).json({ error: 'Authentication required.' });
		return false;
	}
	if (!READ_ROLES.includes(request.auth.role)) {
		response.status(403).json({ code: 'ORCHESTRATION_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
		return false;
	}
	return true;
}

/**
 * Route factory.
 * @param {object} deps
 * @param {object} deps.runs — the runs store ({ listAll(), list(), get(), getAny() }).
 * @param {Function} deps.onError — app-level safe error responder.
 */
export function createOrchestrationApi({ runs = null, onError } = {}) {

	/** Load full session records (owner-agnostic read surface, mirroring
	 *  the Safari inspection store's approach — the API layer gates roles). */
	async function loadSessions({ limit = 200 } = {}) {
		if (!runs) return [];
		try {
			// runs.listAll may be sync OR async — await either shape.
			const listAll = typeof runs.listAll === 'function'
				? await runs.listAll()
				: (typeof runs.list === 'function' ? await runs.list({ unbounded: true }) : []);
			const rows = Array.isArray(listAll) ? listAll : [];
			const get = typeof runs.getAny === 'function' ? runs.getAny : (typeof runs.get === 'function' ? runs.get : null);
			if (!get) return rows;
			const sessions = await Promise.all(
				rows.slice(0, limit).map(row => get(row.id ?? row.runId ?? row.sessionId).catch(() => null))
			);
			return sessions.filter(Boolean);
		} catch {
			return [];
		}
	}

	return (app) => {

		// ── Execution history (list) ──────────────────────────────
		app.get('/api/dom-orchestration/history', async (request, response) => {
			if (!authorizeRead(request, response)) return;
			try {
				const limit = clampLimit(request.query?.limit);
				const sessions = await loadSessions({ limit: 200 });
				let executions = listOrchestrationHistory(sessions, { limit });
				// Optional exact filters (honest: unknown filters return []).
				const { executionId, runId } = request.query ?? {};
				if (typeof executionId === 'string' && executionId.trim() !== '') {
					executions = executions.filter(e => e.executionId === executionId.trim());
				}
				if (typeof runId === 'string' && runId.trim() !== '') {
					executions = executions.filter(e => e.runId === runId.trim());
				}
				response.json({
					executions,
					total: executions.length,
					reason: executions.length === 0
						? 'No DOM Intelligence orchestration executions are recorded yet.'
						: undefined
				});
			} catch (error) {
				onError(request, response, error, { route: 'dom-orchestration/history' });
			}
		});

		// ── Count (badge-style totals) ────────────────────────────
		app.get('/api/dom-orchestration/history/count', async (request, response) => {
			if (!authorizeRead(request, response)) return;
			try {
				const sessions = await loadSessions({ limit: 200 });
				const executions = listOrchestrationHistory(sessions, { limit: 100 });
				response.json({ total: executions.length });
			} catch (error) {
				onError(request, response, error, { route: 'dom-orchestration/history/count' });
			}
		});

		// ── Full consolidated report for one execution ────────────
		app.get('/api/dom-orchestration/executions/:executionId', async (request, response) => {
			if (!authorizeRead(request, response)) return;
			try {
				const wanted = String(request.params.executionId ?? '');
				const sessions = await loadSessions({ limit: 200 });
				const match = sessions.find(s => s?.domIntelligence?.executionId === wanted);
				if (!match) {
					response.status(404).json({ error: `No orchestration execution with id ${wanted}.` });
					return;
				}
				const report = buildOrchestrationReport(match);
				if (!report) {
					response.status(404).json({ error: 'No report available for this execution.' });
					return;
				}
				response.json(report);
			} catch (error) {
				onError(request, response, error, { route: 'dom-orchestration/executions/:executionId' });
			}
		});
	};
}
