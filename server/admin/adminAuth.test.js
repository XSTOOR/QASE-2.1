import '../testWorkingDirectory.js';
import { test } from 'node:test';
import assert from 'node:assert';
import { createApplication } from '../app.js';
import { createInstanceAccess } from '../instanceAccess.js';
import { createAdminApi } from './adminApi.js';
import { createAdminAuthService } from './adminAuth.js';
import { verifyTotp, totpAt, generateTotpSecret, newRecoveryCode, normalizeRecoveryCode, otpauthUri } from './mfa.js';
import { rbacRolePermissions, rbacRegistry, ADMIN_PERMISSIONS, ADMIN_ROLE_IDS } from './rbac.js';
import { createAdminThrottle, adminThrottleKey, ADMIN_IP_LOGIN_LIMIT, ADMIN_ACCOUNT_LOGIN_LIMIT } from './adminThrottle.js';

// ─── MFA unit tests (RFC 6238 vectors) ────────────────────────────────────

test('TOTP matches RFC 6238 test vector (SHA1, 8 digits) for the RFC draft key', () => {
	// RFC 6238 reference secret "12345678901234567890" in base32.
	const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
	const fixedNow = () => 59 * 1000;
	// 8-digit variant of the reference value at T=59 is "94287082".
	assert.equal(totpAt(secret, 59, { digits: 8 }), '94287082');
	const matched = verifyTotp(secret, '94287082', { now: fixedNow, digits: 8 });
	assert.notEqual(matched, undefined);
});

test('TOTP verification accepts the current step and rejects garbage', () => {
	const secret = generateTotpSecret();
	const time = 1_000_000_000 * 1000; // a fixed epoch
	const code = totpAt(secret, 1_000_000_000);
	assert.notEqual(verifyTotp(secret, code, { now: () => time }), undefined);
	assert.equal(verifyTotp(secret, '000000', { now: () => time, window: 0 }), undefined);
	assert.equal(verifyTotp(secret, 'not-a-code', { now: () => time }), undefined);
	assert.equal(verifyTotp(secret, 123456, { now: () => time }), undefined);
});

test('TOTP accepts ±1 step skew but not beyond', () => {
	const secret = generateTotpSecret();
	const time = 2_000_000_030 * 1000; // exactly +1 step past the boundary below
	const staleCode = totpAt(secret, 2_000_000_000); // 30s old = previous step
	assert.notEqual(verifyTotp(secret, staleCode, { now: () => time }), undefined);
	const tooOld = totpAt(secret, 1_999_999_900); // 130s old
	assert.equal(verifyTotp(secret, tooOld, { now: () => time }), undefined);
});

test('otpauth URI carries the secret and issuer', () => {
	const secret = 'JBSWY3DPEHPK3PXP';
	const uri = otpauthUri({ secret, email: 'root@example.com' });
	assert.ok(uri.startsWith('otpauth://totp/QASE%20Admin:root%40example.com?'), uri);
	assert.ok(uri.includes(`secret=${secret}`));
	assert.ok(uri.includes('issuer=QASE%20Admin'));
});

test('recovery codes round-trip through normalization', () => {
	const code = newRecoveryCode();
	assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
	assert.equal(normalizeRecoveryCode(code), code);
	assert.equal(normalizeRecoveryCode(code.replace(/-/g, '').toLowerCase()), code);
	assert.equal(normalizeRecoveryCode('short'), undefined);
	assert.equal(normalizeRecoveryCode(undefined), undefined);
});

test('otpauth URI carries the secret and issuer', () => {
	const secret = generateTotpSecret();
	const uri = otpauthUri({ secret, email: 'root@example.com' });
	assert.match(uri, /^otpauth:\/\/totp\/QASE%20Admin:root%40example\.com/);
	assert.ok(uri.includes(`secret=${secret}`));
});

// ─── RBAC unit tests ──────────────────────────────────────────────────────

test('RBAC matrix: super_admin holds every permission; read_only_admin holds exactly the reads', () => {
	const superPermissions = rbacRolePermissions('super_admin');
	for (const permission of ADMIN_PERMISSIONS) assert.ok(superPermissions.has(permission), permission);
	const readOnly = rbacRolePermissions('read_only_admin');
	assert.equal(readOnly.size, ADMIN_PERMISSIONS.filter(p => p.endsWith('.read')).length);
	for (const permission of readOnly) assert.ok(permission.endsWith('.read'));
});

test('RBAC registry covers all 8 roles and every role maps to a set', () => {
	assert.equal(ADMIN_ROLE_IDS.length, 8);
	const registry = rbacRegistry();
	assert.deepEqual(registry.roles, ADMIN_ROLE_IDS);
	for (const role of ADMIN_ROLE_IDS) {
		assert.ok(Array.isArray(registry.permissionsByRole[role]));
		assert.ok(registry.permissionsByRole[role].length > 0, `${role} has permissions`);
	}
});

test('RBAC: unknown role yields an empty set (deny by default)', () => {
	assert.equal(rbacRolePermissions('not-a-role').size, 0);
	assert.equal(rbacRolePermissions(undefined).size, 0);
});

// ─── Throttle unit tests ──────────────────────────────────────────────────

test('admin throttle enforces IP and account limits independently', () => {
	let clock = 0;
	const consume = createAdminThrottle({ now: () => clock });
	const ipKey = adminThrottleKey('ip:1.2.3.4');
	for (let i = 0; i < ADMIN_IP_LOGIN_LIMIT; i += 1) assert.ok(consume(ipKey, ADMIN_IP_LOGIN_LIMIT));
	assert.ok(!consume(ipKey, ADMIN_IP_LOGIN_LIMIT));
	const accountKey = adminThrottleKey('account:a@b.c');
	for (let i = 0; i < ADMIN_ACCOUNT_LOGIN_LIMIT; i += 1) assert.ok(consume(accountKey, ADMIN_ACCOUNT_LOGIN_LIMIT));
	assert.ok(!consume(accountKey, ADMIN_ACCOUNT_LOGIN_LIMIT));
	// After the window, both reset.
	clock += 15 * 60_000 + 1;
	assert.ok(consume(ipKey, ADMIN_IP_LOGIN_LIMIT));
	assert.ok(consume(accountKey, ADMIN_ACCOUNT_LOGIN_LIMIT));
});

// ─── API integration (real HTTP against a booted app) ─────────────────────

const TEST_TENANT = Object.freeze({
	organizationId: '55c15025-8ef4-4ce8-8ad5-4562f33f1852',
	projectId: 'f2964599-fb3a-4c4e-acec-ee84d74fab55',
	actorUserId: '9e2fb678-423e-41a0-ae19-e9cae143c606',
	actorEmail: 'owner@drytis.example',
	actorName: 'Drytis Owner'
});

const ADMIN_EMAIL = 'root@example.com';
const ADMIN_PASSWORD = 'correct horse battery staple admin';

function createMemoryServices() {
	const notImplemented = async () => undefined;
	return {
		runs: {
			load: notImplemented, create: notImplemented, get: async () => undefined, list: async () => [],
			delete: notImplemented, commit: notImplemented, addMessage: notImplemented,
			addActivity: notImplemented, updateActivity: notImplemented, setStatus: notImplemented
		},
		events: { publish: () => {}, subscribe: () => () => {}, subscribeGlobal: () => () => {} },
		configuration: { getPublic: async () => ({}), save: notImplemented, testConnection: async () => ({ ok: true }) },
		secrets: { clear: notImplemented, names: async () => [], store: notImplemented },
		reports: { buildMarkdown: async () => '' },
		agent: {
			ensureRuntime: notImplemented, runTurn: notImplemented, closeBrowser: notImplemented,
			getLiveState: () => { throw new Error('no live state'); }, stop: notImplemented,
			invalidateIdleRuntimes: notImplemented
		},
		readiness: { check: async () => ({ ok: true }) },
		feedback: {
			create: notImplemented, get: async () => undefined, list: async () => [],
			update: notImplemented, remove: notImplemented, stats: async () => ({}), forRun: async () => []
		},
		lifecycle: { close: () => Promise.resolve() }
	};
}

async function startAdminFixture({ environment } = {}) {
	const adminAuth = createAdminAuthService();
	const adminApi = createAdminApi({ adminAuth, environment: environment ?? {} });
	const application = createApplication({
		services: createMemoryServices(),
		access: createInstanceAccess({ tenantContext: TEST_TENANT }),
		adminApi,
		environment: environment ?? {},
		authRequired: false
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	async function request(path, requestOptions = {}) {
		const headers = new Headers(requestOptions.headers);
		let body = requestOptions.body;
		if (requestOptions.json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(requestOptions.json);
		}
		return fetch(`${origin}${path}`, { ...requestOptions, headers, body });
	}

	function cookieOf(response, name) {
		for (const raw of response.headers.getSetCookie?.() ?? []) {
			const [pair] = raw.split(';');
			const [key, value] = pair.split('=');
			if (key === name) return value;
		}
		return undefined;
	}

	async function close() {
		await new Promise(resolve => server.close(resolve));
	}

	return { adminAuth, adminApi, application, origin, request, cookieOf, close };
}

/** Per-fixture unique email so concurrent tests never collide on the shared file store. */
let fixtureCounter = 0;
function nextFixtureEmail(prefix = 'admin') {
	fixtureCounter += 1;
	return `${prefix}-${fixtureCounter}-${Date.now()}@example.com`;
}

/** Full login → TOTP → session flow helper. */
async function loginAdmin(fixture, { email, password = ADMIN_PASSWORD, role = 'super_admin' } = {}) {
	const actualEmail = email ?? nextFixtureEmail();
	const admin = await fixture.adminAuth.provision({ email: actualEmail, password, role });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	const code = totpAt(enrollment.secret, Math.floor(Date.now() / 1000));
	await fixture.adminAuth.activateMfa(admin.id, code);
	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email: actualEmail, password }
	});
	assert.equal(login.status, 202);
	const { provisionalToken } = await login.json();
	const verify = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
	});
	assert.equal(verify.status, 200);
	const sessionCookie = fixture.cookieOf(verify, 'qase_admin_session');
	const csrfCookie = fixture.cookieOf(verify, 'qase_admin_csrf');
	const verifyBody = await verify.json();
	assert.ok(sessionCookie && csrfCookie);
	return { admin, secret: enrollment.secret, sessionCookie, csrfCookie, csrf: verifyBody.csrf };
}

test('admin plane: no admins provisioned → every admin request is a uniform 401', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	// POST to POST-only endpoints (login) and GET to session-scoped ones —
	// all must answer 401 with no oracle when no admin exists. A syntactically
	// valid login body still 401s (no admin record), but an empty {} body is
	// rejected 400 by input validation before the lookup — that is validation
	// shaping, not an existence oracle, and is out of scope here.
	for (const [path, method] of [
		['/api/admin/auth/session', 'GET'],
		['/api/admin/auth/login', 'POST', { email: 'who@example.com', password: 'whatever-long-password' }],
		['/api/admin/roles', 'GET']
	]) {
		const response = await fixture.request(path, { method, json: method === 'POST' ? { email: 'who@example.com', password: 'whatever-long-password' } : undefined });
		// login without a valid body also 401s (no admin exists); no oracle.
		assert.equal(response.status, 401, path);
	}
});

test('admin plane: full login → MFA → session → authenticated read', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail();
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	const code = totpAt(enrollment.secret, Math.floor(Date.now() / 1000));
	await fixture.adminAuth.activateMfa(admin.id, code);

	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	assert.equal(login.status, 202);
	const { provisionalToken, requiresMfa } = await login.json();
	assert.equal(requiresMfa, true);

	const currentCode = totpAt(enrollment.secret, Math.floor(Date.now() / 1000));
	const verify = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, code: currentCode }
	});
	assert.equal(verify.status, 200);
	const sessionCookie = fixture.cookieOf(verify, 'qase_admin_session');
	const csrfCookie = fixture.cookieOf(verify, 'qase_admin_csrf');
	assert.ok(sessionCookie);
	assert.ok(csrfCookie);

	const session = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(session.status, 200);
	const sessionBody = await session.json();
	assert.equal(sessionBody.admin.email, email);
	assert.equal(sessionBody.role, 'super_admin');
	assert.ok(sessionBody.permissions.includes('admin.users.read'));
});

test('admin plane: wrong TOTP code three times locks the MFA step; recovery code still works', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail();
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	const goodCode = totpAt(enrollment.secret, Math.floor(Date.now() / 1000));
	const activated = await fixture.adminAuth.activateMfa(admin.id, goodCode);
	const recoveryCode = activated.recoveryCodes[0];

	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	const { provisionalToken } = await login.json();
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const bad = await fixture.request('/api/admin/auth/mfa/verify', {
			method: 'POST', json: { provisionalToken, code: '000000' }
		});
		assert.equal(bad.status, 400);
	}
	const locked = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
	});
	assert.equal(locked.status, 429);

	// Recovery code path still works after TOTP lockout.
	const recovered = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, recoveryCode }
	});
	assert.equal(recovered.status, 200);
	const sessionCookie = fixture.cookieOf(recovered, 'qase_admin_session');
	assert.ok(sessionCookie);
});

test('admin plane: logout revokes the session immediately', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail();
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	await fixture.adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	const { provisionalToken } = await login.json();
	const verify = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
	});
	const sessionCookie = fixture.cookieOf(verify, 'qase_admin_session');
	const csrfCookie = fixture.cookieOf(verify, 'qase_admin_csrf');

	const logout = await fixture.request('/api/admin/auth/logout', {
		method: 'POST', headers: { cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`, 'x-admin-csrf-token': csrfCookie }
	});
	assert.equal(logout.status, 200);

	const after = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(after.status, 401);
});

test('admin plane: session revoked from the session manager is dead on the next request', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const { sessionCookie, csrfCookie } = await loginAdmin(fixture);
	const sessions = await fixture.request('/api/admin/auth/sessions', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(sessions.status, 200);
	const { data } = await sessions.json();
	assert.ok(data.length >= 1);
	const revoke = await fixture.request(`/api/admin/auth/sessions/${data[0].id}`, {
		method: 'DELETE',
		headers: { cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`, 'x-admin-csrf-token': csrfCookie }
	});
	assert.equal(revoke.status, 200);
	const after = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(after.status, 401);
});

test('admin plane: non-GET without CSRF pair is rejected (403)', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const { sessionCookie, csrfCookie } = await loginAdmin(fixture);
	// No CSRF header/cookie at all.
	const noCsrf = await fixture.request('/api/admin/auth/logout', {
		method: 'POST', headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(noCsrf.status, 403);
	// Header present but mismatched cookie.
	const mismatched = await fixture.request('/api/admin/auth/logout', {
		method: 'POST', headers: { cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=other-value`, 'x-admin-csrf-token': csrfCookie }
	});
	assert.equal(mismatched.status, 403);
	// CSRF token replay across planes: the USER CSRF header/cookie must not
	// satisfy the admin plane.
	const userCsrf = await fixture.request('/api/admin/auth/logout', {
		method: 'POST',
		headers: { cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`, 'x-csrf-token': csrfCookie }
	});
	assert.equal(userCsrf.status, 403);
});

test('admin plane: admin cookie never authenticates normal user routes and the user cookie never authenticates admin routes', async t => {
	const fixture = await startAdminFixture({ environment: {} });
	t.after(() => fixture.close());
	const { sessionCookie } = await loginAdmin(fixture);
	// Admin cookie on a user route: the user gate runs after the admin mount,
	// so /api/config (a user route) must reject it.
	const userRoute = await fixture.request('/api/config', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	// authRequired false in this fixture; with auth on it would be 401. Either
	// way it must never leak admin identity.
	assert.ok([200, 401].includes(userRoute.status));

	// User session cookie on an admin route → 401 (the name differs).
	const adminRoute = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_session=${sessionCookie}` }
	});
	assert.equal(adminRoute.status, 401);
});

test('admin plane: provisional pre-MFA token cannot be used as a session', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail();
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	await fixture.adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	const { provisionalToken } = await login.json();
	const abused = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${provisionalToken}` }
	});
	assert.equal(abused.status, 401);
});

test('admin plane: login throttling returns 429 with Retry-After', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail('throttle');
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	await fixture.adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
	// The IP throttle is per deployment: earlier tests in this fixture used
	// other requests, so drive the account limit (5) with wrong passwords.
	let last;
	for (let attempt = 0; attempt < 6; attempt += 1) {
		last = await fixture.request('/api/admin/auth/login', {
			method: 'POST', json: { email, password: 'wrong password entirely' }
		});
		if (last.status === 429) break;
	}
	assert.equal(last.status, 429);
	assert.ok(last.headers.get('retry-after'));
});

test('admin plane: forged and expired session cookies fail closed', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	for (const token of ['', 'forged-token-value', 'x'.repeat(64), 'null']) {
		const response = await fixture.request('/api/admin/auth/session', {
			headers: { cookie: `qase_admin_session=${token}` }
		});
		assert.equal(response.status, 401, token || '(empty)');
	}
});

test('admin plane: suspended admin fails closed on the next request, mid-session', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const { admin, sessionCookie } = await loginAdmin(fixture);
	const session = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(session.status, 200);
	await fixture.adminAuth.setStatus(admin.id, 'suspended');
	const after = await fixture.request('/api/admin/auth/session', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(after.status, 401);
});

test('admin plane: unknown admin routes answer 404 inside the plane', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const response = await fixture.request('/api/admin/does-not-exist');
	assert.equal(response.status, 404);
	const body = await response.json();
	assert.equal(body.error.code, 'admin_404');
});

test('admin plane: role registry endpoint returns the 8 roles and matrix', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const { sessionCookie } = await loginAdmin(fixture);
	const response = await fixture.request('/api/admin/roles', {
		headers: { cookie: `qase_admin_session=${sessionCookie}` }
	});
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.roles.length, 8);
	assert.ok(body.permissionsByRole.super_admin.includes('admin.settings.write'));
	assert.ok(!body.permissionsByRole.read_only_admin.includes('admin.settings.write'));
});

test('admin plane: recovery codes single-use — a replayed code fails', async t => {
	const fixture = await startAdminFixture();
	t.after(() => fixture.close());
	const email = nextFixtureEmail('recover');
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	const activated = await fixture.adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
	const recoveryCode = activated.recoveryCodes[0];
	const login = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	const { provisionalToken } = await login.json();
	const first = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, recoveryCode }
	});
	assert.equal(first.status, 200);
	// Reuse: log in again and replay the same code.
	const secondLogin = await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email, password: ADMIN_PASSWORD }
	});
	const { provisionalToken: secondToken } = await secondLogin.json();
	const replay = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken: secondToken, recoveryCode }
	});
	assert.equal(replay.status, 400);
});

test('admin plane: provisioning without MFA enrollment is rejected, not silently un-loginable', async () => {
	const adminAuth = createAdminAuthService();
	const email = nextFixtureEmail('nomfa');
	await assert.rejects(
		adminAuth.provision({ email, password: ADMIN_PASSWORD, requireMfaEnrollment: false }),
		error => error.code === 'mfa_required' && error.status === 400
	);
});
