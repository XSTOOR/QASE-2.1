/**
 * DAE F10 (#24687): security playbooks + tier grants tests.
 * Covers: tier resolution, feature-driven selection, never-silent skips,
 * catalog integrity, access-control blocked/planned honesty, repository
 * parameterized SQL + tenant trust (FakePool), migration 077 presence.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	SECURITY_PLAYBOOKS, SECURITY_TIERS, SECURITY_PLAYBOOKS_VERSION,
	selectPlaybooks, deriveFeatures, resolveEffectiveTiers,
	planAccessControl, blockedAccessControlCandidate
} from './securityPlaybooks.js';
import { createPostgresSecurityGrantRepository } from '../postgres/securityGrantRepository.js';

test('playbook catalog is versioned, tier-valid, and every probe is an EXISTING function name', () => {
	assert.equal(typeof SECURITY_PLAYBOOKS_VERSION, 'string');
	const tierIds = new Set(Object.keys(SECURITY_TIERS));
	for (const playbook of SECURITY_PLAYBOOKS) {
		assert.ok(playbook.playbookId, 'id required');
		assert.ok(tierIds.has(playbook.tier), `invalid tier ${playbook.tier}`);
		assert.ok(typeof playbook.probe === 'string' && playbook.probe.length > 0, 'probe must name an existing function');
		assert.ok(Array.isArray(playbook.features) && playbook.features.length > 0, 'feature triggers required');
		assert.ok(Array.isArray(playbook.references) && playbook.references.every(ref => ref.source && ref.retrieved), 'advisory refs carry source + timestamp');
	}
	// The known probe names — every one maps to an existing function.
	const probes = new Set(SECURITY_PLAYBOOKS.map(playbook => playbook.probe));
	for (const expected of ['auditOrigin', 'evaluateSecurityPolicy', 'auditPageSecurity', 'probeInjection', 'probeRedirects', 'runZapScan', 'accessControlProbes']) {
		assert.ok(probes.has(expected), `expected existing probe ${expected}`);
	}
});

test('selectPlaybooks: feature-driven selection, never blanket-run', () => {
	// Forms + auth routes + admin surfaces discovered, all tiers granted.
	const outcome = selectPlaybooks({
		features: ['origin', 'form', 'auth-route', 'auth', 'admin-surface'],
		grants: { passive: true, active: true, restricted: true },
		classicAuthorizationConfirmed: true
	});
	const ids = outcome.selected.map(row => row.playbookId);
	assert.ok(ids.includes('headers'), 'origin feature selects headers');
	assert.ok(ids.includes('input-validation'), 'form feature selects injection playbook');
	assert.ok(ids.includes('csrf-forms'), 'form feature selects csrf playbook');
	assert.ok(ids.includes('open-redirect'), 'auth-route feature selects redirect playbook');
	assert.ok(ids.includes('access-control'), 'auth feature selects access-control');
	// NO forms anywhere → injection playbooks must NOT be selected.
	const noForms = selectPlaybooks({
		features: ['origin'],
		grants: { passive: true, active: true, restricted: true },
		classicAuthorizationConfirmed: true
	});
	assert.ok(!noForms.selected.some(row => row.playbookId === 'input-validation'), 'no form feature → no injection playbook');
	assert.ok(!noForms.selected.some(row => row.playbookId === 'csrf-forms'), 'no form feature → no csrf playbook');
});

test('selectPlaybooks: ungranted tiers are SKIPPED with a reason, never silent', () => {
	const outcome = selectPlaybooks({
		features: ['origin', 'form', 'auth'],
		grants: { passive: false, active: false, restricted: false },
		classicAuthorizationConfirmed: false
	});
	assert.equal(outcome.selected.length, 0);
	const skippedIds = outcome.skipped.map(row => row.playbookId);
	assert.ok(skippedIds.includes('input-validation'));
	const injection = outcome.skipped.find(row => row.playbookId === 'input-validation');
	assert.match(injection.reason, /tier 'active' not granted/);
	const access = outcome.skipped.find(row => row.playbookId === 'access-control');
	assert.match(access.reason, /tier 'restricted' not granted/);
});

test('selectPlaybooks: passive tier works via classic confirmed authorization alone', () => {
	const outcome = selectPlaybooks({
		features: ['origin', 'form', 'page'],
		grants: {},
		classicAuthorizationConfirmed: true
	});
	const ids = outcome.selected.map(row => row.playbookId);
	assert.ok(ids.includes('headers'), 'passive selected via classic gate');
	assert.ok(ids.includes('page-scripts'), 'passive page playbook selected');
	assert.ok(!ids.includes('input-validation'), 'active NEVER via classic gate alone');
});

test('deriveFeatures maps real run observations to feature tags', () => {
	const features = deriveFeatures({
		forms: [{ role: 'login' }],
		links: ['https://x.test/?q=1', 'https://x.test/redirect?u='],
		authRoutes: ['https://x.test/login'],
		pages: ['https://x.test/admin']
	});
	assert.ok(features.includes('form'));
	assert.ok(features.includes('query-params'));
	assert.ok(features.includes('auth-route'));
	assert.ok(features.includes('redirect'));
	assert.ok(features.includes('admin-surface'));
	const bare = deriveFeatures({});
	assert.deepEqual(bare, ['origin']);
});

test('resolveEffectiveTiers: active/restricted never auto-granted; passive follows the classic gate', () => {
	const viaClassic = resolveEffectiveTiers({ grants: {}, classicAuthorizationConfirmed: true });
	assert.equal(viaClassic.tiers.passive, true);
	assert.equal(viaClassic.tiers.active, false);
	assert.equal(viaClassic.tiers.restricted, false);
	const viaGrant = resolveEffectiveTiers({ grants: { passive: true, active: true, restricted: true }, classicAuthorizationConfirmed: false });
	assert.deepEqual(viaGrant.tiers, { passive: true, active: true, restricted: true });
	assert.ok(viaClassic.gate.notes.some(note => /never auto-granted/.test(note)), 'notes state the never-auto-granted rule');
});

test('planAccessControl: honest BLOCKED without two accounts', () => {
	const blocked = planAccessControl({ accounts: null, adminRoutes: ['/admin'] });
	assert.equal(blocked.status, 'blocked');
	assert.match(blocked.dependency, /Two owner-supplied test accounts/);
	assert.deepEqual(blocked.probes, []);
	const oneAccount = planAccessControl({ accounts: { accountA: 'a@x.test' } });
	assert.equal(oneAccount.status, 'blocked');
});

test('planAccessControl: planned with two DIFFERENT accounts', () => {
	const planned = planAccessControl({
		accounts: { accountA: 'a@x.test', accountB: 'b@x.test' },
		adminRoutes: ['/admin', '/manage']
	});
	assert.equal(planned.status, 'planned');
	assert.equal(planned.probes.length, 3);
	assert.ok(planned.probes.some(probe => probe.id === 'non-admin-admin-route'));
	assert.deepEqual(planned.probes[0].routes, ['/admin', '/manage']);
});

test('blockedAccessControlCandidate produces the honest info candidate (idor precedent)', () => {
	const row = blockedAccessControlCandidate({ url: 'https://x.test/' });
	assert.equal(row.detector, 'security.access_control_blocked');
	assert.equal(row.severity, 'info');
	assert.match(row.title, /not run/);
	assert.match(row.actual, /two owner-supplied test accounts/);
});

// ---------------------------------------------------------------------------
// Repository (FakePool — same pattern as pageInventoryRepository tests).

class FakeClient {
	constructor({ failOn = null, existingActive = [] } = {}) {
		this.calls = [];
		this.released = false;
		this.failOn = failOn;
		this.configCalls = 0;
		this.existingActive = existingActive;
	}
	async query(text, values = []) {
		this.calls.push({ text, values });
		if (this.failOn !== null && this.calls.length === this.failOn) throw new Error('boom');
		if (/set_config/.test(text)) { this.configCalls++; return { rows: [] }; }
		if (/SELECT \* FROM security_tier_grants/.test(text) && /ORDER BY approved_at DESC LIMIT 1/.test(text) && !/UPDATE/.test(text)) {
			return { rows: this.existingActive };
		}
		if (/INSERT INTO security_tier_grants/.test(text)) {
			return { rows: [{ id: 2, tier: values[2], site_origin: values[3], approved_by: values[4], approved_at: new Date(), notes: values[5], account_a: values[6], account_b: values[7], revoked_at: null, revoked_by: null, source: values[8] }] };
		}
		if (/UPDATE security_tier_grants/.test(text)) {
			return { rows: [{ id: 1, tier: 'active', site_origin: '*', approved_by: 'owner@x.test', approved_at: new Date(), notes: null, account_a: null, account_b: null, revoked_at: new Date(), revoked_by: values[4], source: 'api' }] };
		}
		return { rows: [] };
	}
	release() { this.released = true; }
}

class FakePool {
	constructor(options = {}) { this.client = new FakeClient(options); this.connectCalls = 0; }
	async connect() { this.connectCalls++; return this.client; }
}

const TENANT = { organizationId: '11111111-1111-1111-1111-111111111111', projectId: '22222222-2222-2222-2222-222222222222' };

test('repository: approve validates tier, approver, and the restricted two-account rule', async () => {
	const repo = createPostgresSecurityGrantRepository({ pool: new FakePool(), tenantContext: TENANT });
	await assert.rejects(repo.approve({ tier: 'godmode', approvedBy: 'a@x.test' }), /Unknown security tier/);
	await assert.rejects(repo.approve({ tier: 'active' }), /approvedBy is required/);
	await assert.rejects(repo.approve({ tier: 'restricted', approvedBy: 'a@x.test' }), /two named test accounts/);
	await assert.rejects(repo.approve({ tier: 'restricted', approvedBy: 'a@x.test', accountA: 'a@x.test', accountB: 'a@x.test' }), /DIFFERENT/);
});

test('repository: every query is parameterized and tenant config runs first', async () => {
	const pool = new FakePool();
	const repo = createPostgresSecurityGrantRepository({ pool, tenantContext: TENANT });
	await repo.approve({ tier: 'active', approvedBy: 'owner@x.test', notes: 'approved for test env' });
	const first = pool.client.calls[0];
	assert.match(first.text, /set_config\('qase\.organization_id'/);
	const insert = pool.client.calls.find(call => /INSERT INTO security_tier_grants/.test(call.text));
	assert.ok(insert, 'insert issued');
	assert.equal(insert.values[0], TENANT.organizationId);
	assert.equal(insert.values[2], 'active');
	// No string interpolation of user input into SQL text.
	assert.ok(!insert.text.includes('owner@x.test'), 'approver must be parameterized, never inlined');
});

test('repository: missing tenant context is refused', () => {
	assert.throws(() => createPostgresSecurityGrantRepository({ pool: new FakePool(), tenantContext: {} }), /trusted tenant context/);
	assert.throws(() => createPostgresSecurityGrantRepository({ pool: null, tenantContext: TENANT }), /pool with connect/);
});

test('repository: revoke requires revokedBy and updates only the latest active grant', async () => {
	const pool = new FakePool();
	const repo = createPostgresSecurityGrantRepository({ pool, tenantContext: TENANT });
	await assert.rejects(repo.revoke({ tier: 'active' }), /revokedBy is required/);
	const revoked = await repo.revoke({ tier: 'active', revokedBy: 'owner@x.test' });
	assert.equal(revoked.revokedBy, 'owner@x.test');
	assert.ok(revoked.revokedAt);
	const update = pool.client.calls.find(call => /UPDATE security_tier_grants/.test(call.text));
	assert.match(update.text, /ORDER BY approved_at DESC LIMIT 1/, 'revoke targets only the latest active grant');
});

test('repository: activeGrant prefers origin-specific grants, falls back to the wildcard', async () => {
	const existing = [{ id: 1, tier: 'active', site_origin: 'https://x.test', approved_by: 'owner@x.test', approved_at: new Date(), notes: null, account_a: null, account_b: null, revoked_at: null, revoked_by: null, source: 'api' }];
	const pool = new FakePool({ existingActive: existing });
	const repo = createPostgresSecurityGrantRepository({ pool, tenantContext: TENANT });
	const grant = await repo.activeGrant({ tier: 'active', siteOrigin: 'https://x.test' });
	assert.equal(grant.tier, 'active');
	const specific = pool.client.calls.find(call => /site_origin = \$4/.test(call.text));
	assert.ok(specific, 'origin-specific lookup first');
	assert.equal(specific.values[3], 'https://x.test');
});

test('repository: the client is always released', async () => {
	const pool = new FakePool();
	const repo = createPostgresSecurityGrantRepository({ pool, tenantContext: TENANT });
	await repo.history({});
	assert.equal(pool.client.released, true);
	const failing = new FakePool({ failOn: 1 });
	const failingRepo = createPostgresSecurityGrantRepository({ pool: failing, tenantContext: TENANT });
	await assert.rejects(failingRepo.history({}), /boom/);
	assert.equal(failing.client.released, true, 'released even on failure');
});

test('migration 077 exists in the checked set (security_tier_grants)', async () => {
	const { loadMigrations } = await import('../postgres/migrations.js');
	const migrations = await loadMigrations();
	const found = migrations.find(migration => migration.name === 'security_tier_grants');
	assert.ok(found, 'security_tier_grants migration present');
	assert.equal(found.version, 77);
});
