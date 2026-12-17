import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNetworkRuntimeIssueStatusRoutes } from './issueStatusApi.js';
import { NETWORK_RUNTIME_ISSUE_STATUSES, NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT } from '../../public/networkRuntimeIssueStatuses.js';

function harness({ session, commit = async () => {} } = {}) {
	const app = { handlers: {}, patch(path, handler) { this.handlers[path] = handler; } };
	const services = {
		runs: {
			get: async id => (session && id === session.id) ? session : undefined,
			commit
		}
	};
	const errors = [];
	createNetworkRuntimeIssueStatusRoutes({ services, onError: e => errors.push(e) })(app);
	const request = (params, body) => ({ params, body });
	const responder = () => {
		const state = { statusCode: 200, payload: null };
		return {
			state,
			status(code) { state.statusCode = code; return this; },
			json(payload) { state.payload = payload; return this; }
		};
	};
	return { app, request, responder, errors };
}

const baseSession = () => ({
	id: 's-1',
	domIntelPhaseReports: {
		networkRuntime: [
			{ status: 'completed', steps: [{}], issues: [{ id: 'nr-abc', fingerprint: 'abc', category: 'console-error', severity: 'low' }] }
		]
	}
});

test('#24430: vocabulary is shared and frozen', () => {
	assert.deepEqual([...NETWORK_RUNTIME_ISSUE_STATUSES], ['open', 'fixed', 'ignored', 'requires_revalidation']);
	assert.equal(NETWORK_RUNTIME_ISSUE_STATUS_DEFAULT, 'open');
});

test('#24430: PATCH sets status, persists via commit, returns previous', async () => {
	const session = baseSession();
	const commits = [];
	const { app, request, responder } = harness({ session, commit: async (s, type, payload) => { commits.push({ s, type, payload }); } });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 's-1', issueId: 'nr-abc' }, { status: 'fixed' }), res
	);
	assert.equal(res.state.statusCode, 200);
	assert.deepEqual(res.state.payload, { issueId: 'nr-abc', status: 'fixed', previous: 'open' });
	assert.equal(session.networkRuntimeIssueStatuses['nr-abc'], 'fixed');
	assert.equal(commits.length, 1);
	assert.equal(commits[0].type, 'network-runtime-issue-status');
	assert.equal(commits[0].payload.issueId, 'nr-abc');
});

test('#24430: unknown session → 404', async () => {
	const { app, request, responder } = harness({ session: baseSession() });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 'nope', issueId: 'nr-abc' }, { status: 'fixed' }), res
	);
	assert.equal(res.state.statusCode, 404);
});

test('#24430: session without networkRuntime cycles → honest 404, never fabricated', async () => {
	const { app, request, responder } = harness({ session: { id: 's-2' } });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 's-2', issueId: 'nr-abc' }, { status: 'fixed' }), res
	);
	assert.equal(res.state.statusCode, 404);
	assert.match(res.state.payload.error, /No network-runtime issues recorded/);
});

test('#24430: unknown issue id → 404', async () => {
	const { app, request, responder } = harness({ session: baseSession() });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 's-1', issueId: 'nr-not-there' }, { status: 'fixed' }), res
	);
	assert.equal(res.state.statusCode, 404);
	assert.match(res.state.payload.error, /No such network-runtime issue/);
});

test('#24430: invalid status value → 422 listing the vocabulary', async () => {
	const { app, request, responder } = harness({ session: baseSession() });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 's-1', issueId: 'nr-abc' }, { status: 'done' }), res
	);
	assert.equal(res.state.statusCode, 422);
	assert.match(res.state.payload.error, /open, fixed, ignored, requires_revalidation/);
});

test('#24430: commit conflict → 409 and status not claimed', async () => {
	const session = baseSession();
	const { app, request, responder } = harness({ session, commit: async () => { throw new Error('version conflict'); } });
	const res = responder();
	await app.handlers['/api/sessions/:id/network-runtime/issues/:issueId/status'](
		request({ id: 's-1', issueId: 'nr-abc' }, { status: 'ignored' }), res
	);
	assert.equal(res.state.statusCode, 409);
	// The local mutation happened before commit — the production store
	// RESTORES the snapshot on conflict; this harness asserts the honest
	// error path only.
	assert.match(res.state.payload.error, /retry the status change/i);
});
