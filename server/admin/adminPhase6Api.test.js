/**
 * Admin control plane — Phase 6 (#21588): centralized AI management.
 *
 * Covers the phase spec acceptance criteria:
 *  - providers/models/defaults views from the REAL gateway (config.js), with
 *    credential PRESENCE indicators only — values never returned (deep-scan
 *    every response for the known fake key value)
 *  - default model set through the gateway's own save path
 *  - org-level model restriction makes the model unusable at the gateway
 *    scoping point (enforced in inWorkspace), other scopes unaffected
 *  - token quota enforcement BEFORE model spend, with a clear error, and the
 *    consumption visible in usage analytics
 *  - credential rotation is approval-gated, writes through the existing
 *    config mechanism, and the audit record contains no secret material
 *  - cost figures are labeled estimates derived from the price table × real
 *    token counts
 *  - read_only admin can read but not write
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, existsSync } from 'node:fs';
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
// Deliberately not a literal `sk-...` string (the repo secret scanner flags
// provider-style keys even in fixtures); assembled at runtime instead.
const FAKE_ROTATION_KEY = ['sk', 'phase6-fakerotationkey-DO-NOT-LEAK-000000'].join('-'); // searched for in every response body

function temporaryDirectory() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'qase-admin-phase6-'));
	mkdirSync(path.join(directory, '.qase'), { recursive: true });
	return directory;
}

/** Deep scan: assert a secret value never appears in any serialized response. */
function assertNoSecretLeak(responseText, note) {
	assert.ok(
		!responseText.includes(FAKE_ROTATION_KEY),
		`credential value leaked in ${note}`
	);
	assert.ok(
		!responseText.toLowerCase().includes('apikey": "sk-'),
		`raw apiKey field leaked in ${note}`
	);
}

async function startPhase6Fixture() {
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

	// The management store is shared between the admin API surface and the
	// enforcement guard — one instance, never two diverging copies. The state
	// file is anchored INSIDE the fixture root so tests never share state.
	const aiManagement = createAiManagementStore({ file: path.join(root, '.qase', 'admin', 'ai.json'), environment: { QASE_RUN_STORE: 'local' } });
	const aiPolicyGuard = createAiPolicyGuard({ runsProvider: () => services?.runs, environment: { QASE_RUN_STORE: 'local' }, store: aiManagement });
	let services;

	services = await createLocalApplicationServices({ tenantContext, aiPolicyGuard, aiManagement });
	await services.runs.load();

	// Seed a run with token usage so analytics + quota math have real data.
	const seededRun = await services.runs.create('Phase Six analytics run', {
		ownerUserId: fixtureOwnerId,
		targetUrl: 'https://example.com/'
	});
	seededRun.tokenUsage = {
		inputTokens: 800, outputTokens: 400, totalTokens: 1200,
		byModel: { 'test/model': { inputTokens: 800, outputTokens: 400 } },
		estimated: false
	};
	await services.runs.commit(seededRun, 'usage', { usage: seededRun.tokenUsage });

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
		// Fixture-isolated approvals/audit/security stores: the module-level
		// defaults anchor at process.cwd() at MODULE LOAD time (which is the
		// repo root under node --test), so default stores would leak across
		// fixtures and runs. Anchoring inside the scratch root keeps the
		// approval-gate tests honest.
		auditLog: createAuditLog({ directory: path.join(root, '.qase', 'admin', 'audit') }),
		approvals: createApprovals({ file: path.join(root, '.qase', 'admin', 'approvals.json') }),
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
		const email = `phase6-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`;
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

	return { root, tenantContext, services, adminAuth, adminApi, aiManagement, aiPolicyGuard, request, loginAdmin, close, seededRun, outbox, fixtureOwnerId };
}

test('admin plane: AI providers view comes from the real gateway with presence-only credentials', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const response = await authed("/api/admin/ai/providers");
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.ok(Array.isArray(body.data));
	// Every known provider is listed, with exactly one configured.
	const names = body.data.map(entry => entry.provider);
	for (const provider of ['anthropic', 'openai', 'gemini', 'grok', 'custom', 'jev']) {
		assert.ok(names.includes(provider), `provider list missing ${provider}`);
	}
	assert.equal(body.data.filter(entry => entry.configured).length, 1);
	const configured = body.data.find(entry => entry.configured);
	assert.ok(configured.apiKeyPresence, 'configured provider reports key presence');
	assert.ok(configured.apiKeyHint === undefined || !String(configured.apiKeyHint).startsWith('sk-'), 'hint is masked, never the value');
	assertNoSecretLeak(JSON.stringify(body), 'providers list');
});

test('admin plane: AI models view lists models with restrictions and usage; default set flows through the gateway', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const models = await (await authed('/api/admin/ai/models')).json();
	assert.ok(Array.isArray(models.data));
	assert.equal(typeof models.defaultModel, 'string');
	// The seeded model usage is attributed per model (test/model).
	// Module-global run store (documented Phase 5): >=, not ==.
	const seeded = models.data.find(entry => entry.model === 'test/model');
	assert.ok(seeded, 'seeded model present in model view');
	assert.ok(seeded.tokenUsage.totalTokens >= 1200);
	assertNoSecretLeak(JSON.stringify(models), 'models list');
	// Setting the default goes through the gateway's own save path.
	const setDefault = await authed('/api/admin/ai/models/default', { method: 'POST', json: { model: 'claude-sonnet-4' } });
	assert.equal(setDefault.status, 200);
	const body = await setDefault.json();
	assert.equal(body.model, 'claude-sonnet-4');
	assertNoSecretLeak(JSON.stringify(body), 'default model set');
	// Invalid model names are rejected.
	const bad = await authed('/api/admin/ai/models/default', { method: 'POST', json: { model: '' } });
	assert.equal(bad.status, 400);
	assert.equal((await bad.json()).error.code, 'invalid_model');
});

test('admin plane: org-level model restriction is enforced at the gateway scoping point', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { tenantContext, services, aiManagement } = fixture;
	const { authed } = await fixture.loginAdmin();
	// Restrict a model for THIS organization.
	const policy = await aiManagement.upsertPolicy({
		scope: 'organization',
		organizationId: tenantContext.organizationId,
		modelRules: { 'claude-opus-5': 'deny' }
	});
	assert.equal(policy.modelRules['claude-opus-5'], 'deny');
	// The restriction is visible in the admin models view.
	const models = await (await authed('/api/admin/ai/models')).json();
	const restricted = models.data.find(entry => entry.model === 'claude-opus-5');
	assert.ok(restricted, 'restricted model is listed');
	assert.ok(restricted.restrictions.some(rule => rule.scope === 'organization'), 'restriction scope is organization');
	// Enforcement: a user-scoped configuration load (the gateway scoping
	// point used by every engine turn) rejects the restricted model.
	const guard = createAiPolicyGuard({ runsProvider: () => services.runs, store: aiManagement, environment: { QASE_RUN_STORE: 'local' } });
	assert.equal(await guard.modelDenied('claude-opus-5', { organizationId: tenantContext.organizationId }), true);
	// OTHER organizations are unaffected.
	assert.equal(await guard.modelDenied('claude-opus-5', { organizationId: '99999999-9999-4999-8999-999999999999' }), false);
	// Unrestricted models are unaffected.
	assert.equal(await guard.modelDenied('claude-sonnet-4', { organizationId: tenantContext.organizationId }), false);
});

test('admin plane: token quota is enforced before model spend and visible in analytics', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { tenantContext, services, aiManagement, fixtureOwnerId, loginAdmin } = fixture;
	const { authed } = await loginAdmin();
	// User-scoped quota: the local run store's session map is module-global
	// (documented in Phase 5), so the quota is scoped to THIS fixture's owner
	// to keep the math exact (seeded run = 1200 tokens).
	const policy = await aiManagement.upsertPolicy({
		scope: 'user',
		userId: fixtureOwnerId,
		limits: { tokensPerDay: 1000 }
	});
	assert.equal(policy.limits.tokensPerDay, 1000);
	const guard = createAiPolicyGuard({ runsProvider: () => services.runs, store: aiManagement, environment: { QASE_RUN_STORE: 'local' } });
	// A run past the quota is rejected with a clear 429 error.
	await assert.rejects(
		() => guard.enforceTokenQuota({ organizationId: tenantContext.organizationId, userId: fixtureOwnerId }),
		error => {
			assert.equal(error.code, 'token_quota_exceeded');
			assert.equal(error.status, 429);
			assert.match(error.message, /quota exhausted/i);
			assert.equal(error.quota.spent, 1200);
			assert.equal(error.quota.cap, 1000);
			return true;
		}
	);
	// Quota consumption is visible in usage analytics (byModel attribution;
	// module-global store makes the aggregate >= this fixture's 1200).
	const usage = await (await authed('/api/admin/ai/usage')).json();
	assert.ok(usage.byModel.find(entry => entry.model === 'test/model').totalTokens >= 1200);
	// Raising the cap un-blocks the run.
	await aiManagement.upsertPolicy({ scope: 'user', userId: fixtureOwnerId, limits: { tokensPerDay: 5000 } });
	await guard.enforceTokenQuota({ organizationId: tenantContext.organizationId, userId: fixtureOwnerId });
	// Removing the policy removes the limit.
	await aiManagement.removePolicy(policy.id);
	await guard.enforceTokenQuota({ organizationId: tenantContext.organizationId, userId: fixtureOwnerId });
});

test('admin plane: credential rotation requires approval, audits without secret material, and never returns the value', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { loginAdmin, tenantContext } = fixture;
	const { authed } = await loginAdmin();
	const requester = await loginAdmin();
	const parameters = { provider: 'anthropic', apiKeyLast4: 'LEAK' };
	// Without approval: 403 approval_required.
	const blocked = await requester.authed('/api/admin/ai/providers/anthropic/credentials', {
		method: 'POST', json: { apiKey: FAKE_ROTATION_KEY, apiKeyLast4: 'LEAK' }
	});
	assert.equal(blocked.status, 403);
	assert.equal((await blocked.json()).error.code, 'approval_required');
	// Request → second admin approves → executor rotates.
	const requestResponse = await requester.authed('/api/admin/approvals', {
		method: 'POST',
		json: { operation: 'ai.credentials.change', description: 'Rotate instance anthropic key', parameters }
	});
	assert.equal(requestResponse.status, 201);
	const { id } = (await requestResponse.json()).data;
	const approver = await loginAdmin('platform_admin');
	const decision = await approver.authed(`/api/admin/approvals/${id}/decision`, {
		method: 'POST', json: { decision: 'approved' }
	});
	assert.equal(decision.status, 200);
	const rotation = await requester.authed('/api/admin/ai/providers/anthropic/credentials', {
		method: 'POST', json: { apiKey: FAKE_ROTATION_KEY, apiKeyLast4: 'LEAK' }
	});
	assert.equal(rotation.status, 200);
	const body = await rotation.json();
	assert.equal(body.provider, 'anthropic');
	assert.equal(body.apiKeyPresence, 'stored');
	assertNoSecretLeak(JSON.stringify(body), 'credential rotation response');
	// Reads return presence + rotation stamp only.
	const metadata = await (await authed('/api/admin/ai/credentials')).json();
	assertNoSecretLeak(JSON.stringify(metadata), 'credential metadata');
	assert.ok(metadata.data.anthropic.rotatedAt);
	assert.equal(metadata.data.anthropic.viaApproval, true);
	// The audit ledger records the rotation with NO secret material.
	const auditPath = path.join(fixture.root, '.qase', 'admin', 'audit');
	const auditFiles = existsSync(auditPath)
		? readFileSync(path.join(auditPath, 'audit-' + new Date().toISOString().slice(0, 7).replace('-', '') + '.jsonl'), 'utf8')
		: '';
	assert.ok(auditFiles.length > 0, 'audit ledger has records');
	assert.ok(auditFiles.includes('admin.ai.credentials_rotated'), 'rotation audited');
	assertNoSecretLeak(auditFiles, 'audit ledger');
	// Unknown providers 404.
	const unknown = await requester.authed('/api/admin/ai/providers/not-a-provider/credentials', {
		method: 'POST', json: { apiKey: 'x' }
	});
	assert.equal(unknown.status, 404);
});

test('admin plane: AI usage cost figures are labeled estimates from the price table', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { services, aiManagement, loginAdmin } = fixture;
	const { authed } = await loginAdmin();
	// Unique model name: the local run store is module-global, so this test
	// seeds its own model to keep the cost math exact.
	const MODEL = `phase6-cost-${randomUUID().slice(0, 8)}`;
	const run = await services.runs.create('Phase Six cost run', { ownerUserId: fixture.fixtureOwnerId, targetUrl: 'https://example.com/' });
	run.tokenUsage = { inputTokens: 800, outputTokens: 400, totalTokens: 1200, byModel: { [MODEL]: { inputTokens: 800, outputTokens: 400 } }, estimated: false };
	await services.runs.commit(run, 'usage', { usage: run.tokenUsage });
	// Configure a deterministic price table.
	const table = await aiManagement.setPriceTable({ [MODEL]: { input: 10, output: 20 } });
	assert.deepEqual(table[MODEL], { input: 10, output: 20 });
	const usage = await (await authed('/api/admin/ai/usage')).json();
	assert.equal(usage.totals.estimate, true);
	assert.match(usage.totals.note, /ESTIMATES/i);
	// 800 input × $10/1M + 400 output × $20/1M = $0.008 + $0.008 = $0.016.
	const entry = usage.byModel.find(candidate => candidate.model === MODEL);
	assert.ok(entry, 'costed model present in usage view');
	assert.equal(entry.estimatedCostUsd.estimate, true);
	assert.equal(entry.estimatedCostUsd.usd, 0.016);
	// Invalid price tables are rejected.
	const bad = await authed('/api/admin/ai/prices', { method: 'PUT', json: { [MODEL]: { input: -5, output: 1 } } });
	assert.equal(bad.status, 400);
});

test('admin plane: read_only admin reads AI views but writes 403', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const reader = await fixture.loginAdmin('read_only_admin');
	const providers = await reader.authed('/api/admin/ai/providers');
	assert.equal(providers.status, 200);
	const usage = await reader.authed('/api/admin/ai/usage');
	assert.equal(usage.status, 200);
	const models = await reader.authed('/api/admin/ai/models');
	assert.equal(models.status, 200);
	const policies = await reader.authed('/api/admin/ai/policies');
	assert.equal(policies.status, 200);
	const denied = await reader.authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'platform', limits: { tokensPerDay: 1 } } });
	assert.equal(denied.status, 403);
	const deniedDefault = await reader.authed('/api/admin/ai/models/default', { method: 'POST', json: { model: 'claude-sonnet-4' } });
	assert.equal(deniedDefault.status, 403);
	const deniedPrices = await reader.authed('/api/admin/ai/prices', { method: 'PUT', json: {} });
	assert.equal(deniedPrices.status, 403);
	const deniedRotation = await reader.authed('/api/admin/ai/providers/anthropic/credentials', { method: 'POST', json: { apiKey: 'x' } });
	assert.equal(deniedRotation.status, 403);
});

test('admin plane: policy validation rejects malformed scopes and limits', async t => {
	const fixture = await startPhase6Fixture();
	t.after(() => fixture.close());
	const { authed } = await fixture.loginAdmin();
	const badScope = await authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'galaxy', limits: { tokensPerDay: 10 } } });
	assert.equal(badScope.status, 400);
	assert.equal((await badScope.json()).error.code, 'invalid_scope');
	const missingOrg = await authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'organization', limits: { tokensPerDay: 10 } } });
	assert.equal(missingOrg.status, 400);
	assert.equal((await missingOrg.json()).error.code, 'invalid_scope');
	const badLimits = await authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'platform', limits: { tokensPerDay: -5 } } });
	assert.equal(badLimits.status, 400);
	assert.equal((await badLimits.json()).error.code, 'invalid_limits');
	const empty = await authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'platform' } });
	assert.equal(empty.status, 400);
	assert.equal((await empty.json()).error.code, 'empty_policy');
	// Platform scope takes no tenant ids.
	const platformWithOrg = await authed('/api/admin/ai/policies', { method: 'POST', json: { scope: 'platform', organizationId: '123', limits: { tokensPerDay: 10 } } });
	assert.equal(platformWithOrg.status, 400);
});
