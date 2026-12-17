'use strict';
/**
 * Phase 06.7 unit tests — layout-analysis API route (pattern of
 * domSnapshotApi.test.js: fake app/routes + in-memory services).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLayoutAnalysisRoutes } from './layoutAnalysisApi.js';

function makeApp() {
	const routes = {};
	const app = {
		get(path, handler) { routes[`GET ${path}`] = handler; },
	};
	return { app, routes };
}

function makeResponse() {
	const res = {
		status(code) { res.statusCode = code; return res; },
		set() { return res; },
		json(body) { res.body = body; return res; },
		statusCode: 200,
		body: null,
	};
	return res;
}

const sampleBlock = {
	layoutVersion: '6',
	status: 'completed',
	url: 'http://127.0.0.1:3318/clean',
	summary: { elements: 12, defects: 1, findings: 1, stackingContexts: 3 },
	records: [{ rule: 'overlapping-interactive', class: 'Verified Layout Defect', detectionStatus: 'Detected', severity: 'medium' }],
	findings: [{ fingerprint: 'fp1', title: 'Two interactive elements overlap', severity: 'medium' }],
};

function makeServices(session) {
	return {
		runs: {
			async get(id) { return id === session.id ? session : undefined; },
		},
	};
}

test('GET /api/sessions/:id/layout-analysis serves stored blocks, no-store, bounded', async () => {
	const { app, routes } = makeApp();
	const session = { id: 'run-1', mode: 'qa', activities: [{ type: 'layout-analysis', payload: { ...sampleBlock } }] };
	createLayoutAnalysisRoutes({ services: makeServices(session), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-1' }, query: {} }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.analyses.length, 1);
	assert.equal(res.body.analyses[0].status, 'completed');
	assert.equal(res.body.analyses[0].records.length, 1);
	assert.equal(res.body.analyses[0].records[0].rule, 'overlapping-interactive');
});

test('run without layout blocks → honest empty list, not an error', async () => {
	const { app, routes } = makeApp();
	const session = { id: 'run-2', mode: 'qa', activities: [] };
	createLayoutAnalysisRoutes({ services: makeServices(session), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-2' }, query: {} }, res);
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.body, { analyses: [] });
});

test('unknown session → honest 404', async () => {
	const { app, routes } = makeApp();
	createLayoutAnalysisRoutes({ services: makeServices({ id: 'other' }), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'missing' }, query: {} }, res);
	assert.equal(res.statusCode, 404);
	assert.deepEqual(res.body, { error: 'No such session.' });
});

test('repository takes precedence when it provides listLayoutAnalysis', async () => {
	const { app, routes } = makeApp();
	const repository = {
		async listLayoutAnalysis({ runId, limit }) {
			assert.equal(runId, 'run-3');
			return [sampleBlock, { ...sampleBlock, status: 'failed' }];
		},
	};
	createLayoutAnalysisRoutes({ services: makeServices({ id: 'run-3' }), repository, onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-3' }, query: { limit: 1 } }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.analyses.length, 1, 'limit honored');
});

test('inline activity bodies (no payload field) are extracted honestly', async () => {
	const { app, routes } = makeApp();
	const session = { id: 'run-4', activities: [{ type: 'layout-analysis', id: 'a1', runId: 'run-4', status: 'completed', records: [{ rule: 'sticky-obstruction' }], findings: [] }] };
	createLayoutAnalysisRoutes({ services: makeServices(session), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-4' }, query: {} }, res);
	assert.equal(res.statusCode, 200);
	assert.equal(res.body.analyses.length, 1);
	assert.equal(res.body.analyses[0].records[0].rule, 'sticky-obstruction');
});

test('route handler failures go through onError, never crash the app', async () => {
	const { app, routes } = makeApp();
	const services = {
		runs: { async get() { throw new Error('db down'); } },
	};
	createLayoutAnalysisRoutes({ services, onError: (req, res, err) => res.status(500).json({ error: 'failed' }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-5' }, query: {} }, res);
	assert.equal(res.statusCode, 500);
	assert.deepEqual(res.body, { error: 'failed' });
});

test('records and findings are bounded even from a malformed block', async () => {
	const { app, routes } = makeApp();
	const big = { ...sampleBlock, records: Array.from({ length: 500 }, (_, i) => ({ rule: `r${i}` })), findings: Array.from({ length: 500 }, (_, i) => ({ title: `t${i}` })) };
	const session = { id: 'run-6', activities: [{ type: 'layout-analysis', payload: big }] };
	createLayoutAnalysisRoutes({ services: makeServices(session), onError: (req, res, err) => res.status(500).json({ error: String(err) }) })(app);
	const res = makeResponse();
	await routes['GET /api/sessions/:id/layout-analysis']({ params: { id: 'run-6' }, query: {} }, res);
	assert.equal(res.body.analyses[0].records.length, 200);
	assert.equal(res.body.analyses[0].findings.length, 100);
});
