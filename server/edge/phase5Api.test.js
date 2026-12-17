/**
 * Edge Phase 05 API routes (#24482) — unit tests over an in-memory express
 * app with a fake edgeLayer. Verifies role gates, honest degraded states,
 * capture outcome mapping and history behavior. No real browser.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const { createEdgePhase5Routes } = await import('./phase5Api.js');

function buildApp({ edgeLayer, auditLog, onError } = {}) {
	const app = express();
	app.use(express.json());
	// minimal auth middleware contract: request.auth
	app.use((request, _response, next) => {
		const header = request.headers['x-test-auth'];
		if (header) request.auth = JSON.parse(header);
		next();
	});
	createEdgePhase5Routes({ edgeLayer, auditLog, onError })(app);
	// error-safe wrapper for tests
	return app;
}

function asRequest(app, method, path, { auth, body } = {}) {
	const handler = app;
	return new Promise((resolve) => {
		const send = handler.handle.bind(handler);
		const req = {
			method,
			url: path,
			headers: { ...(auth ? { 'x-test-auth': JSON.stringify(auth) } : {}) },
			body: body ?? {},
			query: {},
			params: {},
		};
		// Use supertest-style via express app: simpler to run through the
		// actual HTTP stack with node http.
		resolve({ req });
	});
}

// Use node http to exercise the express app end-to-end.
import http from 'node:http';

function listen(app) {
	const server = http.createServer(app);
	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function call(server, method, path, { auth, body } = {}) {
	const port = server.address().port;
	const options = {
		method,
		host: '127.0.0.1',
		port,
		path,
		headers: { 'content-type': 'application/json', ...(auth ? { 'x-test-auth': JSON.stringify(auth) } : {}) },
	};
	const result = await new Promise((resolve, reject) => {
		const req = http.request(options, (res) => {
			let data = '';
			res.on('data', (chunk) => { data += chunk; });
			res.on('end', () => resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }));
		});
		req.on('error', reject);
		if (body) req.write(JSON.stringify(body));
		req.end();
	});
	return result;
}

const owner = { userId: 'u1', role: 'owner', email: 'owner@example.test' };
const viewer = { userId: 'u2', role: 'viewer', email: 'viewer@example.test' };
const devOther = { userId: 'u9', role: 'developer', email: 'other-dev@example.test' };
const devOwner = { userId: 'u3', role: 'developer', email: 'dev@example.test' };

/** Fake edgeLayer with an ownable session record (ownerUserId 'u3'). */
function fakeLayer(overrides = {}) {
	return {
		session: async (sessionId) => ({ sessionId, ownerUserId: 'u3', runId: 'run-1', status: 'ACTIVE' }),
		runPhase5Snapshot: async () => ({ ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot() }),
		...overrides,
	};
}

function fakeSnapshot(overrides = {}) {
	return {
		snapshotId: 'edge-snap-test-1',
		snapshotStatus: 'completed',
		captureTrigger: 'manual',
		parentSnapshotId: null,
		contentHash: 'abc123',
		methodProvenance: 'playwright-evaluate',
		counts: { elements: 5 },
		capturedAt: new Date().toISOString(),
		url: 'https://example.test/page',
		readinessState: 'dom-content-loaded',
		reason: null,
		code: null,
		...overrides,
	};
}

describe('Edge Phase 05 API — role gates and honest states', () => {

	test('POST snapshot unauthenticated → 401', async () => {
		const app = buildApp({ edgeLayer: {} });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot');
			assert.equal(res.status, 401);
			assert.equal(res.body.code, 'EDGE_PHASE5_UNAUTHENTICATED');
		} finally { server.close(); }
	});

	test('POST snapshot viewer role → 403 with audit record', async () => {
		const events = [];
		const auditLog = { record: (entry) => events.push(entry) };
		const app = buildApp({ edgeLayer: {}, auditLog });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: viewer });
			assert.equal(res.status, 403);
			assert.equal(res.body.code, 'EDGE_PHASE5_FORBIDDEN');
			assert.ok(events.some(e => e.event === 'edge-phase5-denied' && e.reason === 'role-not-authorized'));
		} finally { server.close(); }
	});

	test('no edgeLayer → honest 503 EDGE_UNAVAILABLE (not 500, not fabricated)', async () => {
		const app = buildApp({ edgeLayer: null });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner });
			assert.equal(res.status, 503);
			assert.equal(res.body.code, 'EDGE_UNAVAILABLE');
			const read = await call(server, 'GET', '/api/edge/inspections/phase5', { auth: owner });
			assert.equal(read.status, 503);
			assert.equal(read.body.code, 'EDGE_UNAVAILABLE');
		} finally { server.close(); }
	});

	test('GET phase5 honest not-executed state before any capture', async () => {
		const app = buildApp({ edgeLayer: {} });
		const server = await listen(app);
		try {
			const res = await call(server, 'GET', '/api/edge/inspections/phase5', { auth: owner });
			assert.equal(res.status, 200);
			assert.equal(res.body.executed, false);
			assert.equal(res.body.status, 'not_executed');
			assert.match(res.body.reason, /POST \/api\/edge\/sessions/);
		} finally { server.close(); }
	});
});

describe('Edge Phase 05 API — capture outcomes', () => {

	test('successful capture → 200, snapshot summary recorded in history', async () => {
		const captures = [];
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async (args) => {
				captures.push(args);
				return { ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot() };
			},
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: { trigger: 'initial' } });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE5_CAPTURED');
			assert.equal(res.body.snapshotStatus, 'completed');
			assert.equal(res.body.snapshotId, 'edge-snap-test-1');
			assert.equal(captures[0].trigger, 'initial');
			assert.equal(captures[0].sessionId, 's1');
			const read = await call(server, 'GET', '/api/edge/inspections/phase5', { auth: owner });
			assert.equal(read.body.executed, true);
			assert.equal(read.body.snapshotId, 'edge-snap-test-1');
			const list = await call(server, 'GET', '/api/edge/sessions/s1/snapshots', { auth: owner });
			assert.equal(list.body.count, 1);
		} finally { server.close(); }
	});

	test('unknown session → 404 EDGE_PHASE5_SESSION_NOT_FOUND', async () => {
		const edgeLayer = {
			session: async () => null,
			runPhase5Snapshot: async () => ({ ok: false, code: 'EDGE_PHASE5_SESSION_NOT_FOUND', reason: 'No live Edge session "missing".', snapshot: null }),
		};
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/missing/snapshot', { auth: owner });
			assert.equal(res.status, 404);
			assert.equal(res.body.code, 'EDGE_PHASE5_SESSION_NOT_FOUND');
		} finally { server.close(); }
	});

	test('inactive session → 409 EDGE_PHASE5_SESSION_INACTIVE', async () => {
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => ({ ok: false, code: 'EDGE_PHASE5_SESSION_INACTIVE', reason: 'Edge session "s1" is CLOSED.', snapshot: null }),
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner });
			assert.equal(res.status, 409);
			assert.equal(res.body.code, 'EDGE_PHASE5_SESSION_INACTIVE');
		} finally { server.close(); }
	});

	test('partial capture (readiness timeout) → 200 with honest partial status + reason', async () => {
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => ({
				ok: false,
				code: 'EDGE_SNAPSHOT_READINESS_TIMEOUT',
				snapshot: fakeSnapshot({ snapshotStatus: 'partially completed', reason: 'The DOM kept changing within the bounded quiet window.', code: 'EDGE_SNAPSHOT_READINESS_TIMEOUT' }),
			}),
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner });
			assert.equal(res.status, 200);
			assert.equal(res.body.snapshotStatus, 'partially completed');
			assert.match(res.body.reason, /kept changing/);
			assert.equal(res.body.code, 'EDGE_SNAPSHOT_READINESS_TIMEOUT');
		} finally { server.close(); }
	});

	test('layer exception → 500 with structured error, never a crash', async () => {
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => { throw new Error('boom\nsecond line'); },
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner });
			assert.equal(res.status, 500);
			assert.equal(res.body.code, 'EDGE_PHASE5_CAPTURE_FAILED');
			assert.equal(res.body.error, 'boom');
		} finally { server.close(); }
	});

	test('history is bounded (max 10) and per-session', async () => {
		let n = 0;
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => {
				n += 1;
				return { ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot({ snapshotId: `snap-${n}`, contentHash: `h${n}` }) };
			},
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			for (let i = 0; i < 12; i++) await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner });
			const list = await call(server, 'GET', '/api/edge/sessions/s1/snapshots', { auth: owner });
			assert.equal(list.body.count, 10);
			assert.equal(list.body.snapshots[0].snapshotId, 'snap-12');
			const other = await call(server, 'GET', '/api/edge/sessions/other/snapshots', { auth: owner });
			assert.equal(other.body.count, 0);
		} finally { server.close(); }
	});

	test('developer role can capture (ACTION_ROLES), Cache-Control no-store set', async () => {
		const edgeLayer = fakeLayer();
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const dev = devOwner;
			const res = await new Promise((resolve, reject) => {
				const req = http.request({ method: 'POST', host: '127.0.0.1', port: server.address().port, path: '/api/edge/sessions/s1/snapshot', headers: { 'content-type': 'application/json', 'x-test-auth': JSON.stringify(dev) } }, (r) => {
					assert.equal(r.headers['cache-control'], 'no-store');
					let data = '';
					r.on('data', c => { data += c; });
					r.on('end', () => resolve({ status: r.statusCode, body: JSON.parse(data) }));
				});
				req.on('error', reject);
				req.end();
			});
			assert.equal(res.status, 200);
		} finally { server.close(); }
	});
});

describe('Edge Phase 05 API — ownership + compare (#24482 reviewer fixes)', () => {

	test('developer who does NOT own the session → 403 not-session-owner with audit', async () => {
		const events = [];
		const auditLog = { record: (entry) => events.push(entry) };
		const app = buildApp({ edgeLayer: fakeLayer(), auditLog });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: devOther, body: {} });
			assert.equal(res.status, 403);
			assert.equal(res.body.code, 'EDGE_PHASE5_FORBIDDEN');
			assert.ok(res.body.error.includes('session owner'));
			assert.ok(events.some(e => e.event === 'edge-phase5-denied' && e.reason === 'not-session-owner'));
		} finally { server.close(); }
	});

	test('developer who owns the session → capture allowed', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: devOwner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE5_CAPTURED');
		} finally { server.close(); }
	});

	test('string customCondition → honest 400, capture never started', async () => {
		const captures = [];
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async (args) => {
				captures.push(args);
				return { ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot() };
			},
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: { customCondition: 'document.body.children.length === 0' } });
			assert.equal(res.status, 400);
			assert.equal(res.body.code, 'EDGE_PHASE5_INVALID_CONDITION');
			assert.equal(captures.length, 0, 'capture never invoked');
		} finally { server.close(); }
	});

	test('compare with fewer than two captures → 409 EDGE_PHASE5_NOT_COMPARABLE', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot/compare', { auth: owner, body: {} });
			assert.equal(res.status, 409);
			assert.equal(res.body.code, 'EDGE_PHASE5_NOT_COMPARABLE');
		} finally { server.close(); }
	});

	test('compare two captures → 200 with shared-engine comparison result', async () => {
		let n = 0;
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => {
				n += 1;
				return { ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot({
					snapshotId: `edge-snap-cmp-${n}`,
					contentHash: `hash-${n}`,
					documents: [{ frameId: 'main', elements: [
						{ fingerprint: { hash: `el-a-${n}` }, nodeName: 'DIV', nodeIndex: 0, inspectionId: `insp-a-${n}` },
						{ fingerprint: { hash: `el-b-${n}` }, nodeName: 'SPAN', nodeIndex: 1, inspectionId: `insp-b-${n}` },
					] }],
				}) };
			},
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: {} });
			await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: {} });
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot/compare', { auth: owner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.previousSnapshotId, 'edge-snap-cmp-1');
			assert.equal(res.body.currentSnapshotId, 'edge-snap-cmp-2');
			assert.ok(res.body.comparison, 'comparison object present');
			assert.ok(res.body.comparison.edgeComparisonVersion || res.body.comparison.status, 'shared engine result shape');
		} finally { server.close(); }
	});

	test('compare unknown snapshot ids → 404 EDGE_PHASE5_SNAPSHOT_NOT_FOUND', async () => {
		let n = 0;
		const edgeLayer = fakeLayer({
			runPhase5Snapshot: async () => {
				n += 1;
				return { ok: true, code: 'EDGE_PHASE5_CAPTURED', snapshot: fakeSnapshot({ snapshotId: `snap-x-${n}`, contentHash: `h${n}` }) };
			},
		});
		const app = buildApp({ edgeLayer });
		const server = await listen(app);
		try {
			await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: {} });
			await call(server, 'POST', '/api/edge/sessions/s1/snapshot', { auth: owner, body: {} });
			const res = await call(server, 'POST', '/api/edge/sessions/s1/snapshot/compare', { auth: owner, body: { currentSnapshotId: 'does-not-exist' } });
			assert.equal(res.status, 404);
			assert.equal(res.body.code, 'EDGE_PHASE5_SNAPSHOT_NOT_FOUND');
		} finally { server.close(); }
	});
});

describe('Edge Phase 05 API — list-route ownership (round-3 fix)', () => {

	test('GET snapshots list: non-owner developer → 403, owner-dev → 200', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const denied = await call(server, 'GET', '/api/edge/sessions/s1/snapshots', { auth: devOther });
			assert.equal(denied.status, 403);
			assert.equal(denied.body.code, 'EDGE_PHASE5_FORBIDDEN');
			const allowed = await call(server, 'GET', '/api/edge/sessions/s1/snapshots', { auth: devOwner });
			assert.equal(allowed.status, 200);
			assert.equal(allowed.body.count, 0);
		} finally { server.close(); }
	});
});
