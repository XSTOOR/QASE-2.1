/**
 * DAE F11 (#24688): HTTP routes for unified executions.
 *
 * POST /api/executions            — launch a parent execution (QA + SQA +
 *                                   Founder modes over one or more sites).
 *                                   DAE F12 (#24690): per-site SSRF
 *                                   pre-flight (fail-closed) + site
 *                                   allowlist (403) + duplicate-origin
 *                                   collapse, all at admission.
 * GET  /api/executions            — list parents (newest first)
 * GET  /api/executions/:id        — parent + children (each child links to
 *                                   its own full session report)
 * GET  /api/executions/:id/events — SSE progress (child-started/ended,
 *                                   status transitions)
 * POST /api/executions/:id/cancel — abort remaining children, mark the
 *                                   parent cancelled (8-ladder status)
 *
 * Auth: same instance-auth guard as every other /api route (global
 * middleware); mutations ride the global CSRF double-submit check. Local
 * mode (no Postgres) → 501, never a simulated execution.
 */
import { normalizeExecutionRequest, runUnifiedExecution } from './controller.js';
import { validateTargets } from './multisite.js';
import { PublicInputError } from '../publicErrors.js';

export function createUnifiedExecutionRoutes({ services, safeErrorResponse, environment = {} }) {
	return (app) => {
		// Live parents being executed (id → AbortController). In-process only;
		// a restart leaves parents 'running' — the GET route reports them
		// honestly as 'running' with a stale updatedAt note.
		const live = new Map();

		// DAE F14 (#24694): launch a unified execution (parent record +
		// detached run). Shared by the POST create route and the retry route
		// so both paths share the live-controller map and SSE progress.
		const launchUnifiedExecution = (normalized, { request, response }) => {
			const controller = new AbortController();
			const launchers = {
				// Each launcher runs one child session's turn to completion
				// through the EXISTING agent dispatch (mode-aware), awaited
				// so the parent records the child outcome honestly.
				// runChildToCompletion wires the parent cancel signal into
				// the child: an abort mid-child stops the live engine turn
				// (services.agent.stop aborts the session's own controller)
				// instead of waiting for the child to finish.
				qa: async (session, taskText) => runChildToCompletion(services, session, { task: taskText }, controller.signal),
				sqa: async (session) => runChildToCompletion(services, session, { task: session.targetUrl }, controller.signal),
				founder: async (session) => runChildToCompletion(services, session, { task: session.targetUrl }, controller.signal)
			};
			const emit = (parent, children, event) => {
				try {
					services.runs?.bus?.emit?.(parent.id, { type: `uexec.${event.type}`, sessionId: parent.id, ts: Date.now(), ...event, children });
				} catch { /* progress fan-out never stalls execution */ }
			};
			// The live map is keyed by the PARENT id, which the controller
			// hands us in onCreated BEFORE any child starts — no detached
			// .then race. The .finally removes the exact id the controller
			// registered; a second (defensive) delete of the same id is a
			// no-op.
			let executionId = null;
			const executionPromise = runUnifiedExecution({
				normalized,
				services,
				repository: services.unifiedExecutionRepository,
				launchers,
				environment,
				ownerUserId: request.auth?.userId,
				cohort: request.auth?.role,
				signal: controller.signal,
				onChildUpdate: emit,
				onCreated: (parent) => { executionId = parent.id; live.set(parent.id, controller); }
			});
			void executionPromise.finally(() => {
				// Keep the controller registered until the final record is
				// written, then drop it (the execution is finished).
				if (executionId) live.delete(executionId);
			}).catch(error => {
				console.error('[uexec] execution failed:', error?.message);
			});
			// 202 Accepted: the parent runs detached; progress via SSE.
			// The parent id is available once the controller's onCreated
			// fires (after the repository row exists, before any child
			// starts) — the response resolves with it but never waits on
			// the run itself.
			new Promise(resolve => {
				if (executionId) resolve();
				else {
					const poll = setInterval(() => { if (executionId || response.writableEnded) { clearInterval(poll); resolve(); } }, 10);
				}
			}).then(() => {
				if (!response.headersSent) {
					response.status(202).json({
						accepted: true,
						id: executionId,
						note: 'Unified execution started. Progress via /api/executions/:id/events.'
					});
				}
			}).catch(() => {
				if (!response.headersSent) response.status(202).json({ accepted: true, note: 'Unified execution started. Progress via /api/executions/:id/events.' });
			});
		};

	// DAE F14 (#24694): merge a stored parent's request shape with retry
		// overrides. The stored record carries targets as [{url, siteOrigin,
		// status}] and the fan-out dims under options — both are unwound back
		// into the ORIGINAL request shape before re-normalization, so a
		// retry replays the exact same fan-out. Retry re-validates the merged
		// shape so a stale/bad stored shape fails honestly (422), never a
		// partial replay.
		const mergeRetryRequest = (stored, overrides) => {
			const base = {};
			if (stored) {
				if (Array.isArray(stored.targets)) base.targets = stored.targets.map(t => (t && typeof t === 'object') ? t.url : t);
				if (Array.isArray(stored.modes)) base.modes = [...stored.modes];
				if (Array.isArray(stored.options?.browsers)) base.browsers = [...stored.options.browsers];
				if (Array.isArray(stored.options?.devices)) base.devices = [...stored.options.devices];
				if (typeof stored.options?.customInstructions === 'string') base.customInstructions = stored.options.customInstructions;
			}
			return { ...base, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
		};

		app.post('/api/executions', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const normalized = (() => {
					try { return normalizeExecutionRequest(request.body); }
					catch (error) { throw new PublicInputError(error.message, 422); }
				})();
				// DAE F12 (#24690): multi-site admission guards, fail-closed:
				// SSRF pre-flight per target (unreachable/unsafe → 422 naming
				// the host), site allowlist when configured (403), duplicate
				// origins collapsed. A partially-guarded multi-site run never
				// starts.
				try {
					const { targets } = await validateTargets({
						normalized,
						environment,
						probe: services.probeTargetReachability ?? (async () => ({ ok: true }))
					});
					normalized.targets = targets;
				} catch (error) {
					if (error?.name === 'SiteAdmissionError') {
						response.status(error.statusCode).json({ error: error.message, code: error.code });
						return;
					}
					throw error;
				}
				launchUnifiedExecution(normalized, { request, response });
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		app.get('/api/executions', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const limit = Number(request.query.limit);
				const executions = await services.unifiedExecutionRepository.list({ limit: Number.isFinite(limit) && limit >= 1 ? limit : 50 });
				response.json({ executions });
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		app.get('/api/executions/:id', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const execution = await services.unifiedExecutionRepository.get(String(request.params.id ?? ''));
				if (!execution) { response.status(404).json({ error: 'Unified execution not found.' }); return; }
				response.json({ execution });
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		app.get('/api/executions/:id/events', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const execution = await services.unifiedExecutionRepository.get(String(request.params.id ?? ''));
				if (!execution) { response.status(404).json({ error: 'Unified execution not found.' }); return; }
				if (!services.events?.subscribe) { response.status(501).json({ error: 'Event transport unavailable.' }); return; }
				let closed = false;
				let heartbeat = null;
				let unsubscribe;
				const cleanup = () => {
					closed = true;
					if (heartbeat) clearInterval(heartbeat);
					const dispose = unsubscribe;
					unsubscribe = undefined;
					if (typeof dispose === 'function') {
						try { Promise.resolve(dispose()).catch(() => {}); } catch { /* gone */ }
					}
				};
				const endStream = () => { cleanup(); if (!response.destroyed && !response.writableEnded) response.end(); };
				response.once('close', cleanup);
				response.once('error', cleanup);
				request.once('aborted', cleanup);
				response.writeHead(200, {
					'Content-Type': 'text/event-stream',
					'Cache-Control': 'no-cache, no-transform',
					Connection: 'keep-alive',
					'X-Accel-Buffering': 'no'
				});
				const write = chunk => {
					if (closed || response.destroyed || response.writableEnded) { cleanup(); return; }
					try { response.write(chunk); } catch { endStream(); }
				};
				write(': connected\n\n');
				try {
					unsubscribe = await services.events.subscribe(request.params.id, event => {
						if (closed) return;
						try { write(`data: ${JSON.stringify(event)}\n\n`); } catch { endStream(); }
					});
				} catch { endStream(); return; }
				if (closed || response.destroyed || response.writableEnded) { cleanup(); return; }
				heartbeat = setInterval(() => { if (!closed) write(': ping\n\n'); }, 15000);
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		app.post('/api/executions/:id/cancel', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const id = String(request.params.id ?? '');
				const execution = await services.unifiedExecutionRepository.get(id);
				if (!execution) { response.status(404).json({ error: 'Unified execution not found.' }); return; }
				if (['cancelled', 'passed', 'failed'].includes(execution.status)) {
					response.status(409).json({ error: `Execution already finished (${execution.status}).` });
					return;
				}
				const controller = live.get(id);
				if (controller) {
					controller.abort();
					live.delete(id);
					response.json({ cancelled: true, note: 'The in-flight child turn is being stopped; remaining children will be marked skipped.' });
					return;
				}
				// No live controller in THIS process (restart, or finished between
				// the GET and here): mark the parent cancelled — remaining
				// children keep whatever the store recorded (honest, never
				// fabricated completions).
				const updated = await services.unifiedExecutionRepository.setStatus({ id, status: 'cancelled' });
				response.json({ cancelled: true, execution: updated, note: 'No live controller in this process; parent marked cancelled.' });
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		// DAE #24694 (F14): F3-validated consolidated report export. The PARENT
		// never aggregates fabricated findings — findings: [] and a reports[]
		// link per child run (each child exports its own validated report via
		// GET /api/sessions/:id/report.json). Validation failure refuses the
		// export loudly (500 + details), same contract as the session route.
		app.get('/api/executions/:id/report.json', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const id = String(request.params.id ?? '');
				const execution = await services.unifiedExecutionRepository.get(id);
				if (!execution) { response.status(404).json({ error: 'Unified execution not found.' }); return; }
				const { buildUnifiedExecutionReport } = await import('./report.js');
				const outcome = buildUnifiedExecutionReport(execution);
				if (!outcome.ok) {
					request.log?.error?.('report.json: unified execution report failed schema validation', { executionId: id, errors: outcome.errors.slice(0, 10) });
					return response.status(500).json({
						error: 'Execution report failed schema validation and was not exported.',
						details: outcome.errors.slice(0, 10).map(e => `${e.path}: ${e.message}`)
					});
				}
				response.set('Content-Disposition', `attachment; filename="qase-unified-${id}.json"`).type('application/json').send(JSON.stringify(outcome.value, null, 2));
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});

		// DAE #24694 (F14): retry a finished parent as a NEW execution (the
		// original record is immutable history). The stored targets/modes/
		// options are replayed; request-body overrides (targets, modes,
		// browsers, devices, engine, device) pass through the SAME
		// normalization + admission path as a fresh launch — an unnormalizable
		// stored shape is refused honestly (422), never partially retried.
		app.post('/api/executions/:id/retry', async (request, response) => {
			try {
				if (!services.unifiedExecutionRepository) {
					response.status(501).json({ error: 'Unified executions are not available in this deployment mode (Postgres required).' });
					return;
				}
				const id = String(request.params.id ?? '');
				const original = await services.unifiedExecutionRepository.get(id);
				if (!original) { response.status(404).json({ error: 'Unified execution not found.' }); return; }
				if (['pending', 'running'].includes(original.status)) {
					response.status(409).json({ error: `Execution is still ${original.status}; cancel it before retrying.` });
					return;
				}
				const retryRequest = mergeRetryRequest(original, request.body);
				const normalized = (() => {
					try { return normalizeExecutionRequest(retryRequest); }
					catch (error) { throw new PublicInputError(`Retry could not be prepared: ${error.message}`, 422); }
				})();
				// Same fail-closed admission as a fresh launch (SSRF/allowlist/
				// duplicate collapse) — a retry never bypasses the guards.
				try {
					const { targets } = await validateTargets({
						normalized,
						environment,
						probe: services.probeTargetReachability ?? (async () => ({ ok: true }))
					});
					normalized.targets = targets;
				} catch (error) {
					if (error?.name === 'SiteAdmissionError') {
						response.status(error.statusCode).json({ error: error.message, code: error.code });
						return;
					}
					throw error;
				}
				// Reuse the launch machinery below by delegating to the same
				// detached-run flow as POST /api/executions.
				return launchUnifiedExecution(normalized, { request, response });
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
	};
}

/**
 * Run one child session's turn to completion through the EXISTING agent
 * dispatch. services.agent.runTurn is mode-aware (qa/sqa/founder), runs
 * detached internally; we await it so the parent records the outcome.
 *
 * #24688 cancel wiring: the parent controller's signal is bridged to the
 * child turn. On abort we ask services.agent.stop(session.id) — the same
 * stop the /api/sessions/:id/stop route uses — which aborts the session's
 * OWN live-record controller (every engine's engineEntry stamps it:
 * record.controller = the AbortController whose signal the engine loop
 * polls). The engine then finishes its abort path (honest stopped/skipped
 * phases), runTurn settles, and the controller records the child's real
 * final status. If the turn already finished on its own, stop() is a
 * best-effort no-op (no live record → runtime disposal only).
 */
async function runChildToCompletion(services, session, turnOptions, parentSignal) {
	if (!parentSignal) {
		await services.agent.runTurn(session, turnOptions, services.runs, services.deviceRuntime);
		return;
	}
	const onAbort = () => {
		try { services.agent.stop?.(session.id); } catch { /* best effort — the controller records honestly regardless */ }
	};
	parentSignal.addEventListener('abort', onAbort, { once: true });
	try {
		await services.agent.runTurn(session, turnOptions, services.runs, services.deviceRuntime);
	} finally {
		parentSignal.removeEventListener('abort', onAbort);
	}
}
