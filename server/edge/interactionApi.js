/**
 * Edge DOM Phase 08 · QASE integration API routes (ticket #24494).
 *
 * HTTP surface over the interaction run service, following the
 * phase4Api.js conventions (an (app) => void mount function with
 * app.get/app.post routes): READ_ROLES include viewer, ACTION_ROLES
 * owner/admin/developer; every route is honest when the run service is
 * unavailable (503 EDGE_INTERACTION_UNAVAILABLE — never fabricated
 * results); role denials are audited; audit failures never break the
 * request; no route launches a browser itself — runs only execute
 * through the run service (POST /api/edge/interactions/run), which
 * creates a real Edge session from the Phase 02 layer.
 *
 * Routes:
 *   GET  /api/edge/interactions/config     — resolved config + mode list
 *   GET  /api/edge/interactions/categories — the 17 selectable subcategories
 *   GET  /api/edge/interactions/runs       — bounded run report list
 *   GET  /api/edge/interactions/runs/:id   — one run report (or honest 404)
 *   POST /api/edge/interactions/run        — execute a run (mode + steps)
 */
import { EDGE_INTERACTION_CATEGORIES, EDGE_INTERACTION_MODES } from './interactionVocabulary.js';

const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];
const ACTION_ROLES = ['owner', 'admin', 'developer'];
const MAX_REPORTS_RETAINED = 10;

export function createEdgeInteractionRoutes({ interactionRunService = null, auditLog = null, onError, config = null } = {}) {

	// Bounded FIFO of run summaries for the runs list (newest first).
	const runIndex = [];

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	function authorizeRead(request, response) {
		const identity = request?.auth ?? {};
		const role = identity.role ?? '';
		if (!READ_ROLES.includes(role)) {
			audit({ userId: identity.userId ?? null, action: 'edge-interaction.read', outcome: 'denied', reason: `role ${role || 'anonymous'} not permitted` });
			response.status(403).json({ code: 'EDGE_INTERACTION_FORBIDDEN', error: `Role "${role || 'anonymous'}" is not permitted to read interaction reports.` });
			return false;
		}
		return true;
	}

	function authorizeAction(request, response) {
		const identity = request?.auth ?? {};
		const role = identity.role ?? '';
		if (!ACTION_ROLES.includes(role)) {
			audit({ userId: identity.userId ?? null, action: 'edge-interaction.run', outcome: 'denied', reason: `role ${role || 'anonymous'} not permitted` });
			response.status(403).json({ code: 'EDGE_INTERACTION_FORBIDDEN', error: `Role "${role || 'anonymous'}" is not permitted to execute interaction runs.` });
			return false;
		}
		return true;
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'EDGE_INTERACTION_UNAVAILABLE',
			error: 'The Edge interaction testing engine is not available (the Edge layer failed to initialize or the service is not wired). No results are fabricated.',
		});
	}

	async function readBody(request) {
		const chunks = [];
		for await (const chunk of request) chunks.push(chunk);
		const raw = Buffer.concat(chunks).toString('utf8').slice(0, 1_000_000); // 1MB cap
		try { return { ok: true, body: raw ? JSON.parse(raw) : {} }; }
		catch { return { ok: false, reason: 'Request body is not valid JSON.' }; }
	}

	return (app) => {

		// ── Resolved config (read-only) ──
		app.get('/api/edge/interactions/config', (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!interactionRunService) { unavailable(response); return; }
				response.set('Cache-Control', 'no-store');
				response.status(200).json({
					code: 'EDGE_INTERACTION_CONFIG',
					config: {
						enabled: config?.enabled ?? false,
						screenshotMode: config?.screenshotMode ?? 'failures',
						actionTimeoutMs: config?.actionTimeoutMs ?? null,
						stepTimeoutMs: config?.stepTimeoutMs ?? null,
						maxSteps: config?.maxSteps ?? null,
						retries: config?.retries ?? null,
					},
					modes: interactionRunService.modes ?? EDGE_INTERACTION_MODES,
				});
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_INTERACTION_FAILED', error: 'The interaction config could not be read.' });
			}
		});

		// ── The 17 selectable interaction subcategories (read-only) ──
		app.get('/api/edge/interactions/categories', (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!interactionRunService) { unavailable(response); return; }
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ code: 'EDGE_INTERACTION_CATEGORIES', categories: EDGE_INTERACTION_CATEGORIES });
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_INTERACTION_FAILED', error: 'The interaction categories could not be read.' });
			}
		});

		// ── Bounded run report list (read-only) ──
		app.get('/api/edge/interactions/runs', (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!interactionRunService) { unavailable(response); return; }
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ code: 'EDGE_INTERACTION_RUNS', count: runIndex.length, runs: runIndex });
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_INTERACTION_FAILED', error: 'The interaction run list could not be read.' });
			}
		});

		// ── One run report (read-only, honest 404) ──
		app.get('/api/edge/interactions/runs/:runId', (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!interactionRunService) { unavailable(response); return; }
				const report = interactionRunService.reportFor(request.params.runId);
				if (!report) {
					response.status(404).json({ code: 'EDGE_INTERACTION_RUN_NOT_FOUND', error: `No interaction run report exists for run id "${request.params.runId}".` });
					return;
				}
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ code: 'EDGE_INTERACTION_REPORT', report });
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_INTERACTION_FAILED', error: 'The interaction run report could not be read.' });
			}
		});

		// ── Execute an interaction run (real Edge session through the run service) ──
		app.post('/api/edge/interactions/run', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!interactionRunService) { unavailable(response); return; }
				const body = await readBody(request);
				if (!body.ok) {
					response.status(400).json({ code: 'EDGE_INTERACTION_BAD_REQUEST', error: body.reason });
					return;
				}
				const runId = typeof body.body.runId === 'string' && body.body.runId ? body.body.runId : `edge-ir-${Date.now().toString(36)}`;
				const result = await interactionRunService.run({
					mode: body.body.mode ?? 'full-scan',
					targetUrl: typeof body.body.targetUrl === 'string' ? body.body.targetUrl : null,
					identity: { runId, projectId: typeof body.body.projectId === 'string' ? body.body.projectId : null },
					steps: Array.isArray(body.body.steps) ? body.body.steps : [],
					category: typeof body.body.category === 'string' ? body.body.category : null,
					rerunOf: typeof body.body.rerunOf === 'string' ? body.body.rerunOf : null,
					policy: body.body.policy && typeof body.body.policy === 'object' ? body.body.policy : {},
				});
				audit({ userId: request?.auth?.userId ?? null, action: 'edge-interaction.run', outcome: result.ok ? 'executed' : 'blocked', runId });
				// Bounded run index (summaries, not full reports).
				if (result.data) {
					runIndex.unshift({
						runId,
						mode: result.data.mode,
						status: result.data.status,
						total: result.data.summary?.total ?? 0,
						startedAt: result.data.startedAt,
						browser: result.data.browser,
					});
					while (runIndex.length > MAX_REPORTS_RETAINED) runIndex.pop();
				}
				response.set('Cache-Control', 'no-store');
				const httpStatus = result.status === 'blocked' ? 503 : result.status === 'failed' ? 400 : 200;
				response.status(httpStatus).json(result);
			} catch (error) {
				if (onError) { onError(error, request, response); return; }
				response.status(500).json({ code: 'EDGE_INTERACTION_FAILED', error: 'The interaction run could not execute.' });
			}
		});
	};
}
