import { ADMIN_ROLES, createAdminAuthService } from './adminAuth.js';
import { createPostgresAdminAuthStore } from './adminAuthPostgres.js';
import { createPostgresPool } from '../postgres/pool.js';
import { createAdminThrottle, adminThrottleKey, ADMIN_IP_LOGIN_LIMIT, ADMIN_ACCOUNT_LOGIN_LIMIT } from './adminThrottle.js';
import { rbacRolePermissions, rbacRegistry } from './rbac.js';
import { createAuditLog } from './auditLog.js';
import { createSecurityEvents } from './securityEvents.js';
import { createApprovals, HIGH_RISK_OPERATIONS, isHighRiskOperation } from './approvals.js';
import { createPlatformData, parseDateRange, ADMIN_PAGE_MAX } from './platformData.js';
import { createAiManagementStore } from './aiManagement.js';
import {
	createSettingsStore, createMaintenanceGate, SETTINGS_REGISTRY,
	infrastructureStatus, stuckRunScan, createQuotaAdmission
} from './infrastructureCenter.js';
import { PROVIDERS, defaultModelForProvider } from '../config.js';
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

/**
 * Backend selection for the admin identity store. QASE_RUN_STORE=postgres
 * swaps the local JSON store for the Postgres repositories behind the same
 * interface; anything else keeps the local default. Pool creation failures
 * are fatal in postgres mode (fail closed), exactly like serviceFactory.
 */
function createAdminAuthServiceForEnvironment(environment, logger) {
	const mode = String(environment?.QASE_RUN_STORE ?? 'local').trim().toLowerCase();
	if (mode !== 'postgres') {
		return createAdminAuthService({ environment, logger });
	}
	// Lazy import side effect is avoided by construction: pool.js throws on a
	// missing connection string before any query is attempted.
	const pool = createPostgresPool({ environment, applicationName: 'qase-admin' });
	logger?.info?.('admin auth store: postgres backend');
	return createPostgresAdminAuthStore({ pool });
}

export function createAdminApi(options = {}) {
	const environment = options.environment ?? process.env;
	const logger = options.logger;
	// Dual backend: local JSON store (default) or Postgres repositories,
	// selected exactly like every other QASE service via QASE_RUN_STORE.
	const adminAuth = options.adminAuth ?? createAdminAuthServiceForEnvironment(environment, logger);
	const adminThrottle = options.adminThrottle ?? createAdminThrottle();
	const auditLog = options.auditLog ?? createAuditLog({ environment, logger });
	const securityEvents = options.securityEvents ?? createSecurityEvents({ auditLog });
	const approvals = options.approvals ?? createApprovals({ auditLog });
	// Phase 4: REAL system data. The application passes its own services /
	// tenant context / operations controls so admin reads and writes reuse
	// the exact stores the user plane runs on (never parallel copies).
	const servicesRef = options.services ? {
		services: options.services,
		tenantContext: options.tenantContext,
		operations: options.operations,
		executionQueue: options.executionQueue
	} : undefined;
	const authServiceRef = options.services?.auth;
	// Run-store mode + pool, used by write operations that must touch the
	// tenant tables directly (organization archival). Local mode keeps the
	// honest-unavailability contract instead of faking a status change.
	const storeMode = String(environment?.QASE_RUN_STORE ?? 'local').trim().toLowerCase();
	const poolRef = storeMode === 'postgres' && options.pool ? options.pool : undefined;
	// Phase 6: centralized AI management over the existing model gateway.
	// The store layer is dual backend (local JSON / Postgres migrations
	// 049+050), selected with the same QASE_RUN_STORE switch as everything
	// else. Enforcement (quota guard) lives in the service composition, not
	// here — this surface is management only.
	const aiManagement = options.aiManagement ?? createAiManagementStore({ environment, logger, pool: poolRef });
	// Phase 7: infrastructure control center — settings store (validated,
	// audited, dual backend on migration 049), maintenance gate, quota
	// admission helpers, and the live infrastructure health matrix.
	const settingsStore = options.settingsStore ?? createSettingsStore({
		environment, logger, pool: poolRef,
		// Cache invalidation for the maintenance gate: a maintenance toggle
		// must take effect at the user plane immediately (not after the gate's
		// 2s TTL) so turning maintenance OFF restores the user plane at once.
		onChange: (key) => { if (key === 'maintenance.enabled' || key === 'maintenance.message') maintenanceGateInvalidate?.(); }
	});
	let maintenanceGateInvalidate = null;
	const maintenanceGate = options.maintenanceGate ?? (() => {
		const gate = createMaintenanceGate(settingsStore, { logger });
		maintenanceGateInvalidate = () => { gate.invalidate?.(); };
		return gate;
	})();
	// Run-admission quota enforcement (Phase 7) — enforced at the user-plane
	// session creation point via app.js; never cancels running runs. Created
	// in this outer scope so it exists on the returned API immediately
	// (before mount) and the admin surface + admission point share ONE
	// instance, so caps can never drift.
	const quotaAdmission = options.quotaAdmission ?? createQuotaAdmission({
		runs: servicesRef?.services?.runs,
		settingsStore,
		aiPolicyGuard: aiManagement,
		tenantContext: servicesRef?.tenantContext,
		logger
	});

	// Per-request correlation id, echoed in responses and every audit record.
	// Gateway helper wrapper: provider defaults without throwing on unknowns.
	function defaultModelForProviderSafe(provider) {
		try { return defaultModelForProvider(provider); } catch { return undefined; }
	}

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
				// Plane-level IP/account throttle lives HERE, not in the auth
				// store — identical behavior in local and postgres modes. (A
				// postgres-side store previously answered this call with a
				// truthy object, silently disabling the 429 guards.)
				const consume = adminThrottle;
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

		app.get(`${ADMIN_API_BASE_PATH}/permissions`, requireAdminSession, requirePermission('admin.roles.read'), (_request, response) => {
			response.json({ permissions: [...rbacRegistry().permissions] });
		});

		// ── Management + observability endpoints (Phase 4) ──────────────
		// All data comes from the REAL stores via platformData; every write
		// reuses existing services so enforcement points stay single-sourced.
		const platformData = options.platformData ?? (servicesRef
			? createPlatformData({ services: servicesRef.services, tenantContext: servicesRef.tenantContext, operations: servicesRef.operations, executionQueue: servicesRef.executionQueue, environment, logger, pool: poolRef })
			: undefined);

		function requirePlatformData(request, response, next) {
			if (!platformData) {
				adminError(response, 503, 'Platform data is not configured for this deployment.', 'platform_data_unavailable');
				return;
			}
			next();
		}

		// Run-admission quota enforcement (Phase 7) — the same
		// guard wiring used by the user-plane POST /api/sessions path via
		// app.js (options.quotaAdmission), so caps can never drift between
		// the admin surface and the admission point. (The instance itself is
		// created in the outer scope above; mount only documents it.)
		void quotaAdmission;

		// users
		app.get(`${ADMIN_API_BASE_PATH}/users`, requireAdminSession, requirePermission('admin.users.read'), requirePlatformData, async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const page = await platformData.listUsers({
					...request.query, createdFrom: from, createdTo: to
				});
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin users list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/users/:id`, requireAdminSession, requirePermission('admin.users.read'), requirePlatformData, async (request, response) => {
			try {
				const user = await platformData.getUser(request.params.id);
				if (!user) { adminError(response, 404, 'User not found.', 'not_found'); return; }
				response.json({ user });
			} catch (error) {
				logger?.error?.('admin user detail failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/users/:id/sessions`, requireAdminSession, requirePermission('admin.users.read'), requirePlatformData, async (request, response) => {
			try {
				const sessions = await authServiceRef.listUserSessions(request.params.id);
				response.json({ data: sessions, total: sessions.length });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user sessions failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.delete(`${ADMIN_API_BASE_PATH}/users/:id/sessions/:sessionId`, requireAdminSession, requirePermission('admin.users.write'), requirePlatformData, async (request, response) => {
			try {
				await authServiceRef.revokeUserSession(request.params.id, request.params.sessionId);
				await auditLog.append({
					action: 'admin.user.session_revoked', actionType: 'admin', outcome: 'success', severity: 'warning',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'user', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { sessionId: request.params.sessionId }
				});
				response.json({ revoked: true });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user session revoke failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/users/:id/suspend`, requireAdminSession, requirePermission('admin.users.suspend'), requirePlatformData, async (request, response) => {
			try {
				const user = await authServiceRef.setUserStatus(request.params.id, 'suspended');
				await auditLog.append({
					action: 'admin.user.suspended', actionType: 'admin', outcome: 'success', severity: 'critical',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'user', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { reason: String(request.body?.reason ?? '').slice(0, 500) || undefined }
				});
				response.json({ user: { id: user.id, email: user.email, status: 'suspended' }, liveRunsPolicy: 'running runs are left to finish under the execution phase policy (Phase 5); no runs are killed here' });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user suspend failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/users/:id/activate`, requireAdminSession, requirePermission('admin.users.suspend'), requirePlatformData, async (request, response) => {
			try {
				const user = await authServiceRef.setUserStatus(request.params.id, 'active');
				await auditLog.append({
					action: 'admin.user.activated', actionType: 'admin', outcome: 'success', severity: 'warning',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'user', targetId: request.params.id,
					requestId: request.requestId
				});
				response.json({ user: { id: user.id, email: user.email, status: 'active' } });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user activate failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Membership role assignment (super_admin only — admin.* role grants
		// are the plane's own privilege boundary). The USER-plane membership
		// role set (owner/admin/developer/viewer) is enforced inside the auth
		// service; role changes revoke live user sessions atomically.
		app.post(`${ADMIN_API_BASE_PATH}/users/:id/role`, requireAdminSession, requirePermission('admin.roles.assign'), requirePlatformData, async (request, response) => {
			try {
				const role = String(request.body?.role ?? '');
				const user = await authServiceRef.setUserRole(request.params.id, role);
				await auditLog.append({
					action: 'admin.user.role_assigned', actionType: 'admin', outcome: 'success', severity: 'critical',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'user', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { newRole: role, previousRole: user.previousRole, sessionsRevoked: true }
				});
				response.json({ user });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user role assign failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Forced password reset: triggers the EXISTING user-plane reset flow
		// (requestPasswordReset) so the user gets an OTP-driven reset — the
		// admin never sees or sets the new password. The OTP is delivered by
		// the SAME mailer the user-plane /api/auth/forgot-password route uses
		// (mock outbox in dev/test, SMTP in production) and is never returned
		// in the admin response.
		app.post(`${ADMIN_API_BASE_PATH}/users/:id/reset-password`, requireAdminSession, requirePermission('admin.users.write'), requirePlatformData, async (request, response) => {
			try {
				const user = await platformData.getUser(request.params.id);
				if (!user) { adminError(response, 404, 'User not found.', 'not_found'); return; }
				const started = await authServiceRef.requestPasswordReset(user.email);
				if (!started) { adminError(response, 409, 'Password reset is unavailable for this account status.', 'reset_unavailable'); return; }
				let delivered = false;
				if (options.mailer) {
					const text = `An administrator initiated a password reset for your Qase account (${started.user.email}).\n\nYour verification code is: ${started.otp}\n\nIt expires in 5 minutes and can be used only once. If this was unexpected, contact your platform administrator — your password stays unchanged until the code is used.`;
					await options.mailer.send({
						to: started.user.email,
						subject: 'Your Qase password-reset code (administrator-initiated)',
						text,
						html: `<p>An administrator initiated a password reset for your Qase account (<strong>${started.user.email}</strong>).</p><p>Your verification code is:</p><p style="font-size:22px;letter-spacing:4px"><strong>${started.otp}</strong></p><p>It expires in <strong>5 minutes</strong> and can be used only once.</p><p>If this was unexpected, contact your platform administrator — your password stays unchanged until the code is used.</p>`
					});
					delivered = true;
				}
				await auditLog.append({
					action: 'admin.user.password_reset_forced', actionType: 'admin', outcome: 'success', severity: 'warning',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'user', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { reason: String(request.body?.reason ?? '').slice(0, 500) || undefined, delivered }
				});
				response.json({ initiated: true, delivered, delivery: 'user-plane OTP flow (6-digit code emailed, 5-minute expiry)' });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin user password reset failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});


		// organizations (embedded instance: single tenant surfaced honestly)
		app.get(`${ADMIN_API_BASE_PATH}/organizations`, requireAdminSession, requirePermission('admin.organizations.read'), requirePlatformData, async (request, response) => {
			try {
				const page = await platformData.listOrganizations(request.query);
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				logger?.error?.('admin organizations list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/organizations/:id`, requireAdminSession, requirePermission('admin.organizations.read'), requirePlatformData, async (request, response) => {
			try {
				const organization = await platformData.getOrganization();
				if (organization.id !== request.params.id) {
					adminError(response, 404, 'Organization not found.', 'not_found');
					return;
				}
				response.json({ organization });
			} catch (error) {
				logger?.error?.('admin organization detail failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Organization archival — high-risk, approval-gated (second-admin
		// approval on governance.organization.archive required first). In the
		// embedded single-tenant deployment the operation is reported honestly:
		// the status change is surfaced, but the platform runs one instance, so
		// archival marks records rather than dropping tenants. Postgres mode
		// updates organizations.status (audit-logged, reversible by un-archive).
		app.post(`${ADMIN_API_BASE_PATH}/organizations/:id/archive`, requireAdminSession, requirePermission('admin.organizations.archive'), requirePlatformData, async (request, response) => {
			try {
				const organization = await platformData.getOrganization();
				if (organization.id !== request.params.id) {
					adminError(response, 404, 'Organization not found.', 'not_found');
					return;
				}
				const parameters = { organizationId: request.params.id };
				const approval = await approvals.requireApproved('governance.organization.archive', parameters, request.admin.admin.id);
				if (storeMode === 'postgres' && poolRef) {
					await poolRef.query(
						`UPDATE organizations SET status = 'suspended', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
						[request.params.id]
					);
				}
				await approvals.markExecuted(approval.id, { executedBy: request.admin.admin.id, executedByRole: request.admin.role });
				await auditLog.append({
					action: 'admin.organization.archived', actionType: 'governance', outcome: 'success', severity: 'critical',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'organization', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { approvalId: approval.id, storeMode }
				});
				response.json({
					archived: true,
					organizationId: request.params.id,
					storeMode,
					effect: storeMode === 'postgres'
						? 'organizations.status set to suspended (reversible)'
						: 'local single-tenant mode: recorded as archival marker; no tenant rows to change'
				});
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin organization archive failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});


		// projects
		app.get(`${ADMIN_API_BASE_PATH}/projects`, requireAdminSession, requirePermission('admin.projects.read'), requirePlatformData, async (request, response) => {
			try {
				const page = await platformData.listProjects(request.query);
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				logger?.error?.('admin projects list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/projects/:id`, requireAdminSession, requirePermission('admin.projects.read'), requirePlatformData, async (request, response) => {
			try {
				const project = await platformData.getProject(request.params.id);
				if (!project) { adminError(response, 404, 'Project not found.', 'not_found'); return; }
				response.json({ project });
			} catch (error) {
				logger?.error?.('admin project detail failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// dashboard + usage
		app.get(`${ADMIN_API_BASE_PATH}/dashboard`, requireAdminSession, requirePermission('admin.dashboard.read'), requirePlatformData, async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const metrics = await platformData.dashboardMetrics({ from, to });
				response.json({ dashboard: metrics });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin dashboard failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/dashboard/report.csv`, requireAdminSession, requirePermission('admin.dashboard.read'), requirePlatformData, async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const metrics = await platformData.dashboardMetrics({ from, to });
				const lines = [
					'metric,value,source',
					`users.total,${metrics.users.total},"${metrics.users.source}"`,
					`users.active,${metrics.users.active},"${metrics.users.source}"`,
					`users.suspended,${metrics.users.suspended},"${metrics.users.source}"`,
					`organizations.total,${metrics.organizations.total},"${metrics.organizations.source}"`,
					`projects.total,${metrics.projects.total},"${metrics.projects.source}"`,
					`executions.total,${metrics.executions.total},"${metrics.executions.usageSource}"`,
					`executions.running,${metrics.executions.running},"${metrics.executions.usageSource}"`,
					`executions.awaitingInput,${metrics.executions.awaitingInput},"${metrics.executions.usageSource}"`,
					`ai.inputTokens,${metrics.ai.tokenUsage.inputTokens},"${metrics.ai.tokenSource}"`,
					`ai.outputTokens,${metrics.ai.tokenUsage.outputTokens},"${metrics.ai.tokenSource}"`,
					`ai.totalTokens,${metrics.ai.tokenUsage.totalTokens},"${metrics.ai.tokenSource}"`
				];
				for (const [mode, counts] of Object.entries(metrics.executions.byMode)) {
					lines.push(`executions.${mode}.total,${counts.total},"${metrics.executions.usageSource}"`);
					lines.push(`executions.${mode}.done,${counts.done},"${metrics.executions.usageSource}"`);
					lines.push(`executions.${mode}.error,${counts.error},"${metrics.executions.usageSource}"`);
					lines.push(`executions.${mode}.interrupted,${counts.interrupted},"${metrics.executions.usageSource}"`);
				}
				for (const [model, usage] of Object.entries(metrics.ai.byModel)) {
					lines.push(`ai.model.${model}.inputTokens,${usage.inputTokens},"${metrics.ai.tokenSource}"`);
					lines.push(`ai.model.${model}.outputTokens,${usage.outputTokens},"${metrics.ai.tokenSource}"`);
				}
				response.set('Content-Disposition', `attachment; filename="qase-admin-dashboard-${new Date().toISOString().slice(0, 10)}.csv"`);
				response.type('text/csv').send(lines.join('\n') + '\n');
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin dashboard report failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/usage`, requireAdminSession, requirePermission('admin.usage.read'), requirePlatformData, async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const summary = await platformData.usageSummary({ from, to, scope: request.query.scope });
				response.json(summary);
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin usage failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// executions read view (Phase 5 deepens this with cancel/retry)
		app.get(`${ADMIN_API_BASE_PATH}/executions`, requireAdminSession, requirePermission('admin.executions.read'), requirePlatformData, async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const page = await platformData.listRuns({ ...request.query, from, to });
				response.json({ serverNow: Date.now(), ...page });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin executions list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/executions/:id`, requireAdminSession, requirePermission('admin.executions.read'), requirePlatformData, async (request, response) => {
			try {
				const execution = await platformData.executionDetail(request.params.id);
				if (!execution) { adminError(response, 404, 'Execution not found.', 'not_found'); return; }
				response.json({ execution });
			} catch (error) {
				logger?.error?.('admin execution detail failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Evidence access for admins — the SAME artifact store the user plane
		// serves, with the same content-type and execution-level headers; every
		// fetch is audited (evidence access must be traceable). No evidence
		// integrity bypass: bytes come from the artifact store sidecars only.
		app.get(`${ADMIN_API_BASE_PATH}/executions/:id/artifacts/:artifactId`, requireAdminSession, requirePermission('admin.executions.read'), requirePlatformData, async (request, response) => {
			try {
				const execution = await platformData.executionDetail(request.params.id);
				if (!execution) { adminError(response, 404, 'Execution not found.', 'not_found'); return; }
				const found = servicesRef.services.artifacts?.get?.(request.params.id, request.params.artifactId);
				if (!found) { adminError(response, 404, 'Artifact not found.', 'not_found'); return; }
				await auditLog.append({
					action: 'admin.execution.artifact_accessed', actionType: 'admin', outcome: 'success', severity: 'info',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'execution', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { artifactId: request.params.artifactId, type: found.meta?.type, bytes: found.bytes?.length }
				});
				response.set('Content-Type', found.meta.contentType);
				response.set('X-Qase-Execution-Level', found.meta.executionLevel ?? 'UNKNOWN');
				response.set('X-Qase-Execution-Provider', found.meta.executionProvider ?? 'unknown');
				response.send(found.bytes);
			} catch (error) {
				logger?.error?.('admin artifact access failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Unscoped single-run read used by cancel/retry. Cross-backend chain
		// (local: peek; postgres: getAny) — mirrors platformData.peekRun.
		async function peekRunRecord(runId) {
			const runs = servicesRef.services.runs;
			if (typeof runs?.peek === 'function') return runs.peek(runId);
			if (typeof runs?.getAny === 'function') return runs.getAny(runId);
			if (typeof runs?.getUnscoped === 'function') return runs.getUnscoped(runId);
			return runs.get(runId);
		}

		// Safe cancel: the EXACT stop path the user route uses — run store
		// 'run.stop_requested' commit + services.agent.stop() (abort + runtime
		// disposal; distributed mode routes to queue.cancelRun). Already-
		// terminal runs answer 409, not an error path. Matrix runs are a
		// separate store (services.matrix) with their own cancel semantics
		// (queued items → CANCELLED); matrix administration is Phase 7+ scope,
		// not this route — this route addresses session runs only.
		app.post(`${ADMIN_API_BASE_PATH}/executions/:id/cancel`, requireAdminSession, requirePermission('admin.executions.cancel'), requirePlatformData, async (request, response) => {
			try {
				const execution = await platformData.executionDetail(request.params.id);
				if (!execution) { adminError(response, 404, 'Execution not found.', 'not_found'); return; }
				if (['done', 'error', 'interrupted'].includes(execution.status)) {
					adminError(response, 409, `The run is already ${execution.status}.`, 'already_finished');
					return;
				}
				if (execution.status === 'idle' && !execution.live?.running) {
					// Idle (paused, no live turn) has nothing to abort — treat as
					// already finished for cancel purposes, honestly.
					adminError(response, 409, 'The run is idle (paused); there is no live execution to cancel.', 'already_finished');
					return;
				}
				const full = await peekRunRecord(request.params.id);
				await servicesRef.services.runs.commit(full, 'run.stop_requested');
				servicesRef.services.agent.stop(request.params.id);
				await auditLog.append({
					action: 'admin.execution.cancelled', actionType: 'admin', outcome: 'success', severity: 'warning',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'execution', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { reason: String(request.body?.reason ?? '').slice(0, 500) || undefined, mode: execution.mode }
				});
				response.json({ cancelled: true, runId: request.params.id, semantics: 'identical to POST /api/sessions/:id/stop (abort + evidence preserved)' });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin execution cancel failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Retry: single runs re-submit the same input as a NEW run, linked to
		// the original via retriedFromRunId (visible in the record and audit).
		// Only terminal, failed/interrupted runs can be retried; only the
		// supported target-replay input is carried over (targetUrl, device,
		// engine, environment snapshot, test-case linkage). A run without a
		// recorded target cannot be replayed — honest 409, never a guess.
		app.post(`${ADMIN_API_BASE_PATH}/executions/:id/retry`, requireAdminSession, requirePermission('admin.executions.retry'), requirePlatformData, async (request, response) => {
			try {
				const execution = await platformData.executionDetail(request.params.id);
				if (!execution) { adminError(response, 404, 'Execution not found.', 'not_found'); return; }
				if (!['error', 'interrupted', 'done'].includes(execution.status)) {
					adminError(response, 409, `Only finished runs can be retried (current status: ${execution.status}).`, 'not_retryable');
					return;
				}
				if (!execution.targetUrl) {
					adminError(response, 409, 'This run has no recorded target to replay; start a new run instead.', 'retry_unsupported');
					return;
				}
				const full = await peekRunRecord(request.params.id);
				const createOptions = {
					device: full.device,
					deviceLandscape: full.deviceLandscape,
					engine: full.engine,
					ownerUserId: full.ownerUserId,
					environmentId: full.environmentId,
					environmentSnapshot: full.environmentSnapshot,
					testCaseId: full.testCaseId,
					testCaseSnapshot: full.testCaseSnapshot,
					selectedTests: full.selectedTests,
					securityAuthorization: full.securityAuthorization,
					scopeSelection: full.scopeSelection,
					retriedFromRunId: full.id,
					cohort: full.cohort
				};
				if (execution.mode === 'qa') {
					// Replay the SAME QA hybrid state shape the user route sets
					// (fresh state — the original's partial progress is not
					// carried over; the retry re-executes from the plan).
					createOptions.qaExecutionMode = 'hybrid';
				} else {
					createOptions.targetUrl = full.targetUrl;
				}
				const replay = await servicesRef.services.runs.create(
					`Retry — ${full.title ?? execution.mode}`,
					createOptions
				);
				if (execution.mode === 'qa') {
					replay.hybrid = {
						allowWrites: full.hybrid?.allowWrites === true,
						auth: full.hybrid?.auth ? structuredClone(full.hybrid.auth) : undefined
					};
				} else if (execution.mode === 'sqa') {
					replay.mode = 'sqa';
					replay.sqa = { focus: full.sqa?.focus, regions: full.sqa?.regions };
				} else {
					replay.mode = 'founder';
					replay.founder = full.founder ? { targetUrl: full.founder.targetUrl, name: full.founder.name, brief: full.founder?.brief ? structuredClone(full.founder.brief) : undefined } : { targetUrl: full.targetUrl };
				}
				// The retried run replays the same kickoff: target URL as the
				// first user message, then a normal turn — the same machinery
				// POST /api/sessions/:id/message uses (detached runTurn; errors
				// land in the run's own error status, not this response).
				await servicesRef.services.runs.addMessage(replay, { role: 'user', text: full.targetUrl });
				replay.targetUrl = full.targetUrl;
				await servicesRef.services.runs.commit(replay, 'session', { targetUrl: full.targetUrl, retriedFromRunId: full.id });
				await servicesRef.services.agent.ensureRuntime(replay);
				// Detached turn with the SAME error containment the user plane's
				// startTurn provides: an error that escapes the engine's own
				// handling is recorded on the run (message + error status)
				// instead of becoming an unhandled rejection.
				const tracked = Promise.resolve(servicesRef.services.agent.runTurn(
					replay,
					{ task: full.targetUrl },
					servicesRef.services.runs,
					servicesRef.services.deviceRuntime
				)).catch(async error => {
					const message = String(error?.message ?? error).slice(0, 300);
					try {
						await servicesRef.services.runs.addMessage(replay, { role: 'system', text: message, kind: 'error' });
						await servicesRef.services.runs.setStatus(replay, 'error', message);
					} catch { /* the run store itself is failing — nothing more to do */ }
				});
				void tracked;
				await auditLog.append({
					action: 'admin.execution.retried', actionType: 'admin', outcome: 'success', severity: 'warning',
					actorAdminId: request.admin.admin.id, actorRole: request.admin.role, actorEmail: request.admin.admin.email,
					targetType: 'execution', targetId: request.params.id,
					requestId: request.requestId,
					metadata: { newRunId: replay.id, mode: execution.mode, targetUrl: full.targetUrl }
				});
				response.status(201).json({
					retried: true,
					newRunId: replay.id,
					retriedFromRunId: request.params.id,
					started: true
				});
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin execution retry failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Mode rollups (QA / SQA / Founder) from the REAL run store.
		const MODE_ROUTES = { qa: 'admin.qa.read', sqa: 'admin.sqa.read', founder: 'admin.founder.read' };
		for (const [mode, permission] of Object.entries(MODE_ROUTES)) {
			app.get(`${ADMIN_API_BASE_PATH}/${mode}`, requireAdminSession, requirePermission(permission), requirePlatformData, async (request, response) => {
			try {
				let range;
				try {
					range = parseDateRange({ from: request.query?.from, to: request.query?.to });
				} catch (error) {
					if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
					throw error;
				}
				const rollup = await platformData.modeRollup(mode, { from: range.from, to: range.to });
				response.json({ rollup });
			} catch (error) {
					logger?.error?.(`admin ${mode} rollup failed`, error);
					adminError(response, 500, 'The admin plane is temporarily unavailable.');
				}
			});
		}

		// Queue + worker views: real stats in distributed mode, honest N/A in
		// local mode (never fabricated).
		app.get(`${ADMIN_API_BASE_PATH}/queues`, requireAdminSession, requirePermission('admin.queues.read'), requirePlatformData, async (request, response) => {
			try {
				response.json({ queue: await platformData.queueStatus() });
			} catch (error) {
				logger?.error?.('admin queue status failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/workers`, requireAdminSession, requirePermission('admin.workers.read'), requirePlatformData, async (request, response) => {
			try {
				response.json({ workers: await platformData.workerStatus() });
			} catch (error) {
				logger?.error?.('admin worker status failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ——— Phase 6: centralized AI management ————————————————————————
		// Provider/model truth comes from the existing model gateway
		// (config.js); usage from run tokenUsage records; policies from the
		// dual-backend management store (migration 050 tables in postgres
		// mode). Credential VALUES are never stored here or returned.

		app.get(`${ADMIN_API_BASE_PATH}/ai/providers`, requireAdminSession, requirePermission('admin.ai.providers.read'), async (request, response) => {
			try {
				const publicConfig = await servicesRef.services.configuration.getPublic();
				const credentialMetadata = await aiManagement.credentialMetadata();
				const configured = String(publicConfig.provider ?? 'anthropic');
				const providers = PROVIDERS.map(provider => ({
					provider,
					configured: provider === configured,
					defaultModel: defaultModelForProviderSafe(provider),
					apiKeyPresence: provider === configured
						? (publicConfig.apiKeyFromEnv === true ? 'environment' : publicConfig.ready === true ? 'stored' : 'absent')
						: 'absent',
					apiKeyHint: provider === configured ? publicConfig.apiKeyHint : undefined,
					baseUrl: provider === configured ? publicConfig.baseUrl : undefined,
					credentialRotatedAt: credentialMetadata[provider]?.rotatedAt,
					credentialRotatedBy: credentialMetadata[provider]?.rotatedBy,
					ready: provider === configured ? publicConfig.ready : undefined,
					problem: provider === configured ? publicConfig.problem : undefined,
					note: provider === 'bedrock' ? 'Bedrock credentials are shared AWS credentials; not available for per-user scopes.' : undefined
				}));
				response.json({
					data: providers,
					configuredProvider: configured,
					modelLocked: publicConfig.modelLocked === true,
					apiKeyFromEnv: publicConfig.apiKeyFromEnv === true,
					health: {
						status: publicConfig.ready === true ? 'ready' : publicConfig.problem ? 'problem' : 'unknown',
						message: publicConfig.problem ?? (publicConfig.ready === true ? 'Gateway configuration is usable.' : 'Health not yet verified.'),
						verifiedAt: publicConfig.testedAt
					}
				});
			} catch (error) {
				logger?.error?.('admin ai providers failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/ai/models`, requireAdminSession, requirePermission('admin.ai.models.read'), async (request, response) => {
			try {
				const publicConfig = await servicesRef.services.configuration.getPublic();
				const policies = await aiManagement.listPolicies();
				const modelRules = {};
				for (const policy of policies) {
					for (const [model, rule] of Object.entries(policy.modelRules ?? {})) {
						if (rule === 'deny') {
							modelRules[model] ??= [];
							modelRules[model].push({ scope: policy.scope, organizationId: policy.organizationId, projectId: policy.projectId, userId: policy.userId });
						}
					}
				}
				const configuredModel = publicConfig.model;
				const usage = await platformData.usageSummary({});
				// usageSummary.byModel is an ARRAY of {model, ...} entries.
				const usageByModel = new Map((usage.byModel ?? []).map(entry => [entry.model, entry]));
				const knownModels = [
					...new Set([
						configuredModel,
						defaultModelForProviderSafe(publicConfig.provider),
						...Object.keys(modelRules),
						...usageByModel.keys()
					])
				].filter(Boolean);
				response.json({
					data: knownModels.map(model => ({
						model,
						isDefault: model === configuredModel,
						provider: publicConfig.provider,
						restrictions: modelRules[model] ?? [],
						tokenUsage: usageByModel.has(model) ? {
							inputTokens: usageByModel.get(model).inputTokens ?? 0,
							outputTokens: usageByModel.get(model).outputTokens ?? 0,
							totalTokens: usageByModel.get(model).totalTokens ?? 0
						} : undefined
					})),
					defaultModel: configuredModel,
					modelLocked: publicConfig.modelLocked === true,
					usability: { ready: publicConfig.ready === true, problem: publicConfig.problem }
				});
			} catch (error) {
				logger?.error?.('admin ai models failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/ai/models/default`, requireAdminSession, requirePermission('admin.ai.models.write'), async (request, response) => {
			try {
				const model = request.body?.model;
				if (typeof model !== 'string' || model.length === 0 || model.length > 128) {
					adminError(response, 400, 'A model name is required.', 'invalid_model');
					return;
				}
				// Save through the gateway's own validation path (saveConfig
				// enforces provider coherence + lock policy); no parallel
				// model checking here.
				const updated = await servicesRef.services.configuration.save({ model });
				await auditLog.append({
					action: 'admin.ai.default_model_set', actionType: 'settings', outcome: 'success', severity: 'warning',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'ai_model', targetId: model,
					metadata: { previousModel: undefined, model }
				});
				// Echo only the masked public view — no credential material.
				response.json({ model: updated.model, modelLocked: updated.modelLocked === true, apiKeyHint: updated.apiKeyHint, ready: updated.ready });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai default model failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/ai/policies`, requireAdminSession, requirePermission('admin.ai.providers.read'), async (request, response) => {
			try {
				const policies = await aiManagement.listPolicies();
				response.json({
					data: policies,
					total: policies.length,
					limitKeys: ['tokensPerDay', 'runsPerDay', 'aiCallsPerDay', 'concurrentRuns', 'browserSessions', 'storageBytes'],
					scopes: ['user', 'project', 'organization', 'platform']
				});
			} catch (error) {
				logger?.error?.('admin ai policies failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.post(`${ADMIN_API_BASE_PATH}/ai/policies`, requireAdminSession, requirePermission('admin.ai.policies.write'), async (request, response) => {
			try {
				const policy = await aiManagement.upsertPolicy({
					scope: request.body?.scope,
					userId: request.body?.userId,
					projectId: request.body?.projectId,
					organizationId: request.body?.organizationId,
					limits: request.body?.limits,
					modelRules: request.body?.modelRules,
					updatedBy: request.admin.admin.id
				});
				await auditLog.append({
					action: 'admin.ai.policy_upserted', actionType: 'settings', outcome: 'success', severity: 'warning',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'ai_policy', targetId: policy.id,
					metadata: { scope: policy.scope, limits: policy.limits, modelRules: policy.modelRules }
				});
				response.status(201).json(policy);
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai policy upsert failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.delete(`${ADMIN_API_BASE_PATH}/ai/policies/:id`, requireAdminSession, requirePermission('admin.ai.policies.write'), async (request, response) => {
			try {
				await aiManagement.removePolicy(request.params.id);
				await auditLog.append({
					action: 'admin.ai.policy_removed', actionType: 'settings', outcome: 'success', severity: 'warning',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'ai_policy', targetId: request.params.id,
					metadata: {}
				});
				response.status(204).end();
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai policy remove failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/ai/usage`, requireAdminSession, requirePermission('admin.ai.usage.read'), async (request, response) => {
			try {
				const { from, to } = parseDateRange(request.query);
				const usage = await platformData.usageSummary({ from, to, scope: request.query.scope });
				const priceTable = await aiManagement.getPriceTable();
				// usageSummary.byModel is an ARRAY of {model, inputTokens, ...}.
				const models = await Promise.all((usage.byModel ?? []).map(async entry => ({
					model: entry.model,
					inputTokens: entry.inputTokens ?? 0,
					outputTokens: entry.outputTokens ?? 0,
					totalTokens: entry.totalTokens ?? 0,
					estimatedCostUsd: await aiManagement.estimateCostFor(entry.model, entry)
				})));
				const totalTokens = models.reduce((sum, entry) => sum + entry.totalTokens, 0);
				const estimatedTotalUsd = models.reduce((sum, entry) => sum + (entry.estimatedCostUsd?.usd ?? 0), 0);
				response.json({
					scope: usage,
					byModel: models,
					totals: {
						totalTokens,
						estimatedTotalUsd: Math.round(estimatedTotalUsd * 1_000_000) / 1_000_000,
						estimate: true,
						note: 'Cost figures are ESTIMATES: configured price table × recorded token counts, not provider billing.'
					},
					priceTable: { data: priceTable, source: 'configured platform settings (qase_platform_settings ai.priceTable) with built-in defaults' }
				});
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai usage failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.put(`${ADMIN_API_BASE_PATH}/ai/prices`, requireAdminSession, requirePermission('admin.ai.policies.write'), async (request, response) => {
			try {
				const table = await aiManagement.setPriceTable(request.body?.priceTable ?? request.body);
				await auditLog.append({
					action: 'admin.ai.price_table_updated', actionType: 'settings', outcome: 'success', severity: 'info',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'platform_settings', targetId: 'ai.priceTable',
					metadata: { models: Object.keys(table).slice(0, 50) }
				});
				response.json({ data: table, estimate: true, note: 'USD per 1M tokens; figures are estimates, not provider billing.' });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai price table failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Credential rotation (approval-gated, value never stored or echoed):
		// the admin requests, a second admin approves, the executor writes the
		// new key through the existing instance config store (config.js
		// saveConfig — the same mechanism the Settings UI uses, 0o600 sealed
		// file / user-scoped env), and only the rotation STAMP is recorded.
		app.post(`${ADMIN_API_BASE_PATH}/ai/providers/:id/credentials`, requireAdminSession, requirePermission('admin.ai.credentials.write'), async (request, response) => {
			try {
				const provider = String(request.params.id ?? '');
				if (!PROVIDERS.includes(provider)) {
					adminError(response, 404, 'No such provider.', 'not_found');
					return;
				}
				const parameters = { provider, apiKeyLast4: String(request.body?.apiKeyLast4 ?? '').slice(0, 4).replace(/[^a-zA-Z0-9]/g, '') || '****' };
				await approvals.requireApproved('ai.credentials.change', parameters, request.admin.admin.id);
				const apiKey = request.body?.apiKey;
				if (typeof apiKey !== 'string' || apiKey.length === 0) {
					adminError(response, 400, 'The approved rotation needs the new credential value.', 'invalid_credentials');
					return;
				}
				// Write through the EXISTING gateway mechanism — sealed
				// instance config, identical to the Settings UI save path.
				await servicesRef.services.configuration.save({ provider, apiKey });
				const rotation = await aiManagement.recordCredentialRotation(provider, {
					rotatedBy: request.admin.admin.id,
					viaApproval: true
				});
				await auditLog.append({
					action: 'admin.ai.credentials_rotated', actionType: 'settings', outcome: 'success', severity: 'critical',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'ai_provider', targetId: provider,
					metadata: { provider, rotatedAt: rotation.rotatedAt, approval: 'required and verified', apiKeyLast4: parameters.apiKeyLast4 }
				});
				// Presence indicator only — the value never appears anywhere.
				response.json({ provider, rotatedAt: rotation.rotatedAt, apiKeyPresence: 'stored', apiKeyHint: '••••' + parameters.apiKeyLast4, note: 'The credential value is never stored in the admin plane or returned by any API.' });
			} catch (error) {
				if (error?.status && error?.code) { adminError(response, error.status, error.message, error.code); return; }
				logger?.error?.('admin ai credentials rotation failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		app.get(`${ADMIN_API_BASE_PATH}/ai/credentials`, requireAdminSession, requirePermission('admin.ai.providers.read'), async (request, response) => {
			try {
				const metadata = await aiManagement.credentialMetadata();
				response.json({ data: metadata, note: 'Presence indicators and rotation stamps only; values are never returned.' });
			} catch (error) {
				logger?.error?.('admin ai credentials metadata failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});



		// ── Infrastructure control center (Phase 7) ──────────────────────

		// Live component health matrix: readiness (the /readyz path), run
		// store, AI gateway, queue, browsers, storage, process gauges.
		// Every probe is time-boxed; unreachable/down components are marked
		// honestly instead of fabricated.
		app.get(`${ADMIN_API_BASE_PATH}/infrastructure`, requireAdminSession, requirePermission('admin.infrastructure.read'), async (request, response) => {
			try {
				const status = await infrastructureStatus({
					services: servicesRef?.services,
					environment,
					executionQueue: servicesRef?.executionQueue,
					aiManagement,
					settingsStore
				});
				// Stuck runs ride along: the scan reuses run records and the
				// configured threshold, alerting the ops stream when present.
				const stuck = await stuckRunScan({
					services: servicesRef?.services,
					executionQueue: servicesRef?.executionQueue,
					settingsStore
				});
				if (stuck.alert) {
					void securityEvents.emit('stuck_runs_detected', {
						requestId: requestIdOf(request),
						metadata: { count: stuck.stuckCount, thresholdMinutes: stuck.thresholdMinutes, runIds: stuck.stuck.map(entry => entry.runId).slice(0, 20) }
					}).catch(() => {});
				}
				response.json({ ...status, stuckRuns: stuck });
			} catch (error) {
				logger?.error?.('admin infrastructure status failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Stuck-run scan standalone (same scan, no full matrix).
		app.get(`${ADMIN_API_BASE_PATH}/infrastructure/stuck-runs`, requireAdminSession, requirePermission('admin.infrastructure.read'), async (request, response) => {
			try {
				const stuck = await stuckRunScan({
					services: servicesRef?.services,
					executionQueue: servicesRef?.executionQueue,
					settingsStore
				});
				if (stuck.alert) {
					void securityEvents.emit('stuck_runs_detected', {
						requestId: requestIdOf(request),
						metadata: { count: stuck.stuckCount, thresholdMinutes: stuck.thresholdMinutes }
					}).catch(() => {});
				}
				response.json(stuck);
			} catch (error) {
				logger?.error?.('admin stuck-run scan failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Maintenance mode: approval-gated toggle. ON blocks the user plane
		// (app-level gate consults maintenanceGate), OFF restores. The admin
		// plane never consults the gate — it must stay fully functional to
		// allow turning maintenance back off.
		app.post(`${ADMIN_API_BASE_PATH}/infrastructure/maintenance`, requireAdminSession, requirePermission('admin.settings.write'), async (request, response) => {
			try {
				const enable = request.body?.enabled;
				if (typeof enable !== 'boolean') {
					adminError(response, 400, '"enabled" must be true or false.', 'invalid_setting_value');
					return;
				}
				const message = request.body?.message;
				if (message !== undefined && (typeof message !== 'string' || message.length > 280)) {
					adminError(response, 400, '"message" must be a string of at most 280 characters.', 'invalid_setting_value');
					return;
				}
				const parameters = { enabled: enable, ...(message !== undefined ? { message: String(message).slice(0, 120) } : {}) };
				await approvals.requireApproved('settings.maintenance.toggle', parameters, request.admin.admin.id);
				const result = await settingsStore.set('maintenance.enabled', enable, { adminId: request.admin.admin.id });
				if (message !== undefined) {
					await settingsStore.set('maintenance.message', message, { adminId: request.admin.admin.id });
				}
				await auditLog.append({
					action: 'admin.settings.maintenance_toggled', actionType: 'settings', outcome: 'success', severity: 'critical',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'platform_settings', targetId: 'maintenance.enabled',
					metadata: { enabled: enable, ...(message !== undefined ? { message } : {}), approval: 'required and verified' }
				});
				void securityEvents.emit(enable ? 'maintenance_enabled' : 'maintenance_disabled', {
					requestId: requestIdOf(request),
					metadata: { adminId: request.admin.admin.id }
				}).catch(() => {});
				response.json({ maintenance: { enabled: enable, ...(message !== undefined ? { message } : {}) }, previousValue: result.previousValue });
			} catch (error) {
				if (error?.status && error?.code) {
					if (error.code === 'approval_required') {
						await auditLog.append({
							action: 'admin.settings.maintenance_toggled', actionType: 'settings', outcome: 'failed', severity: 'critical',
							requestId: requestIdOf(request),
							actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
							targetType: 'platform_settings', targetId: 'maintenance.enabled',
							metadata: { reason: 'approval_required' }
						}).catch(() => {});
					}
					adminError(response, error.status, error.message, error.code);
					return;
				}
				logger?.error?.('admin maintenance toggle failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ── System settings (Phase 7) ───────────────────────────────────

		// Grouped, validated settings. Read returns the registry + effective
		// values (stored override > derived env default) with source labels.
		app.get(`${ADMIN_API_BASE_PATH}/settings`, requireAdminSession, requirePermission('admin.settings.read'), async (request, response) => {
			try {
				const all = await settingsStore.all();
				response.json(all);
			} catch (error) {
				logger?.error?.('admin settings list failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// Validated write. High-risk keys (approvalRequired in the registry —
		// currently maintenance.*) are rejected here with approval_required;
		// the dedicated maintenance route is the gated path for those. Every
		// write (and rejection) is audited.
		app.put(`${ADMIN_API_BASE_PATH}/settings/:key`, requireAdminSession, requirePermission('admin.settings.write'), async (request, response) => {
			const key = String(request.params.key ?? '');
			try {
				const definition = SETTINGS_REGISTRY[key];
				if (!definition) {
					adminError(response, 404, `Unknown setting "${key}".`, 'unknown_setting');
					return;
				}
				if (definition.approvalRequired) {
					// High-risk settings go through their dedicated approval-gated
					// route (maintenance); a generic write is rejected.
					adminError(response, 403, `Setting "${key}" is high-risk and requires its dedicated approval-gated route.`, 'approval_required');
					return;
				}
				if (request.body === undefined || !('value' in request.body)) {
					adminError(response, 400, 'The request body must carry { "value": ... }.', 'invalid_setting_value');
					return;
				}
				const result = await settingsStore.set(key, request.body.value, { adminId: request.admin.admin.id });
				// Special-case: the platform default model write flows through
				// the EXISTING gateway save path (same as Phase 6
				// /ai/models/default) so lock/validation semantics are shared.
				if (key === 'ai.default_model' && servicesRef?.services?.configuration) {
					await servicesRef.services.configuration.save({ model: request.body.value });
				}
				await auditLog.append({
					action: 'admin.settings.updated', actionType: 'settings', outcome: 'success', severity: 'warning',
					requestId: requestIdOf(request),
					actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
					targetType: 'platform_settings', targetId: key,
					metadata: { key, previousValue: result.previousValue, newValue: result.value }
				});
				response.json(result);
			} catch (error) {
				if (error?.status && error?.code) {
					await auditLog.append({
						action: 'admin.settings.updated', actionType: 'settings', outcome: 'failed', severity: 'info',
						requestId: requestIdOf(request),
						actorAdminId: request.admin.admin.id, actorEmail: request.admin.admin.email, actorRole: request.admin.role,
						targetType: 'platform_settings', targetId: key,
						metadata: { key, reason: error.code, message: error.message }
					}).catch(() => {});
					adminError(response, error.status, error.message, error.code);
					return;
				}
				logger?.error?.('admin settings write failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
		});

		// ── Resource governance: quotas view (Phase 7) ──────────────────
		// Quota policies are owned by the Phase 6 AI policy store (one store,
		// one surface); this view lists them scoped to execution resources.
		app.get(`${ADMIN_API_BASE_PATH}/usage/quotas`, requireAdminSession, requirePermission('admin.usage.quotas.write'), async (request, response) => {
			try {
				const policies = await aiManagement.listPolicies();
				response.json({
					data: policies,
					total: policies.length,
					limitKeys: ['runsPerDay', 'concurrentRuns', 'tokensPerDay', 'aiCallsPerDay', 'browserSessions', 'storageBytes'],
					platformCap: {
						key: 'execution.max_active_runs',
						...(await settingsStore.get('execution.max_active_runs') !== undefined ? { value: await settingsStore.get('execution.max_active_runs') } : { value: null, note: 'not set — no platform-wide active-run cap' })
					},
					manage: 'POST /api/admin/ai/policies (the Phase 6 policy store) and PUT /api/admin/settings/execution.max_active_runs',
					note: 'Billing is out of scope — QASE has no subscription/billing system; these are usage governance policies only.'
				});
			} catch (error) {
				logger?.error?.('admin usage quotas view failed', error);
				adminError(response, 500, 'The admin plane is temporarily unavailable.');
			}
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
		authenticateRequest,
		adminAuth,
		// Phase 7: shared plumbing (the SAME instances this plane uses) so the
		// user-facing app wires the maintenance gate and quota admission to
		// the admin-managed settings — never a second store.
		settingsStore,
		maintenanceGate,
		quotaAdmission
	});
}
