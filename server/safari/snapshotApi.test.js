/**
 * SAF-DOM-057x — Safari snapshot API integration tests (ticket #23807).
 * Real express app + real HTTP (node:test's fetch against an ephemeral
 * listener). Fake storage doubles in-memory are replaced by the REAL
 * createSafariSnapshotStorage with a fake runStore — the routes under test
 * are the real handlers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createSafariSnapshotRoutes } from './snapshotApi.js';
import { createSafariSnapshotStorage } from './snapshotStorage.js';

const quiet = { event() {}, debug() {} };

function fakeRunStore() {
	const commits = [];
	return { __label: 'FAKE-RUN-STORE', commits, async commit(session, type, payload) { commits.push({ type, payload }); return session; } };
}

function snapshotOf(id, sequence, content = 'stable', executionId = 'exec-1') {
	return {
		snapshotId: id,
		sequenceNumber: sequence,
		runId: 'run-1',
		executionId,
		pageUrl: 'https://example.com/page',
		snapshotStatus: 'completed',
		timestamp: `2026-12-09T00:00:${String(10 + sequence).padStart(2, '0')}.000Z`,
		documents: [{
			frameId: 'document',
			elements: [
				{ nodeIndex: 0, parentIndex: null, nodeName: 'DIV', fingerprint: { primary: '#container', hash: `h-${content}-0`, confidence: 'high' }, attributes: { id: 'container' } },
				{ nodeIndex: 1, parentIndex: 0, nodeName: 'BUTTON', fingerprint: { primary: `#btn-${content}`, hash: `h-${content}-1`, confidence: 'high' }, attributes: { id: `btn-${content}` } },
			],
		}],
	};
}

async function startApp(storage) {
	const app = express();
	app.use(express.json({ limit: '512kb' }));
	// Test auth middleware: token header → role.
	app.use((request, response, next) => {
		const token = request.headers['x-test-auth'] ?? null;
		if (token === 'viewer') request.auth = { role: 'viewer', userId: 'u-1' };
		else if (token === 'anon') request.auth = { role: 'pilot', userId: 'u-2' };
		next();
	});
	const onError = (request, response, error, status = 500) => {
		response.status(status).json({ error: String(error?.message ?? 'internal error') });
	};
	createSafariSnapshotRoutes({ storage, onError })(app);
	const server = app.listen(0);
	await new Promise(resolve => server.once('listening', resolve));
	return { server, port: server.address().port };
}

test('SAF-DOM-0572: API list/get — snapshots retrievable with counts and Safari identity (real HTTP)', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: {}, logger: quiet });
	const session = { id: 'run-1', mode: 'qa' };
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	await storage.save({ session, snapshot: snapshotOf('s2', 2, 'v2') });
	await storage.saveDiff({ session, snapshotId: 's2', previousSnapshotId: 's1', report: { diffId: 'diff-s2', executionId: 'exec-1', totalChanges: 2, counts: { added: 1, removed: 1 } } });
	const { server, port } = await startApp(storage);
	try {
		const list = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots?runId=run-1`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(list.executed, true);
		assert.equal(list.count, 2);
		assert.equal(list.snapshots[0].browser, 'Safari');
		assert.equal(list.snapshots[0].snapshotId, 's1');
		assert.equal(list.snapshots[0].elements, 2);
		// By executionId filter.
		const byExec = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots?executionId=exec-1`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(byExec.count, 2);
		// One snapshot.
		const one = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots/s1`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(one.executed, true);
		assert.equal(one.metadata.snapshotId, 's1');
		assert.ok(one.snapshot.documents[0].elements.length === 2);
		// Missing → 404.
		const missing = await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots/s-gone`, { headers: { 'x-test-auth': 'viewer' } });
		assert.equal(missing.status, 404);
		// Diffs list + one diff.
		const diffs = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(diffs.count, 1);
		const diff = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs/diff-s2<-s1`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(diff.report.totalChanges, 2);
	} finally {
		server.close();
	}
});

test('SAF-DOM-0573: API honest empty state, auth 401/403, and role gating', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: {}, logger: quiet });
	const { server, port } = await startApp(storage);
	try {
		// No data → honest empty state (never fabricated).
		const empty = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(empty.executed, false);
		assert.equal(empty.snapshots.length, 0);
		assert.match(empty.reason, /No Safari DOM snapshots/);
		const emptyDiffs = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs`, { headers: { 'x-test-auth': 'viewer' } })).json();
		assert.equal(emptyDiffs.executed, false);
		// Unauthenticated → 401.
		const unauth = await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots`);
		assert.equal(unauth.status, 401);
		// Wrong role → 403.
		const forbidden = await fetch(`http://127.0.0.1:${port}/api/safari/dom-snapshots`, { headers: { 'x-test-auth': 'anon' } });
		assert.equal(forbidden.status, 403);
	} finally {
		server.close();
	}
});

test('SAF-DOM-0574: historical comparison — same document identity returns a real diff; mismatch → 409; missing → 404', async () => {
	const storage = createSafariSnapshotStorage({ runStore: fakeRunStore(), config: {}, logger: quiet });
	const session = { id: 'run-1', mode: 'qa' };
	await storage.save({ session, snapshot: snapshotOf('s1', 1) });
	await storage.save({ session, snapshot: snapshotOf('s2', 2, 'v2') });
	await storage.save({ session, snapshot: { ...snapshotOf('s-frame', 3, 'v3'), documents: [{ frameId: 'document', elements: [] }, { frameId: 'document/frameinner', elements: [] }] } });
	const { server, port } = await startApp(storage);
	try {
		const body = JSON.stringify({ firstSnapshotId: 's1', secondSnapshotId: 's2' });
		const ok = await (await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs/compare`, { method: 'POST', headers: { 'x-test-auth': 'viewer', 'content-type': 'application/json' }, body })).json();
		assert.equal(ok.executed, true);
		assert.equal(ok.browser, 'Safari');
		assert.ok(ok.report);
		// The v2 button replaced the v1 button: at least one change reported.
		const changes = ok.report.changes ?? [];
		assert.ok(changes.length >= 1, 'historical comparison reports the changed element');
		// Missing snapshot → 404 with a clear reason.
		const missing = await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs/compare`, { method: 'POST', headers: { 'x-test-auth': 'viewer', 'content-type': 'application/json' }, body: JSON.stringify({ firstSnapshotId: 's1', secondSnapshotId: 's-gone' }) });
		assert.equal(missing.status, 404);
		const missingBody = await missing.json();
		assert.equal(missingBody.code, 'SNAPSHOT_NOT_FOUND');
		// Different document identity → 409 refusal.
		const mismatch = await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs/compare`, { method: 'POST', headers: { 'x-test-auth': 'viewer', 'content-type': 'application/json' }, body: JSON.stringify({ firstSnapshotId: 's1', secondSnapshotId: 's-frame' }) });
		assert.equal(mismatch.status, 409);
		const mismatchBody = await mismatch.json();
		assert.equal(mismatchBody.code, 'DOCUMENT_IDENTITY_MISMATCH');
		// Validation: missing ids → 400.
		const bad = await fetch(`http://127.0.0.1:${port}/api/safari/dom-diffs/compare`, { method: 'POST', headers: { 'x-test-auth': 'viewer', 'content-type': 'application/json' }, body: JSON.stringify({}) });
		assert.equal(bad.status, 400);
	} finally {
		server.close();
	}
});
