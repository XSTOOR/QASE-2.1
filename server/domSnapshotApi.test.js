'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDomSnapshotRoutes } from './domSnapshotApi.js';

function makeServices({ snapshots = [], diffs = [], repository = null, runs = null } = {}) {
	return {
		runs: runs ?? {
			get: async id => ({ id, mode: 'qa', ownerUserId: 'u1' }),
		},
	};
}

async function callApp({ method = 'get', path, services, repository }) {
	const app = express();
	app.use(express.json());
	const effectiveServices = services ?? makeServices();
	createDomSnapshotRoutes({ services: effectiveServices, repository, onError: (_req, res, err) => res.status(500).json({ error: String(err?.message ?? err), stack: String(err?.stack ?? '').slice(0, 400) }) })(app);
	const server = app.listen(0);
	const port = server.address().port;
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
		return { status: response.status, body: await response.json().catch(() => null) };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

test('snapshot list route returns rows scoped to the run, newest first', async () => {
	const repository = {
		listDomSnapshots: async ({ runId }) => ([
			{ snapshotId: 'snap-2', sequenceNumber: 2, testStep: 'after click' },
			{ snapshotId: 'snap-1', sequenceNumber: 1, testStep: 'initial load' },
		]),
	};
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots', repository, services: makeServices() });
	assert.equal(result.status, 200);
	assert.equal(result.body.snapshots.length, 2);
	assert.equal(result.body.snapshots[0].snapshotId, 'snap-2');
});

test('snapshot detail route returns the decompressed payload with redaction intact', async () => {
	const repository = {
		listDomSnapshotPayloads: async ({ runId }) => ([
			{ snapshotId: 'snap-1', payload: { documents: [{ elements: [{ attributes: { type: 'password', value: '••••••••' } }] }] }, compressed: false },
		]),
	};
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots/snap-1', repository });
	assert.equal(result.status, 200);
	assert.equal(result.body.snapshot.snapshotId, 'snap-1');
	assert.equal(result.body.snapshot.payload.documents[0].elements[0].attributes.value, '••••••••');
});

test('unknown snapshot id is an honest 404', async () => {
	const repository = {
		listDomSnapshotPayloads: async () => [],
	};
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots/missing', repository });
	assert.equal(result.status, 404);
	assert.ok(result.body.error);
});

test('diff list route returns rows with change counts', async () => {
	const repository = {
		listDomDiffs: async () => ([
			{ previousSnapshotId: 'snap-1', currentSnapshotId: 'snap-2', changeCounts: { total: 3 } },
		]),
	};
	const result = await callApp({ path: '/api/sessions/run-1/dom-diffs', repository });
	assert.equal(result.status, 200);
	assert.equal(result.body.diffs.length, 1);
	assert.equal(result.body.diffs[0].changeCounts.total, 3);
});

test('local mode (no repository) serves the session summary list from session.domSnapshots', async () => {
	const services = { runs: { get: async id => ({ id, domSnapshots: [{ snapshotId: 's1', sequenceNumber: 1, status: 'completed', testStep: 'initial load' }] }) } };
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots', services, repository: null });
	assert.equal(result.status, 200);
	assert.equal(result.body.snapshots[0].snapshotId, 's1');
});

test('local mode detail without payload storage is an honest 404 (never fabricated)', async () => {
	const services = { runs: { get: async id => ({ id, domSnapshots: [{ snapshotId: 's1' }] }) } };
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots/s1', services, repository: null });
	assert.equal(result.status, 404);
	assert.match(result.body.error, /not stored|unavailable/i);
});

test('runs without the snapshot feature get an empty list, not an error', async () => {
	const services = { runs: { get: async id => ({ id }) } };
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots', services, repository: null });
	assert.equal(result.status, 200);
	assert.deepEqual(result.body.snapshots, []);
});

test('unknown session 404s before any repository call', async () => {
	const services = { runs: { get: async () => null } };
	let repositoryCalled = false;
	const repository = { listDomSnapshots: async () => { repositoryCalled = true; return []; } };
	const result = await callApp({ path: '/api/sessions/nope/dom-snapshots', services, repository });
	assert.equal(result.status, 404);
	assert.equal(repositoryCalled, false);
});

test('limit is bounded (query limit=9999 clamps to repository default)', async () => {
	let seenLimit = null;
	const repository = { listDomSnapshots: async ({ limit }) => { seenLimit = limit; return []; } };
	const result = await callApp({ path: '/api/sessions/run-1/dom-snapshots?limit=9999', repository });
	assert.equal(result.status, 200);
	assert.ok(seenLimit <= 1000);
});
