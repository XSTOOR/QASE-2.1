import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPostgresInvestigationRepository } from '../../postgres/investigationRepository.js';

/** Fake pool — captures queries, returns canned results (migrations.test.js pattern). */
function fakePool({ rows = [] } = {}) {
	const queries = [];
	return {
		queries,
		async connect() {
			return {
				async query(sql, params) {
					queries.push({ sql, params });
					return { rows: typeof rows === 'function' ? rows(sql, params) : rows };
				},
				release() {},
			};
		},
	};
}

const RECORD = {
	id: 'INV-ABC123',
	status: 'New',
	priority: 'requires-review',
	affectedPhase: 'edge-dom-07',
	failureCategory: 'module-not-supported',
	failureDescription: 'EDGE-07 unwired',
	events: [{ at: '2026-12-16T12:00:00Z', actor: 'dev@x', event: 'created', to: 'New', note: 'n' }],
	revalidations: [],
};

test('repository: create inserts the investigation row + its events', async () => {
	const pool = fakePool();
	const repo = createPostgresInvestigationRepository(pool);
	await repo.create(RECORD);
	const inserts = pool.queries.filter(q => q.sql.startsWith('INSERT INTO edge_investigations'));
	assert.equal(inserts.length, 1);
	assert.equal(inserts[0].params[0], 'INV-ABC123');
	const events = pool.queries.filter(q => q.sql.startsWith('INSERT INTO edge_investigation_events'));
	assert.equal(events.length, 1);
	assert.equal(events[0].params[1], 'dev@x');
});

test('repository: update rewrites the payload with status/priority projections', async () => {
	const pool = fakePool();
	const repo = createPostgresInvestigationRepository(pool);
	await repo.update('INV-ABC123', { ...RECORD, status: 'Investigating', priority: 'high' });
	const updates = pool.queries.filter(q => q.sql.startsWith('UPDATE edge_investigations'));
	assert.equal(updates.length, 1);
	assert.equal(updates[0].params[1], 'Investigating');
	assert.equal(updates[0].params[2], 'high');
	assert.match(updates[0].params[11], /INV-ABC123/); // payload jsonb
});

test('repository: read parses payload + merges events newest-last', async () => {
	const pool = fakePool({
		rows: (sql) => {
			if (sql.startsWith('SELECT * FROM edge_investigations WHERE')) {
				return [{ id: 'INV-ABC123', payload: JSON.stringify(RECORD), created_at: new Date('2026-12-16T12:00:00Z'), updated_at: new Date('2026-12-16T12:01:00Z'), status: 'New' }];
			}
			if (sql.startsWith('SELECT * FROM edge_investigation_events')) {
				return [{ id: 1, at: new Date('2026-12-16T12:00:00Z'), actor: 'dev@x', event: 'created', to_status: 'New' }];
			}
			return [];
		},
	});
	const repo = createPostgresInvestigationRepository(pool);
	const record = await repo.read('INV-ABC123');
	assert.equal(record.id, 'INV-ABC123');
	assert.equal(record.failureDescription, 'EDGE-07 unwired');
	assert.equal(record.events.length, 1);
	assert.equal(record.events[0].to, 'New');
});

test('repository: read returns null for missing id', async () => {
	const pool = fakePool({ rows: [] });
	const repo = createPostgresInvestigationRepository(pool);
	assert.equal(await repo.read('INV-NOPE'), null);
});

test('repository: listAll bounded, newest-first query', async () => {
	const pool = fakePool({ rows: [] });
	const repo = createPostgresInvestigationRepository(pool);
	await repo.listAll();
	assert.match(pool.queries[0].sql, /ORDER BY created_at DESC/);
	await repo.listAll(99999); // bounded internally
	assert.ok(pool.queries[1].params[0] <= 500);
});

test('repository: appendEvent inserts only', async () => {
	const pool = fakePool({ rows: [] });
	const repo = createPostgresInvestigationRepository(pool);
	await repo.appendEvent({ investigationId: 'INV-ABC123', actor: 'qa@x', event: 'transition', from: 'New', to: 'Investigating', note: 'x', at: '2026-12-16T12:00:00Z' });
	assert.match(pool.queries[0].sql, /^INSERT INTO edge_investigation_events/);
	assert.equal(pool.queries[0].params[0], 'INV-ABC123');
});
