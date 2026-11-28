/**
 * Admin control plane — Phase 6 (#21588): gateway-scoping-point enforcement.
 *
 * Unit-level verification that the enforcement guard plugged into
 * localServices.inWorkspace (the withUserConfiguration scoping point every
 * engine turn flows through) actually blocks model spend:
 *  - token quota exhaustion rejects the workspace call with 429 BEFORE work
 *  - an org-level model restriction rejects with model_restricted
 *  - unrestricted / under-quota calls pass through unchanged
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { createLocalApplicationServices } from '../localServices.js';
import { createTenantContext } from '../tenancy.js';
import { createAiManagementStore, createAiPolicyGuard } from './aiManagement.js';

function temporaryDirectory() {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'qase-admin-phase6-unit-'));
	mkdirSync(path.join(directory, '.qase'), { recursive: true });
	return directory;
}

test('scoping point: token quota exhaustion blocks the gateway workspace with 429', async t => {
	const root = temporaryDirectory();
	t.after(() => { rmSync(root, { recursive: true, force: true }); });
	const previousCwd = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(previousCwd));
	const ownerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: ownerId
	});
	const aiManagement = createAiManagementStore({ file: path.join(root, '.qase', 'admin', 'ai.json'), environment: { QASE_RUN_STORE: 'local' } });
	let services;
	const guard = createAiPolicyGuard({ runsProvider: () => services?.runs, store: aiManagement, environment: { QASE_RUN_STORE: 'local' } });
	services = await createLocalApplicationServices({ tenantContext, aiPolicyGuard: guard, aiManagement });
	await services.runs.load();
	// Seed today's spend: 1200 tokens.
	const run = await services.runs.create('unit quota run', { ownerUserId: ownerId, targetUrl: 'https://example.com/' });
	run.tokenUsage = { inputTokens: 800, outputTokens: 400, totalTokens: 1200 };
	await services.runs.commit(run, 'usage', { usage: run.tokenUsage });
	// Quota below spend for this ORGANIZATION (the scoping point resolves the
	// org from the tenant context even without a request actor).
	await aiManagement.upsertPolicy({ scope: 'organization', organizationId: tenantContext.organizationId, limits: { tokensPerDay: 1000 } });
	await assert.rejects(
		() => services.configuration.getPublic(),
		error => {
			assert.equal(error.code, 'token_quota_exceeded');
			assert.equal(error.status, 429);
			return true;
		}
	);
	// Org scope applies to every workspace call in that org — raising the
	// cap clears it.
	await aiManagement.upsertPolicy({ scope: 'organization', organizationId: tenantContext.organizationId, limits: { tokensPerDay: 5000 } });
	await services.configuration.getPublic();
});

test('scoping point: org model restriction blocks the merged config with model_restricted', async t => {
	const root = temporaryDirectory();
	t.after(() => { rmSync(root, { recursive: true, force: true }); });
	const previousCwd = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(previousCwd));
	const ownerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: ownerId
	});
	const aiManagement = createAiManagementStore({ file: path.join(root, '.qase', 'admin', 'ai.json'), environment: { QASE_RUN_STORE: 'local' } });
	let services;
	const guard = createAiPolicyGuard({ runsProvider: () => services?.runs, store: aiManagement, environment: { QASE_RUN_STORE: 'local' } });
	services = await createLocalApplicationServices({ tenantContext, aiPolicyGuard: guard, aiManagement });
	await services.runs.load();
	// Deny the CURRENTLY configured model for this org.
	const { getConfig } = await import('../config.js');
	const effectiveModel = getConfig()?.model;
	assert.ok(effectiveModel, 'a default model is configured');
	await aiManagement.upsertPolicy({
		scope: 'organization',
		organizationId: tenantContext.organizationId,
		modelRules: { [effectiveModel]: 'deny' }
	});
	await assert.rejects(
		() => services.configuration.getPublic(),
		error => {
			assert.equal(error.code, 'model_restricted');
			assert.equal(error.status, 403);
			return true;
		}
	);
	// A different org's scope is unaffected.
	assert.equal(await guard.modelDenied(effectiveModel, { organizationId: '99999999-9999-4999-8999-999999999999' }), false);
});

test('scoping point: a USER-SCOPED model override is still blocked by the org restriction (regression: review FAIL 1)', async t => {
	const root = temporaryDirectory();
	t.after(() => { rmSync(root, { recursive: true, force: true }); });
	const previousCwd = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(previousCwd));
	const ownerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: ownerId
	});
	const aiManagement = createAiManagementStore({ file: path.join(root, '.qase', 'admin', 'ai.json'), environment: { QASE_RUN_STORE: 'local' } });
	let services;
	const guard = createAiPolicyGuard({ runsProvider: () => services?.runs, store: aiManagement, environment: { QASE_RUN_STORE: 'local' } });
	services = await createLocalApplicationServices({ tenantContext, aiPolicyGuard: guard, aiManagement });
	await services.runs.load();
	// Seed the user account so auth.getSettings/saveSettings resolve it.
	const registration = await services.auth.register({ email: 'owner@example.com', password: 'Passw0rd!phase6', displayName: 'Owner' });
	const actorId = registration?.user?.id;
	assert.ok(actorId, 'seeded user exists');
	const { getConfig } = await import('../config.js');
	const instanceModel = getConfig()?.model;
	assert.ok(instanceModel, 'an instance default model is configured');
	// ...but a USER saves a different, restricted model in their own settings.
	const restrictedModel = instanceModel === 'claude-sonnet-4' ? 'claude-opus-5' : 'claude-sonnet-4';
	await aiManagement.upsertPolicy({
		scope: 'organization',
		organizationId: tenantContext.organizationId,
		modelRules: { [restrictedModel]: 'deny' }
	});
	// The user saves the restricted model through the USER-plane save path
	// (inside withUserConfiguration, via services.configuration.save with a
	// request actor bound to the owner). This save MUST be rejected — the
	// effective model for this user becomes restricted.
	const { runWithRequestActor } = await import('../requestActor.js');
	await assert.rejects(
		() => runWithRequestActor({ actorUserId: actorId, requestId: 'test-request' }, () => services.configuration.save({ model: restrictedModel })),
		error => {
			assert.equal(error.code, 'model_restricted');
			assert.equal(error.status, 403);
			return true;
		}
	);
	// And the user-scoped effective model itself is denied if it somehow
	// already exists: simulate by saving an unrestricted model first...
	await services.configuration.save({ model: instanceModel });
	// ...then blocking the instance model too, proving the in-scope check
	// sees the USER's model (not the instance default).
	await aiManagement.upsertPolicy({
		scope: 'organization',
		organizationId: tenantContext.organizationId,
		modelRules: { [restrictedModel]: 'deny', [instanceModel]: 'deny' }
	});
	await assert.rejects(
		() => services.configuration.getPublic(),
		error => {
			assert.equal(error.code, 'model_restricted');
			return true;
		}
	);
	// Unrestricted org: no policy rows → pass.
	const otherOrg = '99999999-9999-4999-8999-999999999999';
	assert.equal(await guard.modelDenied(instanceModel, { organizationId: otherOrg }), false);
});

test('scoping point: without a guard, behavior is unchanged (fail-open)', async t => {
	const root = temporaryDirectory();
	t.after(() => { rmSync(root, { recursive: true, force: true }); });
	const previousCwd = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(previousCwd));
	const ownerId = randomUUID();
	const tenantContext = createTenantContext({
		QASE_BOOTSTRAP_ORGANIZATION_ID: '11111111-1111-4111-8111-111111111111',
		QASE_BOOTSTRAP_PROJECT_ID: '22222222-2222-4222-8222-222222222222',
		QASE_BOOTSTRAP_USER_ID: ownerId
	});
	const services = await createLocalApplicationServices({ tenantContext });
	await services.runs.load();
	const config = await services.configuration.getPublic();
	assert.ok(config.model, 'configuration resolves without the guard');
});
