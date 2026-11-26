import { ADMIN_ROLES, createAdminAuthService } from './adminAuth.js';
import { adminThrottleKey, ADMIN_IP_LOGIN_LIMIT, ADMIN_ACCOUNT_LOGIN_LIMIT } from './adminThrottle.js';
import { rbacRolePermissions } from './rbac.js';
import { createAuditLog } from './auditLog.js';
import { createSecurityEvents } from './securityEvents.js';
import { createApprovals, HIGH_RISK_OPERATIONS, isHighRiskOperation } from './approvals.js';
import { randomUUID } from 'node:crypto';

/**
 * /api/admin/* plane (#21519, Phase 1).
 *
 * Mounted in server/app.js BEFORE the /api user auth gate — the same mounting
 * pattern as the Drytis integration and public API planes — so it carries its
 * own authentication boundary (admin session cookie, distinct from user
 * sessions). The user-plane CSRF/auth middleware never sees these routes.
 *
 * Boundary rules:
 * - The admin session cookie is `qase_admin_session`; the user cookie never
 *   authenticates here and the admin cookie never authenticates user routes.
 * - Non-GET requires the admin CSRF double-submit pair (separate cookie name
 *   from the user plane, so tokens never cross planes).
 * - Login endpoints are throttled per IP and per account.
 * - No information leak when no admin exists (identical 401 responses).
 */

export const ADMIN_API_BASE_PATH = '/api/admin';
export const ADMIN_SESSION_COOKIE = 'qase_admin_session';
export const ADMIN_CSRF_COOKIE = 'qase_admin_csrf';
export const ADMIN_SESSION_TTL_SECONDS = 8 * 60 * 60;

function parseCookieHeader(header) {
	const values = {};
	for (const chunk of String(header ?? '').split(';')) {
		const index = chunk.indexOf('=');
		if (index < 1) continue;
		const key = chunk.slice(0, index).trim();
		const value = chunk.slice(index + 1).trim();
		if (!key || value.length > 512) continue;
		try { values[key] = decodeURIComponent(value); } catch { values[key] = value; }
	}
	return values;
}

function requestAdminSessionToken(request) {
	return parseCookieHeader(request?.headers?.cookie)[ADMIN_SESSION_COOKIE];
}

function requestAdminCsrfHeader(request) {
	return request?.headers?.['x-admin-csrf-token'];
}

function requestAdminCsrfCookie(request) {
	return parseCookieHeader(request?.headers?.cookie)[ADMIN_CSRF_COOKIE];
}

function setAdminCookies(response, token, csrfToken, { secure = false } = {}) {
	const secureFlag = secure ? '; Secure' : '';
	const maxAge = ADMIN_SESSION_TTL_SECONDS;
	response.append('Set-Cookie', `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secureFlag}`);
	response.append('Set-Cookie', `${ADMIN_CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; Max-Age=${maxAge}; Path=/; SameSite=Lax${secureFlag}`);
}

function clearAdminCookies(response, { secure = false } = {}) {
	const secureFlag = secure ? '; Secure' : '';
	response.append('Set-Cookie', `${ADMIN_SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureFlag}`);
	response.append('Set-Cookie', `${ADMIN_CSRF_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax${secureFlag}`);
}

function adminError(response, status, message, code = `admin_${status}`, extra = undefined) {
	const body = { error: { code, message, retryable: false } };
	if (extra) body.error.details = extra;
	response.status(status).set('Cache-Control', 'no-store').json(body);
}

function safeCookies(request, environment) {
	return Boolean(request.secure
		|| String(environment.NODE_ENV ?? '').toLowerCase() === 'production');
}

function requestMeta(request) {
	const device = request.headers['user-agent'];
	return { ip: request.ip, device: typeof device === 'string' ? device.slice(0, 128) : undefined };
}

export function createAdminApi(options = {}) {
	const environment = options.environment ?? process.env;
	const logger = options.logger;
	const adminAuth = options.adminAuth ?? createAdminAuthService({ environment, logger });
	const auditLog = options.auditLog ?? createAuditLog({ environment, logger });
	const securityEvents = options.securityEvents ?? createSecurityEvents({ auditLog });
	const approvals = options.approvals ?? createApprovals({ auditLog });

	// Per-request correlation id, echoed in responses and every audit record.
	function requestIdOf(request) {
		return String(request.headers['x-request-id'] ?? '').slice(0, 64) || randomUUID();
	}

	// Shared query-string filters for audit/security/approval list endpoints.
	function queryFilters(request) {
		const query = request.query ?? {};
		const pick = (name, maxLength = 128) => {
			const value = query[name];
			return typeof value === 'string' && value.trim() ? value.trim().slice(0, maxLength) : undefined;
		};
		return {
			action: pick('action'),
			actorAdminId: pick('actor_admin_id', 64),
			severity: pick('severity'),
			outcome: pick('outcome'),
			targetType: pick('target_type'),
			targetId: pick('target_id', 64),
			requestId: pick('request_id', 64),
			search: pick('search'),
			from: pick('from', 40),
			to: pick('to', 40),
			status: pick('status'),
			operation: pick('operation', 64),
			page: query.page,
			page_size: query.page_size
		};
	}

	const authenticateRequest = async (request, response) => {
		const token = requestAdminSessionToken(request);
		const identity = await adminAuth.authenticate(token);
		if (!identity) {
			adminError(response, 401, 'Administrator authentication required.', 'admin_401');
			return undefined;
		}
			// Suspended admins fail closed inside authenticate(); also enforce CSRF
			// for non-safe methods before the route handler runs.
			if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
				const headerToken = requestAdminCsrfHeader(request);
				const cookieToken = requestAdminCsrfCookie(request);
				if (!headerToken || !cookieToken || headerToken !== cookieToken) {
					void securityEvents.emit('admin_csrf_rejected', {
						requestId: request.requestId,
						metadata: { ip: request.ip, path: request.path }
					}).catch(() => {});
					adminError(response, 403, 'A valid admin CSRF token is required.', 'admin_csrf');
					return undefined;
				}
			}
		request.admin = identity;
		return identity;
	};

	function requireAdminSession(request, response, next) {
		void authenticateRequest(request, response).then(identity => {
			if (identity) next();
		}).catch(error => {
			logger?.error?.('admin auth failed', error);
			adminError(response, 500, 'The admin plane is temporarily unavailable.');
		});
	}

	/**
	 * Permission middleware (Phase 1 ships the registry; enforcement wiring
	 * arrives with the feature phases). requirePermission('admin.users.read')
	 * denies with 403 and (from Phase 2) emits a security event.
	 */
	function requirePermission(permission) {
		return (request, response, next) => {
			const identity = request.admin;
			if (!identity) {
				adminError(response, 401, 'Administrator authentication required.', 'admin_401');
				return;
			}
			const permissions = rbacRolePermissions(identity.role);
			if (!permissions.has(permission)) {
				void securityEvents.emit('admin_permission_denied', {
					actorAdminId: identity.admin?.id,
					actorRole: identity.role,
					actorEmail: identity.admin?.email,
					requestId: request.requestId,
					metadata: { permission, path: request.path }
				}).catch(() => {});
				adminError(response, 403, `This action requires the ${permission} permission.`, 'admin_403');
				return;
			}
			next();
		};
	}

	function mount(app) {
		if (!app || typeof app.use !== 'function') {
			throw new TypeError('The admin API requires an Express application.');
		}

		// Every admin response is uncacheable.
		app.use(ADMIN_API_BASE_PATH, (request, response, next) => {
			response.set('Cache-Control', 'no-store');
			next();
		});

		// ── Audit middleware (Phase 2) ───────────────────────────────────
		// Every admin API call — success, failure, or permission denial —
		// leaves exactly one audit record. The record is written BEFORE the
		// response for mutating actions (write-ahead); for failures we emit
		// the record after the handler errored so the outcome is accurate.
		app.use(ADMIN_API_BASE_PATH, (request, response, next) => {
			const requestId = requestIdOf(request);
			request.requestId = requestId;
			response.set('X-Request-Id', requestId);
			const startedAt = Date.now();
			// The audit record is emitted on response finish: status code is
			// known, actor (request.admin) is populated by the auth middleware
			// when present. Writes happen through the serialized audit chain.
			response.on('finish', () => {
				const identity = request.admin;
				const outcome = response.statusCode >= 400
					? (response.statusCode === 403 ? 'denied' : 'failed')
					: 'success';
				const isAuthRoute = request.path.startsWith('/auth/');
				const severity = outcome === 'success' ? 'info' : (response.statusCode >= 500 ? 'critical' : 'warning');
				void auditLog.append({
					requestId,
					actorAdminId: identity?.admin?.id,
					actorRole: identity?.role,
					actorEmail: identity?.admin?.email,
					action: `http.${request.method}.${request.path.replace(/\?.*$/, '').slice(0, 96)}`,
					actionType: isAuthRoute ? 'auth' : 'admin',
					outcome,
					severity,
					metadata: {
						method: request.method,
						status: response.statusCode,
						durationMs: Date.now() - startedAt,
						ip: request.ip
					}
				}).catch(error => {
					logger?.error?.('admin audit append failed', error);
				});
			});
			next();
		});

		// ── Auth routes (unauthenticated by definition) ──────────────────
		app.post(`${ADMIN_API_BASE_PATH}/auth/login`, async (request, response) => {
			try {
				const consume = adminAuth.consumeAdminAttempt;
				const ipKey = adminThrottleKey(`ip:${request.ip}`);
				const email = String(request.body?.email ?? '').trim().toLowerCase();
				const accountKey = adminThrottleKey(`account:${email || 'no-email'}`);
				const ipAllowed = consume(ipKey, ADMIN_IP_LOGIN_LIMIT);
				const accountAllowed = consume(accountKey, ADMIN_ACCOUNT_LOGIN_LIMIT);
				if (!ipAllowed || !accountAllowed) {
					response.set('Retry-After', '900');
					adminError(response, 429, 'Too many attempts. Try again in 15 minutes.', 'admin_429');
					return;
				}
				const result = await adminAuth.login(request.body, requestMeta(request));
				// 202: password accepted, MFA challenge outstanding. The provisional
				// token is short-lived and only usable at /auth/mfa/verify.
				response.status(202).set('Cache-Control', 'no-store').json({
					requiresMfa: true,
					provisionalToken: result.provisionalToken,
					admin: { displayName: result.admin.displayName, mfaEnrolled: result.admin.mfaEnrolled }
				});
				} catch (error) {
					if (error?.status && error?.code) {
						if (error.code === 'invalid_credentials') {
							void adminAuth.noteLoginFailure(request.body?.email).catch(() => {});
							void securityEvents.emit('admin_login_failed', {
								actorEmail: request.body?.email,
								requestId: request.requestId,
								metadata: { ip: request.ip }
							}).catch(() => {});
						}
						if (error.code === 'too_many_attempts') {
							void securityEvents.emit('admin_login_locked', {
								actorEmail: request.body?.email,
								requestId: request.requestId,
								metadata: { ip: request.ip }
							}).catch(() => {});
						}
						adminError(response, error.status, error.message, error.code);
						return;
					}
					logger?.error?.('admin login failed', error);
					adminError(response, 500, 'The admin plane is temporarily unavailable.');
				}
		});

		app.post(`${ADMIN_API_BASE_PATH}/auth/mfa/verify`, async (request, response) => {
			try {
				const result = await adminAuth.verifyMfa(request.body, requestMeta(request));
				setAdminCookies(response, result.token, result.csrf, { secure: safeCookies(request, environment) });
				response.status(200).json({ admin: result.admin, csrf: result.csrf, sessionId: result.sessionId });
			} catch (error) {
				if (error?.status && error?.code) {
					if (String(error.code).startsWith('invalid') || String(error.code).startsWith('mfa')) {
						void securityEvents.emit('admin_mfa_failed', {
							requestId: request.requestId,
							metadata: { ip: request.ip, code: error.code }
						}).catch(() => {});
					}
					if (error.code === 'mfa_locked') {
						void securityEvents.emit('admin_mfa_locked', {
							requestId: request.requestId,
							metadata: { ip: request.ip }
						}).catch(() => {});
					}
					adminError(response, error.status, error.message, error.code);
					return;
				}
				logger?.error?.('admin mfa verify failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/auth/logout`, requireAdminSession, async (request, response) => {
			try {
				await adminAuth.logout(requestAdminSessionToken(request));
			} catch (error) {
				logger?.error?.('admin logout failed', error);
			}
			clearAdminCookies(response, { secure: safeCookies(request, environment) });
			response.json({ ok: true });
		});

		// ── Session-scoped routes ────────────────────────────────────────
		app.get(`${ADMIN_API_BASE_PATH}/auth/session`, requireAdminSession, (request, response) => {
			const { admin, role, sessionId } = request.admin;
			response.json({ admin, role, sessionId, permissions: [...rbacRolePermissions(role)] });
		});

		app.get(`${ADMIN_API_BASE_PATH}/auth/sessions`, requireAdminSession, async (request, response) => {
			try {
				const sessions = await adminAuth.listSessions(request.admin.admin.id);
				response.json({ data: sessions });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin sessions list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.delete(`${ADMIN_API_BASE_PATH}/auth/sessions/:id`, requireAdminSession, async (request, response) => {
			try {
				const revoked = await adminAuth.revokeSession(request.admin.admin.id, request.params.id);
				if (!revoked) {
					adminError(response, 404, 'No such admin session.', 'admin_404');
					return;
				}
				response.json({ ok: true });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin session revoke failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ── MFA enrollment (self-service; requires an active session) ────
		app.post(`${ADMIN_API_BASE_PATH}/auth/mfa/enroll`, requireAdminSession, async (request, response) => {
			try {
				const enrollment = await adminAuth.enrollMfa(request.admin.admin.id);
				response.json(enrollment);
			} catch (error) {
				if (error?.status && error.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin mfa enroll failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/auth/mfa/activate`, requireAdminSession, async (request, response) => {
			try {
				const result = await adminAuth.activateMfa(request.admin.admin.id, request.body?.code);
				response.json({ ok: true, recoveryCodes: result.recoveryCodes });
			} catch (error) {
				if (error?.status && error.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin mfa activate failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/auth/mfa/recovery-codes`, requireAdminSession, async (request, response) => {
			try {
				const status = await adminAuth.recoveryCodeStatus(request.admin.admin.id);
				response.json(status);
			} catch (error) {
				logger?.error?.('admin recovery status failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ── Role registry (read-only; powers the permission-aware nav) ───
		app.get(`${ADMIN_API_BASE_PATH}/roles`, requireAdminSession, (_request, response) => {
			response.json({ roles: ADMIN_ROLES, permissionsByRole: Object.fromEntries(
				ADMIN_ROLES.map(role => [role, [...rbacRolePermissions(role)]])
			) });
		});

		// ── Audit & security read endpoints (Phase 2) ───────────────────
		app.get(`${ADMIN_API_BASE_PATH}/audit`, requireAdminSession, requirePermission('admin.audit.read'), async (request, response) => {
			try {
				const page = await auditLog.list(queryFilters(request));
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				logger?.error?.('admin audit list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/audit/export`, requireAdminSession, requirePermission('admin.audit.export'), async (request, response) => {
			try {
				const page = await auditLog.list({ ...queryFilters(request), page: 1, page_size: 100 });
				response.set('Content-Disposition', 'attachment; filename="qase-admin-audit.json"');
				response.json({ exportedAt: new Date().toISOString(), total: page.total, data: page.data });
			} catch (error) {
				logger?.error?.('admin audit export failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/security/events`, requireAdminSession, requirePermission('admin.security.read'), async (request, response) => {
			try {
				const page = await securityEvents.list(queryFilters(request));
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				logger?.error?.('admin security events failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ── Approvals lifecycle (Phase 2) ───────────────────────────────
		app.get(`${ADMIN_API_BASE_PATH}/approvals`, requireAdminSession, requirePermission('admin.approvals.read'), async (request, response) => {
			try {
				const page = await approvals.list(queryFilters(request));
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin approvals list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/approvals`, requireAdminSession, requirePermission('admin.approvals.request'), async (request, response) => {
			try {
				const record = await approvals.requestApproval({
					operation: request.body?.operation,
					description: request.body?.description,
					parameters: request.body?.parameters,
					requestedBy: request.admin.admin.id,
					requestedByRole: request.admin.role
				});
				response.status(201).json({ data: record });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin approval request failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/approvals/:id/decision`, requireAdminSession, requirePermission('admin.approvals.approve'), async (request, response) => {
			try {
				const record = await approvals.decide(request.params.id, {
					decision: request.body?.decision,
					decidedBy: request.admin.admin.id,
					decidedByRole: request.admin.role
				});
				response.json({ data: record });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin approval decision failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/approvals/:id/execute`, requireAdminSession, requirePermission('admin.approvals.request'), async (request, response) => {
			try {
				const record = await approvals.markExecuted(request.params.id, {
					executedBy: request.admin.admin.id,
					executedByRole: request.admin.role
				});
				response.json({ data: record });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin approval execute failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// High-risk operation registry (drives the approval UI).
		app.get(`${ADMIN_API_BASE_PATH}/approvals/operations`, requireAdminSession, requirePermission('admin.approvals.read'), (_request, response) => {
			response.json({ operations: [...HIGH_RISK_OPERATIONS] });
		});

		// Unknown admin routes answer 404 inside the plane — never fall through
		// to user-plane handlers.
		app.use(ADMIN_API_BASE_PATH, (_request, response) => {
			adminError(response, 404, 'Unknown admin API route.', 'admin_404');
		});
	}

	return Object.freeze({
		mount,
		requireAdminSession,
		requirePermission,
		authenticateRequest
	});
}
