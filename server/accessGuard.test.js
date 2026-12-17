import './testWorkingDirectory.js';
/**
 * Phase 14 P14-1 (#25128): security hardening route-level auth matrix.
 *
 * Verifies, over HTTP against the real application composition:
 *   1. Bug CRUD mutations: viewer/pilot → 403 + security-event audit record;
 *      owner/admin/developer → 200/201 + ALLOWED audit record; reads open.
 *   2. networkRuntime + edgeDyn rerun routes: viewer → 403 BEFORE any
 *      browser launch (runs.get never called — no process can start).
 *   3. PUT /api/config, POST /api/config/test, environment mutations,
 *      security-grant approve/revoke: viewer → 403; anonymous → 401.
 *   4. Artifact read: evidence-access audit record with authorization decision.
 *   5. Session/matrix run creation: viewer → 403 (explicit documented policy).
 *   6. authRequired=false deployments keep the legacy single-tenant behavior.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

const TENANT = Object.freeze({
	organizationId: '11111111-1111-4111-8111-111111111111',
	projectId: '22222222-2222-4222-8222-222222222222',
	actorUserId: '33333333-3333-4333-8333-333333333333',
	actorEmail: 'owner@drytis.example',
	actorName: 'Role Test'
});
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('./app.js');
const { createInstanceAccess } = await import('./instanceAccess.js');
const { createAuditLog } = await import('./security/auditLog.js');
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

/** Minimal services fixture covering every gated surface. */
function createFixtureServices({ runsGetCalls = 0 } = {}) {
	const state = { runsGetCalls };
	const runRecord = {
		id: 'run-role-1', title: 'role test', status: 'done',
		targetUrl: 'https://example.test/', ownerUserId: TENANT.actorUserId,
		mode: 'qa', domIntelPhaseReports: {}
	};
	const bugs = new Map();
	let bugCounter = 0;
	return {
		state,
		runs: {
			get: async (id) => { state.runsGetCalls++; return id === runRecord.id ? structuredClone(runRecord) : null; },
			list: async () => [],
			create: async (o) => ({ id: 'run-new', ...o }),
			load: async () => undefined,
			delete: async () => true,
			commit: async (s) => s,
			addMessage: async (s, m) => m,
			addActivity: async (s, a) => a,
			updateActivity: async (s, _i, a) => a,
			setStatus: async (s, _st) => s,
			subscribe: () => ({ dispose() {} })
		},
		bugs: {
			list: async () => [...bugs.values()],
			get: async (bugNumber) => bugs.get(bugNumber) ?? null,
			create: async (input) => {
				const record = { bugNumber: `BUG-${String(++bugCounter).padStart(4, '0')}`, title: input.title ?? 'bug', status: 'open', severity: input.severity ?? 'medium', occurrences: [] };
				bugs.set(record.bugNumber, record);
				return structuredClone(record);
			},
			update: async (bugNumber, patch) => {
				const existing = bugs.get(bugNumber);
				if (!existing) return null;
				Object.assign(existing, patch);
				return structuredClone(existing);
			},
			remove: async (bugNumber) => (bugs.delete(bugNumber) ? { bugNumber, deleted: true } : null),
			appendOccurrence: async (bugNumber, occurrence) => {
				const existing = bugs.get(bugNumber);
				if (!existing) return null;
				existing.occurrences.push(occurrence);
				return structuredClone(existing);
			}
		},
		configuration: {
			getPublic: async () => ({}), save: async () => ({}), testConnection: async () => ({ ok: true })
		},
		secrets: { clear: async () => undefined, names: () => [], store: async () => undefined },
		reports: { buildMarkdown: async () => '' },
		feedback: { create: async () => ({}), get: async () => null, list: async () => [], update: async () => ({}), remove: async () => true, stats: async () => ({}), forRun: async () => null },
		agent: { invalidateIdleRuntimes: () => 0, ensureRuntime: async () => ({}), runTurn: async () => ({}), getLiveState: () => ({}), closeBrowser: async () => undefined, stop: async () => undefined },
		environments: {
			list: async () => [], facets: async () => ({ total: 0 }), availability: () => ({}),
			get: async () => null, create: async () => ({}), update: async () => null,
			remove: async () => null, bulkCreate: async () => ({}), bulkToggleActive: async () => ({}),
			seed: async () => ({ inserted: 0 }), refreshCatalog: async () => ({})
		},
		artifacts: {
			list: () => [],
			get: (runId, artifactId) => artifactId === 'ART-1' ? { meta: { contentType: 'image/png', executionLevel: 'REAL_DEVICE' }, bytes: Buffer.from('pngbytes') } : null
		},
		events: { publish: async () => undefined, subscribe: () => ({ dispose() {} }) },
		matrix: {
			list: async () => [],
			get: async () => null,
			create: async (o) => ({ id: 'matrix-1', ...o, items: [] }),
			updateItem: async () => ({}),
			update: async (o) => o
		},
		readiness: { check: async () => ({ ready: true }) },
		lifecycle: { close: async () => undefined }
	};
}

/** Stub auth service issuing fixed roles for the matrix. */
function createRoleAuthService(role) {
	return {
		async authenticate(token) {
			if (token !== `token-${role}`) return null;
			return { userId: `user-${role}`, role };
		},
		async register() { throw new Error('unused'); },
		async login() { throw new Error('unused'); },
		async listMemory() { return []; },
		async putMemory() { return {}; },
		async deleteMemory() { return true; }
	};
}

async function startApp({ role, authRequired = true, services } = {}) {
	const services_ = services ?? createFixtureServices();
	// Fresh in-memory audit log per app instance, exposed for assertions.
	const auditLog = createAuditLog({ sink: null, maxRecords: 500 });
	services_.auditLog = auditLog;
	const application = createApplication({
		services: authRequired ? { ...services_, auth: createRoleAuthService(role) } : services_,
		access: createInstanceAccess({ tenantContext: TENANT }),
		environment: authRequired ? { QASE_AUTH_REQUIRED: 'true' } : {},
		authRequired,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise((resolve) => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	const cookie = authRequired ? `qase_session=token-${role}` : '';
	const csrf = authRequired ? { 'x-csrf-token': 'csrf-1', cookie: `${cookie}; qase_csrf=csrf-1` } : {};

	async function json(pathName, options = {}) {
		const headers = { ...(options.headers ?? {}), ...(csrf) };
		let body = options.body;
		if (options.json !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(options.json);
		}
		const response = await fetch(`${origin}${pathName}`, { ...options, body, headers });
		if (options.raw) return { status: response.status, response };
		let parsed = null;
		try { parsed = await response.json(); } catch { parsed = null; }
		return { status: response.status, body: parsed };
	}
	async function close() {
		await application.whenIdle();
		await new Promise((resolve) => server.close(resolve));
	}
	return { json, close, services: services_, auditLog, origin };
}

test('bug mutations: viewer/pilot 403 + audited, developer/owner succeed + audited, reads open', async t => {
	// Denied side.
	for (const role of ['viewer', 'pilot']) {
		const app = await startApp({ role });
		t.after(() => app.close());
		const create = await app.json('/api/bugs', { method: 'POST', json: { title: 'x' } });
		assert.equal(create.status, 403, `${role} POST /api/bugs → 403`);
		assert.equal(create.body.code, 'QASE_FORBIDDEN_ROLE');
		const patch = await app.json('/api/bugs/BUG-0001', { method: 'PATCH', json: { status: 'resolved' } });
		assert.equal(patch.status, 403, `${role} PATCH → 403`);
		const del = await app.json('/api/bugs/BUG-0001', { method: 'DELETE' });
		assert.equal(del.status, 403, `${role} DELETE → 403`);
		const occurrence = await app.json('/api/bugs/BUG-0001/occurrences', { method: 'POST', json: { runId: 'run-role-1' } });
		assert.equal(occurrence.status, 403, `${role} occurrences → 403`);
		// Read stays open for viewer (NOT for pilot — pilot is invite-only and
		// requireOperator-level; here viewer only).
		if (role === 'viewer') {
			const list = await app.json('/api/bugs');
			assert.equal(list.status, 200, 'viewer GET /api/bugs → 200');
		}
		// One DENIED security-event audit record per denied mutation.
		const denied = app.auditLog.list({ category: 'security-event' }).filter(r => r.outcome === 'DENIED');
		assert.equal(denied.length, 4, `${role}: four denied mutations audited`);
		assert.ok(denied.every(r => r.authorizationDecision === `role=${role}`));
		assert.ok(denied.some(r => r.operation === 'bug-create'));
		assert.ok(denied.some(r => r.operation === 'bug-delete'));
	}
	// Allowed side.
	for (const role of ['developer', 'owner']) {
		const app = await startApp({ role });
		t.after(() => app.close());
		const create = await app.json('/api/bugs', { method: 'POST', json: { title: 'real bug' } });
		assert.equal(create.status, 201, `${role} POST /api/bugs → 201`);
		const patch = await app.json(`/api/bugs/${create.body.bugNumber}`, { method: 'PATCH', json: { status: 'confirmed' } });
		assert.equal(patch.status, 200, `${role} PATCH → 200`);
		const allowed = app.auditLog.list({ category: 'security-event' }).filter(r => r.outcome === 'ALLOWED');
		assert.ok(allowed.length >= 2, `${role}: allowed mutations audited`);
		assert.ok(allowed.some(r => r.operation === 'bug-create' && r.resourceId === create.body.bugNumber));
	}
});

test('rerun routes: viewer 403 BEFORE runs.get — no browser can be launched', async t => {
	const app = await startApp({ role: 'viewer' });
	t.after(() => app.close());
	const nr = await app.json('/api/sessions/run-role-1/network-runtime/rerun', { method: 'POST', json: { subcategory: 'network-requests' } });
	assert.equal(nr.status, 403, 'viewer network-runtime rerun → 403');
	assert.equal(nr.body.code, 'QASE_FORBIDDEN_ROLE');
	const ed = await app.json('/api/sessions/run-role-1/edge-dynamic/rerun', { method: 'POST', json: {} });
	assert.equal(ed.status, 403, 'viewer edge-dynamic rerun → 403');
	// The role gate ran BEFORE the store lookup: zero runs.get calls proves
	// the route never reached the launch stage.
	assert.equal(app.services.state.runsGetCalls, 0, 'denied before session lookup — no browser launch possible');
	const denied = app.auditLog.list({ category: 'security-event' }).filter(r => r.outcome === 'DENIED');
	assert.equal(denied.length, 2);
	assert.ok(denied.some(r => r.operation === 'network-runtime-rerun'));
	assert.ok(denied.some(r => r.operation === 'edge-dynamic-rerun'));
});

test('instance config + environments + security grants: viewer 403, anonymous 401', async t => {
	const app = await startApp({ role: 'viewer' });
	t.after(() => app.close());
	const surfaces = [
		['PUT', '/api/config', { json: {} }],
		['POST', '/api/config/test', { json: {} }],
		['POST', '/api/environments', { json: {} }],
		['PATCH', '/api/environments/ENV-1', { json: { active: false } }],
		['DELETE', '/api/environments/ENV-1', {}],
		['POST', '/api/environments/bulk', { json: { combinations: [] } }],
		['POST', '/api/environments/bulk-toggle', { json: { envIds: [] } }],
		['POST', '/api/projects/22222222-2222-4222-8222-222222222222/security-grants', { json: { tier: 'active' } }],
		['POST', '/api/projects/22222222-2222-4222-8222-222222222222/security-grants/revoke', { json: { tier: 'active' } }]
	];
	for (const [method, pathName, options] of surfaces) {
		const result = await app.json(pathName, { method, ...options });
		assert.equal(result.status, 403, `${method} ${pathName} → 403 for viewer`);
	}
	// Anonymous (no cookie at all) → 401 from the auth middleware.
	const anon = await fetch(`${app.origin}/api/config`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
	assert.equal(anon.status, 401, 'anonymous PUT /api/config → 401');
	const grantsDenied = app.auditLog.list({ category: 'security-event' }).filter(r => r.outcome === 'DENIED');
	assert.ok(grantsDenied.some(r => r.operation === 'config-update'));
	assert.ok(grantsDenied.some(r => r.operation === 'security-grant-approve'));
	assert.ok(grantsDenied.some(r => r.operation === 'security-grant-revoke'), 'gate runs before the 501 repository check');
});

test('artifact read records an evidence-access audit entry with a decision', async t => {
	const app = await startApp({ role: 'developer' });
	t.after(() => app.close());
	const found = await app.json('/api/sessions/run-role-1/artifacts/ART-1', { raw: true });
	assert.equal(found.status, 200);
	const access = app.auditLog.list({ category: 'evidence-access' });
	assert.equal(access.length, 1, 'one evidence-access record');
	assert.equal(access[0].operation, 'artifact-read');
	assert.equal(access[0].outcome, 'ALLOWED');
	assert.equal(access[0].resourceId, 'run-role-1/ART-1');
	assert.ok(access[0].authorizationDecision, 'decision recorded');
});

test('run creation: viewer 403 on POST /api/sessions and POST /api/qa-matrix-runs (explicit policy)', async t => {
	const app = await startApp({ role: 'viewer' });
	t.after(() => app.close());
	const session = await app.json('/api/sessions', { method: 'POST', json: { targetUrl: 'https://example.test/', tests: [] } });
	assert.equal(session.status, 403, 'viewer session create → 403');
	const matrix = await app.json('/api/qa-matrix-runs', { method: 'POST', json: { targetUrl: 'https://example.test/' } });
	assert.equal(matrix.status, 403, 'viewer matrix run create → 403');
	const denied = app.auditLog.list({ category: 'security-event' }).filter(r => r.outcome === 'DENIED');
	assert.ok(denied.some(r => r.operation === 'session-create'));
	assert.ok(denied.some(r => r.operation === 'qa-matrix-run-create'));
});

test('authRequired=false deployments keep the legacy single-tenant behavior (no role gate)', async t => {
	const app = await startApp({ authRequired: false });
	t.after(() => app.close());
	const create = await app.json('/api/bugs', { method: 'POST', json: { title: 'ungated' } });
	assert.equal(create.status, 201, 'POST /api/bugs passes without auth');
	const config = await app.json('/api/config', { method: 'PUT', json: {} });
	assert.equal(config.status, 200, 'PUT /api/config passes without auth');
});
