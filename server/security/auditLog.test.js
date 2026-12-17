import test from 'node:test';
import assert from 'node:assert/strict';
import {
	createAuditLog, buildAuditRecord, redactAuditDetail,
	AUDIT_CATEGORIES, AUDIT_OUTCOMES, AUDIT_LOG_VERSION,
} from './auditLog.js';

test('buildAuditRecord freezes a complete record', () => {
	const record = buildAuditRecord({
		userId: 'user-1', projectId: 'proj-1', category: AUDIT_CATEGORIES.SCENARIO_REVIEW,
		operation: 'review/approve', resourceType: 'test-case', resourceId: 'TC-12',
		outcome: AUDIT_OUTCOMES.ALLOWED, authorizationDecision: 'role=owner',
		detail: { decision: 'approve' },
	});
	assert.ok(record);
	assert.ok(record.auditId);
	assert.equal(record.category, 'scenario-review');
	assert.equal(record.outcome, 'allowed');
	assert.ok(Object.isFrozen(record));
	assert.ok(Object.isFrozen(record.detail));
});

test('buildAuditRecord rejects records without actor or operation', () => {
	assert.equal(buildAuditRecord({ operation: 'x', outcome: 'allowed' }), null);
	assert.equal(buildAuditRecord({ userId: 'u', outcome: 'allowed' }), null);
	assert.equal(buildAuditRecord({ userId: 'u', operation: 'x' }), null);
	assert.equal(buildAuditRecord({ userId: 'u', operation: 'x', outcome: 'allowed' }), null, 'no actor anchor at all (user+project both absent)');
});

test('redactAuditDetail masks credential-shaped keys at any depth', () => {
	const detail = {
		password: 'hunter2',
		nested: { Authorization: 'Bearer abc', apiKey: 'sk-live-123', safe: 'ok' },
		list: [{ session_id: 'sid-1' }, { ordinary: 'value' }],
	};
	const redacted = redactAuditDetail(detail);
	assert.equal(redacted.password, '«redacted»');
	assert.equal(redacted.nested.Authorization, '«redacted»');
	assert.equal(redacted.nested.apiKey, '«redacted»');
	assert.equal(redacted.nested.safe, 'ok');
	assert.equal(redacted.list[0].session_id, '«redacted»');
	assert.equal(redacted.list[1].ordinary, 'value');
});

test('redactAuditDetail clamps strings and array length', () => {
	const detail = { long: 'x'.repeat(10000), list: Array.from({ length: 100 }, (_, i) => i) };
	const redacted = redactAuditDetail(detail);
	assert.equal(redacted.long.length, 400);
	assert.equal(redacted.list.length, 32);
});

test('record() stores, never throws on sink failure, surfaces persistence errors', () => {
	const errors = [];
	const sink = record => { errors.push(record); throw new Error('db down'); };
	const log = createAuditLog({ sink });
	const record = log.record({
		userId: 'u', projectId: 'p', category: AUDIT_CATEGORIES.EVIDENCE_ACCESS,
		operation: 'evidence/view', outcome: AUDIT_OUTCOMES.ALLOWED,
	});
	assert.ok(record);
	assert.equal(log.size(), 1);
	// The operation result is returned even though persistence failed…
	assert.equal(log.persistenceErrors().length, 1);
	// …and the failure is visible to operators.
	assert.match(log.persistenceErrors()[0], /db down/);
});

test('record() handles async sink rejections without unhandled rejects', async () => {
	const log = createAuditLog({ sink: () => Promise.reject(new Error('async fail')) });
	log.record({ userId: 'u', projectId: 'p', category: 'security-event', operation: 'x', outcome: 'allowed' });
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(log.persistenceErrors().length, 1);
});

test('list() filters by category/user/project and bounds limit', () => {
	const log = createAuditLog({});
	for (let i = 0; i < 10; i++) {
		log.record({ userId: i % 2 ? 'a' : 'b', projectId: 'p', category: i % 3 ? 'run-start' : 'run-stop', operation: 'op', outcome: 'allowed' });
	}
	assert.equal(log.list({ category: 'run-stop' }).length, 4);
	assert.equal(log.list({ userId: 'a' }).length, 5);
	assert.equal(log.list({ userId: 'a', category: 'run-start' }).length, 3);
	assert.equal(log.list({ limit: 3 }).length, 3);
	assert.equal(log.list({ limit: 100000 }).length, 10, 'limit clamped to 500 max, 10 present');
});

test('audit log bounds memory (maxRecords ring)', () => {
	const log = createAuditLog({ maxRecords: 5 });
	for (let i = 0; i < 12; i++) log.record({ userId: 'u', projectId: 'p', category: 'x', operation: `op${i}`, outcome: 'allowed' });
	assert.equal(log.size(), 5);
	assert.equal(log.list()[0].operation, 'op7', 'oldest evicted');
});

test('version constant exported', () => {
	assert.equal(AUDIT_LOG_VERSION, '1.0.0');
});
