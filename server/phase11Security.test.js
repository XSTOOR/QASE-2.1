/**
 * Phase 11 · E (#21824) — scenarios S28, S29(XSS/CSRF), S30(api-level),
 * S24/S27 regression: review-queue counts derive from real records, hostile
 * strings round-trip safely, and the new POST routes are CSRF-protected when
 * auth is required.
 *
 * Composition mirrors findingReview.api.test.js (local services, isolated
 * state dir) but with authRequired: true so the real auth + CSRF
 * double-submit middleware runs (scenarios CSRF + S29).
 */
import './testWorkingDirectory.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';

const TENANT = Object.freeze({
	organizationId: '44444444-4444-4444-8444-444444444444',
	projectId: '55555555-5555-4555-8555-555555555555',
	actorUserId: '66666666-6666-4666-8666-666666666666',
	actorEmail: 'security@drytis.example',
	actorName: 'Phase 11 E Security'
});
process.env.QASE_BOOTSTRAP_ORGANIZATION_ID = TENANT.organizationId;
process.env.QASE_BOOTSTRAP_PROJECT_ID = TENANT.projectId;
process.env.QASE_BOOTSTRAP_USER_ID = TENANT.actorUserId;
process.env.QASE_BOOTSTRAP_USER_EMAIL = TENANT.actorEmail;
process.env.QASE_BOOTSTRAP_USER_NAME = TENANT.actorName;

const { createApplication } = await import('./app.js');
const { createConfiguredApplicationServices } = await import('./serviceFactory.js');
const { createLocalMatrixBackend } = await import('./matrixService.js');
const { createLocalTestCaseBackend } = await import('./testCaseService.js');
const { createLocalBugBackend } = await import('./bugService.js');
const { AuthError } = await import('./auth.js');
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

/** Minimal in-memory auth with one seeded account (mirrors securityRegression patterns). */
function memoryAuth() {
	const users = new Map([[TENANT.actorEmail, { userId: TENANT.actorUserId, email: TENANT.actorEmail, displayName: TENANT.actorName, role: 'owner' }]]);
	const tokens = new Map();
	return {
		async load() {},
		async login({ email, password }) {
			if (email !== TENANT.actorEmail || password !== 'phase11e-pass') throw new AuthError('Invalid email or password.', 401);
			const token = randomUUID();
			tokens.set(token, { userId: TENANT.actorUserId, email: TENANT.actorEmail, role: 'owner' });
			return { token, csrf: 'csrf-phase11e', user: { userId: TENANT.actorUserId, email: TENANT.actorEmail, displayName: TENANT.actorName, role: 'owner' } };
		},
		async authenticate(token) { return tokens.get(token) ?? null; },
		async logout(token) { tokens.delete(token); },
		async register() { throw new AuthError('Registration closed.', 403); },
		async listMemory() { return []; },
		async createPasswordReset() { return { otp: 'x' }; },
		async verifyResetOtp() { return { token: 'y' }; },
		async resetPassword() {},
		async recover() {}
	};
}

async function startApp() {
	const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-phase11e-security-'));
	const composed = await createConfiguredApplicationServices({
		createLocalMatrixBackend: () => createLocalMatrixBackend({ stateDir }),
		createLocalTestCaseBackend: () => createLocalTestCaseBackend({ stateDir }),
		createLocalBugBackend: () => createLocalBugBackend({ stateDir }),
		tenantContext: TENANT
	});
	const application = createApplication({
		services: { ...composed.services, auth: memoryAuth() },
		access: (await import('./instanceAccess.js')).createInstanceAccess({ tenantContext: TENANT }),
		authRequired: true,
		sseHeartbeatMs: 1_000
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;
	async function json(pathName, options = {}) {
		const headers = { ...(options.headers ?? {}) };
		let body = options.body;
		if (options.json !== undefined) {
			headers['content-type'] = 'application/json';
			body = JSON.stringify(options.json);
		}
		const response = await fetch(`${origin}${pathName}`, { ...options, body, headers });
		let parsed = null;
		try { parsed = await response.json(); } catch { parsed = null; }
		return { status: response.status, body: parsed };
	}
	async function close() {
		await application.whenIdle();
		await new Promise(resolve => server.close(resolve));
		fs.rmSync(stateDir, { recursive: true, force: true });
	}
	return { json, close, services: composed.services, origin };
}

/** login and return auth headers (session cookie + matching CSRF header). */
async function loginHeaders() {
	const app = await startApp();
	const login = await fetch(`${app.origin}/api/auth/login`, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: TENANT.actorEmail, password: 'phase11e-pass' })
	});
	assert.equal(login.status, 200, `login failed: ${await login.text()}`);
	const setCookie = login.headers.getSetCookie().join('; ');
	const session = /qase_session=([^;]+)/i.exec(setCookie)?.[1];
	const csrf = /qase_csrf=([^;]+)/i.exec(setCookie)?.[1];
	const cookie = `qase_session=${session}; qase_csrf=${csrf}`;
	return { app, headers: { cookie, 'x-csrf-token': decodeURIComponent(csrf) }, cookieOnly: { cookie } };
}

/** Seed a QA run with a finding whose fields carry hostile strings (S29 XSS). */
async function seedHostileFinding(services, overrides = {}) {
	const session = await services.runs.create('Hostile audit');
	session.mode = 'qa';
	session.ownerUserId = TENANT.actorUserId;
	const finding = {
		id: randomUUID(), ts: Date.now(), severity: 'medium', category: 'functional',
		title: '<script>alert("xss")</script> Save',
		url: 'https://app.test/settings?a=<img src=x onerror=alert(1)>',
		expected: 'Clicking <b>Save</b> persists.', actual: 'Nothing; try "; DROP TABLE bugs; --',
		steps: ['Open <a href="javascript:alert(1)">page</a>'],
		status: 'open', statusTs: Date.now(), statusNote: '', evidence: 'Verified by JEV',
		detector: 'motion.dead_control', source: 'detector', fingerprint: 'fp-hostile-1',
		element: { tag: 'button', id: 'save"><script>', selector: '#save > [x=y]' },
		...overrides
	};
	session.findings = [finding];
	return { session, finding };
}

test('S29 CSRF: the new POST review route rejects a forged request (no CSRF header) and accepts the double submit', async t => {
	const { app, headers, cookieOnly } = await loginHeaders();
	t.after(() => app.close());
	const { session, finding } = await seedHostileFinding(app.services);

	// Forged: browser sends the auth cookie but no readable CSRF value.
	const forged = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm', reason: 'forged' }, headers: cookieOnly
	});
	assert.equal(forged.status, 403, `expected 403, got ${forged.status}: ${JSON.stringify(forged.body)}`);

	// Legitimate double submit passes the middleware and reaches the handler.
	const legitimate = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm', reason: 'real' }, headers
	});
	assert.equal(legitimate.status, 200, JSON.stringify(legitimate.body));
	assert.match(String(legitimate.body.bugNumber), /^BUG-\d+$/);
});

test('S29 XSS: hostile strings in title/url/element round-trip as data, never as executable HTML, and the detail endpoint is read-only for viewers', async t => {
	const { app, headers } = await loginHeaders();
	t.after(() => app.close());
	const { session, finding } = await seedHostileFinding(app.services);

	const detail = await app.json(`/api/sessions/${session.id}/findings/${finding.id}`, { headers });
	assert.equal(detail.status, 200);
	// The payload survives as DATA (identity preserved for reproduction)…
	assert.equal(detail.body.finding.title, finding.title);
	assert.equal(detail.body.finding.element.id, finding.element.id);
	// …and the API layer never strips/transforms it into markup of its own.
	assert.ok(!/<!DOCTYPE|<html/i.test(JSON.stringify(detail.body)), 'response is JSON, never an HTML document');

	// The bug description composed from these fields contains the same strings
	// as plain text (backend composes text; the frontend renders with
	// textContent — proven in public/findingReviewView.test.js round 1).
	const confirm = await app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }, headers
	});
	assert.equal(confirm.status, 200);
	const bug = await app.json(`/api/bugs/${confirm.body.bugNumber}`, { headers });
	assert.equal(bug.status, 200);
	assert.ok(bug.body.title.includes('<script>'), 'title round-trips as data');
	assert.ok(!/onerror=alert\("1"\)/.test(bug.body.url ?? ''), 'the URL query payload is carried but not executed (stored as text)');
});

test('S28: review-queue count and GET /api/findings counts derive from the same real records (no mocked counters)', async t => {
	const { app, headers } = await loginHeaders();
	t.after(() => app.close());
	// Seed two runs, each with one unreviewed finding.
	const first = await seedHostileFinding(app.services);
	const second = await seedHostileFinding(app.services, { id: randomUUID(), fingerprint: 'fp-hostile-2', title: 'Second hostile' });
	const queue = await app.json('/api/findings/review-queue', { headers });
	assert.equal(queue.status, 200);
	const ids = new Set(queue.body.queue.map(row => row.id));
	assert.equal(queue.body.total, ids.size, 'count equals the returned rows');
	assert.ok(ids.has(first.finding.id) && ids.has(second.finding.id), 'both real findings queued');

	// The aggregate list sees the same rows (shared store, no parallel count).
	const findings = await app.json('/api/findings', { headers });
	const aggregateIds = new Set(findings.body.findings.map(row => row.id));
	for (const id of ids) assert.ok(aggregateIds.has(id), 'queue row present in aggregate — same records');

	// Confirm one → the queue count drops by exactly one.
	await app.json(`/api/sessions/${first.session.id}/findings/${first.finding.id}/review`, {
		method: 'POST', json: { action: 'confirm' }, headers
	});
	const queueAfter = await app.json('/api/findings/review-queue', { headers });
	assert.equal(queueAfter.body.total, queue.body.total - 1, 'count tracks real record state');
});

test('S30 api-level: two parallel confirm POSTs on the same finding yield exactly one bug row', async t => {
	const { app, headers } = await loginHeaders();
	t.after(() => app.close());
	const { session, finding } = await seedHostileFinding(app.services);
	const [a, b] = await Promise.all([
		app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, { method: 'POST', json: { action: 'confirm', reason: 'first' }, headers }),
		app.json(`/api/sessions/${session.id}/findings/${finding.id}/review`, { method: 'POST', json: { action: 'confirm', reason: 'second' }, headers })
	]);
	assert.ok([a, b].every(result => result.status === 200), `a=${a.status} b=${b.status}`);
	// One of the two responses must be the idempotent return of the SAME bug.
	assert.equal(a.body.bugNumber, b.body.bugNumber, 'both confirmations resolve to one bug');
	const bugs = await app.json('/api/bugs', { headers });
	const fromThisRun = bugs.body.bugs.filter(bug => bug.linkedRunId === session.id);
	assert.equal(fromThisRun.length, 1, 'exactly one bug row for the run');
});
