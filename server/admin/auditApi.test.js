import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import '../testWorkingDirectory.js';
import { createApplication } from '../app.js';
import { createInstanceAccess } from '../instanceAccess.js';
import { createAdminApi } from './adminApi.js';
import { createAdminAuthService } from './adminAuth.js';
import { totpAt } from './mfa.js';

/**
 * Phase 2 integration (#21560): the admin plane instruments every request
 * with audit records; security events fire on denials and auth failures;
 * the approval endpoints enforce the lifecycle over HTTP.
 */

const ADMIN_PASSWORD = 'correct horse battery staple admin';
let emailSeq = 0;

const TEST_TENANT = Object.freeze({
	organizationId: '11111111-1111-4111-8111-111111111111',
	projectId: '22222222-2222-4222-8222-222222222222',
	actorUserId: '33333333-3333-4333-8333-333333333333',
	actorEmail: 'phase2@example.com',
	actorName: 'Phase Two Fixture'
});

function nextEmail() {
	emailSeq += 1;
	return `phase2-${emailSeq}-${Date.now()}@example.com`;
}

function createMemoryServices() {
	const notImplemented = async () => undefined;
	return {
		runs: {
			load: notImplemented, create: notImplemented, get: async () => undefined, list: async () => [],
			delete: notImplemented, commit: notImplemented, addMessage: notImplemented,
			addActivity: notImplemented, updateActivity: notImplemented, setStatus: notImplemented,
			peek: async () => null, listAll: async () => []
		},
		events: { publish: () => {}, subscribe: () => () => {}, subscribeGlobal: () => () => {}, recent: async () => [] },
		configuration: { getPublic: async () => ({}), save: notImplemented, testConnection: async () => ({ ok: true }), get: async () => ({}) },
		secrets: { clear: notImplemented, names: async () => [], store: notImplemented },
		reports: { buildMarkdown: async () => '' },
		agent: {
			ensureRuntime: notImplemented, runTurn: notImplemented, closeBrowser: notImplemented,
			getLiveState: () => { throw new Error('no live state'); }, stop: notImplemented,
			invalidateIdleRuntimes: notImplemented
		},
		readiness: { check: async () => ({ ok: true }), status: async () => ({}) },
		feedback: {
			create: notImplemented, get: async () => undefined, list: async () => [],
			update: notImplemented, remove: notImplemented, stats: async () => ({}), forRun: async () => []
		},
		lifecycle: { close: () => Promise.resolve() }
	};
}

async function startFixture(t) {
	const directory = await mkdtemp(path.join(tmpdir(), 'admapi2-'));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const adminAuth = createAdminAuthService({ file: path.join(directory, 'admins.json') });
	const auditLog = (await import('./auditLog.js')).createAuditLog({ directory: path.join(directory, 'audit') });
	const adminApi = createAdminApi({
		adminAuth,
		auditLog,
		approvals: (await import('./approvals.js')).createApprovals({
			file: path.join(directory, 'approvals.json'),
			auditLog
		})
	});
	const { app } = createApplication({
		services: createMemoryServices(),
		access: createInstanceAccess({ tenantContext: TEST_TENANT }),
		authRequired: false,
		adminApi
	});
	const server = app.listen(0, '127.0.0.1');
	await new Promise(resolve => server.on('listening', resolve));
	t.after(() => new Promise(resolve => server.close(resolve)));
	const base = `http://127.0.0.1:${server.address().port}`;

	async function request(pathname, init = {}) {
		const headers = { ...(init.headers ?? {}) };
		let body;
		if (init.json !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(init.json);
		}
		const response = await fetch(`${base}${pathname}`, { ...init, headers, body });
		let json;
		try { json = await response.json(); } catch { /* non-JSON */ }
		return { status: response.status, json, headers: response.headers };
	}

	function cookieOf(response, name) {
		const setCookie = response.headers.getSetCookie?.() ?? [];
		for (const line of setCookie) {
			if (line.startsWith(`${name}=`)) {
				return line.split(';')[0].slice(name.length + 1);
			}
		}
		return undefined;
	}

	return { request, adminAuth, directory, cookieOf, base };
}

async function provisionAndLogin(fixture, role = 'super_admin') {
	const email = nextEmail();
	const admin = await fixture.adminAuth.provision({ email, password: ADMIN_PASSWORD, role });
	const enrollment = await fixture.adminAuth.enrollMfa(admin.id);
	const code = totpAt(enrollment.secret, Math.floor(Date.now() / 1000));
	await fixture.adminAuth.activateMfa(admin.id, code);
	const login = await fixture.request('/api/admin/auth/login', { method: 'POST', json: { email, password: ADMIN_PASSWORD } });
	const verify = await fixture.request('/api/admin/auth/mfa/verify', { method: 'POST', json: { provisionalToken: login.json.provisionalToken, code } });
	const session = fixture.cookieOf(verify, 'qase_admin_session');
	const csrf = verify.json?.csrf ?? fixture.cookieOf(verify, 'qase_admin_csrf');
	return {
		session, csrf, admin,
		headers: {
			cookie: `qase_admin_session=${session}; qase_admin_csrf=${csrf}`,
			'x-admin-csrf-token': csrf
		}
	};
}

test('every admin request leaves an audit record with actor and outcome', async t => {
	const fixture = await startFixture(t);
	const auth = await provisionAndLogin(fixture);

	await fixture.request('/api/admin/roles', { headers: { cookie: `qase_admin_session=${auth.session}; qase_admin_csrf=${auth.csrf}` } });
	await fixture.request('/api/admin/auth/session', { headers: { cookie: `qase_admin_session=${auth.session}; qase_admin_csrf=${auth.csrf}` } });
	// A request-id is echoed and threaded into the audit record.
	const response = await fixture.request('/api/admin/roles', {
		headers: { cookie: `qase_admin_session=${auth.session}; qase_admin_csrf=${auth.csrf}`, 'x-request-id': 'trace-42' }
	});
	assert.equal(response.headers.get('x-request-id'), 'trace-42');

	const { createAuditLog } = await import('./auditLog.js');
	const auditLog = createAuditLog({ directory: path.join(fixture.directory, 'audit') });
	const page = await auditLog.list({});
	assert.ok(page.total >= 3, `expected >= 3 audit records, got ${page.total}`);
	const traced = await auditLog.list({ requestId: 'trace-42' });
	assert.equal(traced.total, 1);
	const withActor = page.data.find(record => record.actorAdminId === auth.admin.id);
	assert.ok(withActor, 'no audit record carries the acting admin id');
	assert.ok(page.data.every(record => record.outcome === 'success'));
});

test('permission denial emits an audit record AND a security event', async t => {
	const fixture = await startFixture(t);
	const auth = await provisionAndLogin(fixture, 'project_admin'); // no admin.audit.read

	const denied = await fixture.request('/api/admin/audit', { headers: { cookie: `qase_admin_session=${auth.session}; qase_admin_csrf=${auth.csrf}` } });
	assert.equal(denied.status, 403);
	// The audit append rides response 'finish' — give the serialized write a beat.
	await new Promise(resolve => setTimeout(resolve, 150));

	const { createAuditLog } = await import('./auditLog.js');
	const auditLog = createAuditLog({ directory: path.join(fixture.directory, 'audit') });
	const deniedRecords = await auditLog.list({ outcome: 'denied' });
	assert.ok(deniedRecords.total >= 1, 'denied HTTP call not audited');
	const securityView = await auditLog.list({ actionType: 'security' });
	const permissionDenied = securityView.data.find(record => record.action === 'admin_permission_denied');
	assert.ok(permissionDenied, 'no admin_permission_denied security event');
	assert.equal(permissionDenied.actorAdminId, auth.admin.id);
	assert.equal(permissionDenied.severity, 'warning');
});

test('failed admin login appears in the security-events stream', async t => {
	const fixture = await startFixture(t);
	await provisionAndLogin(fixture); // create a valid admin first
	await fixture.request('/api/admin/auth/login', {
		method: 'POST', json: { email: 'ghost@example.com', password: 'wrong-but-long-enough' }
	});
	// Give the async emit a beat to land.
	await new Promise(resolve => setTimeout(resolve, 100));
	const { createAuditLog } = await import('./auditLog.js');
	const auditLog = createAuditLog({ directory: path.join(fixture.directory, 'audit') });
	const securityView = await auditLog.list({ actionType: 'security' });
	const loginFailed = securityView.data.find(record => record.action === 'admin_login_failed');
	assert.ok(loginFailed, 'no admin_login_failed security event');
	assert.equal(loginFailed.severity, 'warning');
});

test('approval endpoints enforce the full lifecycle over HTTP', async t => {
	const fixture = await startFixture(t);
	const platform = await provisionAndLogin(fixture, 'platform_admin');
	const security = await provisionAndLogin(fixture, 'security_admin');

	// 1. Request a high-risk op as platform admin.
	const requested = await fixture.request('/api/admin/approvals', {
		method: 'POST', headers: platform.headers,
		json: { operation: 'governance.organization.archive', description: 'Archive org 42', parameters: { organizationId: 'org-42' } }
	});
	assert.equal(requested.status, 201);
	assert.equal(requested.json.data.status, 'pending');
	const approvalId = requested.json.data.id;

	// 2. A role without approvals read (support_admin) cannot list approvals.
	const support = await provisionAndLogin(fixture, 'support_admin');
	const forbidden = await fixture.request('/api/admin/approvals', { headers: { cookie: `qase_admin_session=${support.session}; qase_admin_csrf=${support.csrf}` } });
	assert.equal(forbidden.status, 403);

	// 3. The requester cannot self-approve.
	const selfApprove = await fixture.request(`/api/admin/approvals/${approvalId}/decision`, {
		method: 'POST', headers: platform.headers, json: { decision: 'approved' }
	});
	assert.equal(selfApprove.status, 403);
	assert.equal(selfApprove.json.error.code, 'self_approval');

	// 4. A second admin (security_admin holds admin.approvals.approve) approves.
	const approved = await fixture.request(`/api/admin/approvals/${approvalId}/decision`, {
		method: 'POST', headers: security.headers, json: { decision: 'approved' }
	});
	assert.equal(approved.status, 200);
	assert.equal(approved.json.data.status, 'approved');

	// 5. Duplicate decision → 409.
	const duplicate = await fixture.request(`/api/admin/approvals/${approvalId}/decision`, {
		method: 'POST', headers: security.headers, json: { decision: 'denied' }
	});
	assert.equal(duplicate.status, 409);

	// 6. Execute + terminal state.
	const executed = await fixture.request(`/api/admin/approvals/${approvalId}/execute`, {
		method: 'POST', headers: platform.headers
	});
	assert.equal(executed.status, 200);
	assert.equal(executed.json.data.status, 'executed');

	// 7. The whole lifecycle is audited.
	await new Promise(resolve => setTimeout(resolve, 150));
	const { createAuditLog } = await import('./auditLog.js');
	const auditLog = createAuditLog({ directory: path.join(fixture.directory, 'audit') });
	const lifecycle = await auditLog.list({ search: 'approval' });
	const actions = lifecycle.data.map(record => record.action);
	assert.ok(actions.includes('approval.requested'));
	assert.ok(actions.includes('approval.approved'));
	assert.ok(actions.includes('approval.executed'));
});

test('audit export endpoint downloads the full ledger without secrets', async t => {
	const fixture = await startFixture(t);
	const auth = await provisionAndLogin(fixture);
	await fixture.request('/api/admin/approvals', {
		method: 'POST', headers: auth.headers,
		json: { operation: 'ai.credentials.change', parameters: { apiKey: 'sk-abcdefghijklmnopqrstuv', provider: 'openai' } }
	});
	const exportResponse = await fixture.request('/api/admin/audit/export', { headers: auth.headers });
	assert.equal(exportResponse.status, 200);
	const body = JSON.stringify(exportResponse.json);
	assert.ok(!body.includes('sk-abcdefghijklmnopqrstuv'), 'export leaked the credential');
	assert.ok(body.includes('approval.requested') || body.includes('http.'), 'export missing records');
});
