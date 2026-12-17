/**
 * Phase 14 S1 (#22766): app-level wiring of the audit log.
 * The DOM Intelligence route surface constructs the append-only audit log
 * and every security-sensitive operation on it is recorded with the caller
 * identity, authorization decision and outcome. The /api/audit-log read
 * surface is owner/admin-only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApplication } from './app.js';
import { createMemoryServices } from './app.test.js';
import { createInstanceAccess } from './instanceAccess.js';

const TEST_TENANT = Object.freeze({
	organizationId: '11111111-1111-4111-8111-111111111111',
	projectId: '22222222-2222-4222-8222-222222222222',
	actorUserId: '33333333-3333-4333-8333-333333333333',
	actorEmail: 'tenant@example.test',
	actorName: 'Tenant Actor'
});

function authStub(role) {
	return {
		async authenticate(token) {
			if (token !== `valid-${role}`) return null;
			return { userId: `user-${role}`, role };
		},
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); }
	};
}

async function startApp(role, memoryOptions = {}) {
	const memory = createMemoryServices(memoryOptions);
	// The DOM Intelligence routes (and with them the audit wiring) mount only
	// when both runs and testCases exist; a minimal testCase service satisfies
	// the composition contract without pulling in the real service.
	memory.services.testCases = {
		list: async () => ({ testCases: [] }),
		get: async () => undefined,
		create: async () => { throw new Error('not exercised'); }
	};
	const services = { ...memory.services, auth: authStub(role) };
	const application = createApplication({
		services,
		access: createInstanceAccess({ tenantContext: TEST_TENANT }),
		environment: { QASE_AUTH_REQUIRED: 'true', NODE_ENV: 'test' },
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const request = (path, options = {}) => {
		const headers = new Headers(options.headers);
		if (options.json !== undefined) {
			headers.set('content-type', 'application/json');
			options.body = JSON.stringify(options.json);
		}
		return fetch(`${origin}${path}`, { ...options, headers, body: options.body });
	};
	return { ...memory, services, ...application, server, origin, request, close: async () => {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
	} };
}

test('audit-log read surface: owner reads records; viewer and developer are refused', async t => {
	const { request, services, close, origin } = await startApp('owner');
	t.after(async () => { await close(); });
	const owner = await request('/api/audit-log', { headers: { cookie: 'qase_session=valid-owner' } });
	assert.equal(owner.status, 200);
	assert.ok(Array.isArray((await owner.json()).records), 'owner sees the audit list');

	// The same application refused for developer and viewer.
	const { request: devReq, close: devClose } = await startApp('developer');
	t.after(async () => { await devClose(); });
	const dev = await devReq('/api/audit-log', { headers: { cookie: 'qase_session=valid-developer' } });
	assert.equal(dev.status, 403);
	assert.equal((await dev.json()).error, 'Operator permission required.');

	const { request: viewReq, close: viewClose } = await startApp('viewer');
	t.after(async () => { await viewClose(); });
	const viewer = await viewReq('/api/audit-log', { headers: { cookie: 'qase_session=valid-viewer' } });
	assert.equal(viewer.status, 403);
});

test('a denied DOM-scenario operation is audited with identity and decision', async t => {
	const { request, close, services } = await startApp('viewer');
	t.after(async () => { await close(); });
	const session = services.runs.create('Audit probe');
	const response = await request(`/api/sessions/${session.id}/dom-scenarios`, {
		method: 'POST',
		headers: { cookie: 'qase_session=valid-viewer; qase_csrf=token', 'x-csrf-token': 'token' },
		json: {}
	});
	assert.equal(response.status, 403, 'viewer denied at the RBAC gate');
	const audit = services.auditLog;
	assert.ok(audit, 'the audit service is attached to the application services');
	const denied = audit.list().find(record => record.outcome === 'denied');
	assert.ok(denied, 'the denial produced an audit record');
	assert.equal(denied.userId, 'user-viewer');
	assert.ok(denied.authorizationDecision, 'the authorization decision is recorded');
	assert.ok(denied.at > 0, 'the denial is timestamped');
});
