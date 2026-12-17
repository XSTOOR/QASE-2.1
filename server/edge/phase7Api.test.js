/**
 * Edge Phase 07 API tests (#24487) — role gates, validation, pagination,
 * filters, finding status, recheck, screenshot route, evidence masking,
 * honest states, activity feed. In-memory express + fake layer mirroring
 * the phase6Api.test.js harness.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const { createEdgePhase7Routes } = await import('./phase7Api.js');

const owner = { userId: 'u1', role: 'owner', email: 'owner@example.test' };
const viewer = { userId: 'u2', role: 'viewer', email: 'viewer@example.test' };
const devOther = { userId: 'u9', role: 'developer', email: 'other@example.test' };
const devOwner = { userId: 'u3', role: 'developer', email: 'dev@example.test' };

function buildApp({ edgeLayer, artifactStore = null, auditLog = null, onError = null, runStore = null, sessionForActivity = null, mask = (v) => v } = {}) {
	const app = express();
	app.use(express.json({ limit: '256kb' }));
	app.use((request, _response, next) => {
		const raw = request.headers['x-test-auth'];
		if (raw) {
			try { request.auth = JSON.parse(String(raw)); } catch { /* unauthenticated */ }
		}
		next();
	});
	createEdgePhase7Routes({ edgeLayer, artifactStore, auditLog, onError, runStore, sessionForActivity, maskSensitive: mask })(app);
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

/** Fake scan report shaped like runEdgePhase7A11yInspection output. */
function fakeReport(overrides = {}) {
	return {
		executed: true,
		inspectionId: 'edge-p7-test-1',
		scanId: 'a11y-edge-test-1',
		startedAt: '2026-12-12T10:00:00.000Z',
		finishedAt: '2026-12-12T10:00:05.000Z',
		status: 'completed',
		sessionId: 's1',
		url: 'https://example.test/',
		edge: { provenance: 'real-microsoft-edge-playwright', browserName: 'Microsoft Edge', browserVersion: '124.0.2478.67' },
		phase7: {
			reportVersion: '1.0.0',
			mode: 'full',
			checks: {
				'axe': { status: 'completed', issues: [] },
				'keyboard': { status: 'completed', issues: [] },
				'contrast': { status: 'skipped', issues: [{ check: 'contrast', reason: 'not requested' }] },
				'report': { status: 'completed', issues: [] },
			},
			findings: [
				{ id: 'f-1', rule: 'axe.image-alt', detector: 'a11y.axe.image-alt', title: 'img missing alt', severity: 'critical', classification: 'potential_violation', wcag: [{ sc: '1.1.1', version: '2.1', level: 'A' }], url: 'https://example.test/', status: 'open', screenshot: { artifactId: 'ART-A11Y-1', method: 'element-clip' }, data: { ratio: null } },
				{ id: 'f-2', rule: 'contrast.text_insufficient', detector: 'a11y.contrast', title: 'low contrast', severity: 'medium', classification: 'potential_violation', wcag: [{ sc: '1.4.3', version: '2.1', level: 'AA' }], url: 'https://example.test/other', data: { ratio: 2.1, threshold: 4.5 } },
				{ id: 'f-3', rule: 'keyboard.trap', detector: 'a11y.keyboard.trap', title: 'keyboard trap', severity: 'critical', classification: 'verified_violation', wcag: [{ sc: '2.1.2', version: '2.0', level: 'A' }], url: 'https://example.test/' },
			],
			summary: {
				findings: 3,
				bySeverity: { critical: 2, high: 0, medium: 1, low: 0, informational: 0 },
				byClassification: { potential_violation: 2, verified_violation: 1 },
				wcagViolations: 3,
				wcagCriteriaCount: 3,
			},
			treeCapability: { engine: 'edge-cdp-accessibility', cdpAxTree: 'completed', ariaSnapshot: 'completed', supported: true },
			keyboardEvidence: { ok: true, status: 'completed', source: 'playwright-real-keys', activation: { escapeTested: false } },
			screenshots: { supported: true, captured: 1, budget: 1 },
			noConformanceClaim: 'Not a certification.',
		},
		...overrides,
	};
}

/** Fake layer with an ownable session record (ownerUserId 'u3'). */
function fakeLayer(overrides = {}) {
	return {
		session: async (sessionId) => ({ sessionId, ownerUserId: 'u3', runId: 'run-1', status: 'ACTIVE' }),
		runPhase7A11yInspection: async () => ({ ok: true, code: 'EDGE_PHASE7_COMPLETED', report: fakeReport() }),
		...overrides,
	};
}

describe('Edge Phase 07 API — role gates and honest states', () => {

	test('GET /inspections/phase7 honest not_executed before any scan', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			const res = await call(server, 'GET', '/api/edge/inspections/phase7', { auth: viewer });
			assert.equal(res.status, 200);
			assert.equal(res.body.executed, false);
			assert.equal(res.body.status, 'not_executed');
			assert.match(String(res.body.reason), /a11y-scan/);
		} finally { server.close(); }
	});

	test('GET without auth → 401; viewer POST scan → 403', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			let res = await call(server, 'GET', '/api/edge/inspections/phase7');
			assert.equal(res.status, 401);
			res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: viewer, body: {} });
			assert.equal(res.status, 403);
			assert.match(res.body.code, /FORBIDDEN/);
		} finally { server.close(); }
	});

	test('POST scan: developer not owner → 403; owner (admin bypass) → 200', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			let res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOther, body: {} });
			assert.equal(res.status, 403);
			res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: owner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.code, 'EDGE_PHASE7_COMPLETED');
			assert.equal(res.body.inspectionId, 'edge-p7-test-1');
		} finally { server.close(); }
	});

	test('POST scan: unknown session → 404; no edge layer → 503', async () => {
		const noSession = fakeLayer({ session: async () => null });
		let server = await listen(buildApp({ edgeLayer: noSession }));
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/nope/a11y-scan', { auth: owner, body: {} });
			assert.equal(res.status, 404);
		} finally { server.close(); }
		server = await listen(buildApp({ edgeLayer: null }));
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: owner, body: {} });
			assert.equal(res.status, 503);
		} finally { server.close(); }
	});

	test('invalid scan body → 422 (bad wcagLevel, bad categories, bad timeoutMs)', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			let res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: { wcagLevel: 'ZZ' } });
			assert.equal(res.status, 422);
			assert.match(res.body.error, /wcagLevel/);
			res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: { categories: [] } });
			assert.equal(res.status, 422);
			res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: { timeoutMs: 5 } });
			assert.equal(res.status, 422);
		} finally { server.close(); }
	});

	test('single-flight: concurrent scan → 409 IN_FLIGHT', async () => {
		let release;
		const gate = new Promise(resolve => { release = resolve; });
		const layer = fakeLayer({
			runPhase7A11yInspection: async () => { await gate; return { ok: true, code: 'EDGE_PHASE7_COMPLETED', report: fakeReport() }; },
		});
		const server = await listen(buildApp({ edgeLayer: layer }));
		try {
			const first = call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			await new Promise(r => setImmediate(r));
			const second = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			assert.equal(second.status, 409);
			assert.equal(second.body.code, 'EDGE_PHASE7_IN_FLIGHT');
			release();
			const done = await first;
			assert.equal(done.status, 200);
		} finally { server.close(); }
	});

	test('scan failure envelope: SESSION_INACTIVE → 409 honest, no report', async () => {
		const layer = fakeLayer({
			runPhase7A11yInspection: async () => ({ ok: false, code: 'EDGE_PHASE7_SESSION_INACTIVE', reason: 'session is CLOSED' }),
		});
		const server = await listen(buildApp({ edgeLayer: layer }));
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			assert.equal(res.status, 409);
			assert.equal(res.body.code, 'EDGE_PHASE7_SESSION_INACTIVE');
		} finally { server.close(); }
	});

	test('summary: skipped checks NEVER count toward passed', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			assert.equal(res.status, 200);
			const checks = res.body.summary.checks;
			assert.equal(checks.total, 4);
			assert.equal(checks.completed, 3);
			assert.equal(checks.skipped, 1);
			assert.equal(checks.passed, checks.completed);
			assert.equal(checks.passed, 3);
			assert.equal(res.body.summary.browserExecution.provenance, 'real-microsoft-edge-playwright');
		} finally { server.close(); }
	});
});

describe('Edge Phase 07 API — findings pagination, filters, status', () => {

	async function scanned() {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
		return server;
	}

	test('findings endpoint paginates with omitted counts', async () => {
		const server = await scanned();
		try {
			let res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?limit=2', { auth: devOwner });
			assert.equal(res.status, 200);
			assert.equal(res.body.total, 3);
			assert.equal(res.body.returned, 2);
			assert.equal(res.body.omitted, 1);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?limit=2&offset=10', { auth: devOwner });
			assert.equal(res.body.returned, 0);
			assert.ok(res.body.omitted >= 0);
		} finally { server.close(); }
	});

	test('filters: severity, wcag level, detection method, url, category', async () => {
		const server = await scanned();
		try {
			let res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?severity=critical', { auth: devOwner });
			assert.equal(res.body.matching, 2);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?wcagLevel=A', { auth: devOwner });
			assert.equal(res.body.matching, 2);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?detectionMethod=a11y.axe.image-alt', { auth: devOwner });
			assert.equal(res.body.matching, 1);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?pageUrl=other', { auth: devOwner });
			assert.equal(res.body.matching, 1);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings?category=axe', { auth: devOwner });
			assert.equal(res.body.matching, 1);
		} finally { server.close(); }
	});

	test('finding status transitions: valid, invalid 422, persists on read', async () => {
		const server = await scanned();
		try {
			const base = '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/findings';
			let res = await call(server, 'POST', `${base}/f-1/status`, { auth: devOwner, body: { status: 'fixed' } });
			assert.equal(res.status, 200);
			assert.equal(res.body.status, 'fixed');
			res = await call(server, 'POST', `${base}/f-1/status`, { auth: devOwner, body: { status: 'nope' } });
			assert.equal(res.status, 422);
			res = await call(server, 'POST', `${base}/missing/status`, { auth: devOwner, body: { status: 'fixed' } });
			assert.equal(res.status, 404);
			res = await call(server, 'GET', `${base}?severity=critical`, { auth: devOwner });
			const f1 = res.body.findings.find(f => f.id === 'f-1');
			assert.equal(f1.status, 'fixed');
			res = await call(server, 'POST', `${base}/f-2/status`, { auth: viewer, body: { status: 'fixed' } });
			assert.equal(res.status, 403);
		} finally { server.close(); }
	});

	test('full report route: 200 with summary; unknown inspection → 404', async () => {
		const server = await scanned();
		try {
			let res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1', { auth: devOwner });
			assert.equal(res.status, 200);
			assert.equal(res.body.scan.inspectionId, 'edge-p7-test-1');
			assert.ok(res.body.summary.checks);
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/unknown', { auth: devOwner });
			assert.equal(res.status, 404);
		} finally { server.close(); }
	});

	test('a11y-recheck: categories or check, not both; honest 422', async () => {
		const server = await scanned();
		try {
			let res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-recheck', { auth: devOwner, body: {} });
			assert.equal(res.status, 422);
			res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-recheck', { auth: devOwner, body: { categories: ['contrast'], check: 'images' } });
			assert.equal(res.status, 422);
			const layerCheck = fakeLayer({
				runPhase7A11yInspection: async (opts) => {
					assert.equal(opts.check, 'images');
					return { ok: true, code: 'EDGE_PHASE7_COMPLETED', report: fakeReport({ phase7: { ...fakeReport().phase7, mode: 'check-rerun' } }) };
				},
			});
			server.close();
			const server2 = await listen(buildApp({ edgeLayer: layerCheck }));
			try {
				res = await call(server2, 'POST', '/api/edge/sessions/s1/a11y-recheck', { auth: devOwner, body: { check: 'images' } });
				assert.equal(res.status, 200);
				assert.equal(res.body.mode, 'check-rerun');
			} finally { server2.close(); }
		} finally { server.close(); }
	});
});

describe('Edge Phase 07 API — screenshots, evidence, activity feed', () => {

	test('screenshot route: real bytes, 404 when missing, honest when no store', async () => {
		const artifacts = {
			get: (sessionId, artifactId) => artifactId === 'ART-A11Y-1'
				? { bytes: Buffer.from('jpeg-bytes'), meta: { contentType: 'image/jpeg' } }
				: null,
		};
		const server = await listen(buildApp({ edgeLayer: fakeLayer(), artifactStore: artifacts }));
		try {
			await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			let res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/screenshots/ART-A11Y-1', { auth: devOwner, raw: true });
			assert.equal(res.status, 200);
			assert.match(res.contentType, /image\/jpeg/);
			assert.equal(res.buffer.toString(), 'jpeg-bytes');
			res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/screenshots/ART-MISSING', { auth: devOwner });
			assert.equal(res.status, 404);
		} finally { server.close(); }
		const server2 = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			await call(server2, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			const res = await call(server2, 'GET', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/screenshots/ART-A11Y-1', { auth: devOwner });
			assert.equal(res.status, 200);
			assert.equal(res.body.stored, false);
		} finally { server2.close(); }
	});

	test('evidence endpoint masks BEFORE save and returns the artifact', async () => {
		const saves = [];
		let sawMasked = false;
		const mask = (payload) => { sawMasked = true; return String(payload).replace('secret-token', '••••'); };
		const artifacts = {
			save: async (owner, meta) => { saves.push({ owner, meta }); return { artifactId: 'ART-EV-1' }; },
		};
		const report = fakeReport();
		report.phase7.findings.push({ id: 'f-4', title: 'token in title secret-token', severity: 'low', classification: 'informational' });
		const layer = fakeLayer({ runPhase7A11yInspection: async () => ({ ok: true, code: 'EDGE_PHASE7_COMPLETED', report }) });
		const server = await listen(buildApp({ edgeLayer: layer, artifactStore: artifacts, mask }));
		try {
			await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-analyses/edge-p7-test-1/evidence', { auth: devOwner, body: {} });
			assert.equal(res.status, 200);
			assert.equal(res.body.stored, true);
			assert.ok(sawMasked, 'maskSensitive ran before save');
			assert.ok(saves[0].meta.bytes.includes('••••'));
			assert.ok(!saves[0].meta.bytes.includes('secret-token'));
		} finally { server.close(); }
	});

	test('scan lifecycle rides the existing activity feed (addActivity called)', async () => {
		const activities = [];
		const runStore = {
			addActivity: async (session, activity) => { activities.push(activity); return activity; },
		};
		const server = await listen(buildApp({
			edgeLayer: fakeLayer(),
			runStore,
			sessionForActivity: async () => ({ id: 'run-1' }),
		}));
		try {
			const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			assert.equal(res.status, 200);
			assert.ok(activities.length >= 2, `at least start + finish activities (got ${activities.length})`);
			assert.match(activities[0].label, /starting/);
			assert.equal(activities[0].status, 'running');
			const last = activities[activities.length - 1];
			assert.match(last.label, /completed/);
			assert.match(String(last.summary), /never counted as passed/);
			assert.equal(last.category, 'accessibility');
		} finally { server.close(); }
	});

	test('GET /inspections/phase7?sessionId= surfaces the latest scan', async () => {
		const server = await listen(buildApp({ edgeLayer: fakeLayer() }));
		try {
			await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
			const res = await call(server, 'GET', '/api/edge/inspections/phase7?sessionId=s1', { auth: viewer });
			assert.equal(res.status, 200);
			assert.equal(res.body.executed, true);
			assert.equal(res.body.scan.inspectionId, 'edge-p7-test-1');
		} finally { server.close(); }
	});

	test('ring bounded at 10 scans; a11y-scans list matches', async () => {
		let n = 0;
		const layer = fakeLayer({
			runPhase7A11yInspection: async () => { n++; return { ok: true, code: 'EDGE_PHASE7_COMPLETED', report: fakeReport({ inspectionId: `edge-p7-test-${n}` }) }; },
		});
		const server = await listen(buildApp({ edgeLayer: layer }));
		try {
			for (let i = 0; i < 12; i++) {
				const res = await call(server, 'POST', '/api/edge/sessions/s1/a11y-scan', { auth: devOwner, body: {} });
				assert.equal(res.status, 200);
			}
			const res = await call(server, 'GET', '/api/edge/sessions/s1/a11y-scans', { auth: devOwner });
			assert.equal(res.body.count, 10);
			assert.equal(res.body.scans[0].inspectionId, 'edge-p7-test-12');
		} finally { server.close(); }
	});
});
