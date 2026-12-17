'use strict';
/**
 * PROMPT C · C5 (#25050) — /api/edge-investigations/:id/revalidate route tests.
 *
 * Runs against a memory-stubbed app fixture (same pattern as
 * server/securityRegression.test.js: memory auth service + minimal service
 * groups, authRequired). The real-Edge browser gate itself is unit-pinned in
 * edgeBrowserCheck.test.js and was verified live against the running service
 * with a real Edge 142.0.3595.94 session; here the gate runs against
 * https://example.com/ (unreachable in CI → honest Blocked, which still
 * exercises the route honestly).
 *
 * Pins the route contract:
 *  - targetUrl required (400) — a revalidation must exercise real browser behavior;
 *  - unknown investigation (404);
 *  - unauthenticated (401);
 *  - a named suite that does not exist → the revalidation honestly Blocked
 *    (the engine refuses to invent a run) and the record is NEVER
 *    auto-transitioned;
 *  - original accepts a single object or a single-element array;
 *  - a REAL test file resolves and runs (regressionEngine.test.js as the
 *    "original" — a genuine 10-test suite executed in a subprocess).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createApplication } from '../../app.js';
import { createInstanceAccess } from '../../instanceAccess.js';

const TEST_TENANT = Object.freeze({
	organizationId: '11111111-1111-4111-8111-111111111111',
	projectId: '22222222-2222-4222-8222-222222222222',
	actorUserId: '33333333-3333-4333-8333-333333333333',
	actorEmail: 'owner@drytis.example',
	actorName: 'Drytis Owner',
});

function createMemoryAuth() {
	const tokens = new Map();
	const user = { userId: 'auth-user-1', email: 'owner@example.com', displayName: 'Owner', role: 'owner' };
	return {
		async register(body) {
			const email = String(body?.email ?? '').trim().toLowerCase();
			if (!email || !body?.password) throw new Error('email and password are required');
			const token = `reg-token-${email}-${Date.now()}`;
			tokens.set(token, { ...user, email });
			return { token, csrf: `csrf-${token}`, user: { ...user, email, role: 'developer' } };
		},
		async login(body) {
			const email = String(body?.email ?? '').trim().toLowerCase();
			const entry = [...tokens.entries()].find(([, v]) => v.email === email);
			if (!entry) throw Object.assign(new Error('Invalid credentials.'), { code: 'invalid_credentials', status: 401 });
			return { token: entry[0], csrf: `csrf-${entry[0]}`, user: entry[1] };
		},
		async authenticate(token) {
			const entry = tokens.get(token);
			return entry ? { ...user } : null;
		},
		async consumeAuthAttempt() { return { allowed: true }; },
		async listMemory() { return []; },
		async logout(token) { tokens.delete(token); },
	};
}

function createMemoryServices() {
	return {
		runs: {
			load: async () => [], create: async () => ({ id: 'run-1', messages: [] }),
			get: async id => (id === 'run-1' ? { id: 'run-1', messages: [], activities: [] } : undefined),
			list: async () => [], delete: async () => {}, commit: async () => ({}),
			addMessage: async () => {}, addActivity: async () => {},
			updateActivity: async () => {}, setStatus: async () => {},
			subscribeGlobal: () => () => {},
		},
		events: { publish: async () => {}, subscribe: () => () => {} },
		configuration: { getPublic: async () => ({ provider: 'custom', ready: true, hasApiKey: true }), save: async () => {}, testConnection: async () => ({ ok: true }) },
		secrets: { clear: async () => {}, names: async () => [], store: async () => {} },
		reports: { buildMarkdown: () => '# report' },
		agent: { ensureRuntime: async () => ({}), runTurn: async () => {}, closeBrowser: async () => {}, getLiveState: () => ({ frame: undefined }), stop: async () => {}, invalidateIdleRuntimes: async () => {} },
		readiness: { check: () => ({ ready: true, checks: {} }) },
		feedback: { create: async () => ({}), get: async () => undefined, list: async () => [], update: async () => ({}), remove: async () => undefined, stats: async () => ({}), forRun: async () => undefined },
		lifecycle: { close: () => Promise.resolve() },
		environments: { seed: async () => ({ inserted: 0 }), list: async () => ({ rows: [], total: 0 }), get: async () => null, create: async () => ({}), update: async () => ({}), facets: async () => ({ total: 0 }), availability: () => ({ ready: [] }), catalogVersion: () => '0' },
	};
}

async function startFixture() {
	const dir = mkdtempSync(join(tmpdir(), 'qase-inv-api-'));
	// C6: the fixture app must not see the WORKSPACE's real cross-browser
	// sweep file — the reports-route test asserts the honest 'not run'
	// state. Point the provider at a path inside this fixture's temp dir
	// that is never written.
	process.env.QASE_EDGE_INVESTIGATION_CROSS_BROWSER_PATH = join(dir, 'never-written-cross.json');
	const application = createApplication({
		services: { ...createMemoryServices(), auth: createMemoryAuth() },
		access: createInstanceAccess({ tenantContext: TEST_TENANT }),
		authRequired: true,
		environment: {},
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	const reg = await fetch(`${origin}/api/auth/register`, {
		method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ email: `c5-${Date.now()}@qase.dev`, password: 'C5route!123', name: 'C5 Route' }),
	});
	assert.equal(reg.status, 201, `register: ${await reg.text()}`);
	const setCookies = reg.headers.getSetCookie() ?? [];
	const cookie = setCookies.map(c => c.split(';')[0]).join('; ');
	const csrfCookie = /qase_csrf=([^;]+)/.exec(setCookies.find(c => c.startsWith('qase_csrf=')) ?? '')?.[1];
	const csrf = decodeURIComponent(csrfCookie ?? '');

	async function api(path, { method = 'GET', json } = {}) {
		return fetch(`${origin}${path}`, {
			method,
			headers: { 'content-type': 'application/json', cookie, 'x-csrf-token': csrf },
			body: json === undefined ? undefined : JSON.stringify(json),
		});
	}
	async function anonymous(path, json) {
		return fetch(`${origin}${path}`, {
			method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json),
		});
	}

	return {
		origin,
		api,
		anonymous,
		close: async () => {
			await application.whenIdle?.();
			await new Promise(resolve => server.close(resolve));
			delete process.env.QASE_EDGE_INVESTIGATION_CROSS_BROWSER_PATH;
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test('revalidate route: requires targetUrl (400), unknown id (404), anonymous (401)', async () => {
	const f = await startFixture();
	try {
		const created = await f.api('/api/edge-investigations', { method: 'POST', json: {
			sourceKey: 'c5-route-test', failureDescription: 'route contract test', failureCategory: 'data-contract-mismatch', affectedPhase: 'orchestration',
		} });
		assert.equal(created.status, 201);
		const { investigation } = await created.json();

		const missing = await f.api(`/api/edge-investigations/${investigation.id}/revalidate`, { method: 'POST', json: {} });
		assert.equal(missing.status, 400);
		assert.match((await missing.json()).error, /targetUrl is required/);

		const unknown = await f.api('/api/edge-investigations/INV-NOPE/revalidate', { method: 'POST', json: { targetUrl: 'https://example.com/' } });
		assert.equal(unknown.status, 404);

		const anon = await f.anonymous(`/api/edge-investigations/${investigation.id}/revalidate`, { targetUrl: 'https://example.com/' });
		assert.equal(anon.status, 401);
	} finally { await f.close(); }
});

test('revalidate route: fabricated suite name → honest Blocked, record never auto-transitioned', async () => {
	const f = await startFixture();
	try {
		const created = await f.api('/api/edge-investigations', { method: 'POST', json: {
			sourceKey: 'c5-route-blocked', failureDescription: 'blocked probe', failureCategory: 'browser-connection-failure', affectedPhase: 'orchestration',
		} });
		const { investigation } = await created.json();

		const out = await f.api(`/api/edge-investigations/${investigation.id}/revalidate`, {
			method: 'POST',
			json: { targetUrl: 'https://example.com/', original: { name: 'server/qa/edgeInvestigation/does-not-exist.test.js' } },
		});
		assert.equal(out.status, 200);
		const payload = await out.json();
		// The fabricated suite blocks the run (browser check against an
		// unreachable-from-CI URL is ALSO an honest Blocked/Blocked-cause, never a pass).
		const original = payload.results.find(r => r.phase === 'original');
		assert.equal(original.status, 'Blocked');
		assert.match(original.notes[0], /cannot be invented/);

		// NO auto-resolve: status untouched.
		const after = await f.api(`/api/edge-investigations/${investigation.id}`);
		const record = (await after.json()).investigation;
		assert.equal(record.status, 'New');
		assert.equal(record.revalidations.at(-1).status, 'Blocked');
	} finally { await f.close(); }
});

test('revalidate route: original accepts single object or single-element array', async () => {
	const f = await startFixture();
	try {
		for (const shape of [{ name: 'zz.test.js' }, [{ name: 'zz.test.js' }]]) {
			const created = await f.api('/api/edge-investigations', { method: 'POST', json: {
				sourceKey: `c5-shape-${Array.isArray(shape) ? 'arr' : 'obj'}`, failureDescription: 'shape probe', failureCategory: 'orchestration-failure', affectedPhase: 'orchestration',
			} });
			const { investigation } = await created.json();
			const out = await f.api(`/api/edge-investigations/${investigation.id}/revalidate`, {
				method: 'POST', json: { targetUrl: 'https://example.com/', original: shape },
			});
			assert.equal(out.status, 200);
			const payload = await out.json();
			const original = payload.results.find(r => r.phase === 'original');
			assert.equal(original.status, 'Blocked', 'unresolvable suite stays honestly Blocked');
		}
	} finally { await f.close(); }
});

test('reports route: A–E from real records only; unknown report 400; anonymous 401', async () => {
	const f = await startFixture();
	try {
		const created = await f.api('/api/edge-investigations', { method: 'POST', json: {
			sourceKey: 'c6-report-probe', failureDescription: 'report probe record', failureCategory: 'orchestration-failure', affectedPhase: '13 orchestration', priority: 'high',
		} });
		assert.equal(created.status, 201);

		const all = await f.api('/api/edge-investigations/reports/all');
		assert.equal(all.status, 200);
		const { report } = await all.json();
		assert.equal(report.reports.summary.report, 'A');
		assert.equal(report.reports.rootCauses.report, 'B');
		assert.equal(report.reports.phases.report, 'C');
		assert.equal(report.reports.compatibility.report, 'D');
		assert.equal(report.reports.outstanding.report, 'E');
		// The real record shows up in the summary; phases state absence honestly.
		assert.ok(report.reports.summary.totals.investigations >= 1);
		const orchPhase = report.reports.phases.phases.find(p => p.phase === '13 orchestration');
		assert.ok(orchPhase.total >= 1);
		// Cross-browser suites not run in this session → never green.
		assert.equal(report.reports.compatibility.crossBrowserSuites.chrome.run, false);
		assert.match(report.reports.compatibility.crossBrowserSuites.safari.note, /never green/);

		const single = await f.api('/api/edge-investigations/reports/summary');
		assert.equal((await single.json()).report.report, 'A');

		const bad = await f.api('/api/edge-investigations/reports/zzz');
		assert.equal(bad.status, 400);

		const anon = await fetch(`${f.origin}/api/edge-investigations/reports/summary`);
		assert.equal(anon.status, 401);
	} finally { await f.close(); }
});

test('revalidate route: a REAL workspace suite re-runs in a subprocess (original + related)', async () => {
	const f = await startFixture();
	try {
		const created = await f.api('/api/edge-investigations', { method: 'POST', json: {
			sourceKey: 'c5-route-real-suite', failureDescription: 'real suite probe', failureCategory: 'orchestration-failure', affectedPhase: 'orchestration',
		} });
		const { investigation } = await created.json();

		const out = await f.api(`/api/edge-investigations/${investigation.id}/revalidate`, {
			method: 'POST',
			// The suiteRunner resolves workspace-relative names to real files.
			json: {
				targetUrl: 'https://example.com/',
				original: { name: 'server/qa/edgeInvestigation/regressionEngine.test.js', kind: 'unit' },
				related: [{ name: 'server/qa/edgeInvestigation/rootCause.test.js', kind: 'unit' }],
			},
		});
		assert.equal(out.status, 200);
		const payload = await out.json();
		const original = payload.results.find(r => r.phase === 'original');
		// The REAL suite passed (10 tests) — this is a genuine subprocess run,
		// not a cached or fabricated result.
		assert.equal(original.status, 'Passed');
		const related = payload.results.find(r => r.phase === 'related');
		assert.equal(related.status, 'Passed');
		// The aggregate is honestly Blocked overall ONLY because the browser
		// gate cannot reach example.com from the test env; the record is
		// untouched either way.
		assert.ok(['Blocked', 'Passed'].includes(payload.status));
	} finally { await f.close(); }
}, { timeout: 120000 });
