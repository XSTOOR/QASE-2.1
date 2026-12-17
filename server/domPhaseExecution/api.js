/**
 * DOM Phase Execution Controller — Phase C (#23202): REST API.
 *
 * Prompt 01 §Phase 10: API + database integration reusing existing models —
 * registry / detail / dependency-validation / execute / status / history /
 * resume / retry / logs / evidence / cancellation, auth enforced, no
 * duplicate records.
 *
 * Routes (all under /api/dom-phases — mounted inside the /api auth+CSRF
 * gate in app.js):
 *   GET  /api/dom-phases                                 — registry (14 rows)
 *   GET  /api/dom-phases/:number                         — phase detail
 *   POST /api/dom-phases/:number/validate                — dependency validation (no execution)
 *   POST /api/dom-phases/:number/execute                 — controlled execution (roles owner/admin/developer)
 *   POST /api/dom-phases/:number/resume                  — resume interrupted execution
 *   POST /api/dom-phases/:number/retry                   — retry failed phase (new record)
 *   POST /api/dom-phases/:number/cancel                  — cancel active execution
 *   GET  /api/dom-phases/:number/executions              — execution history (append-only)
 *   GET  /api/dom-phases/:executions/:executionId        — single execution record
 *   GET  /api/dom-phases/:executions/:executionId/report — final execution report
 *
 * Conventions (house style, domSnapshotApi.js/domIntelligence/api.js):
 *   boundedLimit default 100 max 500; Cache-Control no-store on every GET;
 *   404 terse; 403 for unauthorized roles (PEC-016) audited; 409 with an
 *   actionable reason; honest unavailability for read-only store modes;
 *   auditLog.record for every mutating action; onError never leaks stack.
 *
 * Access model: dom_phase_state is project-global tooling state (no
 * org/project columns — documented in the repository header). Roles gate
 * it: owner/admin/developer may act; viewer is read-only; pilot is denied
 * by requireOperator semantics (403, audited).
 */

import { validatePhaseDependencies } from './dependencyValidator.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const EXECUTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

function boundedLimit(raw) {
	const number = Number(raw);
	if (!Number.isFinite(number) || number <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(number));
}

function safePhaseNumber(raw) {
	const number = Number(raw);
	return Number.isInteger(number) && number > 0 && number < 0x7fffffff ? number : null;
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	const label = identity.email ?? identity.userId ?? 'unknown';
	return String(label).slice(0, 128);
}

/**
 * Route factory. Dependencies:
 *  - controller: the Phase B execution controller instance (or null —
 *    honest 503 when the phase-execution layer is not wired, e.g. a store
 *    mode that cannot support it; never a fake registry).
 *  - state: the phase state service (or null — same honest rule).
 *  - executions: the execution log backend (or null).
 *  - auditLog: the shared audit log (record() best-effort, never throws).
 *  - finalReport: the §13 controller-wide final-report generator (or null —
 *    honest 503 when not wired).
 *  - onError: app-level safe error responder.
 *  - basePath: the route prefix — '/api/dom-phases' (default, the Safari
 *    track, byte-identical routes) or '/api/dom-phases/edge' (the Edge
 *    track). One factory, two mounts — never a duplicated API (#24339).
 *  - environmentProbe: the per-track environment probe injected into the
 *    registry's live dependency-status computation (Safari mount: default
 *    safariEnvironmentProbe behavior; Edge mount: the real-msedge probe).
 */
export function createDomPhaseExecutionRoutes({ controller = null, state = null, executions = null, catalog = null, auditLog = null, finalReport = null, onError, basePath = '/api/dom-phases', environmentProbe = null, track = 'safari' }) {

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	/** Role gate for mutating actions (PEC-016): owner/admin/developer only. */
	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'DOM_PHASE_FORBIDDEN', error: 'Authentication is required to execute phases.' });
			return false;
		}
		if (!EXECUTION_ROLES.includes(role)) {
			audit({ action: 'dom-phase-denied', actor: actorOf(request), track, role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'DOM_PHASE_FORBIDDEN', error: `This action is limited to ${EXECUTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	/** Read gate: viewer read-only, authenticated users may read. */
	function authorizeRead(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(role)) {
			response.status(403).json({ code: 'DOM_PHASE_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function unavailable(response) {
		// Honest unavailability: the layer is not wired in this store mode.
		response.status(503).json({
			code: 'DOM_PHASE_UNAVAILABLE',
			error: 'The DOM Phase Execution layer is not available in this deployment mode.',
		});
	}

	function respondWithResult(request, response, result) {
		// The controller returns { status, body } — plain pass-through; it
		// never throws for controllable conditions and bodies are bounded.
		response.status(result.status).json(result.body);
	}

	return (app) => {

		// ── Registry ──────────────────────────────────────────────
		app.get(`${basePath}`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!state || typeof state.listPhases !== 'function') return unavailable(response);
				const phases = await state.listPhases();
				// Spec contract: the registry rows carry the three sub-statuses
				// PLUS the computed dependency status (Satisfied/Incomplete/…)
				// so the UI table renders one chip per row without a validate
				// round-trip. Computed live from the registry rows — never
				// stored, so it can never go stale.
					const rowsMap = new Map(phases.map(row => [row.phaseNumber, row]));
					const enriched = await Promise.all(phases.map(async row => {
						const phase = catalog?.get?.(row.phaseNumber) ?? null;
						if (!phase) return { ...row, dependencyStatus: null, dependencyBlockedReasons: [], lastExecutionId: row.executionId ?? null };
						// The per-track environment probe (Safari mount: default —
						// safariEnvironmentProbe reads the real process env/platform;
						// Edge mount: the real-msedge binary probe, so browser-gated
						// Edge phases honestly show 'Dependency Environment Unavailable'
						// when the Edge binary is missing — never a Chromium fallback).
						const options = typeof environmentProbe === 'function' ? { environmentProbe } : {};
						const report = await validatePhaseDependencies(phase, rowsMap, options);
						return {
							...row,
							dependencyStatus: report.overallDependencyStatus,
							dependencyBlockedReasons: report.blockedReasons.slice(0, 3),
							lastExecutionId: row.executionId ?? null,
						};
					}));
				response.set('Cache-Control', 'no-store').json({ phases: enriched });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Controller-wide final report (Prompt 01 §13) ──────────
		// Registered BEFORE /:number so the flat /report path is not
		// swallowed by the phase-number catch-all.
		app.get(`${basePath}/report`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (typeof finalReport !== 'function') return unavailable(response);
				const report = await finalReport();
				response.set('Cache-Control', 'no-store').json(report);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Phase detail ──────────────────────────────────────────
		app.get(`${basePath}/:number`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!state || typeof state.getPhase !== 'function') return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const phase = await state.getPhase(number);
				if (!phase) return response.status(404).json({ code: 'DOM_PHASE_NOT_FOUND', error: `Phase ${number} is not registered in the catalog.` });
				response.set('Cache-Control', 'no-store').json({ phase });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Dependency validation (no execution) ──────────────────
		app.post(`${basePath}/:number/validate`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!controller) return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const result = await controller.validatePhase({ phaseNumber: number });
				audit({ action: 'dom-phase-validate', actor: actorOf(request), track, phaseNumber: number, outcome: result.status });
				respondWithResult(request, response, result);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Controlled execution ──────────────────────────────────
		app.post(`${basePath}/:number/execute`, async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!controller) return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const result = await controller.executePhase({ phaseNumber: number, requestedBy: actorOf(request) });
				audit({
					action: 'dom-phase-execute', actor: actorOf(request), track,
					phaseNumber: number,
					executionId: result.body?.execution?.executionId ?? null,
					outcome: result.status === 200 ? (result.body?.report?.outcome ?? 'unknown') : result.body?.code,
				});
				respondWithResult(request, response, result);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Resume ────────────────────────────────────────────────
		app.post(`${basePath}/:number/resume`, async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!controller) return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const result = await controller.resumePhase({ phaseNumber: number, requestedBy: actorOf(request) });
				audit({
					action: 'dom-phase-resume', actor: actorOf(request), track,
					phaseNumber: number,
					executionId: result.body?.execution?.executionId ?? null,
					outcome: result.status === 200 ? (result.body?.report?.outcome ?? 'unknown') : result.body?.code,
				});
				respondWithResult(request, response, result);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Retry ─────────────────────────────────────────────────
		app.post(`${basePath}/:number/retry`, async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!controller) return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const result = await controller.retryPhase({ phaseNumber: number, requestedBy: actorOf(request) });
				audit({
					action: 'dom-phase-retry', actor: actorOf(request), track,
					phaseNumber: number,
					executionId: result.body?.execution?.executionId ?? null,
					outcome: result.status === 200 ? (result.body?.report?.outcome ?? 'unknown') : result.body?.code,
				});
				respondWithResult(request, response, result);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Cancel ────────────────────────────────────────────────
		app.post(`${basePath}/:number/cancel`, async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!controller) return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const reason = typeof request.body?.reason === 'string' ? request.body.reason.slice(0, 200) : null;
				const result = await controller.cancelPhase({ phaseNumber: number, requestedBy: actorOf(request), reason });
				audit({ action: 'dom-phase-cancel', actor: actorOf(request), track, phaseNumber: number, executionId: result.body?.execution?.executionId ?? null, outcome: result.status === 200 ? 'Cancelled' : result.body?.code });
				respondWithResult(request, response, result);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Execution history (append-only log) ───────────────────
		app.get(`${basePath}/:number/executions`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!executions || typeof executions.listExecutions !== 'function') return unavailable(response);
				const number = safePhaseNumber(request.params.number);
				if (!number) return response.status(400).json({ code: 'DOM_PHASE_INVALID_NUMBER', error: 'Phase number must be a whole number.' });
				const limit = boundedLimit(request.query?.limit);
				const records = await executions.listExecutions(number, { limit });
				response.set('Cache-Control', 'no-store').json({ executions: records });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Single execution record ───────────────────────────────
		app.get(`${basePath}/executions/:executionId`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!executions || typeof executions.getExecution !== 'function') return unavailable(response);
				const record = await executions.getExecution(String(request.params.executionId ?? '').slice(0, 128));
				if (!record) return response.status(404).json({ code: 'DOM_PHASE_EXECUTION_NOT_FOUND', error: 'Unknown execution.' });
				response.set('Cache-Control', 'no-store').json({ execution: record });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Final execution report ────────────────────────────────
		app.get(`${basePath}/executions/:executionId/report`, async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!executions || typeof executions.getExecution !== 'function') return unavailable(response);
				const record = await executions.getExecution(String(request.params.executionId ?? '').slice(0, 128));
				if (!record) return response.status(404).json({ code: 'DOM_PHASE_EXECUTION_NOT_FOUND', error: 'Unknown execution.' });
				if (!record.report) {
					// Honest: the execution is still in progress or was blocked
					// before a report existed — no fabricated report.
					return response.status(409).json({
						code: 'DOM_PHASE_REPORT_NOT_READY',
						error: `Execution ${record.executionId} has status "${record.status}" and no final report yet.`,
					});
				}
				response.set('Cache-Control', 'no-store').json({ report: record.report });
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
