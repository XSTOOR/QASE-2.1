'use strict';
/**
 * PHASE 09 #24368/#24369 — unit coverage for the Edge Dynamic DOM issue
 * status route: validation, honest 404s, additive session state, commit
 * path. Mirrors issueStatusApi.test.js (networkRuntime) conventions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createEdgeDynamicIssueStatusRoutes } from './issueStatusApi.js';

const makeServices = ({ commitImpl = async () => {} } = {}) => {
	const calls = { commit: [] };
	const session = {
		id: 'sess-1',
		domIntelPhaseReports: {
			edgeDynamic: [{
				subcategories: [{
					subcategoryId: 'css-transitions',
					routes: [{ cycleReport: { findings: [{ fingerprint: 'fp-1', severity: 'high' }] } }]
				}]
			}]
		}
	};
	return {
		calls,
		runs: {
			get: async id => (id === 'sess-1' ? session : null),
			commit: async (s, type, payload) => { calls.commit.push({ type, payload }); await commitImpl(s); return {}; }
		},
		session
	};
};

const patch = async (services, params, body) => {
	const handlers = {};
	const app = { patch: (path, handler) => { handlers[path] = handler; } };
	createEdgeDynamicIssueStatusRoutes({ services })(app);
	const request = { params, body, auth: { userId: 'u1' } };
	const sent = {};
	const response = {
		status: code => { sent.code = code; return response; },
		json: payload => { sent.payload = payload; return response; }
	};
	await handlers['/api/sessions/:id/edge-dynamic/issues/:findingId/status'](request, response);
	return sent;
};

test('valid status persists additively and answers 200 with previous', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-fp-1' }, { status: 'fixed' });
	assert.equal(sent.code, undefined); // 200 (json without status)
	assert.deepEqual(sent.payload, { findingId: 'edyn-fp-1', status: 'fixed', previous: 'open' });
	assert.equal(services.session.edgeDynIssueStatuses['edyn-fp-1'], 'fixed');
	assert.equal(services.calls.commit.length, 1);
	assert.equal(services.calls.commit[0].type, 'edge-dynamic-issue-status');
	assert.deepEqual(services.calls.commit[0].payload, { findingId: 'edyn-fp-1', status: 'fixed', previous: 'open' });
});

test('raw fingerprint ids resolve without the edyn- prefix too', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'sess-1', findingId: 'fp-1' }, { status: 'ignored' });
	assert.deepEqual(sent.payload, { findingId: 'fp-1', status: 'ignored', previous: 'open' });
});

test('unknown session → 404 honest reason', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'nope', findingId: 'edyn-fp-1' }, { status: 'fixed' });
	assert.equal(sent.code, 404);
	assert.match(sent.payload.error, /No such session/);
});

test('unknown finding → 404, never fabricated success', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-nope' }, { status: 'fixed' });
	assert.equal(sent.code, 404);
	assert.match(sent.payload.error, /No such Edge Dynamic DOM finding/);
});

test('session without edgeDynamic cycles → 404 honest reason', async () => {
	const services = makeServices();
	services.session.domIntelPhaseReports.edgeDynamic = [];
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-fp-1' }, { status: 'fixed' });
	assert.equal(sent.code, 404);
	assert.match(sent.payload.error, /No Edge Dynamic DOM findings recorded/);
});

test('invalid status → 422 listing the vocabulary', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-fp-1' }, { status: 'closed' });
	assert.equal(sent.code, 422);
	assert.match(sent.payload.error, /open, fixed, ignored, requires_revalidation/);
	assert.equal(services.calls.commit.length, 0);
});

test('commit conflict → 409 retry semantics (session snapshot restored upstream)', async () => {
	const services = makeServices({ commitImpl: async () => { throw new Error('version conflict'); } });
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-fp-1' }, { status: 'fixed' });
	assert.equal(sent.code, 409);
	assert.match(sent.payload.error, /retry the status change/);
});

test('requires_revalidation round-trips (the P4 panel status)', async () => {
	const services = makeServices();
	const sent = await patch(services, { id: 'sess-1', findingId: 'edyn-fp-1' }, { status: 'requires_revalidation' });
	assert.equal(sent.payload.status, 'requires_revalidation');
});
