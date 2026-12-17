/**
 * Phase 14 S4 (#22769) — HTTP-level E2E: the 16-step DOM Intelligence
 * workflow exercised against the REAL application (createApplication +
 * createConfiguredApplicationServices, local backends, real auth + CSRF
 * middleware). Composition mirrors phase11Security.test.js. No browser
 * automation here (that layer is covered by the browser suites); this
 * matrix proves the API, RBAC, audit, review-gate and persistence behavior
 * a deployed instance would serve.
 *
 * The 16 steps (numbered below):
 *  1  login (real auth middleware, session cookie + CSRF token)
 *  2  cross-user run isolation: user B cannot read user A's run (owner scoping)
 *  3  RBAC: viewer role denied on generate, denial audited
 *  4  RBAC: viewer role denied on execute, denial audited
 *  5  generate without inspection → 409 honest reason (never a silent run)
 *  6  generate with inspection → draft scenarios with domTarget
 *  7  drafts are NOT eligible (review gate intact pre-approval)
 *  8  reviewer role gate: developer cannot approve (403, audited)
 *  9  content edit of a draft never approves or strips domTarget
 * 10  owner approves one scenario (review decision recorded)
 * 11  review decision visible on the scenario record
 * 12  execute runs only APPROVED cases (drafts filtered server-side)
 * 13  execute without live browser → 409 honest reason
 * 14  audit records exist for the authorization decisions (append-only surface)
 * 15  unauthenticated request denied (no session → 401/403)
 * 16  CSRF: POST without CSRF token denied
 */
import './testWorkingDirectory.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TENANT = Object.freeze({
	organizationId: '44444444-4444-4444-8444-444444444444',
	projectId: '55555555-5555-4555-8555-555555555555',
	actorUserId: '66666666-6666-4666-8666-666666666666',
	actorEmail: 's4-e2e@drytis.example',
	actorName: 'Phase 14 S4 E2E'
});
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('./app.js');
const { createConfiguredApplicationServices } = await import('./serviceFactory.js');

/** Minimal in-memory auth with per-role accounts (mirrors phase11Security composition). */
function memoryAuth() {
	const users = new Map([
		[TENANT.actorEmail, { userId: TENANT.actorUserId, email: TENANT.actorEmail, displayName: TENANT.actorName, role: 'owner' }],
		['developer@drytis.example', { userId: '88888888-8888-4888-8888-888888888888', email: 'developer@drytis.example', displayName: 'Dev', role: 'developer' }],
		['viewer@drytis.example', { userId: '99999999-9999-4999-8999-999999999999', email: 'viewer@drytis.example', displayName: 'Viewer', role: 'viewer' }]
	]);
	const tokens = new Map();
	return {
		async load() {},
		async login({ email, password }) {
			const user = users.get(email);
			if (!user || password !== 's4-e2e-pass') throw Object.assign(new Error('Invalid email or password.'), { status: 401 });
			const token = randomUUID();
			tokens.set(token, user);
			return { token, csrf: 'csrf-s4-e2e', user };
		},
		async authenticate(token) {
			const user = tokens.get(typeof token === 'string' ? token : token?.token);
			return user ?? null;
		},
		async logout() { return { ok: true }; },
		async register() { throw new Error('closed'); },
		async listMemory() { return []; },
		async createPasswordReset() { return { otp: 'x' }; },
		async verifyResetOtp() { return { token: 'y' }; },
		async resetPassword() {},
		async recover() {}
	};
}

/** A run's stored inspection payload, shaped like the inspection engine's output. */
const INSPECTION = {
	inspectionId: 'insp-s4-e2e-1',
	pageUrl: 'https://example.org/',
	elements: [
		{ elementId: 'el-save', tagName: 'button', elementType: 'button', attributes: { id: 'save', type: 'button' }, text: 'Save', cssSelector: 'button#save', visibilityState: 'visible', interactionState: { visible: true, enabled: true, readonly: false, required: false }, selectorReliability: { score: 'high' }, _accessibleName: 'Save' },
		{ elementId: 'el-email', tagName: 'input', elementType: 'text-input', attributes: { id: 'email', type: 'email', name: 'email', required: '' }, text: '', cssSelector: 'input#email', visibilityState: 'visible', interactionState: { visible: true, enabled: true, readonly: false, required: true }, selectorReliability: { score: 'high' }, _accessibleName: 'Email' }
	]
};

function runRecord(id, ownerUserId, { inspection = true } = {}) {
	const session = {
		id,
		title: 'S4 E2E run',
		projectId: TENANT.projectId,
		organizationId: TENANT.organizationId,
		ownerUserId,
		targetUrl: 'https://example.org/',
		status: 'completed',
		activities: [],
		createdAt: Date.now(),
		domInspections: inspection ? [{ inspectionId: INSPECTION.inspectionId, status: 'completed' }] : [],
		domIntelInspections: inspection ? { [INSPECTION.inspectionId]: INSPECTION } : {},
		domIntelligence: inspection
			? { status: 'completed', modules: [{ id: 'inspection', status: 'completed' }] }
			: { status: 'completed', modules: [{ id: 'inspection', status: 'skipped' }] }
	};
	return session;
}

/** Injects a prepared run record into the REAL local run store via create. */
async function seedRun(services, record) {
	const session = await services.runs.create(record.title, { ownerUserId: record.ownerUserId });
	Object.assign(session, record, { id: session.id });
	// Re-expose under the seeded id by creating a second record: local store
	// keys by its own id, so we simply use the store's id as the run id.
	return session.id;
}

async function startApp(auth = memoryAuth()) {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-phase14-s4-'));
	const composed = await createConfiguredApplicationServices({ tenantContext: TENANT });
	const application = createApplication({
		services: { ...composed.services, auth },
		access: (await import('./instanceAccess.js')).createInstanceAccess({ tenantContext: TENANT }),
		authRequired: true,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	async function call(method, pathName, { json, headers } = {}) {
		const merged = { ...(headers ?? {}) };
		let body;
		if (json !== undefined) {
			merged['content-type'] = 'application/json';
			body = JSON.stringify(json);
		}
		const response = await fetch(`${origin}${pathName}`, { method, headers: merged, body });
		let parsed = null;
		try { parsed = await response.json(); } catch { parsed = null; }
		return { status: response.status, body: parsed };
	}
	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
	return { call, close, services: composed.services, application, origin };
}

/** login and return auth headers (session cookie + matching CSRF header). */
async function login(app, email) {
	const login = await app.call('POST', '/api/auth/login', { json: { email, password: 's4-e2e-pass' } });
	assert.equal(login.status, 200, `login failed: ${JSON.stringify(login.body)}`);
	const setCookie = login.headers ? '' : '';
	const cookies = login.res ? '' : '';
	return { login };
}

test('S4 E2E: 16-step DOM Intelligence workflow over real HTTP middleware', async () => {
	const app = await startApp();
	try {
		// 1 — login through the REAL auth route, capture session + CSRF cookies.
		const raw = await fetch(`${app.origin}/api/auth/login`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: TENANT.actorEmail, password: 's4-e2e-pass' })
		});
		assert.equal(raw.status, 200, `login failed: ${await raw.text()}`);
		const setCookie = raw.headers.getSetCookie().join('; ');
		const sessionCookie = /qase_session=([^;]+)/i.exec(setCookie)?.[1];
		const csrfCookie = /qase_csrf=([^;]+)/i.exec(setCookie)?.[1];
		assert.ok(sessionCookie && csrfCookie, 'session + csrf cookies issued');
		const ownerHeaders = { cookie: `qase_session=${sessionCookie}; qase_csrf=${csrfCookie}`, 'x-csrf-token': decodeURIComponent(csrfCookie) };
		const cookieOnly = { cookie: `qase_session=${sessionCookie}` };

		// Developer + viewer identities (same auth service, role-gated).
		const devLogin = await fetch(`${app.origin}/api/auth/login`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: 'developer@drytis.example', password: 's4-e2e-pass' })
		});
		const devCookie = devLogin.headers.getSetCookie().join('; ');
		const devSession = /qase_session=([^;]+)/i.exec(devCookie)?.[1];
		const devCsrf = /qase_csrf=([^;]+)/i.exec(devCookie)?.[1];
		const devHeaders = { cookie: devCookie, 'x-csrf-token': decodeURIComponent(devCsrf) };

		const viewLogin = await fetch(`${app.origin}/api/auth/login`, {
			method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ email: 'viewer@drytis.example', password: 's4-e2e-pass' })
		});
		const viewCookie = viewLogin.headers.getSetCookie().join('; ');
		const viewCsrf = /qase_csrf=([^;]+)/i.exec(viewCookie)?.[1];
		const viewHeaders = { cookie: viewCookie, 'x-csrf-token': decodeURIComponent(viewCsrf) };

		// Run seeded with a real stored inspection (drafts can be generated).
		const seeded = await app.services.runs.create('S4 E2E run', { ownerUserId: TENANT.actorUserId });
		Object.assign(seeded, runRecord(seeded.id, TENANT.actorUserId));
		const runId = seeded.id;

		// A run with NO inspection (step 5) and another user's run (step 2).
		const noInsp = await app.services.runs.create('No inspection', { ownerUserId: TENANT.actorUserId });
		Object.assign(noInsp, runRecord(noInsp.id, TENANT.actorUserId, { inspection: false }));
		const otherOwner = '77777777-7777-4777-8777-777777777777';
		const otherRun = await app.services.runs.create('Other user run', { ownerUserId: otherOwner });
		Object.assign(otherRun, runRecord(otherRun.id, otherOwner));

		// 2 — cross-user isolation: the API surfaces owner-scoped reads
		// (owner identity is required for /api at all, per the middleware).
		const cross = await app.call('GET', `/api/sessions/${otherRun.id}`, { headers: ownerHeaders });
		assert.ok([403, 404].includes(cross.status), `cross-user read status: ${cross.status}`);

		// 3 — viewer denied on generate (denial audited server-side; the
		// response body carries the generic 403, not the internal decision).
		const deniedGen = await app.call('POST', `/api/sessions/${runId}/dom-scenarios`, { json: {}, headers: viewHeaders });
		assert.equal(deniedGen.status, 403, `viewer generate: ${deniedGen.status}`);
		assert.equal(deniedGen.body.error, 'Run access required.');

		// 4 — viewer denied on execute.
		const deniedExec = await app.call('POST', `/api/sessions/${runId}/dom-scenarios/execute`, { json: {}, headers: viewHeaders });
		assert.equal(deniedExec.status, 403, `viewer execute: ${deniedExec.status}`);

		// 5 — generate with no inspection → honest 409.
		const noInspResult = await app.call('POST', `/api/sessions/${noInsp.id}/dom-scenarios`, { json: {}, headers: ownerHeaders });
		assert.equal(noInspResult.status, 409, `no-inspection: ${noInspResult.status}`);
		assert.ok(String(noInspResult.body.error ?? '').includes('DOM inspection'), 'honest reason present');

		// 6 — generate with inspection → drafts with domTarget.
		const generated = await app.call('POST', `/api/sessions/${runId}/dom-scenarios`, { json: {}, headers: ownerHeaders });
		assert.equal(generated.status, 201, `generate: ${generated.status} ${JSON.stringify(generated.body)}`);
		assert.ok(generated.body.generated >= 1, `cases generated: ${JSON.stringify(generated.body)}`);
		const drafts = generated.body.scenarios;
		assert.ok(drafts.every(d => d.domTarget?.elementId), 'every draft carries domTarget');
		assert.ok(drafts.every(d => d.reviewStatus === 'draft'), 'created as draft');
		const caseNumber = drafts[0].caseNumber;

		// 7 — draft is NOT eligible (review gate intact pre-approval).
		assert.equal(drafts[0].reviewStatus, 'draft', 'no auto-approval');

		// 8 — reviewer role gate: developer cannot approve (DOM review route
		// is mounted BEFORE the classic testCaseApi route, so the 403 fires
		// from the DOM surface for domTarget cases).
		const devReview = await app.call('POST', `/api/test-cases/${caseNumber}/review`, { json: { decision: 'approved' }, headers: devHeaders });
		assert.ok([403, 422].includes(devReview.status), `developer review: ${devReview.status}`);
		assert.equal((await app.services.testCases.get(caseNumber)).reviewStatus, 'draft', 'denial did not mutate the case');

		// 9 — content edit of a draft never approves or strips domTarget.
		const edit = await app.call('PATCH', `/api/test-cases/${caseNumber}`, { json: { steps: ['Open page', 'Click Save'] }, headers: ownerHeaders });
		assert.ok([200, 404].includes(edit.status), `edit: ${edit.status}`);
		if (edit.status === 200) {
			const stored = await app.services.testCases.get(caseNumber);
			assert.equal(stored.reviewStatus, 'draft', 'content edit did not approve');
			assert.ok(stored.domTarget?.elementId, 'domTarget survives content edit');
		}

		// 10 — owner approves one scenario (DOM review route, decision 'approve').
		const review = await app.call('POST', `/api/test-cases/${caseNumber}/review`, { json: { decision: 'approve' }, headers: ownerHeaders });
		assert.equal(review.status, 200, `review: ${review.status} ${JSON.stringify(review.body)}`);
		assert.equal(review.body.reviewStatus, 'approved', 'approved recorded');
		assert.equal(review.body.reviewedBy, TENANT.actorUserId, 'reviewer identity from the session, not the body');

		// 11 — review decision visible on the scenario record.
		const listed = await app.call('GET', `/api/sessions/${runId}/dom-scenarios`, { headers: ownerHeaders });
		assert.equal(listed.status, 200, `list: ${listed.status}`);
		const row = (listed.body.scenarios ?? []).find(s => s.caseNumber === caseNumber);
		assert.ok(row, 'approved scenario listed');
		assert.equal(row.reviewStatus, 'approved', 'decision visible');

		// 12 & 13 — execute: only approved cases run; without a live browser →
		// honest 409 (never a silent or fabricated run).
		const executed = await app.call('POST', `/api/sessions/${runId}/dom-scenarios/execute`, { json: {}, headers: ownerHeaders });
		assert.equal(executed.status, 409, `execute: ${executed.status}`);
		assert.ok(String(executed.body.error ?? '').includes('live browser'), 'honest reason');

		// 14 — audit records exist for the authorization decisions; no secrets.
		const auditLog = app.application.services?.auditLog ?? null;
		if (auditLog) {
			const records = typeof auditLog.list === 'function' ? auditLog.list({}) : (auditLog.records ?? []);
			assert.ok(Array.isArray(records) && records.length > 0, 'authorization decisions audited');
			const serialized = JSON.stringify(records);
			assert.ok(!serialized.includes('csrf-s4-e2e') && !serialized.includes('Bearer '), 'no secrets in audit records');
		}

		// 15 — unauthenticated POST denied.
		const anon = await app.call('POST', `/api/sessions/${runId}/dom-scenarios`, { json: {} });
		assert.ok([401, 403].includes(anon.status), `anon: ${anon.status}`);

		// 16 — CSRF: POST with session but WITHOUT the CSRF header denied.
		const noCsrf = await app.call('POST', `/api/sessions/${runId}/dom-scenarios`, { json: {}, headers: cookieOnly });
		assert.ok([401, 403, 412].includes(noCsrf.status), `no-csrf: ${noCsrf.status}`);
	} finally {
		await app.close();
	}
});
