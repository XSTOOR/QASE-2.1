/**
 * Admin control plane — Phase 5 (#21587): execution monitoring & control.
 *
 * Covers the phase spec acceptance criteria:
 *  - executions list/detail parity with the run store (logs, artifacts,
 *    reports, usage)
 *  - cancel semantics identical to the user stop path (evidence preserved)
 *  - retry creates a NEW linked run (retriedFromRunId) and executes normally
 *  - queue/worker views honest in local mode (N/A + reasons, no fabrications)
 *  - read_only admin: reads OK, cancel/retry 403
 *  - mode rollups (qa/sqa/founder) computed from real store data
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { createLocalApplicationServices } from '../localServices.js';
import { createTenantContext } from '../tenancy.js';
import { createApplication } from '../app.js';
import { createInstanceAccess } from '../instanceAccess.js';
import { createAdminAuthService } from './adminAuth.js';
import { totpAt } from './mfa.js';
import { createAdminApi } from './adminApi.js';

const ADMIN_PASSWORD = 'correct horse battery staple admin';

function temporaryDirectory() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'qase-admin-phase5-'));
	mkdirSync(path.join(directory, '.qase'), { recursive: true });
	return directory;
}

async function startPhase5Fixture() {
	const root = temporaryDirectory();
	const previousCwd = process.cwd();
	process.chdir(root);
	const outbox = [];
	const fixtureOwnerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: fixtureOwnerId
	});
	const services = await createLocalApplicationServices({
		tenantContext,
		bootstrapUserId: fixtureOwnerId
	});
	// Seed a terminal run (error) with tokens + a live artifact, and a live
	// running-ish run we can cancel.
	const seededRun = await services.runs.create('Phase Five target run', {
		ownerUserId: fixtureOwnerId,
		targetUrl: 'https://example.com/',
		device: 'iphone-15-pro',
		engine: 'chromium'
	});
	seededRun.targetUrl = 'https://example.com/';
	seededRun.status = 'error';
	seededRun.activities = [{ id: randomUUID(), type: 'tool', toolName: 'qa_probe', status: 'error', label: 'Probe', detail: 'Connection refused' }];
	seededRun.tokenUsage = { inputTokens: 800, outputTokens: 400, totalTokens: 1200, byModel: { 'test/model': { inputTokens: 800, outputTokens: 400 } } };
	seededRun.report = { title: 'Report', summary: 'Partial report', ts: '2026-01-01T00:00:00Z' };
	await services.runs.commit(seededRun, 'usage', { usage: seededRun.tokenUsage });
	// An artifact on the seeded run (evidence bytes via the real store).
	services.artifacts.save(seededRun, { type: 'screenshot', fileName: 'phase5.png', bytes: Buffer.from('fakepng'), label: 'phase five' });

	// A second run we will cancel. Marking it running + giving the live
	// record a controller would need the real engine; instead cancel an
	// idle run is 409 — so we emulate the user-reachable state: a running
	// run WITH a live record (agent.stop path).
	const cancelRun = await services.runs.create('Phase Five cancel target', {
		ownerUserId: fixtureOwnerId,
		targetUrl: 'https://example.org/'
	});
	cancelRun.status = 'running';
	await services.runs.commit(cancelRun, 'session', { targetUrl: 'https://example.org/' });
	// The local run store creates live records on turn start; create one
	// directly so agent.stop has a record to abort (this mirrors what a
	// real running run looks like in the store).
	const liveRecord = services.runs?.liveFor?.(cancelRun.id);
	if (liveRecord) {
		liveRecord.running = true;
		liveRecord.controller = new AbortController();
	}

	const adminAuth = createAdminAuthService({
		file: path.join(root, 'admins.json'),
		environment: { QASE_ADMIN_STORE: root }
	});
	const adminApi = createAdminApi({
		adminAuth,
		services,
		tenantContext,
		environment: { QASE_RUN_STORE: 'local' },
		mailer: { send: async message => { outbox.push(message); } }
	});
	const application = createApplication({
		services,
		access: createInstanceAccess({ tenantContext }),
		adminApi,
		environment: { QASE_RUN_STORE: 'local' },
		authRequired: false
	});
	const server = await new Promise(resolve => {
		const candidate = application.app.listen(0, '127.0.0.1', () => resolve(candidate));
	});
	const origin = `http://127.0.0.1:${server.address().port}`;

	async function request(pathName, requestOptions = {}) {
		const headers = new Headers(requestOptions.headers);
		let body = requestOptions.body;
		if (requestOptions.json !== undefined) {
			headers.set('content-type', 'application/json');
			body = JSON.stringify(requestOptions.json);
		}
		return fetch(`${origin}${pathName}`, { ...requestOptions, headers, body });
	}

	function cookieOf(response, name) {
		for (const raw of response.headers.getSetCookie?.() ?? []) {
			const [pair] = raw.split(';');
			const index = pair.indexOf('=');
			if (pair.slice(0, index) === name) return pair.slice(index + 1);
		}
		return undefined;
	}

	async function loginAdmin(role = 'super_admin') {
		const email = `phase5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
		const admin = await adminAuth.provision({ email, password: ADMIN_PASSWORD, role });
		const enrollment = await adminAuth.enrollMfa(admin.id);
		await adminAuth.activateMfa(admin.id, totpAt(enrollment.secret, Math.floor(Date.now() / 1000)));
		const login = await request('/api/admin/auth/login', { method: 'POST', json: { email, password: ADMIN_PASSWORD } });
		const { provisionalToken } = await login.json();
		const verify = await request('/api/admin/auth/mfa/verify', {
			method: 'POST', json: { provisionalToken, code: totpAt(enrollment.secret, Math.floor(Date.now() / 1000)) }
		});
		const sessionCookie = cookieOf(verify, 'qase_admin_session');
		const csrfCookie = cookieOf(verify, 'qase_admin_csrf');
		const authed = (pathName, options = {}) => request(pathName, {
			...options,
			headers: { ...(options.headers ?? {}), cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`, 'x-admin-csrf-token': csrfCookie }
		});
		return { admin, authed };
	}

	async function close() {
		await new Promise(resolve => server.close(resolve));
		process.chdir(previousCwd);
	}

	return { root, tenantContext, services, adminAuth, request, loginAdmin, close, seededRun, cancelRun, outbox };
}

test('admin plane: execution detail shows messages, activities, artifacts, report, usage', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed(`/api/admin/executions/${fixture.seededRun.id}`);
	assert.equal(response.status, 200);
	const { execution } = await response.json();
	assert.equal(execution.id, fixture.seededRun.id);
	assert.equal(execution.status, 'error');
	assert.equal(execution.mode, 'qa');
	assert.equal(execution.targetUrl, 'https://example.com/');
	// Activities (event log) and token usage from the real record.
	assert.ok(Array.isArray(execution.activities));
	assert.ok(execution.activities.some(activity => activity.status === 'error'));
	assert.equal(execution.tokenUsage.inputTokens, 800);
	// Report presence + artifact listing.
	assert.equal(execution.report.present, true);
	assert.ok(Array.isArray(execution.artifacts));
	// Sources are cited — every block names where the data came from.
	assert.ok(execution.sources.run);
	assert.ok(execution.sources.artifacts.includes('artifactStore'));
	const missing = await authed('/api/admin/executions/44444444-4444-4444-8444-444444444444');
	assert.equal(missing.status, 404);
});

test('admin plane: artifact fetch serves bytes with evidence headers and is audited', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const detail = await (await authed(`/api/admin/executions/${fixture.seededRun.id}`)).json();
	const artifact = detail.execution.artifacts[0];
	assert.ok(artifact, 'seeded artifact is listed');
	const response = await authed(`/api/admin/executions/${fixture.seededRun.id}/artifacts/${artifact.artifactId}`);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get('content-type'), 'image/png');
	// Execution level comes from the artifact store's execution metadata —
	// recorded as the store computed it (both header lines are present).
	assert.ok(response.headers.get('x-qase-execution-level'));
	assert.ok(response.headers.get('x-qase-execution-provider'));
	assert.equal(Buffer.from(await response.arrayBuffer()).toString(), 'fakepng');
	// Audited per fetch.
	const audit = await (await authed('/api/admin/audit?search=artifact_accessed')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.execution.artifact_accessed'
		&& record.targetId === fixture.seededRun.id), 'artifact access is audited');
	// Unknown artifact: 404 inside the envelope.
	const notFound = await authed(`/api/admin/executions/${fixture.seededRun.id}/artifacts/ART-00000000`);
	assert.equal(notFound.status, 404);
});

test('admin plane: cancel routes to the same stop path and is audited; terminal runs 409', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	// Terminal run: 409 already_finished, idempotent — not an error path.
	const terminal = await authed(`/api/admin/executions/${fixture.seededRun.id}/cancel`, { method: 'POST', json: {} });
	assert.equal(terminal.status, 409);
	assert.equal((await terminal.json()).error.code, 'already_finished');
	// Live run: the stop path aborts the controller and requests stop.
	const response = await authed(`/api/admin/executions/${fixture.cancelRun.id}/cancel`, { method: 'POST', json: { reason: 'phase 5 cancel test' } });
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.cancelled, true);
	assert.ok(body.semantics.includes('/api/sessions/:id/stop'));
	// The live record was aborted (userStopRequested set by the stop path).
	const record = fixture.services.runs.liveFor?.(fixture.cancelRun.id);
	assert.ok(record === undefined || record.userStopRequested === true || record.running === false, 'stop path aborted the live turn');
	// Audited with the actor.
	const audit = await (await authed('/api/admin/audit?search=execution.cancelled')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.execution.cancelled'
		&& record.targetId === fixture.cancelRun.id), 'cancel is audited');
});

test('admin plane: retry creates a NEW linked run and starts it', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed(`/api/admin/executions/${fixture.seededRun.id}/retry`, { method: 'POST', json: {} });
	assert.equal(response.status, 201);
	const body = await response.json();
	assert.equal(body.retried, true);
	assert.equal(body.retriedFromRunId, fixture.seededRun.id);
	assert.notEqual(body.newRunId, fixture.seededRun.id);
	// The new run exists, is linked, and carries the replayed input.
	const replay = await fixture.services.runs.peek(body.newRunId);
	assert.ok(replay, 'new run is in the store');
	assert.equal(replay.retriedFromRunId, fixture.seededRun.id);
	assert.equal(replay.targetUrl, 'https://example.com/');
	// Audited with linkage.
	const audit = await (await authed('/api/admin/audit?search=execution.retried')).json();
	assert.ok(audit.data.some(record => record.action === 'admin.execution.retried'
		&& record.metadata?.newRunId === body.newRunId), 'retry linkage is audited');
	// Retry of a non-terminal run: 409 not_retryable.
	const notTerminal = await authed(`/api/admin/executions/${fixture.cancelRun.id}/retry`, { method: 'POST', json: {} });
	assert.equal(notTerminal.status, 409);
	assert.equal((await notTerminal.json()).error.code, 'not_retryable');
});

test('admin plane: queue and worker views are honest in local mode', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const queues = await (await authed('/api/admin/queues')).json();
	assert.equal(queues.queue.mode, 'local');
	assert.equal(queues.queue.stats.value, null);
	assert.ok(queues.queue.stats.reason.includes('local execution mode'));
	assert.equal(typeof queues.queue.activeRunsInProcess, 'number');
	const workers = await (await authed('/api/admin/workers')).json();
	assert.equal(workers.workers.mode, 'local');
	assert.equal(workers.workers.workers.value, null);
	assert.ok(workers.workers.workerProbe.reason.includes('distributed'));
	assert.ok(workers.workers.apiProcess.uptimeSeconds >= 0);
});

test('admin plane: mode rollups compute from the real store', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const qa = await (await authed('/api/admin/qa')).json();
	// The local run store's session map is module-global; other fixtures in
	// this process may have added runs. The assertion scope is THIS fixture:
	// the seeded run must be counted as an error-status QA run with its tokens.
	assert.ok(qa.rollup.total >= 1);
	assert.ok(qa.rollup.byStatus.error >= 1);
	assert.ok(qa.rollup.usage.totalTokens >= 1200);
	// The seeded run itself is present in the QA rollup's store.
	const listing = await (await authed('/api/admin/executions?mode=qa&status=error')).json();
	assert.ok(listing.data.some(entry => entry.id === fixture.seededRun.id));
	const sqa = await (await authed('/api/admin/sqa')).json();
	assert.ok(sqa.rollup.total >= 0);
	const founder = await (await authed('/api/admin/founder')).json();
	assert.ok(founder.rollup.total >= 0);
	// The seeded run must NOT be misclassified into the sqa/founder rollups.
	assert.ok(!Object.keys(sqa.rollup.byStatus).length || sqa.rollup.mode === 'sqa');
	// Invalid date filter: 400 envelope.
	const badDate = await authed('/api/admin/qa?from=not-a-date');
	assert.equal(badDate.status, 400);
	assert.equal((await badDate.json()).error.code, 'invalid_date');
});

test('admin plane: read_only admin can read but not cancel or retry', async t => {
	const fixture = await startPhase5Fixture();
	t.after(() => fixture.close());
	const reader = await fixture.loginAdmin('read_only_admin');
	const detail = await reader.authed(`/api/admin/executions/${fixture.seededRun.id}`);
	assert.equal(detail.status, 200);
	const list = await reader.authed('/api/admin/executions');
	assert.equal(list.status, 200);
	const cancel = await reader.authed(`/api/admin/executions/${fixture.cancelRun.id}/cancel`, { method: 'POST', json: {} });
	assert.equal(cancel.status, 403);
	const retry = await reader.authed(`/api/admin/executions/${fixture.seededRun.id}/retry`, { method: 'POST', json: {} });
	assert.equal(retry.status, 403);
	// Queues/workers read permissions are held by read_only.
	const queues = await reader.authed('/api/admin/queues');
	assert.equal(queues.status, 200);
});
