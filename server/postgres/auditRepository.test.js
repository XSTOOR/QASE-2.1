import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresAuditRepository } from './auditRepository.js';
import { buildAuditRecord, AUDIT_CATEGORIES, AUDIT_OUTCOMES } from '../security/auditLog.js';

function fakePool() {
	const queries = [];
	const client = {
		query: async (text, params) => { queries.push({ text, params }); return { rows: [{ id: 'u', recorded_at: new Date(), category: 'run-start', operation: 'x', outcome: 'allowed', detail: {} }] }; },
		release: () => {},
	};
	return { connect: async () => client, query: client.query, __queries: queries };
}

const tenant = Object.freeze({ organizationId: '11111111-1111-4111-8111-111111111111', projectId: '22222222-2222-4222-8222-222222222222' });

test('rejects missing pool and untrusted tenant context', () => {
	assert.throws(() => createPostgresAuditRepository({}), /pool/);
	assert.throws(() => createPostgresAuditRepository({ pool: fakePool(), tenantContext: { body: {} } }), /trusted tenant context/);
	assert.throws(() => createPostgresAuditRepository({ pool: fakePool(), tenantContext: {} }), /frozen/);
});

test('sink inserts an INSERT-only row with tenant scope config', async () => {
	const pool = fakePool();
	const repo = createPostgresAuditRepository({ pool, tenantContext: tenant });
	const record = buildAuditRecord({
		userId: 'user-9', projectId: 'p1', category: AUDIT_CATEGORIES.SCENARIO_EXECUTE,
		operation: 'execute', resourceType: 'run', resourceId: 'run-1',
		outcome: AUDIT_OUTCOMES.ALLOWED, authorizationDecision: 'role=developer',
	});
	await repo.sink(record);
	const insert = pool.__queries.find(q => /INSERT INTO audit_log/.test(q.text));
	assert.ok(insert, 'INSERT executed');
	assert.ok(!/UPDATE|DELETE/i.test(insert.text), 'no UPDATE/DELETE in any statement');
	const scope = pool.__queries.find(q => /set_config/.test(q.text));
	assert.ok(scope, 'tenant scope set before insert');
	assert.equal(scope.params[0], tenant.organizationId);
	assert.ok(insert.params[9].includes(tenant.organizationId), 'organization bound as tenant column');
	assert.equal(insert.params[8], '{}');
});

test('sink never throws raw record fields beyond clamps', async () => {
	const pool = fakePool();
	const repo = createPostgresAuditRepository({ pool, tenantContext: tenant });
	await repo.sink(null);
	const insert = pool.__queries.find(q => /INSERT INTO audit_log/.test(q.text));
	// null record degrades to a safe insert with null fields, never a crash before insert
	assert.equal(insert.params[2], null);
});

test('listAuditRecords builds filtered, bounded queries', async () => {
	const pool = fakePool();
	const repo = createPostgresAuditRepository({ pool, tenantContext: tenant });
	await repo.listAuditRecords({ category: 'run-start', userId: 'u1', limit: 100000 });
	const select = pool.__queries.find(q => /FROM audit_log/.test(q.text));
	assert.ok(select);
	assert.match(select.text, /category = \$1/);
	assert.match(select.text, /user_id = \$2/);
	assert.match(select.text, /LIMIT 500/);
	assert.match(select.text, /ORDER BY recorded_at DESC/);
});
