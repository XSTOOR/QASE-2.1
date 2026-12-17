/**
 * Safari connection API tests — Phase 02 · ticket #23528 (Prompt 02 §11/§12).
 * SAF-CON coverage: honest statuses (never fake success), role gates with
 * audited denials (SAF-CON-022), session ownership, 404s, log tailing,
 * default-off availability, no-stack-trace errors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSafariConnectionRoutes } from './api.js';

function fakeAdapter({
	status = 'environment_not_available',
	webdriverUrl = '',
	sessions = [],
	health = { status: 'initializing' },
	connect = async () => ({ ok: false, status: 'environment_not_available', reason: 'not configured' }),
	terminate = async () => ({ ok: true, status: 'initialized', data: {} }),
	validate = async () => ({ ok: true, status: 'initialized', data: { sessionId: 'saf-x' } }),
	checkHealth = async () => ({ ok: true, status: 'initialized', data: health }),
	connectionConfig = () => ({ commandTimeoutMs: 15000 })
} = {}) {
	return {
		status: () => status,
		webdriverUrl,
		listSessions: () => sessions,
		getSession: (id) => sessions.find(s => s.sessionId === id) ?? null,
		health: () => health,
		connect,
		terminate,
		validateSession: validate,
		checkHealth,
		connectionConfig
	};
}

function fakeLogger(records = []) {
	return { recent: (n) => records.slice(-n) };
}

function buildApp({ adapter, logger, auditLog } = {}) {
	const app = express();
	app.use(express.json());
	const audits = [];
	const audit = (input) => { audits.push(input); auditLog?.(input); };
	app.use('/api', (request, _response, next) => {
		// auth middleware stub: identity injected per-test via headers
		const auth = request.headers['x-test-auth'];
		if (auth) request.auth = JSON.parse(auth);
		next();
	});
	const onError = (_request, response, error) => {
		// safe error responder — no stack leak
		response.status(500).json({ error: 'Internal error' });
		void error;
	};
	createSafariConnectionRoutes({ adapter, logger, auditLog: { record: audit }, onError })(app);
	return { app, audits };
}

function asRole(role, extra = {}) {
	return { 'x-test-auth': JSON.stringify({ role, userId: `u-${role}`, email: `${role}@example.com`, ...extra }) };
}

async function request(app, method, path, { auth, body } = {}) {
	const { default: supertest } = { default: null };
	// Use a minimal in-process fetch harness: express + node http
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const headers = { ...auth };
		let payload;
		if (body !== undefined) {
			payload = JSON.stringify(body);
			headers['content-type'] = 'application/json';
		}
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: payload });
		const text = await response.text();
		let json = null;
		try { json = JSON.parse(text); } catch { json = text; }
		return { status: response.status, headers: response.headers, body: json };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

const STATUS_PATH = '/api/safari/status';

test('GET status without auth → 401', async () => {
	const { app } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'GET', STATUS_PATH);
	assert.equal(res.status, 401);
});

test('GET status for an allowed role returns honest availability (Linux, not configured)', async () => {
	const { app } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'GET', STATUS_PATH, { auth: asRole('viewer') });
	assert.equal(res.status, 200);
	assert.equal(res.body.status, 'environment_not_available');
	assert.equal(res.body.nativeExecutionPossible, false);
	assert.equal(res.body.endpointConfigured, false);
	assert.equal(res.body.health.status, 'initializing');
	assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('GET status when adapter missing → honest 503, no fake data', async () => {
	const { app } = buildApp({ adapter: null });
	const res = await request(app, 'GET', STATUS_PATH, { auth: asRole('viewer') });
	assert.equal(res.status, 503);
	assert.equal(res.body.code, 'SAFARI_UNAVAILABLE');
});

test('POST connect as pilot → 403 with audited denial (SAF-CON-022)', async () => {
	const { app, audits } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/connect', { auth: asRole('pilot'), body: {} });
	assert.equal(res.status, 403);
	assert.equal(res.body.code, 'SAFARI_FORBIDDEN');
	assert.ok(audits.some(a => a.action === 'safari-denied' && a.reason === 'role-not-authorized'));
});

test('POST connect unauthenticated → 403', async () => {
	const { app } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/connect', { body: {} });
	assert.equal(res.status, 403);
});

test('POST connect as developer with honest failure → 200 carrying environment_not_available', async () => {
	const { app, audits } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/connect', { auth: asRole('developer'), body: {} });
	assert.equal(res.status, 200); // honest availability, not a server error
	assert.equal(res.body.status, 'environment_not_available');
	assert.equal(res.body.reason, 'not configured');
	assert.ok(audits.some(a => a.action === 'safari-connect' && a.outcome === 'environment_not_available'));
});

test('POST connect when the driver fails → 502 with connection_failed', async () => {
	const { app } = buildApp({
		adapter: fakeAdapter({ connect: async () => ({ ok: false, status: 'connection_failed', reason: 'refused' }) })
	});
	const res = await request(app, 'POST', '/api/safari/connect', { auth: asRole('developer'), body: {} });
	assert.equal(res.status, 502);
	assert.equal(res.body.status, 'connection_failed');
});

test('GET sessions filters by ownership: developer sees only own sessions', async () => {
	const sessions = [
		{ sessionId: 'saf-a', ownerUserId: 'u-developer' },
		{ sessionId: 'saf-b', ownerUserId: 'u-someone-else' }
	];
	const { app } = buildApp({ adapter: fakeAdapter({ sessions }) });
	const res = await request(app, 'GET', '/api/safari/sessions', { auth: asRole('developer') });
	assert.equal(res.status, 200);
	assert.deepEqual(res.body.sessions.map(s => s.sessionId), ['saf-a']);
});

test('GET sessions for admin sees all sessions', async () => {
	const sessions = [
		{ sessionId: 'saf-a', ownerUserId: 'u-developer' },
		{ sessionId: 'saf-b', ownerUserId: 'u-someone-else' }
	];
	const { app } = buildApp({ adapter: fakeAdapter({ sessions }) });
	const res = await request(app, 'GET', '/api/safari/sessions', { auth: asRole('admin') });
	assert.equal(res.body.count, 2);
});

test('GET session by id: 404 for unknown id', async () => {
	const { app } = buildApp({ adapter: fakeAdapter({ sessions: [] }) });
	const res = await request(app, 'GET', '/api/safari/sessions/saf-none', { auth: asRole('developer') });
	assert.equal(res.status, 404);
	assert.equal(res.body.code, 'SAFARI_SESSION_NOT_FOUND');
});

test('GET session by id: 403 + audit for a non-owner developer (SAF-CON-022)', async () => {
	const sessions = [{ sessionId: 'saf-b', ownerUserId: 'u-someone-else' }];
	const { app, audits } = buildApp({ adapter: fakeAdapter({ sessions }) });
	const res = await request(app, 'GET', '/api/safari/sessions/saf-b', { auth: asRole('developer') });
	assert.equal(res.status, 403);
	assert.ok(audits.some(a => a.action === 'safari-session-denied'));
});

test('POST validate: 404 for unknown session, action role gate first', async () => {
	const { app } = buildApp({ adapter: fakeAdapter({ sessions: [] }) });
	const res = await request(app, 'POST', '/api/safari/sessions/saf-none/validate', { auth: asRole('developer'), body: {} });
	assert.equal(res.status, 404);
});

test('POST health as developer runs a bounded check and audits it', async () => {
	const { app, audits } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/sessions/saf-x/health', { auth: asRole('developer'), body: {} });
	assert.equal(res.status, 200);
	assert.ok(audits.some(a => a.action === 'safari-health-check'));
});

test('POST disconnect as developer terminates honestly', async () => {
	const { app, audits } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/disconnect', { auth: asRole('developer'), body: {} });
	assert.equal(res.status, 200);
	assert.ok(audits.some(a => a.action === 'safari-disconnect'));
});

test('POST disconnect as viewer → 403 audited', async () => {
	const { app, audits } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'POST', '/api/safari/disconnect', { auth: asRole('viewer'), body: {} });
	assert.equal(res.status, 403);
	assert.ok(audits.some(a => a.action === 'safari-denied'));
});

test('GET logs tails the buffered records with a bounded limit', async () => {
	const records = Array.from({ length: 300 }, (_, i) => ({ event: `safari.e${i}` }));
	const { app } = buildApp({ logger: fakeLogger(records) });
	const res = await request(app, 'GET', '/api/safari/logs?limit=10', { auth: asRole('viewer') });
	assert.equal(res.status, 200);
	assert.equal(res.body.count, 10);
	assert.equal(res.body.records[9].event, 'safari.e299');
});

test('GET logs caps the limit at 500', async () => {
	const records = Array.from({ length: 600 }, (_, i) => ({ event: `safari.e${i}` }));
	const { app } = buildApp({ logger: fakeLogger(records) });
	const res = await request(app, 'GET', '/api/safari/logs?limit=9999', { auth: asRole('viewer') });
	assert.equal(res.body.count, 500);
});

test('GET logs with no logger → honest 503', async () => {
	const { app } = buildApp({ adapter: fakeAdapter(), logger: null });
	const res = await request(app, 'GET', '/api/safari/logs', { auth: asRole('viewer') });
	assert.equal(res.status, 503);
});

test('GET config returns the resolved (non-secret) connection config', async () => {
	const { app } = buildApp({ adapter: fakeAdapter() });
	const res = await request(app, 'GET', '/api/safari/config', { auth: asRole('viewer') });
	assert.equal(res.status, 200);
	assert.equal(res.body.config.commandTimeoutMs, 15000);
});
