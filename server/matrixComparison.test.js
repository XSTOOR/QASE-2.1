import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { createMatrixRoutes } from './matrixApi.js';

test('GET /api/matrix-runs/:id/comparison compares the browsers of the owner\'s run only', async t => {
	const runs = {
		m1: { id: 'm1', ownerUserId: 'u1', items: [
			{ id: 'a', browser: 'Chrome', status: 'PASSED', sessionId: 's1' },
			{ id: 'b', browser: 'Safari', status: 'FAILED', sessionId: 's2' },
			{ id: 'c', browser: 'Firefox', status: 'FAILED', sessionId: 'other' }
		] }
	};
	const scenarios = state => ({ plan: { scenarios: [{ id: 'page_audit:/', unit: 'page_audit', title: 'Page audit — /', state }] } });
	const sessions = {
		s1: { id: 's1', ownerUserId: 'u1', mode: 'qa', status: 'done', report: {}, findings: [], hybrid: scenarios('passed') },
		s2: { id: 's2', ownerUserId: 'u1', mode: 'qa', status: 'done', report: {}, findings: [{ id: 'f', title: 'Overlap', scenarioIds: ['page_audit:/'] }], hybrid: scenarios('failed') },
		other: { id: 'other', ownerUserId: 'someone-else', mode: 'qa', status: 'done', report: {}, findings: [], hybrid: scenarios('passed') }
	};
	const app = express();
	app.use((request, _response, next) => { request.auth = { userId: request.get('x-user') }; next(); });
	createMatrixRoutes({ matrix: { get: async id => runs[id] }, loadSession: async id => sessions[id], onError: (error, response) => response.status(500).json({ error: String(error) }) })(app);
	const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
	t.after(() => server.close());
	const base = `http://127.0.0.1:${server.address().port}`;

	const response = await fetch(`${base}/api/matrix-runs/m1/comparison`, { headers: { 'x-user': 'u1' } });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.summary.browsersRun, 2, 'a session owned by someone else is left out');
	assert.equal(body.rows[0].differs, true);
	assert.equal(body.rows[0].cells.b.outcome, 'failed');

	assert.equal((await fetch(`${base}/api/matrix-runs/m1/comparison`, { headers: { 'x-user': 'intruder' } })).status, 404);
});
