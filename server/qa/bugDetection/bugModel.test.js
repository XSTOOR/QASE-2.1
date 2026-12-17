/**
 * Phase 12 · #22881 — Bug model extension tests (local JSON backend +
 * service facade). Postgres repository paths share normalizeBugInput /
 * rowToBug logic; the SQL layer is exercised indirectly through the same
 * service facade contract (migration 055 is forward-only SQL, applied by
 * runPostgresMigrations in the postgres service).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createLocalBugBackend, createBugService, normalizeBugInput } from '../../bugService.js';
import { findingToBugInput } from '../../domIntelligence/bugDetection.js';

function tempBackend() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-bug-'));
	const backend = createLocalBugBackend({ stateDir: dir });
	return { backend, service: createBugService(backend), dir };
}

test('normalizeBugInput defaults priority to requires-review (never invented from severity)', () => {
	const normalized = normalizeBugInput({ title: 'x' });
	assert.equal(normalized.priority, 'requires-review');
	assert.equal(normalized.severity, 'medium');
});

test('normalizeBugInput validates the priority ladder', () => {
	assert.throws(() => normalizeBugInput({ title: 'x', priority: 'super-urgent' }), /priority must be one of/);
	for (const priority of ['low', 'medium', 'high', 'urgent', 'requires-review']) {
		assert.equal(normalizeBugInput({ title: 'x', priority }).priority, priority);
	}
});

test('normalizeBugInput keeps provenance additive and nullable', () => {
	const normalized = normalizeBugInput({ title: 'x' });
	assert.equal(normalized.sourceModule, null);
	assert.equal(normalized.defectCategory, null);
	assert.equal(normalized.verificationStatus, null);
	assert.equal(normalized.duplicateRef, null);
	assert.equal(normalized.firstDetectedAt, null);
	assert.equal(normalized.lastDetectedAt, null);
	assert.deepEqual(normalized.occurrences, []);
	assert.equal(normalized.fingerprint, null);
});

test('normalizeBugInput coerces detected-at from epoch ms and ISO strings', () => {
	const normalized = normalizeBugInput({ title: 'x', firstDetectedAt: 1700000000000, lastDetectedAt: '2024-01-01T00:00:00Z' });
	assert.equal(normalized.firstDetectedAt, new Date(1700000000000).toISOString());
	assert.equal(normalized.lastDetectedAt, '2024-01-01T00:00:00Z');
});

test('create stores provenance; row carries every Phase 12 field', async () => {
	const { service } = tempBackend();
	const bug = await service.create({
		title: 'Broken submit',
		severity: 'high',
		fingerprint: 'fp-abc',
		sourceModule: 'finding-review',
		defectCategory: 'functional-interaction',
		verificationStatus: 'verified_defect',
		firstDetectedAt: 1700000000000,
		lastDetectedAt: '2024-01-01T00:00:00Z',
		occurrences: [{ findingId: 'f1', runId: 'r1', ts: 1700000000000, matchedOn: ['review_link'] }]
	});
	assert.equal(bug.priority, 'requires-review'); // engine never sets priority
	assert.equal(bug.fingerprint, 'fp-abc');
	assert.equal(bug.sourceModule, 'finding-review');
	assert.equal(bug.defectCategory, 'functional-interaction');
	assert.equal(bug.verificationStatus, 'verified_defect');
	assert.equal(bug.firstDetectedAt, new Date(1700000000000).toISOString());
	assert.equal(bug.lastDetectedAt, '2024-01-01T00:00:00Z');
	assert.equal(bug.occurrences.length, 1);
	assert.equal(bug.occurrences[0].findingId, 'f1');
});

test('hand-created bugs keep working unchanged (all defaults)', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'Manual bug', severity: 'low' });
	assert.equal(bug.priority, 'requires-review');
	assert.equal(bug.sourceModule, null);
	assert.equal(bug.verificationStatus, null);
	assert.equal(bug.fingerprint, null);
	assert.deepEqual(bug.occurrences, []);
});

test('PATCH can set priority but never erase fingerprint or occurrences', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'x', fingerprint: 'fp-keep', occurrences: [{ findingId: 'f1', ts: 1 }] });
	const updated = await service.update(bug.bugNumber, { priority: 'urgent', status: 'in_progress' });
	assert.equal(updated.priority, 'urgent');
	assert.equal(updated.fingerprint, 'fp-keep'); // dedupe key survives
	assert.equal(updated.occurrences.length, 1); // history survives
	assert.equal(updated.status, 'in_progress');
});

test('PATCH with a SHRINKING occurrences array throws (append-only, fail-closed)', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'x', occurrences: [{ findingId: 'f1' }, { findingId: 'f2' }] });
	await assert.rejects(
		() => service.update(bug.bugNumber, { occurrences: [{ findingId: 'f1' }] }),
		/append-only/
	);
	// History intact after the failed PATCH.
	const stored = await service.get(bug.bugNumber);
	assert.equal(stored.occurrences.length, 2);
});

test('PATCH with an invalid priority → 422-shaped error on the facade (both backends)', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'x' });
	await assert.rejects(
		() => service.update(bug.bugNumber, { priority: 'catastrophic' }),
		(error) => error.code === 'QASE_BUG_INVALID' && /priority/.test(error.message)
	);
	// The failed PATCH left priority untouched.
	const stored = await service.get(bug.bugNumber);
	assert.equal(stored.priority, 'requires-review');
});

test('appendOccurrence appends without touching lifecycle fields', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'x', status: 'open', priority: 'low', occurrences: [{ findingId: 'f1', ts: 1000 }] });
	const updated = await service.appendOccurrence(bug.bugNumber, { findingId: 'f2', runId: 'r2', ts: 2000, matchedOn: ['fingerprint'] });
	assert.equal(updated.occurrences.length, 2);
	assert.equal(updated.occurrences[1].findingId, 'f2');
	assert.equal(updated.status, 'open'); // untouched
	assert.equal(updated.priority, 'low'); // untouched
	assert.equal(updated.lastDetectedAt, new Date(2000).toISOString());
});

test('appendOccurrence on unknown bug returns null', async () => {
	const { service } = tempBackend();
	assert.equal(await service.appendOccurrence('BUG-9999', { findingId: 'x' }), null);
});

test('list filters by priority and fingerprint', async () => {
	const { service } = tempBackend();
	await service.create({ title: 'a', fingerprint: 'fp-a', priority: 'urgent' });
	await service.create({ title: 'b', fingerprint: 'fp-b' });
	assert.equal((await service.list({ priority: 'urgent' })).length, 1);
	assert.equal((await service.list({ priority: 'requires-review' })).length, 1);
	assert.equal((await service.list({ fingerprint: 'fp-a' })).length, 1);
	assert.equal((await service.list({})).length, 2);
});

test('occurrence history capped at 50 (append-only, last 50 kept)', async () => {
	const { service } = tempBackend();
	const bug = await service.create({ title: 'x' });
	for (let i = 0; i < 55; i++) {
		await service.appendOccurrence(bug.bugNumber, { findingId: `f${i}`, ts: 1000 + i });
	}
	const stored = await service.get(bug.bugNumber);
	assert.equal(stored.occurrences.length, 50);
	assert.equal(stored.occurrences[0].findingId, 'f5'); // oldest dropped
});

test('findingToBugInput carries Phase 12 provenance, never priority', () => {
	const finding = {
		title: 't', severity: 'critical', category: 'network', fingerprint: 'fp-1', ts: 1700000000000,
		reviewRouting: { verification: { outcome: 'Verified Defect', canConfirm: true } },
		data: {}
	};
	const input = findingToBugInput(finding, { runId: 'r1' });
	assert.equal(input.fingerprint, 'fp-1');
	assert.equal(input.sourceModule, 'dom-intelligence-bug-detection');
	assert.equal(input.verificationStatus, 'verified_defect');
	assert.equal(input.firstDetectedAt, new Date(1700000000000).toISOString());
	assert.equal(input.priority, undefined); // engine NEVER sets priority
	assert.equal(input.status, 'open');
});

test('findingToBugInput without reviewRouting leaves verificationStatus null (not fabricated)', () => {
	const input = findingToBugInput({ title: 't', severity: 'low', data: {} }, {});
	assert.equal(input.verificationStatus, null);
});

test('invalid priority via create → 422-shaped BugValidationError', async () => {
	const { service } = tempBackend();
	await assert.rejects(
		() => service.create({ title: 'x', priority: 'critical' }),
		(error) => error.code === 'QASE_BUG_INVALID' && /priority/.test(error.message)
	);
});

test('migration 058 (authored as 055) exists, is forward-only named, and only ADDs columns', () => {
	const sql = fs.readFileSync(
		path.join(path.dirname(new URL(import.meta.url).pathname), '../../..', 'server/postgres/migrations/060_bug_phase12_provenance.sql'),
		'utf8'
	);
	assert.match(sql, /ADD COLUMN IF NOT EXISTS fingerprint text/);
	assert.match(sql, /ADD COLUMN IF NOT EXISTS priority text/);
	assert.match(sql, /ADD COLUMN IF NOT EXISTS occurrences jsonb NOT NULL DEFAULT '\[\]'::jsonb/);
	assert.match(sql, /CREATE INDEX IF NOT EXISTS bugs_fingerprint_idx/);
	assert.match(sql, /BEGIN;/);
	assert.match(sql, /COMMIT;/);
	// No destructive statements anywhere.
	assert.doesNotMatch(sql, /DROP TABLE/i);
	assert.doesNotMatch(sql, /DROP COLUMN/i);
	assert.doesNotMatch(sql, /ALTER COLUMN.*TYPE/i);
	assert.doesNotMatch(sql, /DELETE FROM/i);
});
