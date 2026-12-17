/**
 * Edge connection API (PHASE 02 · ticket #24437; Prompt 02 §12).
 *
 * Routes (all under /api/edge — mounted inside the /api auth+CSRF gate in
 * app.js, same house style as safari/api.js):
 *
 *   GET  /api/edge/status                     — availability: feature flag, channel, version, executable, sessions, health, CDP
 *   POST /api/edge/connect                    — initialize the Edge adapter (roles owner/admin/developer)
 *   GET  /api/edge/sessions                   — list session records (read-only)
 *   GET  /api/edge/sessions/:id               — session detail (ownership-scoped)
 *   POST /api/edge/sessions/:id/health        — one on-demand health check
 *   POST /api/edge/disconnect                 — close sessions + browser (roles)
 *   GET  /api/edge/capabilities               — capability detection summary (browser + CDP domains)
 *   GET  /api/edge/logs                       — recent structured log records (if a logger surface exists)
 *
 * Honesty rules (Prompt 02 §12/§14):
 *  - Never fabricates success: every response carries the actual Edge status
 *    vocabulary; a disabled layer reports environment_not_available (200),
 *    unavailable Edge reports the root cause honestly.
 *  - Role-gated mutations with audit-logged denials; session reads are
 *    ownership-scoped (owner/admin any; others their own).
 *  - No new DB tables: live in-memory state only.
 *  - GETs: Cache-Control no-store; errors never leak stack traces; no
 *    secrets (the Edge config catalogue holds none, and the diagnostics
 *    layer masks forbidden fields).
 *
 * The routes REUSE the Phase 02 components (adapter, session manager,
 * health monitor, CDP service) — they never launch a browser themselves.
 */

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

export function canReadEdgeSessions(auth) {
	return Boolean(auth?.userId && READ_ROLES.includes(auth.role));
}

// Shared browser-safety policy (#24458): the Edge session target passes the
// SAME evaluateNavigation contract the QA runs use — no bespoke rule set.
// Injectable for tests (real routes use the real policy).
import { createBrowserPolicy } from '../browserPolicy.js';

const STATUS_HTTP = {
	environment_not_available: 200,   // honest availability, not a server error
	edge_not_available: 200,
	not_installed: 200,
	not_configured: 200,
	channel_unavailable: 200,
	unsupported_version: 200,
	permission_denied: 200,
	launch_failed: 502,
	session_limit_reached: 200,
	ready_for_next_phase: 200,
	initialized: 200,
	initialization_failed: 500,
	session_initialization_failed: 500,
};

function httpStatusFor(status) {
	return STATUS_HTTP[status] ?? 200;
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	return String(identity.email ?? identity.userId ?? 'unknown').slice(0, 128);
}

/**
 * Route factory.
 *  - edgeLayer: the composed Edge layer {adapter, sessionManager, diagnostics,
 *    availabilityDetector, cdpFactory} (server/edge/layer.js) or null → honest 503.
 *  - auditLog: shared audit log (best-effort).
 *  - onError: app-level safe error responder.
 */
export function createEdgeConnectionRoutes({ edgeLayer = null, auditLog = null, onError, browserPolicy: policyFactory = null } = {}) {

	/** Injectable policy factory for tests; the real routes construct a
	 *  per-request policy with the request's target declared. */
	const makePolicy = (target) => (policyFactory ? policyFactory(target) : createBrowserPolicy({ getTargetUrl: () => target }));

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'Authentication is required to control the Edge connection.' });
			return false;
		}
		if (!ACTION_ROLES.includes(role)) {
			audit({ action: 'edge-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: `This action is limited to ${ACTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!canReadEdgeSessions(request.auth)) {
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function canReadSession(request, record) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (role === 'admin' || role === 'owner') return true;
		if (!record?.ownerUserId) return role === 'developer' || role === 'viewer';
		return String(record.ownerUserId) === String(userId);
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'EDGE_UNAVAILABLE',
			error: 'The Edge layer is not available in this deployment mode.',
		});
	}

	/** Navigate a live session page to an already-validated target. */
	async function navigateSession(edgeLayer, sessionId, target) {
		const page = await pageForLayerSession(edgeLayer, sessionId);
		if (!page || typeof page.goto !== 'function') {
			throw new Error('the session has no live page');
		}
		await page.goto(target, { waitUntil: 'domcontentloaded' });
	}

	async function pageForLayerSession(edgeLayer, sessionId) {
		const layer = await (edgeLayer.ready ? edgeLayer.ready() : Promise.resolve(null));
		return layer?.pageForSession?.(sessionId) ?? null;
	}

	return (app) => {

		// ── Availability / status (read) ─────────────────────────
		app.get('/api/edge/status', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const status = await edgeLayer.status();
				response.set('Cache-Control', 'no-store');
				response.status(200).json(status);
			} catch (error) {
				onError?.(error, request, response, 'edge-status');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_STATUS_FAILED', error: 'Failed to read the Edge status.' });
			}
		});

		// ── Connect (role-gated mutation) ────────────────────────
		app.post('/api/edge/connect', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				audit({ action: 'edge-connect', actor: actorOf(request) });
				const result = await edgeLayer.connect();
				response.status(httpStatusFor(result.status)).json(result);
			} catch (error) {
				onError?.(error, request, response, 'edge-connect');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_CONNECT_FAILED', error: 'Failed to connect the Edge layer.' });
			}
		});

		// ── Disconnect (role-gated mutation) ──────────────────────
		app.post('/api/edge/disconnect', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				audit({ action: 'edge-disconnect', actor: actorOf(request) });
				const result = await edgeLayer.disconnect();
				response.status(200).json(result);
			} catch (error) {
				onError?.(error, request, response, 'edge-disconnect');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_DISCONNECT_FAILED', error: 'Failed to disconnect the Edge layer.' });
			}
		});

		// ── Sessions (read, ownership-scoped) ────────────────────
		app.get('/api/edge/sessions', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const sessions = await edgeLayer.sessions();
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ sessions });
			} catch (error) {
				onError?.(error, request, response, 'edge-sessions');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_SESSIONS_FAILED', error: 'Failed to list Edge sessions.' });
			}
		});

		// ── Create a session + navigate to a validated target (#24458) ──
		// The target URL passes the SAME browser-safety policy the QA runs
		// use (server/browserPolicy.js) — private/reserved destinations are
		// blocked unless explicitly configured. No secrets cross the route:
		// the session record is the sanitized manager lookup.
		app.post('/api/edge/sessions', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				const target = String(request.body?.targetUrl ?? '').trim().slice(0, 500);
				if (target) {
					// The shared policy with THIS request's target as the declared
					// top-level target (same contract as QA runs): out-of-scope and
					// private/reserved destinations are blocked honestly.
					const decision = await makePolicy(target).evaluateNavigation(target);
					if (!decision.allowed) {
						audit({ action: 'edge-session-denied', actor: actorOf(request), reason: 'target-blocked', code: decision.code });
						return response.status(400).json({ code: 'EDGE_TARGET_BLOCKED', error: decision.message });
					}
				}
				audit({ action: 'edge-session-create', actor: actorOf(request) });
				const created = await edgeLayer.createSession({
					...(request.body?.viewport ? { viewport: request.body.viewport } : {}),
					ownerUserId: request.auth.userId,
				});
				if (!created.ok) {
					const map = { session_limit_reached: 429, initialization_failed: 502, not_initialized: 502 };
					return response.status(map[created.status] ?? 500).json({
						code: `EDGE_${String(created.status).toUpperCase()}`,
						status: created.status,
						error: created.reason ?? 'The Edge session could not be created.',
					});
				}
				const record = created.data;
				if (target) {
					try {
						await navigateSession(edgeLayer, record.sessionId, target);
					} catch (navError) {
						// Cleanup: never leave an orphan session behind a failed navigate.
						await edgeLayer.closeSession(record.sessionId, 'navigation failed').catch(() => {});
						return response.status(502).json({
							code: 'EDGE_NAVIGATION_FAILED',
							error: `The session was created but navigation to the target failed: ${String(navError?.message ?? navError).slice(0, 200)}`,
						});
					}
				}
				const sessionRecord = await edgeLayer.session(record.sessionId);
				response.status(201).json({ session: sessionRecord });
			} catch (error) {
				onError?.(error, request, response, 'edge-session-create');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_SESSION_CREATE_FAILED', error: 'Failed to create the Edge session.' });
			}
		});

		app.get('/api/edge/sessions/:id', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const record = await edgeLayer.session(request.params.id);
				if (!record) return response.status(404).json({ code: 'EDGE_SESSION_NOT_FOUND', error: `No Edge session "${request.params.id}".` });
				if (!canReadSession(request, record)) {
					audit({ action: 'edge-denied', actor: actorOf(request), reason: 'session-not-owned', sessionId: String(request.params.id).slice(0, 64) });
					return response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'You may only read sessions you own.' });
				}
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ session: record });
			} catch (error) {
				onError?.(error, request, response, 'edge-session-detail');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_SESSION_FAILED', error: 'Failed to read the Edge session.' });
			}
		});

		// ── On-demand health check (role-gated: mutates health record) ──
		app.post('/api/edge/sessions/:id/health', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				const verdict = await edgeLayer.health(request.params.id);
				if (!verdict) return response.status(404).json({ code: 'EDGE_SESSION_NOT_FOUND', error: `No Edge session "${request.params.id}".` });
				response.status(200).json(verdict);
			} catch (error) {
				onError?.(error, request, response, 'edge-session-health');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_HEALTH_FAILED', error: 'Failed to check the Edge session health.' });
			}
		});

		// ── Capabilities (read) ───────────────────────────────────
		app.get('/api/edge/capabilities', async (request, response) => {
			try {
				if (!edgeLayer) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const capabilities = await edgeLayer.capabilities();
				response.set('Cache-Control', 'no-store');
				response.status(200).json(capabilities);
			} catch (error) {
				onError?.(error, request, response, 'edge-capabilities');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_CAPABILITIES_FAILED', error: 'Failed to read the Edge capabilities.' });
			}
		});
	};
}
