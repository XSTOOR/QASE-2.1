/**
 * Safari connection API (Phase 02 · ticket #23528; Prompt 02 §11/§12).
 *
 * Routes (all under /api/safari — mounted inside the /api auth+CSRF gate in
 * app.js, same house style as domPhaseExecution/api.js):
 *
 *   GET  /api/safari/status                        — availability: feature flag, endpoint, platform, driver, session, health
 *   POST /api/safari/connect                       — initialize + connect (roles owner/admin/developer)
 *   GET  /api/safari/sessions                      — list live session records (read-only)
 *   GET  /api/safari/sessions/:id                  — session detail (ownership check)
 *   POST /api/safari/sessions/:id/validate         — re-validate the session against the live driver
 *   POST /api/safari/sessions/:id/health           — one on-demand bounded health check
 *   POST /api/safari/disconnect                    — terminate the Safari connection + sessions (roles)
 *   GET  /api/safari/logs                          — most recent buffered structured log records
 *   GET  /api/safari/config                        — resolved connection config (validated, clamped, no secrets)
 *
 * Honesty rules (Prompt 02):
 *  - never fabricates success: every response body carries the actual Safari
 *    execution status vocabulary; connect on this Linux host returns
 *    environment_not_available with an actionable reason.
 *  - SAF-CON-022: role-gated mutations with audit-logged denials; session
 *    read is ownership-scoped (owner/admin or the record's ownerUserId).
 *  - No new DB tables: everything is live in-memory state + logs.
 *  - GETs: Cache-Control no-store; errors never leak stack traces.
 */

const DEFAULT_LOG_LIMIT = 100;
const MAX_LOG_LIMIT = 500;
const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

const STATUS_HTTP = {
	environment_not_available: 200,   // honest availability, not a server error
	webdriver_not_available: 200,
	browser_not_installed: 200,
	connection_failed: 502,
	capability_unsupported: 200,
	partially_supported: 200,
	initialization_failed: 500,
	ready_for_next_phase: 200,
	initialized: 200
};

function httpStatusFor(safariStatus) {
	return STATUS_HTTP[safariStatus] ?? 200;
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	const label = identity.email ?? identity.userId ?? 'unknown';
	return String(label).slice(0, 128);
}

/**
 * Route factory. Dependencies:
 *  - adapter: the shared Safari adapter instance (or null → honest 503).
 *  - logger:  the Safari structured logger with recent() (or null → logs 503).
 *  - auditLog: shared audit log (best-effort, never throws).
 *  - onError: app-level safe error responder.
 */
export function createSafariConnectionRoutes({ adapter = null, logger = null, auditLog = null, orchestration = null, onError } = {}) {

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};

	/** Role gate for mutating actions (SAF-CON-022): owner/admin/developer. */
	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: 'Authentication is required to control the Safari connection.' });
			return false;
		}
		if (!ACTION_ROLES.includes(role)) {
			audit({ action: 'safari-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: `This action is limited to ${ACTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	/** Read gate: authenticated read roles. */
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

	/**
	 * Session ownership (SAF-CON-022): admin/owner may read any session;
	 * developer may read their own (ownerUserId match); viewer read-only.
	 */
	function canReadSession(request, record) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (role === 'admin' || role === 'owner') return true;
		if (!record?.ownerUserId) return role === 'developer' || role === 'viewer';
		return String(record.ownerUserId) === String(userId);
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'SAFARI_UNAVAILABLE',
			error: 'The Safari connection layer is not available in this deployment mode.'
		});
	}

	/** Honest status body: Safari status + reason, never a fake success. */
	function statusBody(safariStatus, extra = {}) {
		return {
			code: 'SAFARI_' + safariStatus.toUpperCase(),
			status: safariStatus,
			...extra
		};
	}

	return (app) => {

		// ── Availability / status (read) ─────────────────────────
		app.get('/api/safari/status', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!adapter) return unavailable(response);
				const body = {
					status: adapter.status(),
					health: adapter.health?.() ?? null,
					platform: process.platform,
					nativeExecutionPossible: process.platform === 'darwin',
					// Honest environment truth: this host is Linux — Safari
					// automation requires a remote macOS endpoint.
					endpointConfigured: Boolean(adapter.webdriverUrl ?? process.env.QASE_SAFARI_WEBDRIVER_URL),
					// Phase 14 central orchestration (#24237): adapter
					// registry state — which browser adapters are registered
					// on this instance and the live honest resolution info.
					orchestration: orchestration ? await orchestration.status() : null
				};
				response.set('Cache-Control', 'no-store').json(body);
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Resolved connection config (read; no secrets) ────────
		app.get('/api/safari/config', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				const cfg = adapter?.connectionConfig?.();
				if (!cfg) return unavailable(response);
				response.set('Cache-Control', 'no-store').json({ config: cfg });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Structured log tail (read) ────────────────────────────
		app.get('/api/safari/logs', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!logger || typeof logger.recent !== 'function') return unavailable(response);
				const raw = Number(request.query.limit);
				const limit = Number.isFinite(raw) && raw > 0 ? Math.min(MAX_LOG_LIMIT, Math.floor(raw)) : DEFAULT_LOG_LIMIT;
				const records = logger.recent(limit);
				response.set('Cache-Control', 'no-store').json({ records, count: records.length, limit });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Connect (action) ──────────────────────────────────────
		app.post('/api/safari/connect', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!adapter) return unavailable(response);
				const result = await adapter.connect();
				audit({
					action: 'safari-connect', actor: actorOf(request),
					outcome: result.status,
					attempts: result.data?.attempts ?? undefined
				});
				response.status(httpStatusFor(result.status)).json(statusBody(result.status, {
					reason: result.reason ?? null,
					data: result.data ?? null
				}));
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Sessions (read) ───────────────────────────────────────
		app.get('/api/safari/sessions', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!adapter) return unavailable(response);
				const sessions = adapter.listSessions?.() ?? [];
				// Ownership filter: each caller only sees sessions they may read.
				const visible = sessions.filter(record => canReadSession(request, record));
				response.set('Cache-Control', 'no-store').json({ sessions: visible, count: visible.length });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.get('/api/safari/sessions/:id', async (request, response) => {
			try {
				if (!authorizeRead(request, response)) return;
				if (!adapter) return unavailable(response);
				const record = adapter.getSession?.(request.params.id) ?? null;
				if (!record) {
					return response.status(404).json({ code: 'SAFARI_SESSION_NOT_FOUND', error: 'No Safari session with that id exists.' });
				}
				if (!canReadSession(request, record)) {
					audit({ action: 'safari-session-denied', actor: actorOf(request), sessionId: record.sessionId, reason: 'not-session-owner' });
					return response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: 'You do not have access to this Safari session.' });
				}
				response.set('Cache-Control', 'no-store').json({ session: record });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Validate a session (action — touches the live driver) ─
		app.post('/api/safari/sessions/:id/validate', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!adapter) return unavailable(response);
				const record = adapter.getSession?.(request.params.id) ?? null;
				if (!record) {
					return response.status(404).json({ code: 'SAFARI_SESSION_NOT_FOUND', error: 'No Safari session with that id exists.' });
				}
				if (!canReadSession(request, record)) {
					audit({ action: 'safari-session-denied', actor: actorOf(request), sessionId: record.sessionId, reason: 'not-session-owner' });
					return response.status(403).json({ code: 'SAFARI_FORBIDDEN', error: 'You do not have access to this Safari session.' });
				}
				const result = await adapter.validateSession?.(record.sessionId);
				audit({ action: 'safari-session-validate', actor: actorOf(request), sessionId: record.sessionId, outcome: result?.status ?? 'initialization_failed' });
				if (!result) return unavailable(response);
				response.status(httpStatusFor(result.status)).json(statusBody(result.status, {
					reason: result.reason ?? null,
					data: result.data ?? null
				}));
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── On-demand health check (action — touches the live driver) ─
		app.post('/api/safari/sessions/:id/health', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!adapter) return unavailable(response);
				const result = await adapter.checkHealth?.();
				audit({ action: 'safari-health-check', actor: actorOf(request), outcome: result?.status ?? 'initialization_failed' });
				if (!result) return unavailable(response);
				response.status(httpStatusFor(result.status)).json(statusBody(result.status, {
					reason: result.reason ?? null,
					data: result.data ?? null
				}));
			} catch (error) {
				onError(request, response, error);
			}
		});

		// ── Disconnect (action) ───────────────────────────────────
		app.post('/api/safari/disconnect', async (request, response) => {
			try {
				if (!authorizeAction(request, response)) return;
				if (!adapter) return unavailable(response);
				const result = await adapter.terminate();
				audit({ action: 'safari-disconnect', actor: actorOf(request), outcome: result.status });
				response.status(httpStatusFor(result.status)).json(statusBody(result.status, {
					reason: result.reason ?? null,
					data: result.data ?? null
				}));
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}
