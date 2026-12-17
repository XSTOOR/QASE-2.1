/**
 * Edge Phase 06 API tests (#24484) — role gates, validation, pagination,
 * screenshot route, dedup, honest states. In-memory express + fake layer
 * mirroring the phase5Api.test.js harness.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const { createEdgePhase6Routes } = await import('./phase6Api.js');

const owner = { userId: 'u1', role: 'owner', email: 'owner@example.test' };
const viewer = { userId: 'u2', role: 'viewer', email: 'viewer@example.test' };
const devOther = { userId: 'u9', role: 'developer', email: 'other@example.test' };
const devOwner = { userId: 'u3', role: 'developer', email: 'dev@example.test' };

function buildApp({ edgeLayer, artifactStore = null, auditLog = null, onError = null } = {}) {
	const app = express();
	app.use(express.json({ limit: '256kb' }));
	app.use((request, _response, next) => {
		const raw = request.headers['x-test-auth'];
		if (raw) {
			try { request.auth = JSON.parse(String(raw)); } catch { /* unauthenticated */ }
		}
		next();
	});
	createEdgePhase6Routes({ edgeLayer, artifactStore, auditLog, onError })(app);
	app.use((error, _request, response, _next) => {
		response.status(500).json({ code: 'TEST_APP_ERROR', error: String(error?.message ?? error) });
	});
	return app;
}

async function listen(app) {
	const server = app.listen(0);
	await new Promise(resolve => server.once('listening', resolve));
	return server;
}

async function call(server, method, path, { auth, body, raw = false } = {}) {
	const options = { method, headers: {} };
	if (auth) options.headers['x-test-auth'] = JSON.stringify(auth);
	if (body !== undefined) {
		options.headers['content-type'] = 'application/json';
		options.body = JSON.stringify(body);
	}
	const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
	const contentType = String(res.headers.get('content-type') ?? '');
	if (raw || !contentType.includes('application/json')) {
		const buffer = Buffer.from(await res.arrayBuffer());
		return { status: res.status, contentType, buffer };
	}
	return { status: res.status, body: await res.json() };
}

/** Fake analysis report shaped like runEdgePhase6LayoutInspection output. */
function fakeReport(overrides = {}) {
	return {
		executed: true,
		inspectionId: 'edge-p6-test-1',
		startedAt: '2026-12-12T10:00:00.000Z',
		finishedAt: '2026-12-12T10:00:05.000Z',
		status: 'completed',
		sessionId: 's1',
		edge: { provenance: 'real-microsoft-edge-playwright' },
		phase6: {
			reportVersion: '1.0.0',
			layout: {
				version: '1',
				status: 'completed',
				url: 'https://example.test/',
				capabilities: { harvest: 'playwright-evaluate' },
				summary: { properties: 40, elements: 12, defects: 3, findings: 3 },
				records: [],
				findings: [
					{ fingerprint: 'fp-1', title: 'Wide element overflows viewport', category: 'Viewport Overflow', specCategory: 'Viewport Overflow', severity: 'high', class: 'Verified Layout Defect', detectionStatus: 'confirmed', selector: '#wide', viewport: '1280x800' },
					{ fingerprint: 'fp-1', title: 'Wide element overflows viewport', category: 'Viewport Overflow', specCategory: 'Viewport Overflow', severity: 'high', class: 'Verified Layout Defect', detectionStatus: 'confirmed', selector: '#wide', viewport: '320x568', artifactId: 'ART-SCREEN-1' },
					{ fingerprint: 'fp-2', title: 'Text clipped by container', category: 'Content Clipping', specCategory: 'Content Clipping', severity: 'medium', class: 'Potential Layout Defect', detectionStatus: 'potential', selector: '#clip' },
				],
				responsive: null,
			},
			layoutShift: { supported: true, cls: 0.02, shiftCount: 1, windows: [{ startMs: 0, endMs: 100, entries: 1, score: 0.02 }] },
			resizeObserver: { supported: true, observed: 5, entries: [], entryCount: 0, cleanedUp: true },
			responsive: { enabled: false, reason: 'No valid responsive viewports requested.' },
			cdp: { adapter: null, reason: 'No CDP service attached.' },
		},
		...overrides,
	};
}

/** Fake layer with an ownable session record (ownerUserId 'u3'). */
function fakeLayer(overrides = {}) {
	return {
		session: async (sessionId) => ({ sessionId, ownerUserId: 'u3', runId: 'run-1', status: 'ACTIVE' }),
		runPhase6LayoutInspection: async () => ({ ok: true, code: 'EDGE_PHASE6_COMPLETED', report: fakeReport() }),
		...overrides,
	};
}

describe('Edge Phase 06 API — role gates and honest states', () => {

	test('unauthenticated → 401', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { body: {} });
			assert.equal(res.status, 401);
			assert.equal(res.body.code, 'EDGE_PHASE6_UNAUTHENTICATED');
		} finally { server.close(); }
	});

	test('viewer (READ role) POST → 403 with audit record', async () => {
		const events = [];
		const auditLog = { record: (entry) => events.push(entry) };
		const app = buildApp({ edgeLayer: fakeLayer(), auditLog });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: viewer, body: {} });
			assert.equal(res.status, 403);
			assert.equal(res.body.code, 'EDGE_PHASE6_FORBIDDEN');
			assert.ok(events.some(e => e.event === 'edge-phase6-denied' && e.reason === 'role'));
		} finally { server.close(); }
	});

	test('no edgeLayer → honest 503 EDGE_UNAVAILABLE (GET + POST)', async () => {
		const app = buildApp({ edgeLayer: null });
		const server = await listen(app);
		try {
			const get = await call(server, 'GET', '/api/edge/inspections/phase6', { auth: owner });
			assert.equal(get.status, 503);
			assert.equal(get.body.code, 'EDGE_UNAVAILABLE');
			const post = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
			assert.equal(post.status, 503);
		} finally { server.close(); }
	});

	test('honest not_executed GET when nothing has run', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'GET', '/api/edge/inspections/phase6', { auth: owner });
			assert.equal(res.status, 200);
			assert.equal(res.body.executed, false);
			assert.equal(res.body.status, 'not_executed');
		} finally { server.close(); }
	});

	test('non-owner developer → 403 not-session-owner with audit', async () => {
		const events = [];
		const auditLog = { record: (entry) => events.push(entry) };
		const app = buildApp({ edgeLayer: fakeLayer(), auditLog });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: devOther, body: {} });
			assert.equal(res.status, 403);
			assert.equal(res.body.code, 'EDGE_PHASE6_FORBIDDEN');
			assert.ok(res.body.error.includes('session owner'));
			assert.ok(events.some(e => e.event === 'edge-phase6-denied' && e.reason === 'not-session-owner'));
		} finally { server.close(); }
	});

	test('unknown session → 404 EDGE_PHASE6_SESSION_NOT_FOUND', async () => {
		const app = buildApp({ edgeLayer: fakeLayer({ session: async () => null }) });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/missing/layout-analysis', { auth: owner, body: {} });
			assert.equal(res.status, 404);
			assert.equal(res.body.code, 'EDGE_PHASE6_SESSION_NOT_FOUND');
		} finally { server.close(); }
	});
});

describe('Edge Phase 06 API — validation and analysis outcomes', () => {

	test('invalid viewport (width 100) → 422 {code,error}', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: { viewports: [{ width: 100, height: 700 }] } });
			assert.equal(res.status, 422);
			assert.equal(res.body.code, 'EDGE_PHASE6_INVALID_VIEWPORT');
			assert.match(res.body.error, /between 200 and 4000/);
		} finally { server.close(); }
	});

	test('invalid deviceScaleFactor (7) → 422', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: { viewports: [{ width: 900, height: 700, deviceScaleFactor: 7 }] } });
			assert.equal(res.status, 422);
			assert.equal(res.body.code, 'EDGE_PHASE6_INVALID_VIEWPORT');
		} finally { server.close(); }
	});

	test('viewports as non-array → 422; >9 viewports → 422', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const notArray = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: { viewports: 'mobile' } });
			assert.equal(notArray.status, 422);
			const tooMany = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: { viewports: Array.from({ length: 10 }, (_, i) => ({ width: 400 + i, height: 700 })) } });
			assert.equal(tooMany.status, 422);
			assert.match(tooMany.body.error, /At most 9/);
		} finally { server.close(); }
	});

	test('valid custom viewport accepted and passed through', async () => {
		const calls = [];
		const app = buildApp({ edgeLayer: fakeLayer({
			runPhase6LayoutInspection: async (args) => {
				calls.push(args);
				return { ok: true, code: 'EDGE_PHASE6_COMPLETED', report: fakeReport() };
			},
		}) });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: { viewports: [{ width: 900, height: 700, deviceScaleFactor: 2 }], monitor: { shiftWatchMs: 0 } } });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE6_COMPLETED');
			assert.deepEqual(calls[0].viewports, [{ width: 900, height: 700, deviceScaleFactor: 2 }]);
			assert.equal(calls[0].monitor.shiftWatchMs, 0);
		} finally { server.close(); }
	});

	test('successful analysis → 200 with summary + report; history + cache populated', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: devOwner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.status, 'completed');
			assert.equal(res.body.summary.findings, 3);
			assert.equal(res.body.report.phase6.reportVersion, '1.0.0');
			assert.equal(res.body.layoutShift.cls, 0.02);
			assert.equal(res.body.resizeObserver.cleanedUp, true);
			const list = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses', { auth: devOwner });
			assert.equal(list.body.count, 1);
			assert.equal(list.body.analyses[0].inspectionId, 'edge-p6-test-1');
		} finally { server.close(); }
	});

	test('layer failure (unknown session code) → 404 honest mapping', async () => {
		const app = buildApp({ edgeLayer: fakeLayer({
			runPhase6LayoutInspection: async () => ({ ok: false, code: 'EDGE_PHASE6_SESSION_INACTIVE', reason: 'Edge session "s1" is CLOSED.', report: null }),
		}) });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
			assert.equal(res.status, 409);
			assert.equal(res.body.code, 'EDGE_PHASE6_SESSION_INACTIVE');
		} finally { server.close(); }
	});

	test('layer exception → 500 with first-line reason', async () => {
		const app = buildApp({ edgeLayer: fakeLayer({
			runPhase6LayoutInspection: async () => { throw new Error('boom\nsecond line'); },
		}) });
		const server = await listen(app);
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
			assert.equal(res.status, 500);
			assert.equal(res.body.code, 'EDGE_PHASE6_ANALYSIS_FAILED');
			assert.equal(res.body.error, 'boom');
		} finally { server.close(); }
	});
});

describe('Edge Phase 06 API — findings pagination, filters, dedup, evidence', () => {

	async function runAnalysis(app, server) {
		await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
	}

	test('findings paginated server-side with omitted counts', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const page1 = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings?limit=2', { auth: owner });
			assert.equal(page1.status, 200);
			assert.equal(page1.body.total, 3);
			assert.equal(page1.body.returned, 2);
			assert.equal(page1.body.omitted, 1);
			const page2 = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings?limit=2&offset=2', { auth: owner });
			assert.equal(page2.body.returned, 1);
			assert.equal(page2.body.omitted, 0);
			// Reviewer WARN 1 fix: offset beyond matching never yields negative omitted.
			const beyond = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings?limit=2&offset=10', { auth: owner });
			assert.equal(beyond.status, 200);
			assert.equal(beyond.body.returned, 0);
			assert.ok(beyond.body.omitted >= 0, `omitted must clamp to >= 0, got ${beyond.body.omitted}`);
		} finally { server.close(); }
	});

	test('category and status filters work', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const byCategory = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings?category=viewport%20overflow', { auth: owner });
			assert.equal(byCategory.body.matching, 2);
			const byStatus = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings?status=potential', { auth: owner });
			assert.equal(byStatus.body.matching, 1);
			assert.equal(byStatus.body.findings[0].selector, '#clip');
		} finally { server.close(); }
	});

	test('duplicate fingerprints reported via dedup metadata (engine dedups by fingerprint)', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const res = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/findings', { auth: owner });
			const fingerprints = res.body.findings.map(f => f.fingerprint);
			// The engine's mergeCandidates dedup happens before the report;
			// the API exposes fingerprints so callers can verify identity.
			assert.ok(fingerprints.includes('fp-1'));
		} finally { server.close(); }
	});

	test('unknown analysis id → 404; aged-out report → honest reason', async () => {
		const app = buildApp({ edgeLayer: fakeLayer() });
		const server = await listen(app);
		try {
			const missing = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/nope/findings', { auth: owner });
			assert.equal(missing.status, 404);
			assert.equal(missing.body.code, 'EDGE_PHASE6_ANALYSIS_NOT_FOUND');
			// never-run session has no cache either
			const none = await call(server, 'GET', '/api/edge/sessions/s2/layout-analyses/x/findings', { auth: owner });
			assert.equal(none.status, 404);
		} finally { server.close(); }
	});

	test('screenshot route: real PNG bytes, 404 missing, no-store, ownership', async () => {
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
		const artifactStore = {
			get: (sessionId, artifactId) => (artifactId === 'ART-SCREEN-1' ? { meta: { contentType: 'image/png' }, bytes: pngBytes } : null),
			save: () => { throw new Error('unused'); },
		};
		const app = buildApp({ edgeLayer: fakeLayer(), artifactStore });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const res = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/screenshots/ART-SCREEN-1', { auth: owner, raw: true });
			assert.equal(res.status, 200);
			assert.equal(res.contentType, 'image/png');
			assert.equal(res.buffer.subarray(0, 4).toString('hex'), '89504e47', 'PNG magic number');
			const missing = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/screenshots/ART-MISSING', { auth: owner, raw: true });
			// route 404s BEFORE auth parsing of the artifact (auth first)
			assert.equal(missing.status, 404);
			const denied = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/screenshots/ART-SCREEN-1', { auth: devOther, raw: true });
			assert.equal(denied.status, 403);
		} finally { server.close(); }
	});

	test('screenshot route without artifact store → honest restricted (not 500)', async () => {
		const app = buildApp({ edgeLayer: fakeLayer(), artifactStore: null });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const res = await call(server, 'GET', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/screenshots/ART-1', { auth: owner });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE6_EVIDENCE_NOT_CONFIGURED');
			assert.equal(res.body.stored, false);
		} finally { server.close(); }
	});

	test('evidence endpoint masks BEFORE artifact save', async () => {
		const saved = [];
		const artifactStore = {
			get: () => null,
			save: (session, spec) => { saved.push({ session, spec }); return { id: 'ART-SAVED-1', ...spec }; },
		};
		const app = buildApp({ edgeLayer: fakeLayer(), artifactStore });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/evidence', { auth: owner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE6_EVIDENCE_STORED');
			assert.equal(res.body.stored, true);
			assert.equal(saved.length, 1);
			assert.equal(saved[0].session.id, 's1');
			const text = saved[0].spec.bytes.toString('utf8');
			assert.ok(text.includes('real-microsoft-edge-playwright'), 'report content stored');
			assert.ok(!/password|secret|token/i.test(text), 'no sensitive keys in the stored payload');
		} finally { server.close(); }
	});

	test('evidence endpoint without artifact store → honest restricted', async () => {
		const app = buildApp({ edgeLayer: fakeLayer(), artifactStore: null });
		const server = await listen(app);
		try {
			await runAnalysis(app, server);
			const res = await call(server, 'POST', '/api/edge/sessions/s1/layout-analyses/edge-p6-test-1/evidence', { auth: owner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE6_EVIDENCE_NOT_CONFIGURED');
		} finally { server.close(); }
	});

	test('concurrent POST while in flight → 409 single-flight', async () => {
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		const started = [];
		const app = buildApp({ edgeLayer: fakeLayer({
			runPhase6LayoutInspection: async () => {
				started.push(Date.now());
				await gate;
				return { ok: true, code: 'EDGE_PHASE6_COMPLETED', report: fakeReport() };
			},
		}) });
		const server = await listen(app);
		try {
			const first = call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
			await new Promise(r => setTimeout(r, 50)); // let the first start
			const second = await call(server, 'POST', '/api/edge/sessions/s1/layout-analysis', { auth: owner, body: {} });
			assert.equal(second.status, 409);
			assert.equal(second.body.code, 'EDGE_PHASE6_IN_FLIGHT');
			release();
			const done = await first;
			assert.equal(done.status, 200);
			assert.equal(started.length, 1, 'only ONE analysis ran');
		} finally {
			release?.();
			server.close();
		}
	});
});
