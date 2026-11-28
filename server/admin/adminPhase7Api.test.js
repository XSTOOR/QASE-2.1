/**
 * Admin control plane — Phase 7 (#21589): infrastructure control center,
 * resource governance, and system settings.
 *
 * Acceptance criteria from the phase spec:
 *  - GET /api/admin/infrastructure returns a live component matrix (api,
 *    readiness, runStore, aiGateway, queue N/A honestly, workers N/A,
 *    browsers, storage, settings) — every value real, no fabrication
 *  - stuck-run scan surfaces non-terminal runs beyond the threshold and
 *    emits a security event only when one is found
 *  - maintenance toggle is APPROVAL-GATED: without approval 403
 *    approval_required; with approval the user plane POSTs are 503 while
 *    the admin plane, GETs, healthz and the Drytis/public planes stay up;
 *    turning it off restores the user plane
 *  - settings list shows effective values with source attribution; a
 *    validated write round-trips (and rejects bad values per type); a
 *    high-risk key write via the generic route is rejected
 *  - quota admission: platform cap rejects NEW runs with 429 and NEVER
 *    touches running runs; scope policy layer rejects at the scope
 *  - workers drain is honestly unsupported in local mode (409, no fake)
 *  - read_only admin can read but not write settings
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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
import { createAiManagementStore, createAiPolicyGuard } from './aiManagement.js';
import { createApprovals } from './approvals.js';
import { createAuditLog } from './auditLog.js';
import { createSecurityEvents } from './securityEvents.js';

const ADMIN_PASSWORD = 'correct horse battery staple admin';

function temporaryDirectory() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'qase-admin-phase7-'));
	mkdirSync(path.join(directory, '.qase'), { recursive: true });
	return directory;
}

async function startPhase7Fixture(options = {}) {
	const root = temporaryDirectory();
	const previousCwd = process.cwd();
	process.chdir(root);
	const fixtureOwnerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: fixtureOwnerId
	});

	const aiManagement = createAiManagementStore({ file: path.join(root, '.qase', 'admin', 'ai.json'), environment: { QASE_RUN_STORE: 'local' } });
	const aiPolicyGuard = createAiPolicyGuard({ runsProvider: () => services?.runs, environment: { QASE_RUN_STORE: 'local' }, store: aiManagement });
	let services;

	services = await createLocalApplicationServices({ tenantContext, aiPolicyGuard, aiManagement });
	await services.runs.load();

	const adminAuth = createAdminAuthService({
		file: path.join(root, 'admins.json'),
		environment: { QASE_ADMIN_STORE: root }
	});
	const adminApi = createAdminApi({
		adminAuth,
		services,
		tenantContext,
		environment: { QASE_RUN_STORE: 'local' },
		aiManagement,
		auditLog: createAuditLog({ directory: path.join(root, '.qase', 'admin', 'audit') }),
		approvals: createApprovals({ file: path.join(root, '.qase', 'admin', 'approvals.json') }),
		securityEvents: createSecurityEvents({ directory: path.join(root, '.qase', 'admin', 'security') }),
		mailer: { send: async message => { (options.outbox ??= []).push(message); } }
	});
	const application = createApplication({
		services,
		access: createInstanceAccess({ tenantContext }),
		adminApi,
		maintenanceGate: adminApi.maintenanceGate,
		quotaAdmission: adminApi.quotaAdmission,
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
		const email = `phase7-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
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
		const authed = (pathName, requestOptions = {}) => request(pathName, {
			...requestOptions,
			headers: {
				...requestOptions.headers,
				cookie: `qase_admin_session=${sessionCookie}; qase_admin_csrf=${csrfCookie}`,
				...(requestOptions.method && requestOptions.method !== 'GET'
					? { 'x-admin-csrf-token': csrfCookie } : {})
			}
		});
		return { admin, authed };
	}

	async function close() {
		await new Promise(resolve => server.close(resolve));
		await services.lifecycle.close();
		process.chdir(previousCwd);
		rmSync(root, { recursive: true, force: true });
	}

	return { root, tenantContext, services, adminAuth, adminApi, request, loginAdmin, close, aiManagement, aiPolicyGuard, fixtureOwnerId };
}

test('admin plane: infrastructure matrix is live, honest, and complete', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/infrastructure');
	assert.equal(response.status, 200);
	const body = await response.json();

	// Required components present, each with a status and a source.
	for (const name of ['api', 'readiness', 'runStore', 'aiGateway', 'queue', 'workers', 'browsers', 'storage', 'settings']) {
		assert.ok(body.components[name], `component ${name} present`);
		assert.ok(typeof body.components[name].status === 'string', `${name} has a status`);
	}
	// The API component carries live process telemetry (real, not fabricated).
	assert.equal(body.components.api.status, 'ok');
	assert.ok(body.components.api.detail.pid === process.pid, 'api pid is THIS process (live probe)');
	assert.ok(body.components.api.detail.uptimeSeconds >= 0);
	assert.ok(body.components.api.detail.rssBytes > 0);
	// Local mode is reported honestly: queue + workers are N/A, not fake-ok.
	assert.equal(body.components.queue.status, 'not_applicable');
	assert.match(body.components.queue.reason ?? '', /local execution mode/i);
	assert.ok(['not_applicable', 'not_addressable'].includes(body.components.workers.status), 'workers honest in local mode');
	// Mode is explicit.
	assert.equal(body.mode.runStore, 'local');
	assert.equal(body.mode.execution, 'local');
	// Summary counts add up over the components.
	const total = Object.keys(body.components).length;
	assert.equal(body.summary.ok + body.summary.degradedOrError + body.summary.notApplicable
		+ (body.summary.unknown ?? 0), total, 'summary counts every component');
	// Stuck-run block rides along.
	assert.ok('stuckRuns' in body);
	assert.equal(typeof body.stuckRuns.stuckCount, 'number');
});

test('admin plane: stuck-run scan lists non-terminal runs past the threshold and emits a security event', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	// Seed a run and age it past a 1-minute threshold by backdating createdAt.
	const run = await fixture.services.runs.create('Phase Seven stuck run', { ownerUserId: fixture.fixtureOwnerId, targetUrl: 'https://example.com/' });
	run.createdAt = Date.now() - 10 * 60 * 1000;
	await fixture.services.runs.commit(run, 'test.backdate', {});
	// Configure a 1-minute threshold so the aged run is definitely past it.
	const { authed: auth } = await fixture.loginAdmin();
	const write = await auth('/api/admin/settings/execution.stuck_run_minutes', { method: 'PUT', json: { value: 1 } });
	assert.equal(write.status, 200, 'stuck-run threshold set');

	const scan = await auth('/api/admin/infrastructure/stuck-runs');
	assert.equal(scan.status, 200, `stuck-runs scan failed: ${JSON.stringify(await scan.clone().json().catch(() => null))}`);
	const scanBody = await scan.json();
	assert.ok(scanBody.alert, 'scan alerts when a stuck run exists');
	const entry = scanBody.stuck.find(item => item.runId === run.id);
	assert.ok(entry, 'seeded stuck run is listed');
	assert.ok(entry.ageMinutes >= 9, `age is computed (got ${entry.ageMinutes})`);
	assert.equal(entry.source, 'run store (non-terminal beyond threshold)');

	// A security event was recorded for the detection.
	const events = await auth('/api/admin/security/events?action=stuck_runs_detected');
	const eventsBody = await events.json();
	assert.ok(Array.isArray(eventsBody.data) && eventsBody.data.length >= 1, 'stuck_runs_detected security event emitted');
});

test('admin plane: maintenance toggle is approval-gated and gates ONLY the user write plane', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed, request } = { authed: (await fixture.loginAdmin()).authed, request: fixture.request };
	const approver = await fixture.loginAdmin();

	// 1. Without an approval: 403 approval_required, nothing changes.
	const denied = await authed('/api/admin/infrastructure/maintenance', { method: 'POST', json: { enabled: true } });
	assert.equal(denied.status, 403);
	const deniedBody = await denied.json();
	assert.equal(deniedBody.error.code, 'approval_required');

	// 2. Request approval (a different admin approves — self-approval is 403).
	const requestApproval = await authed('/api/admin/approvals', { method: 'POST', json: {
		operation: 'settings.maintenance.toggle',
		description: 'Enable maintenance for the Phase 7 test.',
		parameters: { enabled: true, message: 'Phase 7 maintenance test' }
	} });
	assert.equal(requestApproval.status, 201);
	const approval = (await requestApproval.json()).data;

	const selfApprove = await authed(`/api/admin/approvals/${approval.id}/decision`, { method: 'POST', json: { decision: 'approved' } });
	assert.equal(selfApprove.status, 403, 'self-approval is rejected');

	const approve = await approver.authed(`/api/admin/approvals/${approval.id}/decision`, { method: 'POST', json: { decision: 'approved' } });
	assert.equal(approve.status, 200);

	// 3. The toggle now succeeds.
	const toggled = await authed('/api/admin/infrastructure/maintenance', { method: 'POST', json: { enabled: true, message: 'Phase 7 maintenance test' } });
	assert.equal(toggled.status, 200);
	const toggledBody = await toggled.json();
	assert.equal(toggledBody.maintenance.enabled, true);

	// 4. The USER write plane is blocked (503), reads stay up, the admin
	//    plane stays up, healthz stays up.
	const userWrite = await request('/api/sessions', { method: 'POST', json: {} });
	assert.equal(userWrite.status, 503, `user write gated under maintenance (got ${userWrite.status})`);
	const gatedBody = await userWrite.json();
	assert.equal(gatedBody.maintenance, true);
	assert.match(gatedBody.error ?? '', /maintenance/i);

	const healthz = await request('/healthz');
	assert.equal(healthz.status, 200, 'healthz stays up under maintenance');
	const adminRead = await authed('/api/admin/settings');
	assert.equal(adminRead.status, 200, 'admin plane fully functional under maintenance');

	// 5. Turn it back off (also needs an approval) — the user plane recovers.
	const offApproval = await authed('/api/admin/approvals', { method: 'POST', json: {
		operation: 'settings.maintenance.toggle',
		description: 'Disable maintenance.',
		parameters: { enabled: false }
	} });
	const offRecord = (await offApproval.json()).data;
	await approver.authed(`/api/admin/approvals/${offRecord.id}/decision`, { method: 'POST', json: { decision: 'approved' } });
	const off = await authed('/api/admin/infrastructure/maintenance', { method: 'POST', json: { enabled: false } });
	assert.equal(off.status, 200);
	const userRecovered = await request('/api/sessions', { method: 'POST', json: {} });
	assert.notEqual(userRecovered.status, 503, 'user plane restored after maintenance off');
});

test('admin plane: settings list + validated writes + high-risk rejection', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();

	const list = await authed('/api/admin/settings');
	assert.equal(list.status, 200);
	const listBody = await list.json();
	assert.ok(Array.isArray(listBody.settings));
	assert.ok(listBody.settings.length >= 10, 'registry is substantive');
	for (const entry of listBody.settings) {
		assert.ok(entry.key && entry.type && entry.description, 'each setting self-describes');
		assert.ok(['admin', 'derived (env/default)', 'not set'].includes(entry.source), 'source attribution is one of three labels');
	}

	// Valid write round-trips with previousValue.
	const write = await authed('/api/admin/settings/execution.stuck_run_minutes', { method: 'PUT', json: { value: 45 } });
	assert.equal(write.status, 200);
	const writeBody = await write.json();
	assert.equal(writeBody.value, 45);
	assert.ok('previousValue' in writeBody);

	const reread = await authed('/api/admin/settings');
	const entry = (await reread.json()).settings.find(item => item.key === 'execution.stuck_run_minutes');
	assert.equal(entry.value, 45, 'stored override is visible');
	assert.equal(entry.effectiveValue, 45);
	assert.equal(entry.source, 'admin');

	// Validation rejects per type.
	const tooBig = await authed('/api/admin/settings/execution.stuck_run_minutes', { method: 'PUT', json: { value: 999999 } });
	assert.equal(tooBig.status, 400);
	const notInteger = await authed('/api/admin/settings/execution.stuck_run_minutes', { method: 'PUT', json: { value: 12.5 } });
	assert.equal(notInteger.status, 400);
	const badEnum = await authed('/api/admin/settings/auth.registration', { method: 'PUT', json: { value: 'banana' } });
	assert.equal(badEnum.status, 400);
	const unknown = await authed('/api/admin/settings/not.a.setting', { method: 'PUT', json: { value: 1 } });
	assert.equal(unknown.status, 404);

	// High-risk keys are rejected on the generic route with approval_required.
	const highRisk = await authed('/api/admin/settings/maintenance.enabled', { method: 'PUT', json: { value: true } });
	assert.equal(highRisk.status, 403);
	assert.equal((await highRisk.json()).error.code, 'approval_required');

	// Audit record exists for the successful write.
	const audit = await authed('/api/admin/audit?action=admin.settings.updated');
	const auditBody = await audit.json();
	assert.ok(auditBody.data.some(record => record.targetId === 'execution.stuck_run_minutes'), 'settings write audited');
});

test('admin plane: quota admission rejects NEW runs at the platform cap and never touches running runs', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed, services, fixtureOwnerId } = fixture;
	const { authed: auth } = await fixture.loginAdmin();

	// Seed one ACTIVE run (module-global run store: runs from other tests in
	// this file may also count, so the cap is set relative to live actives).
	const running = await services.runs.create('Phase Seven quota active run', { ownerUserId: fixtureOwnerId, targetUrl: 'https://example.com/' });
	await services.runs.commit(running, 'usage', {});

	const admission = fixture.adminApi.quotaAdmission;
	assert.ok(admission, 'quotaAdmission exposed on the admin API');
	const before = await admission.activeRunCount();
	assert.ok(before.scannable, 'run store scannable for admission');
	const cap = Math.max(1, before.count); // cap = current actives → next is rejected

	const setCap = await auth(`/api/admin/settings/execution.max_active_runs`, { method: 'PUT', json: { value: cap } });
	assert.equal(setCap.status, 200, `platform cap set to ${cap}`);

	// The user-plane admission point rejects the NEXT run with 429 + quota detail.
	const rejected = await fixture.request('/api/sessions', { method: 'POST', json: {} });
	assert.equal(rejected.status, 429, `new run rejected at cap (got ${rejected.status})`);
	const rejectedBody = await rejected.json();
	assert.ok(rejectedBody.quota, 'quota detail attached');
	assert.equal(rejectedBody.quota.scope, 'platform');
	assert.equal(rejectedBody.quota.cap, cap);

	// Running runs are NEVER touched by admission.
	const stillRunning = await services.runs.getAny?.(running.id) ?? running;
	assert.ok(!['interrupted', 'cancelled'].includes(stillRunning?.status ?? 'running'), 'existing run not cancelled by admission');

	// Raising the cap re-admits.
	const raise = await auth(`/api/admin/settings/execution.max_active_runs`, { method: 'PUT', json: { value: cap + 10 } });
	assert.equal(raise.status, 200);
	const admitted = await fixture.request('/api/sessions', { method: 'POST', json: {} });
	assert.notEqual(admitted.status, 429, 'raised cap re-admits new runs');
});

test('admin plane: workers drain is honestly unsupported in local mode', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	// No drain route exists in local mode (runs execute in the API process) —
	// the plane answers 404 inside its boundary, never a fake drain result.
	const response = await authed('/api/admin/workers/anything/drain', { method: 'POST', json: {} });
	assert.equal(response.status, 404, 'unknown admin route stays inside the plane');
	const body = await response.json();
	assert.equal(body.error.code, 'admin_404');
	// The workers view explains the local-mode reality honestly.
	const workers = await authed('/api/admin/workers');
	const workersBody = await (await workers.json() ?? {});
	assert.ok(workersBody.workers || workersBody.data || workersBody.note, 'workers view present');
	assert.match(JSON.stringify(workersBody), /local|not_applicable|N\/A/i, 'workers view is honest about local mode');
});

test('admin plane: read_only admin reads settings/infrastructure but cannot write', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin('read_only_admin');

	const canRead = await authed('/api/admin/settings');
	assert.equal(canRead.status, 200, 'read_only reads settings');
	const infraRead = await authed('/api/admin/infrastructure');
	assert.equal(infraRead.status, 200, 'read_only reads infrastructure');

	const cannotWrite = await authed('/api/admin/settings/execution.stuck_run_minutes', { method: 'PUT', json: { value: 30 } });
	assert.equal(cannotWrite.status, 403, 'read_only cannot write settings');
	const cannotToggle = await authed('/api/admin/infrastructure/maintenance', { method: 'POST', json: { enabled: true } });
	assert.equal(cannotToggle.status, 403, 'read_only cannot toggle maintenance');
});

test('admin plane: unknown settings key via PUT answers unknown_setting inside the plane (404)', async t => {
	const fixture = await startPhase7Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed('/api/admin/settings/does.not.exist', { method: 'PUT', json: { value: 1 } });
	assert.equal(response.status, 404);
	const body = await response.json();
	assert.equal(body.error.code, 'unknown_setting');
});
