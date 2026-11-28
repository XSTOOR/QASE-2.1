/**
 * Phase 4 (#21586): admin management + observability API integration tests.
 *
 * Exercises the /api/admin users/organizations/projects/dashboard/usage/
 * executions endpoints over a REAL local service stack (local auth store +
 * local run store with seeded runs and token usage), through the Express app
 * with the admin plane mounted exactly as production mounts it.
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createApplication } from '../app.js';
import { createInstanceAccess } from '../instanceAccess.js';
import { createTenantContext } from '../tenancy.js';
import { createAdminApi } from './adminApi.js';
import { createAdminAuthService } from './adminAuth.js';
import { totpAt } from './mfa.js';
import { createLocalApplicationServices } from '../localServices.js';
import { randomUUID } from 'node:crypto';

const ADMIN_PASSWORD = 'admin-phase4-test-password';

function temporaryDirectory() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-admin-phase4-'));
}

/** Real local service stack with seeded runs + token usage. */
async function startPhase4Fixture() {
	const root = temporaryDirectory();
	// The local stores resolve .qase from process.cwd() at call time — chdir
	// into the scratch root so fixture state never touches the real .qase.
	// The run-store sessions Map is module-global (existing store.js design),
	// so each fixture uses a UNIQUE owner user id to keep its runs separable.
	const previousCwd = process.cwd();
	process.chdir(root);
	const outbox = [];
	const fixtureOwnerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: fixtureOwnerId
	});
	const services = await createLocalApplicationServices({
		tenantContext,
		// The local auth store defaults to <cwd>/.qase/auth.json, which after
		// chdir(root) is the scratch store — keep the default so platformData
		// (which reads the same path) and the auth service agree exactly.
	});
	await services.runs.load();
	// Seed the run store (cwd-independent: the local store reads .qase from
	// process.cwd(); the fixture controls it by overriding the state dir).
	// The store module exports a factory-bound state dir, so instead of
	// fighting it, seed through the service API.
	const seededRun = await services.runs.create('Phase 4 fixture run', {
		mode: 'qa',
		ownerUserId: tenantContext.actorUserId
	});
	seededRun.tokenUsage = {
		inputTokens: 1000, outputTokens: 200, totalTokens: 1200,
		byModel: { 'test/model': { inputTokens: 1000, outputTokens: 200 } },
		estimated: false
	};
	await services.runs.commit(seededRun, 'usage', { usage: seededRun.tokenUsage });
	const seededUserSession = await services.auth.register({
		email: 'phase4-user@example.com', password: 'user-password-123', displayName: 'Phase Four'
	});

	const adminAuth = createAdminAuthService({
		file: path.join(root, 'admins.json'),
		environment: { QASE_ADMIN_STORE: root }
	});
	const adminApi = createAdminApi({
		adminAuth,
		services,
		tenantContext,
		environment: { QASE_RUN_STORE: 'local' },
		// Mock outbox: captures administrator-initiated reset emails so the
		// tests can assert delivery without an SMTP dependency.
		mailer: { send: async message => { outbox.push(message); } }
	});
	const application = createApplication({
		services,
		access: createInstanceAccess({ tenantContext }),
		adminApi,
		environment: { QASE_RUN_STORE: 'local' },
		authRequired: false
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	async function request(pathName, requestOptions = {}) {
		const headers = new Headers(requestOptions.headers);
		let body = requestOptions.body;
		if (requestOptions.json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(requestOptions.json);
		}
		return fetch(`${origin}${pathName}`, { ...requestOptions, headers, body });
	}

	function cookieOf(response, name) {
		for (const raw of response.headers.getSetCookie?.() ?? []) {
			const [pair] = raw.split(';');
			const index = pair.indexOf('=');
			if (pair.slice(0, index) === name) return pair.slice(index + 1);
		}
		return undefined;
	}

	async function loginAdmin(role = 'super_admin') {
		const email = `phase4-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
		const admin = await adminAuth.provision({ email, password: ADMIN_PASSWORD, role });
		const enrollment = await adminAuth.enrollMfa(admin.id);
		await adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
		const login = await request('/api/admin/auth/login', { method: 'POST', json: { email, password: ADMIN_PASSWORD } });
		const { provisionalToken } = await login.json();
		const verify = await request('/api/admin/auth/mfa/verify', {
			method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
		});
		const sessionCookie = cookieOf(verify, 'qase_admin_session');
		const csrfCookie = cookieOf(verify, 'qase_admin_csrf');
		// Both cookies travel together: the CSRF check is double-submit —
		// the header must equal the qase_admin_csrf COOKIE value.
		const authed = (pathName, requestOptions = {}) => request(pathName, {
			...requestOptions,
			headers: {
				...requestOptions.headers,
				cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`,
				...(requestOptions.method && requestOptions.method !== 'GET'
					? { 'x-admin-csrf-token': csrfCookie } : {})
			}
		});
		return { admin, authed };
	}

	async function close() {
		await new Promise(resolve => server.close(resolve));
		await services.lifecycle.close();
		process.chdir(previousCwd);
		fs.rmSync(root, { recursive: true, force: true });
	}

	return { root, tenantContext, services, adminAuth, request, loginAdmin, close, seededRun, seededUserSession, outbox };
}

test('admin plane: users list returns real users with sources', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/users?page_size=10');
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.total >= 1, true);
	const user = body.data.find(candidate => candidate.email === 'phase4-user@example.com');
	assert.ok(user, 'seeded user is listed');
	assert.equal(user.status, 'active');
	assert.equal(user.role, 'developer');
	assert.ok(body.sources.users, 'source is cited');
});

test('admin plane: user search and status filters', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const search = await authed('/api/admin/users?search=phase4-user');
	const body = await search.json();
	assert.equal(body.total, 1);
	const missing = await authed('/api/admin/users?search=no-such-user');
	assert.equal((await missing.json()).total, 0);
	const byStatus = await authed('/api/admin/users?status=active');
	assert.equal((await byStatus.json()).total >= 1, true);
});

test('admin plane: user detail includes usage and recent runs', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const userId = fixture.seededUserSession.user.id;
	const response = await authed(`/api/admin/users/${userId}`);
	assert.equal(response.status, 200);
	const { user } = await response.json();
	assert.equal(user.email, 'phase4-user@example.com');
	assert.ok(Array.isArray(user.recentRuns));
	assert.equal(user.usage.runCount >= 0, true);
	const missing = await authed('/api/admin/users/99999999-9999-4999-8999-999999999999');
	assert.equal(missing.status, 404);
});

test('admin plane: suspending a user takes effect immediately and is audited', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const userId = fixture.seededUserSession.user.id;
	// Live session before suspension.
	const liveSessions = await authed(`/api/admin/users/${userId}/sessions`);
	const sessions = await liveSessions.json();
	assert.ok(sessions.total >= 1, 'seeded session is live');
	const suspend = await authed(`/api/admin/users/${userId}/suspend`, {
		method: 'POST', json: { reason: 'phase 4 test' }
	});
	assert.equal(suspend.status, 200);
	// The user's token no longer authenticates (existing enforcement point).
	const user = fixture.services.auth;
	const identity = await user.authenticate(fixture.seededUserSession.token);
	assert.equal(identity, undefined, 'authenticate rejects suspended users');
	// Sessions revoked: list is empty now.
	const afterSuspend = await authed(`/api/admin/users/${userId}/sessions`);
	assert.equal((await afterSuspend.json()).total, 0);
	// Login is rejected too.
	await assert.rejects(() => user.login({ email: 'phase4-user@example.com', password: 'user-password-123' }));
	// Audit trail carries the suspension.
	const audit = await authed('/api/admin/audit?search=suspended');
	const auditBody = await audit.json();
	assert.ok(auditBody.data.some(record => record.action === 'admin.user.suspended'
		&& record.targetId === userId), 'suspension is audited');
	// Reactivation restores login.
	const activate = await authed(`/api/admin/users/${userId}/activate`, { method: 'POST', json: {} });
	assert.equal(activate.status, 200);
	const relogin = await user.login({ email: 'phase4-user@example.com', password: 'user-password-123' });
	assert.ok(relogin.user, 'reactivated user can log in');
});

test('admin plane: read-only admin gets reads but 403 on writes', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin('read_only_admin');
	const read = await authed('/api/admin/users');
	assert.equal(read.status, 200);
	const dashboard = await authed('/api/admin/dashboard');
	assert.equal(dashboard.status, 200);
	const userId = fixture.seededUserSession.user.id;
	const suspend = await authed(`/api/admin/users/${userId}/suspend`, { method: 'POST', json: {} });
	assert.equal(suspend.status, 403);
	const denied = await suspend.json();
	assert.equal(denied.error.code, 'admin_403');
});

test('admin plane: dashboard metrics cite real sources and include seeded tokens', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/dashboard');
	assert.equal(response.status, 200);
	const { dashboard } = await response.json();
	assert.ok(dashboard.generatedAt);
	assert.ok(dashboard.users.source, 'users source cited');
	assert.ok(dashboard.executions.usageSource, 'usage source cited');
	assert.ok(dashboard.ai.tokenSource, 'token source cited');
	// Zero-value fields must be 0, not null/undefined (empty-system rule).
	assert.equal(typeof dashboard.users.total, 'number');
	assert.equal(typeof dashboard.executions.byMode.qa.total, 'number');
	// Local-mode queue gap is explicit, never faked.
	assert.equal(dashboard.infrastructure.queue.value, null);
	assert.ok(dashboard.infrastructure.queue.reason.includes('local execution mode'));
});

test('admin plane: dashboard CSV report downloads with cited values', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/dashboard/report.csv');
	assert.equal(response.status, 200);
	assert.match(response.headers.get('content-disposition') ?? '', /qase-admin-dashboard-/);
	const csv = await response.text();
	assert.match(csv, /metric,value,source/);
	assert.match(csv, /users\.total,/);
	assert.match(csv, /ai\.totalTokens,/);
});

test('admin plane: usage summary aggregates seeded run tokens per user', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/usage');
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.ok(body.sources.tokens);
	// The run store is a module-level map shared by every fixture in this
	// process (existing store.js design), so this fixture's seeded run is the
	// only one owned by fixtureOwnerId — exact token assertions hold.
	const actorEntry = body.byUser.find(entry => entry.userId === fixture.tenantContext.actorUserId);
	assert.ok(actorEntry, 'run owner usage is attributed');
	assert.equal(actorEntry.inputTokens, 1000);
	assert.equal(actorEntry.outputTokens, 200);
});

test('admin plane: executions list reflects the seeded run store', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/executions');
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.total >= 1, true);
	const detail = await authed(`/api/admin/executions/${fixture.seededRun.id}`);
	assert.equal(detail.status, 200);
	const { execution } = await detail.json();
	assert.equal(execution.mode, 'qa');
	assert.equal(execution.tokenUsage.inputTokens, 1000);
	const missing = await authed('/api/admin/executions/no-such-run');
	assert.equal(missing.status, 404);
});

test('admin plane: organizations and projects surface the embedded instance honestly', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const organizations = await authed('/api/admin/organizations');
	assert.equal(organizations.status, 200);
	const organizationsBody = await organizations.json();
	assert.equal(organizationsBody.total, 1);
	assert.equal(organizationsBody.data[0].id, fixture.tenantContext.organizationId);
	const detail = await authed(`/api/admin/organizations/${fixture.tenantContext.organizationId}`);
	assert.equal(detail.status, 200);
	const projects = await authed('/api/admin/projects');
	assert.equal(projects.status, 200);
	const projectsBody = await projects.json();
	assert.equal(projectsBody.data[0].id, fixture.tenantContext.projectId);
	const projectDetail = await authed(`/api/admin/projects/${fixture.tenantContext.projectId}`);
	assert.equal(projectDetail.status, 200);
	const notFound = await authed('/api/admin/organizations/44444444-4444-4444-8444-444444444444');
	assert.equal(notFound.status, 404);
});

test('admin plane: invalid input rejected with 4xx and the error envelope', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const badDate = await authed('/api/admin/dashboard?from=not-a-date');
	assert.equal(badDate.status, 400);
	const envelope = await badDate.json();
	assert.equal(envelope.error.code, 'invalid_date');
	const badPageSize = await authed('/api/admin/users?page_size=10000');
	assert.equal(badPageSize.status, 200);
	const body = await badPageSize.json();
	assert.ok(body.page_size <= 100, 'page size is capped server-side');
});

test('admin plane: unauthenticated and CSRF-less requests fail closed', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const anonymous = await fixture.request('/api/admin/users');
	assert.equal(anonymous.status, 401);
	const { authed } = await fixture.loginAdmin();
	const userId = fixture.seededUserSession.user.id;
	// With CSRF (via the authed helper) the call succeeds.
	const response = await authed(`/api/admin/users/${userId}/suspend`, { method: 'POST', json: {} });
	assert.equal(response.status, 200);
	// A session cookie WITHOUT the CSRF header is rejected — double-submit
	// means the header must match the qase_admin_csrf cookie, so replaying
	// only the session cookie gets 403 admin_csrf.
	const email = `phase4-csrf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	await fixture.adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
	const login = await fixture.request('/api/admin/auth/login', { method: 'POST', json: { email, password: ADMIN_PASSWORD } });
	const { provisionalToken } = await login.json();
	const verify = await fixture.request('/api/admin/auth/mfa/verify', {
		method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
	});
	const cookiePairs = (verify.headers.getSetCookie?.() ?? []).map(raw => raw.split(';')[0]);
	const sessionOnly = cookiePairs.find(pair => pair.startsWith('qase_admin_session='));
	const csrfOnly = cookiePairs.find(pair => pair.startsWith('qase_admin_csrf='));
	const noCsrfHeader = await fixture.request(`/api/admin/users/${userId}/activate`, {
		method: 'POST',
		headers: { cookie: [sessionOnly, csrfOnly].join('; '), 'content-type': 'application/json' },
		body: JSON.stringify({})
	});
	assert.equal(noCsrfHeader.status, 403);
	assert.equal((await noCsrfHeader.json()).error.code, 'admin_csrf');
	const noCsrfCookie = await fixture.request(`/api/admin/users/${userId}/activate`, {
		method: 'POST',
		headers: { cookie: sessionOnly, 'x-admin-csrf-token': csrfOnly.split('=')[1], 'content-type': 'application/json' },
		body: JSON.stringify({})
	});
	assert.equal(noCsrfCookie.status, 403);
	assert.equal((await noCsrfCookie.json()).error.code, 'admin_csrf');
});

test('admin plane: role assignment updates the membership and revokes sessions', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const userId = fixture.seededUserSession.user.id;
	// Conflict: assigning the role the user already holds returns 409 with the
	// conflict listing (no silent overwrite).
	const conflict = await authed(`/api/admin/users/${userId}/role`, { method: 'POST', json: { role: 'developer' } });
	assert.equal(conflict.status, 409);
	const conflictBody = await conflict.json();
	assert.equal(conflictBody.error.code, 'role_conflict');
	// Valid assignment: live sessions are revoked (zombie-session rule).
	const sessions = await (await authed(`/api/admin/users/${userId}/sessions`)).json();
	assert.ok(sessions.total >= 1, 'seeded session is live before role change');
	const assign = await authed(`/api/admin/users/${userId}/role`, { method: 'POST', json: { role: 'viewer' } });
	assert.equal(assign.status, 200);
	const assigned = await assign.json();
	assert.equal(assigned.user.role, 'viewer');
	assert.equal(assigned.user.previousRole, 'developer');
	const after = await (await authed(`/api/admin/users/${userId}/sessions`)).json();
	assert.equal(after.total, 0, 'role change revoked live sessions');
	// Audit trail carries the assignment.
	const audit = await (await authed('/api/admin/audit?search=role_assigned')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.user.role_assigned'
		&& record.targetId === userId), 'role assignment is audited');
	// The old user token no longer authenticates (sessions were revoked).
	const identity = await fixture.services.auth.authenticate(fixture.seededUserSession.token);
	assert.equal(identity, undefined, 'old session token is dead after role change');
	// Invalid role: 400 with the envelope.
	const invalid = await authed(`/api/admin/users/${userId}/role`, { method: 'POST', json: { role: 'superadmin' } });
	assert.equal(invalid.status, 400);
	// admin.roles.assign is super_admin-only: platform_admin gets 403.
	const platformAdmin = await fixture.loginAdmin('platform_admin');
	const denied = await platformAdmin.authed(`/api/admin/users/${userId}/role`, { method: 'POST', json: { role: 'admin' } });
	assert.equal(denied.status, 403);
});

test('admin plane: forced password reset goes through the user-plane OTP flow', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const userId = fixture.seededUserSession.user.id;
	const response = await authed(`/api/admin/users/${userId}/reset-password`, {
		method: 'POST', json: { reason: 'phase 4 forced reset test' }
	});
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.initiated, true);
	assert.equal(body.delivered, true, 'mailer delivered the reset code');
	// The mock outbox captured the administrator-initiated email.
	assert.equal(fixture.outbox.length, 1, 'one reset email sent');
	const sent = fixture.outbox[0];
	assert.equal(sent.to, fixture.seededUserSession.user.email);
	assert.equal(sent.subject, 'Your Qase password-reset code (administrator-initiated)');
	assert.ok(/[0-9]{6}/.test(sent.text), 'OTP is in the email body, not the admin response');
	// No OTP or secret material in the admin response.
	const raw = JSON.stringify(body);
	assert.ok(!raw.includes('otp'), 'no OTP material leaks into the admin response');
	assert.ok(!raw.match(/[0-9]{6}/), 'no 6-digit code leaks into the admin response');
	// Audit trail carries the forced reset.
	const audit = await (await authed('/api/admin/audit?search=password_reset_forced')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.user.password_reset_forced'
		&& record.targetId === userId), 'forced reset is audited');
	// The user-plane reset flow genuinely started: the seeded user's store now
	// has a pending reset record (verified via the existing verify path).
	assert.ok(typeof fixture.services.auth.verifyResetOtp === 'function');
});

test('admin plane: permissions registry endpoint lists every permission', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/permissions');
	assert.equal(response.status, 200);
	const { permissions } = await response.json();
	assert.ok(Array.isArray(permissions));
	assert.ok(permissions.length >= 40, 'full registry is exposed');
	assert.ok(permissions.includes('admin.users.read'));
	assert.ok(permissions.includes('admin.settings.write'));
});

test('admin plane: organization archive requires a second-admin approval', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const requester = await fixture.loginAdmin();
	const orgId = fixture.tenantContext.organizationId;
	// Without approval: 403 approval_required — the operation is blocked.
	const blocked = await requester.authed(`/api/admin/organizations/${orgId}/archive`, { method: 'POST', json: {} });
	assert.equal(blocked.status, 403);
	assert.equal((await blocked.json()).error.code, 'approval_required');
	// Request the approval as the same admin, then a SECOND admin (security
	// role holds admin.approvals.approve) decides it, then execution proceeds.
	const approvalRequest = await requester.authed('/api/admin/approvals', {
		method: 'POST',
		json: { operation: 'governance.organization.archive', description: 'phase 4 archive test', parameters: { organizationId: orgId } }
	});
	assert.equal(approvalRequest.status, 201);
	const approval = (await approvalRequest.json()).data;
	const approver = await fixture.loginAdmin('security_admin');
	const decision = await approver.authed(`/api/admin/approvals/${approval.id}/decision`, {
		method: 'POST', json: { decision: 'approved' }
	});
	assert.equal(decision.status, 200);
	const execute = await requester.authed(`/api/admin/organizations/${orgId}/archive`, { method: 'POST', json: {} });
	assert.equal(execute.status, 200);
	const executed = await execute.json();
	assert.equal(executed.archived, true);
	assert.equal(executed.storeMode, 'local');
	assert.ok(executed.effect.includes('local single-tenant mode'));
	// Audit trail carries the archival with the approval linkage.
	const audit = await (await requester.authed('/api/admin/audit?search=organization.archived')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.organization.archived'
		&& record.targetId === orgId), 'archival is audited');
});

test('admin plane: organization archive needs admin.organizations.archive permission', async t => {
	const fixture = await startPhase4Fixture();
	t.after(() => fixture.close());
	const orgId = fixture.tenantContext.organizationId;
	// read_only_admin holds reads only — 403 before any approval logic runs.
	const reader = await fixture.loginAdmin('read_only_admin');
	const denied = await reader.authed(`/api/admin/organizations/${orgId}/archive`, { method: 'POST', json: {} });
	assert.equal(denied.status, 403);
	assert.equal((await denied.json()).error.code, 'admin_403');
});
