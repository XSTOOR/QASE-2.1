/**
 * Unified interaction engine — API route tests (#25073 Phase 1).
 * Express-style fake app. Run: node --test server/interaction/api.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInteractionRoutes } from './api.js';
import { createInteractionStorage } from './storage.js';

function fakeApp() {
	const routes = {};
	const app = {
		get: (path, handler) => { routes[`GET ${path}`] = handler; }
	};
	return { app, routes };
}

function fakeRequest(overrides = {}) {
	return {
		params: {},
		query: {},
		auth: { userId: 'u1', role: 'viewer' },
		...overrides
	};
}

function fakeResponse() {
	const state = { code: 200, headers: {}, body: null };
	return {
		status(code) { state.code = code; return this; },
		set(name, value) { state.headers[name] = value; return this; },
		json(body) { state.body = body; return this; },
		__state: state
	};
}

function lastStatus(response) { return response.__state.code; }
function lastBody(response) { return response.__state.body; }
function lastHeaders(response) { return response.__state.headers; }

test('401 without authentication', async () => {
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage: createInteractionStorage({ runStore: { commit: () => {} } }) })(app);
	const response = fakeResponse();
	await routes['GET /api/interactions'](fakeRequest({ auth: null }), response);
	assert.equal(lastStatus(response), 401);
});

test('403 for disallowed roles', async () => {
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage: createInteractionStorage({ runStore: { commit: () => {} } }) })(app);
	const response = fakeResponse();
	await routes['GET /api/interactions'](fakeRequest({ auth: { userId: 'u1', role: 'guest' } }), response);
	assert.equal(lastStatus(response), 403);
	assert.equal(lastBody(response).code, 'INTERACTION_FORBIDDEN');
});

test('503 honest unavailability when storage is absent', async () => {
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage: null })(app);
	const response = fakeResponse();
	await routes['GET /api/interactions'](fakeRequest(), response);
	assert.equal(lastStatus(response), 503);
	assert.equal(lastBody(response).code, 'INTERACTION_UNAVAILABLE');
});

test('empty state is honest (executed:false with reason)', async () => {
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage: createInteractionStorage({ runStore: { commit: () => {} } }) })(app);
	const response = fakeResponse();
	await routes['GET /api/interactions'](fakeRequest(), response);
	assert.equal(lastStatus(response), 200);
	assert.equal(lastBody(response).executed, false);
	assert.equal(lastBody(response).count, 0);
	assert.match(lastBody(response).reason, /No interaction runs have been stored yet/);
	assert.equal(lastHeaders(response)['Cache-Control'], 'no-store');
});

test('stored runs list with stats', async () => {
	const storage = createInteractionStorage({ runStore: { commit: () => {} } });
	storage.save({ session: { id: 'r1' }, report: { interactionRunId: 'ir-1', runId: 'r1', status: 'completed', steps: [] } });
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage })(app);
	const response = fakeResponse();
	await routes['GET /api/interactions'](fakeRequest(), response);
	assert.equal(lastBody(response).executed, true);
	assert.equal(lastBody(response).count, 1);
	assert.equal(lastBody(response).runs[0].interactionRunId, 'ir-1');
	assert.equal(lastBody(response).stats.backend, 'local');
});

test('404 honest for an unknown run; detail and steps endpoints', async () => {
	const storage = createInteractionStorage({ runStore: { commit: () => {} } });
	storage.save({
		session: { id: 'r1' },
		report: {
			interactionRunId: 'ir-1', runId: 'r1', status: 'completed',
			steps: [
				{ stepId: 'a', status: 'Passed' },
				{ stepId: 'b', status: 'Refused' }
			]
		}
	});
	const { app, routes } = fakeApp();
	createInteractionRoutes({ storage })(app);

	const missing = fakeResponse();
	await routes['GET /api/interactions/:interactionRunId'](fakeRequest({ params: { interactionRunId: 'nope' } }), missing);
	assert.equal(lastStatus(missing), 404);
	assert.equal(lastBody(missing).code, 'INTERACTION_RUN_NOT_FOUND');

	const detail = fakeResponse();
	await routes['GET /api/interactions/:interactionRunId'](fakeRequest({ params: { interactionRunId: 'ir-1' } }), detail);
	assert.equal(lastBody(detail).executed, true);
	assert.equal(lastBody(detail).report.interactionRunId, 'ir-1');

	const steps = fakeResponse();
	await routes['GET /api/interactions/:interactionRunId/steps'](fakeRequest({
		params: { interactionRunId: 'ir-1' },
		query: { status: 'Refused' }
	}), steps);
	assert.equal(lastBody(steps).total, 1);
	assert.equal(lastBody(steps).steps[0].stepId, 'b');
	assert.equal(lastBody(steps).unfilteredTotal, 2);

	const paged = fakeResponse();
	await routes['GET /api/interactions/:interactionRunId/steps'](fakeRequest({
		params: { interactionRunId: 'ir-1' },
		query: { page: '1', pageSize: '1' }
	}), paged);
	assert.equal(lastBody(paged).steps.length, 1);
	assert.equal(lastBody(paged).page, 1);
	assert.equal(lastBody(paged).pageSize, 1);
});
