/**
 * Edge orchestration REST routes (PROMPT A §9/§15, ticket #24974 — O5).
 *
 * Mounted at /api/edge-orchestrations (inside the /api auth+CSRF gate in
 * app.js — no separate transport):
 *   POST /                                  start an orchestrated execution
 *   GET  /modules                           the registry surface for the §16 UI (id, name, readiness, gates, deps)
 *   GET  /:executionId                      live state + module states + progress events
 *   GET  /run/:runId                        per-run history (newest-first, bounded)
 *   POST /:executionId/cancel               cancel an active execution
 *   POST /:executionId/modules/:moduleId/rerun  re-run ONE module (failed/blocked only)
 *   POST /:executionId/retry                re-run every FAILED module (failed-only rerun)
 *   GET  /:executionId/report               the consolidated execution report (O8)
 *
 * House style (domPhaseExecution/api.js): boundedLimit, Cache-Control
 * no-store on GETs, 403 audited, 409 actionable, honest 503 for unwired
 * layers, auditLog.record best-effort, onError never leaks stacks.
 *
 * Access model: mutations owner/admin/developer; reads
 * owner/admin/developer/viewer. Every control is a real backend action —
 * there are no decorative endpoints.
 */

import { buildEdgeModuleRegistry, EDGE_REGISTRY_VERSION } from './edgeModuleRegistry.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const EXECUTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];
const VALID_MODES = ['sequential', 'parallel', 'hybrid', 'selective', 'conditional'];

function boundedLimit(raw) {
	const n = Number(raw);
	if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
	return Math.min(MAX_LIMIT, Math.floor(n));
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	return String(identity.email ?? identity.userId ?? 'unknown').slice(0, 128);
}

/**
 * Route factory.
 * @param {object} deps
 *  - orchestrator: the orchestration service facade (or null → honest 503):
 *      start(request), getState(executionId), getReport(executionId),
 *      cancel(executionId), rerunModule(executionId, moduleId, actor),
 *      retryFailed(executionId, actor), listForRun(runId, {limit})
 *  - persistence: the postgres repository for durable history (or null →
 *    live-state only, history honestly unavailable).
 *  - auditLog, onError: shared conventions.
 */
export function createEdgeOrchestrationRoutes({ orchestrator = null, persistence = null, auditLog = null, registryEnv = process.env, onError }) {

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_ORCH_FORBIDDEN', error: 'Authentication is required.' });
			return false;
		}
		if (!EXECUTION_ROLES.includes(role)) {
			audit({ action: 'edge-orchestration-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_ORCH_FORBIDDEN', error: `This action is limited to ${EXECUTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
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
			response.status(403).json({ code: 'EDGE_ORCH_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function orchestratorUnavailable(response) {
		response.status(503).json({
			code: 'EDGE_ORCH_UNAVAILABLE',
			error: 'The Edge orchestration engine is not available in this deployment mode.',
		});
	}

	function persistenceNote() {
		if (persistence) return null;
		return 'persistence is unavailable in this deployment mode — history is not recorded (honest limitation)';
	}

	return (app) => {

		// ── Registry surface for the §16 UI (module selection model) ──
		// Mounted BEFORE /:executionId so 'modules' is never captured as an
		// execution id. The registry view is read from the SAME env the
		// orchestrator plans with, so the UI can never disagree with the
		// server about what is gated on.
		app.get('/api/edge-orchestrations/modules', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				const registry = buildEdgeModuleRegistry(registryEnv);
				response.set('Cache-Control', 'no-store').status(200).json({
					registryVersion: registry.registryVersion,
					modules: registry.modules.map(m => ({
						id: m.id,
						name: m.name,
						description: m.description,
						readiness: m.readiness,
						enabled: m.enabled,
						gateName: m.gateName,
						disabledReason: m.disabledReason ?? null,
						healthStatus: m.healthStatus,
						requiredDependencies: m.requiredDeps,
						optionalDependencies: m.optionalDeps,
						pageChanging: m.pageChanging,
						supportedExecutionModes: m.supportedExecutionModes,
						timeoutMs: m.timeoutMs,
						maxRetries: m.retry?.maxRetries ?? 0,
						engine: 'edge',
					})),
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Start an orchestrated execution ────────────────────────
		app.post('/api/edge-orchestrations', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!orchestrator || typeof orchestrator.start !== 'function') return orchestratorUnavailable(response);
				const body = request.body ?? {};
				const { runId, targetUrl } = body;
				if (!runId || typeof runId !== 'string') {
					return response.status(400).json({ code: 'EDGE_ORCH_BAD_REQUEST', error: 'runId is required.' });
				}
				if (!targetUrl || !/^https?:\/\//i.test(String(targetUrl))) {
					return response.status(400).json({ code: 'EDGE_ORCH_BAD_REQUEST', error: 'targetUrl must be an http(s) URL.' });
				}
				let modules = body.modules;
				if (modules !== undefined) {
					if (!Array.isArray(modules) || modules.some(m => typeof m !== 'string')) {
						return response.status(400).json({ code: 'EDGE_ORCH_BAD_REQUEST', error: 'modules must be an array of module ids (e.g. EDGE-06).' });
					}
				}
				const mode = body.mode;
				if (mode !== undefined && !VALID_MODES.includes(mode)) {
					return response.status(400).json({ code: 'EDGE_ORCH_BAD_REQUEST', error: `mode must be one of ${VALID_MODES.join(', ')}.` });
				}
				const result = await orchestrator.start({
					runId,
					targetUrl: String(targetUrl),
					modules,
					mode,
					requestedBy: actorOf(request),
					actorRole: request.auth.role,
				});
				if (result.status === 409) {
					audit({ action: 'edge-orchestration-duplicate', actor: actorOf(request), runId });
					return response.status(409).json({ code: 'EDGE_ORCH_DUPLICATE', error: result.error ?? 'An orchestration is already active for this run.', activeExecutionId: result.activeExecutionId ?? null });
				}
				if (result.status === 503) {
					return response.status(503).json({ code: 'EDGE_ORCH_ENGINE_UNAVAILABLE', error: result.error ?? 'The Edge browser is not available.' });
				}
				if (result.status === 404) {
					return response.status(404).json({ code: 'EDGE_ORCH_RUN_NOT_FOUND', error: result.error ?? 'Run not found.' });
				}
				audit({ action: 'edge-orchestration-started', actor: actorOf(request), runId, executionId: result.executionId, mode: result.mode ?? mode ?? 'hybrid' });
				response.status(202).json({
					executionId: result.executionId,
					state: result.state ?? 'Created',
					mode: result.mode ?? mode ?? 'hybrid',
					...(persistenceNote() ? { persistenceNote: persistenceNote() } : {}),
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Live state ─────────────────────────────────────────────
		app.get('/api/edge-orchestrations/:executionId', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!orchestrator || typeof orchestrator.getState !== 'function') return orchestratorUnavailable(response);
				const state = await orchestrator.getState(request.params.executionId);
				if (!state) return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Execution not found.' });
				response.set('Cache-Control', 'no-store').status(200).json(state);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Per-run history ────────────────────────────────────────
		app.get('/api/edge-orchestrations/run/:runId', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				const limit = boundedLimit(request.query?.limit);
				if (persistence) {
					const rows = await persistence.listForRun(request.params.runId, { limit });
					return response.set('Cache-Control', 'no-store').status(200).json({ executions: rows });
				}
				if (orchestrator && typeof orchestrator.listForRun === 'function') {
					const rows = await orchestrator.listForRun(request.params.runId, { limit });
					return response.set('Cache-Control', 'no-store').status(200).json({ executions: rows, persistenceNote: persistenceNote() });
				}
				return response.status(503).json({ code: 'EDGE_ORCH_PERSISTENCE_UNAVAILABLE', error: 'Orchestration history is not available in this deployment mode.' });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Recent executions (registry surface) ───────────────────
		app.get('/api/edge-orchestrations', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				const limit = boundedLimit(request.query?.limit);
				if (persistence) {
					const rows = await persistence.listRecent({ limit });
					return response.set('Cache-Control', 'no-store').status(200).json({ executions: rows });
				}
				return response.status(503).json({ code: 'EDGE_ORCH_PERSISTENCE_UNAVAILABLE', error: 'Orchestration history is not available in this deployment mode.' });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Cancel ─────────────────────────────────────────────────
		app.post('/api/edge-orchestrations/:executionId/cancel', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!orchestrator || typeof orchestrator.cancel !== 'function') return orchestratorUnavailable(response);
				const result = await orchestrator.cancel(request.params.executionId, { actor: actorOf(request) });
				if (result.status === 404) return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Execution not found.' });
				audit({ action: 'edge-orchestration-cancelled', actor: actorOf(request), executionId: request.params.executionId, state: result.state });
				response.status(result.noop ? 200 : 202).json({
					cancelled: !result.noop,
					state: result.state,
					...(result.noop ? { note: result.note ?? 'execution already terminal — no-op' } : {}),
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Rerun ONE module (failed/blocked only) ─────────────────
		app.post('/api/edge-orchestrations/:executionId/modules/:moduleId/rerun', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!orchestrator || typeof orchestrator.rerunModule !== 'function') return orchestratorUnavailable(response);
				const { executionId, moduleId } = request.params;
				const result = await orchestrator.rerunModule(executionId, moduleId, { actor: actorOf(request) });
				if (result.status === 404) return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: result.error ?? 'Execution not found.' });
				if (result.status === 409) return response.status(409).json({ code: 'EDGE_ORCH_RERUN_CONFLICT', error: result.error ?? 'Module is not rerunnable now.' });
				audit({ action: 'edge-orchestration-module-rerun', actor: actorOf(request), executionId, moduleId, state: result.state });
				response.status(202).json({ executionId, moduleId, rerun: true, state: result.state });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Retry every failed module ──────────────────────────────
		app.post('/api/edge-orchestrations/:executionId/retry', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!orchestrator || typeof orchestrator.retryFailed !== 'function') return orchestratorUnavailable(response);
				const result = await orchestrator.retryFailed(request.params.executionId, { actor: actorOf(request) });
				if (result.status === 404) return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Execution not found.' });
				if (result.status === 409) return response.status(409).json({ code: 'EDGE_ORCH_RETRY_CONFLICT', error: result.error ?? 'Nothing to retry.' });
				audit({ action: 'edge-orchestration-retry', actor: actorOf(request), executionId: request.params.executionId, modules: result.modules });
				response.status(202).json({ executionId: request.params.executionId, retried: result.modules, state: result.state });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Report (O8 artifact) ───────────────────────────────────
		app.get('/api/edge-orchestrations/:executionId/report', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!orchestrator || typeof orchestrator.getReport !== 'function') return orchestratorUnavailable(response);
				const report = await orchestrator.getReport(request.params.executionId);
				if (!report) return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Execution report not found.' });
				// §17 (O8): ?format=markdown serves the 22-section rendered form.
				// JSON stays the default for any other Accept value.
				if (request.query?.format === 'markdown') {
					const markdown = orchestrator.getReportMarkdown?.(request.params.executionId);
					if (markdown === null || markdown === undefined) {
						return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Markdown form not available for this execution (report not built).' });
					}
					response.set('Cache-Control', 'no-store').set('Content-Type', 'text/markdown; charset=utf-8').status(200).send(markdown);
					return;
				}
				response.set('Cache-Control', 'no-store').status(200).json(report);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// §17 (O8): download the markdown report with Content-Disposition.
		app.get('/api/edge-orchestrations/:executionId/report/download', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!orchestrator || typeof orchestrator.getReportMarkdown !== 'function') return orchestratorUnavailable(response);
				const markdown = orchestrator.getReportMarkdown(request.params.executionId);
				if (markdown === null || markdown === undefined) {
					return response.status(404).json({ code: 'EDGE_ORCH_NOT_FOUND', error: 'Execution report not found.' });
				}
				const safeToken = String(request.params.executionId).replace(/[^A-Za-z0-9._-]/g, '_');
				const filename = `edge-orchestration-${safeToken}.md`;
				response.set('Cache-Control', 'no-store')
					.set('Content-Type', 'text/markdown; charset=utf-8')
					.set('Content-Disposition', `attachment; filename="${filename}"`)
					.status(200).send(markdown);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Progress events (bounded, newest-first) ────────────────
		app.get('/api/edge-orchestrations/:executionId/events', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				const limit = boundedLimit(request.query?.limit);
				if (persistence) {
					const events = await persistence.readEvents(request.params.executionId, { limit });
					return response.set('Cache-Control', 'no-store').status(200).json({ events });
				}
				if (orchestrator && typeof orchestrator.readEvents === 'function') {
					const events = await orchestrator.readEvents(request.params.executionId, { limit });
					if (events === null || events === undefined) {
						return response.status(503).json({ code: 'EDGE_ORCH_PERSISTENCE_UNAVAILABLE', error: 'Orchestration events are not available in this deployment mode.' });
					}
					return response.set('Cache-Control', 'no-store').status(200).json({ events, persistenceNote: persistenceNote() });
				}
				return response.status(503).json({ code: 'EDGE_ORCH_PERSISTENCE_UNAVAILABLE', error: 'Orchestration events are not available in this deployment mode.' });
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
