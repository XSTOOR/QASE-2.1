/**
 * Phase 13.4 — DOM analytics from actual stored records + dashboard
 * integration.
 *
 * Matrix:
 *  A. Repository layer — persistDomAnalyticsSummary / domAnalyticsSummary /
 *     domAnalyticsAggregate parameter marshalling, tenant scoping, bounded
 *     counts (stubbed pool: SQL text + parameter assertions, no live DB).
 *  B. API layer — GET /api/analytics/dom/summary honest unavailable branch
 *     (local mode), 404 for unknown run, no-store caching.
 *  C. View layer — domModuleRows reduction with the documented pass-rate
 *     denominator; renderAnalyticsBody DOM section honesty.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const repoPath = '../postgres/runRepository.js';

function tenantContext() {
	// Canonical v4 UUIDs (UUID_PATTERN requires version 1-8 + variant 89ab).
	return Object.freeze({
		organizationId: '11111111-1111-4111-8111-111111111111',
		organizationSlug: 'org', organizationName: 'Org',
		projectId: '22222222-2222-4222-8222-222222222222',
		projectSlug: 'proj', projectName: 'Proj',
		actorUserId: '33333333-3333-4333-8333-333333333333',
		actorEmail: 'actor@example.com', actorName: 'Actor', actorRole: 'owner'
	});
}

function stubPool(capture) {
	const client = {
		queries: [],
		async query(text, values) {
			this.queries.push({ text, values });
			capture?.(text, values);
			return { rows: [], rowCount: 1 };
		},
		released: false,
		async release() { this.released = true; }
	};
	return {
		client,
		async connect() { return client; },
		async end() { this.client.released = true; }
	};
}

async function makeRepository(capture) {
	const { createPostgresRunRepository } = await import(repoPath);
	const pool = stubPool(capture);
	return createPostgresRunRepository({ pool: pool, tenantContext: tenantContext() });
}

test('A · persistDomAnalyticsSummary marshals bounded counts per module with tenant scope', async () => {
	const calls = [];
	const repo = await makeRepository((text, values) => calls.push({ text, values }));
	const out = await repo.persistDomAnalyticsSummary({
		runId: 'run-1',
		modules: [
			{ moduleId: 'snapshot', status: 'completed', checks: { total: 12, passed: 10, failed: 2, skipped: 0 }, findings: 2, evidence: 1, errors: 0, durationMs: 5000 },
			{ moduleId: 'layout', status: 'skipped', checks: null, findings: 0 }
		]
	});
	assert.equal(out.persisted, 2);
	const inserts = calls.filter(c => /INSERT INTO qa_dom_analytics/.test(c.text));
	assert.equal(inserts.length, 2);
	assert.match(inserts[0].text, /ON CONFLICT \(organization_id, project_id, run_id, module_id\) DO UPDATE/);
	assert.equal(inserts[0].values[1], '11111111-1111-4111-8111-111111111111');
	assert.equal(inserts[0].values[2], '22222222-2222-4222-8222-222222222222');
	assert.equal(inserts[0].values[4], 'snapshot');
	assert.equal(inserts[0].values[5], 'completed');
	assert.equal(inserts[0].values[7], 12);
	assert.equal(inserts[0].values[8], 10);
	assert.equal(inserts[0].values[9], 2);
	// Module without measurable checks → null counts, honest.
	assert.equal(inserts[1].values[7], null);
	assert.equal(inserts[1].values[5], 'skipped');
});

test('A · persistDomAnalyticsSummary with no modules is a no-op', async () => {
	const calls = [];
	const repo = await makeRepository((text) => calls.push(text));
	const out = await repo.persistDomAnalyticsSummary({ runId: 'run-1', modules: [] });
	assert.deepEqual(out, { runId: 'run-1', persisted: 0 });
	assert.equal(calls.length, 0);
});

test('A · domAnalyticsSummary reads per-run rows with tenant scope and ordering', async () => {
	const calls = [];
	const repo = await makeRepository((text, values) => calls.push({ text, values }));
	await repo.domAnalyticsSummary({ runId: 'run-9' });
	const select = calls.find(c => /FROM qa_dom_analytics/.test(c.text));
	assert.ok(select, 'qa_dom_analytics select issued');
	assert.match(select.text, /ORDER BY module_id/);
	assert.deepEqual(select.values, ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'run-9', 100]);
});

test('A · domAnalyticsAggregate groups module × status with optional filters', async () => {
	const calls = [];
	const repo = await makeRepository((text, values) => calls.push({ text, values }));
	const out = await repo.domAnalyticsAggregate({ moduleId: 'snapshot', since: 1000, limit: 50 });
	assert.equal(out.available, true);
	const select = calls.find(c => /GROUP BY a\.module_id/.test(c.text));
	assert.ok(select, 'aggregate select issued');
	assert.match(select.text, /GROUP BY a.module_id, a.dom_status, a.module_outcome/);
	assert.match(select.text, /AND a.module_id = \$3/);
	assert.match(select.text, /AND a.updated_at >= \$4/);
	assert.equal(select.values[2], 'snapshot');
	assert.equal(select.values[3], new Date(1000).toISOString());
	assert.equal(select.values[4], 50);
});

test('B · /api/analytics/dom/summary reports honest unavailability without a repository', async () => {
	const { createDomAnalyticsRoutes } = await import('../domAnalyticsApi.js');
	const routes = [];
	const app = { get: (path, handler) => routes.push({ path, handler }) };
	const responses = [];
	const request = { query: {} };
	const response = {
		set() {},
		json(body) { responses.push(body); }
	};
	createDomAnalyticsRoutes({ services: {}, repository: null, onError: null })(app);
	const summary = routes.find(r => r.path === '/api/analytics/dom/summary');
	assert.ok(summary, 'summary route registered');
	await summary.handler(request, response);
	assert.equal(responses[0].available, false);
	assert.match(responses[0].reason, /postgres|local/i);
	assert.deepEqual(responses[0].rows, []);
});

test('B · /api/sessions/:id/dom-analytics 404s for an unknown run and serves the session record in local mode', async () => {
	const { createDomAnalyticsRoutes } = await import('../domAnalyticsApi.js');
	const routes = [];
	const app = { get: (path, handler) => routes.push({ path, handler }) };
	const services = {
		runs: {
			getAny: async id => id === 'run-1' ? { domIntelligence: { modules: [
				{ id: 'snapshot', status: 'completed', checks: { total: 5, passed: 4, failed: 1 }, findings: 1 }
			] } } : null
		}
	};
	const statuses = [];
	const responses = [];
	createDomAnalyticsRoutes({ services, repository: null, onError: null })(app);
	const perRun = routes.find(r => r.path === '/api/sessions/:id/dom-analytics');
	assert.ok(perRun, 'per-run route registered');
	const response = {
		status(code) { statuses.push(code); return this; },
		set() {},
		json(body) { responses.push(body); }
	};
	await perRun.handler({ params: { id: 'missing' } }, response);
	assert.equal(statuses[0], 404);
	await perRun.handler({ params: { id: 'run-1' } }, response);
	assert.equal(responses[1].available, false);
	assert.equal(responses[1].rows[0].moduleId, 'snapshot');
	assert.equal(responses[1].rows[0].domStatus, 'completed');
	assert.equal(responses[1].rows[0].checks.total, 5);
});

test('C · domModuleRows: documented denominator (skipped/blocked excluded, nulls preserved)', async () => {
	const { domModuleRows } = await import('../../public/analyticsView.js');
	const rows = domModuleRows([
		{ moduleId: 'snapshot', domStatus: 'completed', runCount: 3, checks: { passed: 90, failed: 10 }, findings: 5 },
		{ moduleId: 'snapshot', domStatus: 'skipped', runCount: 2, checks: { passed: null, failed: null }, findings: 0 },
		{ moduleId: 'layout', domStatus: 'completed', runCount: 1, checks: { passed: null, failed: null }, findings: 1 }
	]);
	assert.equal(rows.length, 2);
	const snapshot = rows.find(r => r.moduleId === 'snapshot');
	assert.equal(snapshot.runCount, 5);
	assert.equal(snapshot.completed, 3);
	assert.equal(snapshot.skipped, 2);
	// pass rate = passed/(passed+failed) over measured rows only — never 0.
	assert.equal(snapshot.passRate, 90);
	const layout = rows.find(r => r.moduleId === 'layout');
	assert.equal(layout.passRate, null, 'no measurable checks → null, not 0%');
});

test('C · renderAnalyticsBody: DOM section renders from stored rows; unavailable shows the honest reason', async () => {
	const { renderAnalyticsBody } = await import('../../public/analyticsView.js');
	// Minimal DOM stub: renderAnalyticsBody uses document.createElement,
	// element.append/replaceChildren and textContent only (same approach as
	// public/domModulesView.test.js).
	function makeEl(tag) {
		return {
			tagName: tag,
			className: '',
			_attrs: {},
			children: [],
			textContent: '',
			innerHTML: '',
			style: {},
			dataset: {},
			append(...nodes) { for (const n of nodes) this.children.push(n); },
			appendChild(child) { this.children.push(child); return child; },
			replaceChildren(...nodes) { this.children = [...nodes]; },
			setAttribute(k, v) { this._attrs[k] = v; },
			removeAttribute(k) { delete this._attrs[k]; },
			querySelectorAll() { return []; },
			querySelector() { return null; }
		};
	}
	globalThis.document = { createElement: makeEl };
	const runs = Array.from({ length: 3 }, () => ({ status: 'completed', mode: 'qa', engine: 'chromium', findingCount: 1, durationSeconds: 60 }));
	try {
		const collectText = el => {
			let text = el.textContent ?? '';
			for (const child of el.children ?? []) text += ' ' + collectText(child);
			return text;
		};
		const container1 = makeEl('div');
		renderAnalyticsBody(container1, { runs, domAnalytics: { available: true, rows: [
			{ moduleId: 'snapshot', domStatus: 'completed', runCount: 3, checks: { passed: 90, failed: 10 }, findings: 5 }
		] } });
		const text1 = collectText(container1);
		assert.match(text1, /DOM Engine modules/);
		assert.match(text1, /passed \/ \(passed \+ failed\)/);
		assert.match(text1, /snapshot/);

		const container2 = makeEl('div');
		renderAnalyticsBody(container2, { runs, domAnalytics: { available: false, reason: 'postgres only' } });
		assert.match(collectText(container2), /postgres only/);

		const container3 = makeEl('div');
		renderAnalyticsBody(container3, { runs, domAnalytics: undefined });
		assert.ok(!collectText(container3).includes('DOM Engine modules'), 'no fabricated section when data absent');
	} finally {
		delete globalThis.document;
	}
});
