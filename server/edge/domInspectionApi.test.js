/**
 * Edge DOM Inspection API tests (PHASE 03 · spec 2, #24450).
 *
 * Injected fake service + fake artifactStore: route auth matrix, honest
 * statuses, pagination, ownership, single-flight, evidence masking
 * (EDGE-DOM-026/027/030 at the API level).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createEdgeDomInspectionRoutes } from './domInspectionApi.js';

function makeEnvelope({ records = 3, status = 'completed' } = {}) {
	const list = Array.from({ length: records }, (_, i) => ({
		elementId: `e${i}`, tagName: 'div', elementType: 'generic',
		frameId: 'main', attributes: { id: `n${i}` }, text: `node ${i}`,
		visibility: { state: 'VISIBLE', method: 'computed-style+rect' },
		interactive: false,
	}));
	return {
		inspectionId: `0.edge-inspection.${records}`,
		inspectionVersion: '1.0.0',
		sessionId: 'edge-test1',
		pageUrl: 'https://example.test/',
		status: { inspectionStatus: status, reasons: [] },
		counts: { discovered: records, inspected: records, excluded: 0, uninspected: 0 },
		records: list,
		summary: { interactiveElements: 0, visibleElements: records, inspectionErrors: 0 },
		errors: [],
		finishedAt: '2026-12-12T03:00:00.000Z',
	};
}

function fakeService({ envelopeList = [makeEnvelope()] } = {}) {
	const calls = [];
	return {
		calls,
		session: (id) => (id === 'edge-test1' ? { sessionId: id, status: 'active', ownerUserId: null } : null),
		runFor: async (sessionId, { url, options } = {}) => {
			calls.push({ sessionId, url, options });
			return { status: 'initialized', data: { envelope: makeEnvelope() } };
		},
		envelope: async (sessionId, inspectionId) =>
			envelopeList.find(e => e.inspectionId === inspectionId) ?? null,
	};
}

function fakeArtifactStore() {
	const saved = [];
	return {
		saved,
		save(session, { fileName, bytes, type, label }) {
			const artifact = { artifactId: `ART-${Math.random().toString(36).slice(2, 10).toUpperCase()}`, fileName, type, label, bytes };
			saved.push(artifact);
			return artifact;
		},
	};
}

function maskFake(text) {
	return String(text).replace(/supersecret/g, '••••••••');
}

async function makeApp({ service, artifactStore, mask } = {}) {
	const app = express();
	app.use(express.json());
	// auth middleware stub
	app.use((request, _response, next) => {
		request.auth = request.headers['x-test-auth'] ? JSON.parse(request.headers['x-test-auth']) : undefined;
		next();
	});
	const routes = createEdgeDomInspectionRoutes({
		inspectionService: service,
		artifactStore,
		maskSensitive: mask,
		onError: (_e, _req, res) => res.status(500).json({ error: 'internal' }),
	});
	routes(app);
	return app;
}

const OWNER = { 'x-test-auth': JSON.stringify({ userId: 'u1', role: 'owner' }) };
const ADMIN = { 'x-test-auth': JSON.stringify({ userId: 'u2', role: 'admin' }) };
const DEVELOPER = { 'x-test-auth': JSON.stringify({ userId: 'u3', role: 'developer' }) };
const VIEWER = { 'x-test-auth': JSON.stringify({ userId: 'u4', role: 'viewer' }) };

test('POST /inspection: owner runs → 200 with envelope', async () => {
	const service = fakeService();
	const app = await makeApp({ service });
	const response = await app.inject?.() ?? null;
	// express has no inject; use supertest-style via fetch on a listening server
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: JSON.stringify({}) });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.status, 'initialized');
		assert.ok(body.data.envelope.inspectionId);
	} finally { server.close(); }
});

test('POST /inspection: viewer role → 403, audit-logged denial', async () => {
	const audits = [];
	const service = fakeService();
	const app = express();
	app.use(express.json());
	app.use((request, _response, next) => {
		request.auth = JSON.parse(request.headers['x-test-auth']);
		next();
	});
	createEdgeDomInspectionRoutes({
		inspectionService: service,
		auditLog: { record: (input) => audits.push(input) },
		onError: (_e, _req, res) => res.status(500).json({ error: 'internal' }),
	})(app);
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...VIEWER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 403);
		const body = await res.json();
		assert.equal(body.code, 'EDGE_FORBIDDEN');
		assert.ok(audits.some(a => a.action === 'edge-inspection-denied'));
	} finally { server.close(); }
});

test('POST /inspection: unauthenticated → 403 auth required', async () => {
	const service = fakeService();
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 403);
	} finally { server.close(); }
});

test('POST /inspection: unknown session → 404 honest', async () => {
	const service = fakeService();
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/missing/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 404);
		assert.equal((await res.json()).code, 'EDGE_SESSION_NOT_FOUND');
	} finally { server.close(); }
});

test('service absent → 503 EDGE_UNAVAILABLE (never 500)', async () => {
	const app = await makeApp({ service: null });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 503);
		assert.equal((await res.json()).code, 'EDGE_UNAVAILABLE');
	} finally { server.close(); }
});

test('GET /inspections: list stubs after a run, ownership enforced', async () => {
	const service = fakeService();
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		// run one inspection first
		await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections`, { headers: VIEWER });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.inspections.length, 1);
		assert.equal(body.inspections[0].status, 'completed');
		assert.equal(res.headers.get('cache-control'), 'no-store');
	} finally { server.close(); }
});

test('GET /inspections/:inspectionId: caps elements > cap with pagination metadata', async () => {
	const bigEnvelope = makeEnvelope({ records: 600 });
	const service = fakeService({ envelopeList: [bigEnvelope] });
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.600`, { headers: VIEWER });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.inspection.records.length, 500);
		assert.equal(body.inspection.pagination.total, 600);
		assert.equal(body.inspection.pagination.omitted, 100);
	} finally { server.close(); }
});

test('GET /elements: pagination + frameId filter', async () => {
	const envelope = makeEnvelope({ records: 5 });
	envelope.records[1].frameId = 'frame-2';
	envelope.records[3].frameId = 'frame-2';
	const service = fakeService({ envelopeList: [envelope] });
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		// page 1: limit 2
		const res1 = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.5/elements?limit=2&offset=0`, { headers: VIEWER });
		const body1 = await res1.json();
		assert.equal(body1.elements.length, 2);
		assert.equal(body1.pagination.total, 5);
		assert.equal(body1.pagination.hasMore, true);
		// frame filter
		const res2 = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.5/elements?frameId=frame-2`, { headers: VIEWER });
		const body2 = await res2.json();
		assert.equal(body2.elements.length, 2);
		assert.equal(body2.pagination.total, 2);
	} finally { server.close(); }
});

test('GET /elements: limit clamped to max 100', async () => {
	const envelope = makeEnvelope({ records: 5 });
	const service = fakeService({ envelopeList: [envelope] });
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.5/elements?limit=9999`, { headers: VIEWER });
		const body = await res.json();
		assert.equal(body.pagination.limit, 100);
	} finally { server.close(); }
});

test('POST /evidence: masks sensitive values before persistence', async () => {
	const envelope = makeEnvelope({ records: 1 });
	envelope.records[0].attributes = { id: 'n0', 'data-secret': 'supersecret' };
	envelope.pageUrl = 'https://example.test/?token=supersecret';
	const service = fakeService({ envelopeList: [envelope] });
	const store = fakeArtifactStore();
	const app = await makeApp({ service, artifactStore: store, mask: maskFake });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.1/evidence`, { method: 'POST', headers: { ...DEVELOPER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.stored, true);
		assert.ok(body.artifact.artifactId.startsWith('ART-'));
		const stored = store.saved[0].bytes.toString('utf8');
		assert.ok(!stored.includes('supersecret'), 'sensitive value never persisted');
		assert.ok(stored.includes('••••••••'), 'masked form persisted');
	} finally { server.close(); }
});

test('POST /evidence: no artifact store → honest restricted, not 500', async () => {
	const service = fakeService({ envelopeList: [makeEnvelope()] });
	const app = await makeApp({ service, artifactStore: null });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/0.edge-inspection.3/evidence`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.equal(body.stored, false);
		assert.equal(body.status, 'restricted');
	} finally { server.close(); }
});

test('GET detail: unknown inspection → 404', async () => {
	const service = fakeService({ envelopeList: [] });
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspections/nope`, { headers: VIEWER });
		assert.equal(res.status, 404);
	} finally { server.close(); }
});

test('GET detail: admin reads any session (ownership bypass for admin/owner)', async () => {
	const envelope = makeEnvelope();
	const service = {
		session: (id) => (id === 'other-user-session' ? { sessionId: id, status: 'active', ownerUserId: 'someone-else' } : null),
		runFor: async () => { throw new Error('not called'); },
		envelope: async () => envelope,
	};
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/other-user-session/inspections/0.edge-inspection.3`, { headers: ADMIN });
		assert.equal(res.status, 200);
		const body = await res.json();
		assert.ok(body.inspection.inspectionId);
	} finally { server.close(); }
});

test('GET detail: non-owner non-admin on someone else\'s session → 403', async () => {
	const envelope = makeEnvelope();
	const service = {
		session: (id) => (id === 'other-user-session' ? { sessionId: id, status: 'active', ownerUserId: 'someone-else' } : null),
		runFor: async () => { throw new Error('not called'); },
		envelope: async () => envelope,
	};
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/other-user-session/inspections/0.edge-inspection.3`, { headers: VIEWER });
		assert.equal(res.status, 403);
		assert.equal((await res.json()).code, 'EDGE_FORBIDDEN');
	} finally { server.close(); }
});

test('single-flight: concurrent POST inspection on same session → second gets busy 409', async () => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const service = {
		session: () => ({ sessionId: 'edge-test1', status: 'active', ownerUserId: null }),
		runFor: async () => { await gate; return { status: 'initialized', data: { envelope: makeEnvelope() } }; },
		envelope: async () => null,
	};
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const first = fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		// give the first request a moment to register in-flight
		await new Promise(r => setTimeout(r, 50));
		const second = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/edge-test1/inspection`, { method: 'POST', headers: { ...OWNER, 'content-type': 'application/json' }, body: '{}' });
		assert.equal(second.status, 409);
		assert.equal((await second.json()).code, 'EDGE_INSPECTION_BUSY');
		release();
		const done = await first;
		assert.equal(done.status, 200);
	} finally {
		release?.();
		server.close();
	}
});

test('closed session → 410 honest', async () => {
	const service = {
		session: (id) => (id === 'closed-session' ? { sessionId: id, status: 'closed' } : null),
		runFor: async () => { throw new Error('not called'); },
		envelope: async () => null,
	};
	const app = await makeApp({ service });
	const server = app.listen(0);
	try {
		const port = server.address().port;
		const res = await fetch(`http://127.0.0.1:${port}/api/edge/sessions/closed-session/inspections`, { headers: VIEWER });
		assert.equal(res.status, 410);
		assert.equal((await res.json()).code, 'EDGE_SESSION_CLOSED');
	} finally { server.close(); }
});
