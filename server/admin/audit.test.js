import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import '../testWorkingDirectory.js';
import { createAuditLog, recordLooksClean } from './auditLog.js';
import { redactMetadata, looksLikeSecret } from './auditRedaction.js';
import { createSecurityEvents } from './securityEvents.js';
import { createApprovals, HIGH_RISK_OPERATIONS } from './approvals.js';

/**
 * Phase 2 (#21560): append-only audit ledger, redaction, security events,
 * and the approval lifecycle for high-risk operations. Each test gets an
 * isolated store directory so records never bleed across tests.
 */

async function isolatedDirectory(t) {
	const dir = await mkdtemp(path.join(tmpdir(), 'admstore-'));
	t.after(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

// ── Redaction ────────────────────────────────────────────────────────────

test('redaction strips secret-keyed properties and credential-shaped values', () => {
	const redacted = redactMetadata({
		password: 'super-secret',
		apiKey: 'sk-abcdefghijklmnopqrstuv',
		nested: { bearer: 'Bearer abc123', note: 'safe text' },
		tokenHash: 'a'.repeat(64),
		keep: { count: 3, label: 'user story' }
	});
	assert.equal(redacted.password, '[REDACTED]');
	assert.equal(redacted.apiKey, '[REDACTED]');
	assert.equal(redacted.nested.bearer, '[REDACTED]');
	assert.equal(redacted.tokenHash, '[REDACTED]');
	assert.equal(redacted.nested.note, 'safe text');
	assert.deepEqual(redacted.keep, { count: 3, label: 'user story' });
});

test('redaction recognizes the scrypt hash format and recovery-code shapes', () => {
	assert.ok(looksLikeSecret('scrypt$16384$8$1$abc$def'));
	assert.ok(looksLikeSecret('AB23-CD45-EF67'));
	assert.ok(!looksLikeSecret('a short normal note'));
	assert.ok(!looksLikeSecret('user-1234'));
});

test('metadata is capped and deep values are truncated safely', () => {
	const deep = { a: { b: { c: { d: { e: { f: { g: 'bottom' } } } } } } };
	const redacted = redactMetadata(deep);
	assert.ok(JSON.stringify(redacted).includes('[TRUNCATED]'));
});

// ── Audit ledger ─────────────────────────────────────────────────────────

test('audit append/list round-trip with filters, pagination and search', async t => {
	const auditLog = createAuditLog({ directory: await isolatedDirectory(t) });
	await auditLog.append({ action: 'http.GET./api/admin/roles', outcome: 'success', severity: 'info', actorAdminId: 'admin-1', actorRole: 'super_admin' });
	await auditLog.append({ action: 'admin_login_failed', actionType: 'security', outcome: 'failed', severity: 'warning' });
	await auditLog.append({ action: 'http.POST./api/admin/settings', outcome: 'denied', severity: 'warning', actorAdminId: 'admin-2' });

	const all = await auditLog.list({});
	assert.equal(all.total, 3);

	const denied = await auditLog.list({ outcome: 'denied' });
	assert.equal(denied.total, 1);
	assert.equal(denied.data[0].action, 'http.POST./api/admin/settings');

	const byActor = await auditLog.list({ actorAdminId: 'admin-1' });
	assert.equal(byActor.total, 1);

	const paged = await auditLog.list({ page: 1, page_size: 2 });
	assert.equal(paged.data.length, 2);
	assert.equal(paged.total, 3);

	const searched = await auditLog.list({ search: 'settings' });
	assert.equal(searched.total, 1);
});

test('audit ledger rejects invalid shapes loudly', async t => {
	const auditLog = createAuditLog({ directory: await isolatedDirectory(t) });
	await assert.rejects(async () => auditLog.append({ action: '', outcome: 'success', severity: 'info' }));
	await assert.rejects(async () => auditLog.append({ action: 'x', outcome: 'bogus', severity: 'info' }));
	await assert.rejects(async () => auditLog.append({ action: 'x', outcome: 'success', severity: 'bogus' }));
});

test('audit records never contain secrets even when the caller passes them', async t => {
	const auditLog = createAuditLog({ directory: await isolatedDirectory(t) });
	const record = await auditLog.append({
		action: 'ai.credentials.change', outcome: 'success', severity: 'critical',
		metadata: {
			apiKey: 'sk-abcdefghijklmnopqrstuv',
			password: 'hunter2password',
			deepToken: { token: 't'.repeat(48) },
			providerName: 'openai'
		}
	});
	const serialized = JSON.stringify(record);
	assert.ok(!serialized.includes('sk-abcdefghijklmnopqrstuv'));
	assert.ok(!serialized.includes('hunter2password'));
	assert.ok(!serialized.includes('t'.repeat(48)));
	assert.ok(serialized.includes('openai'));
	assert.ok(recordLooksClean(record), 'stored record fails the secret scan');
});

test('audit ledger has no mutation surface and records survive reload', async t => {
	const directory = await isolatedDirectory(t);
	const auditLog = createAuditLog({ directory });
	await auditLog.append({ action: 'restart.survivor', outcome: 'success', severity: 'info' });
	assert.deepEqual([...Object.keys(auditLog)].sort(), ['append', 'count', 'list']);
	const second = createAuditLog({ directory });
	const page = await second.list({ search: 'restart.survivor' });
	assert.equal(page.total, 1);
});

// ── Security events ──────────────────────────────────────────────────────

test('security events emit with mapped severity and appear in the security view', async t => {
	const directory = await isolatedDirectory(t);
	const auditLog = createAuditLog({ directory });
	const events = createSecurityEvents({ auditLog });
	await events.emit('admin_login_failed', { actorEmail: 'x@example.com', metadata: { ip: '10.0.0.1' } });
	await events.emit('admin_permission_denied', { actorAdminId: 'a1', actorRole: 'support_admin', metadata: { permission: 'admin.users.write' } });
	await events.emit('admin_mfa_locked', { metadata: {} });

	const view = await events.list({});
	assert.equal(view.total, 3);
	assert.ok(view.data.every(record => record.actionType === 'security'));
	const locked = view.data.find(record => record.action === 'admin_mfa_locked');
	assert.equal(locked.severity, 'critical');
	const denied = view.data.find(record => record.action === 'admin_permission_denied');
	assert.equal(denied.outcome, 'failed');
	const failed = view.data.find(record => record.action === 'admin_login_failed');
	assert.equal(failed.severity, 'warning');
});

test('unknown security events are rejected', async t => {
	const events = createSecurityEvents({ auditLog: createAuditLog({ directory: await isolatedDirectory(t) }) });
	await assert.rejects(async () => events.emit('totally_made_up_event', {}));
});

// ── Approvals ────────────────────────────────────────────────────────────

test('high-risk op without approval is gated; full lifecycle works', async t => {
	const directory = await isolatedDirectory(t);
	const auditLog = createAuditLog({ directory });
	const approvals = createApprovals({ auditLog, file: path.join(directory, 'approvals.json') });

	await assert.rejects(async () => approvals.requestApproval({ operation: 'nothing.important', requestedBy: 'a1' }),
		error => error.code === 'not_high_risk');

	await assert.rejects(
		approvals.requireApproved('governance.organization.archive', { organizationId: 'org-42' }, 'a1'),
		error => error.code === 'approval_required' && error.status === 403
	);

	const request = await approvals.requestApproval({
		operation: 'governance.organization.archive',
		description: 'Archive org 42',
		parameters: { organizationId: 'org-42' },
		requestedBy: 'a1', requestedByRole: 'platform_admin'
	});
	assert.equal(request.status, 'pending');

	await assert.rejects(async () => approvals.decide(request.id, { decision: 'approved', decidedBy: 'a1', decidedByRole: 'super_admin' }),
		error => error.code === 'self_approval' && error.status === 403);

	const approved = await approvals.decide(request.id, { decision: 'approved', decidedBy: 'a2', decidedByRole: 'security_admin' });
	assert.equal(approved.status, 'approved');

	const gate = await approvals.requireApproved('governance.organization.archive', { organizationId: 'org-42' }, 'a1');
	assert.equal(gate.id, request.id);
	const executed = await approvals.markExecuted(request.id, { executedBy: 'a1', executedByRole: 'platform_admin' });
	assert.equal(executed.status, 'executed');

	await assert.rejects(async () => approvals.markExecuted(request.id, { executedBy: 'a1' }), error => error.code === 'invalid_state');
	await assert.rejects(async () => approvals.decide(request.id, { decision: 'denied', decidedBy: 'a2' }), error => error.code === 'already_decided');
});

test('concurrent approvals of the same request: exactly one winner', async t => {
	const directory = await isolatedDirectory(t);
	const approvals = createApprovals({ auditLog: createAuditLog({ directory }), file: path.join(directory, 'approvals.json') });
	const request = await approvals.requestApproval({
		operation: 'settings.high_risk_change', requestedBy: 'a1', parameters: { key: 'registration' }
	});
	const decisions = await Promise.allSettled([
		approvals.decide(request.id, { decision: 'approved', decidedBy: 'a2' }),
		approvals.decide(request.id, { decision: 'denied', decidedBy: 'a3' })
	]);
	assert.equal(decisions.filter(entry => entry.status === 'fulfilled').length, 1);
	const loser = decisions.find(entry => entry.status === 'rejected');
	assert.equal(loser.reason.code, 'already_decided');
});

test('approval parameters are redacted before storage', async t => {
	const directory = await isolatedDirectory(t);
	const approvals = createApprovals({ auditLog: createAuditLog({ directory }), file: path.join(directory, 'approvals.json') });
	const request = await approvals.requestApproval({
		operation: 'ai.credentials.change',
		parameters: { apiKey: 'sk-abcdefghijklmnopqrstuv', provider: 'openai' },
		requestedBy: 'a1'
	});
	const stored = JSON.stringify(request);
	assert.ok(!stored.includes('sk-abcdefghijklmnopqrstuv'));
	assert.ok(stored.includes('openai'));
});

test('approvals expire after TTL', async t => {
	const directory = await isolatedDirectory(t);
	let clock = 1_000_000_000;
	const approvals = createApprovals({
		auditLog: createAuditLog({ directory }),
		file: path.join(directory, 'approvals.json'),
		now: () => clock
	});
	const request = await approvals.requestApproval({ operation: 'governance.account.delete', requestedBy: 'a1' });
	assert.equal(request.status, 'pending');
	clock += 16 * 60 * 1000;
	await approvals.decide(request.id, { decision: 'approved', decidedBy: 'a2' }).catch(() => {});
	const page = await approvals.list({});
	const mine = page.data.find(entry => entry.id === request.id);
	assert.equal(mine.status, 'expired');
});

test('HIGH_RISK_OPERATIONS registry is stable and non-empty', () => {
	assert.ok(HIGH_RISK_OPERATIONS.length >= 6);
	assert.ok(HIGH_RISK_OPERATIONS.includes('governance.account.delete'));
});
