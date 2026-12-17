import assert from 'node:assert';
import test from 'node:test';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { createArtifactStore, saveEvidencePair } from './artifactStore.js';

function tempRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-evidence-'));
}

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

/** The exact pre-Phase-3 sidecar key set, frozen by the additive contract. */
const LEGACY_KEYS = [
	'artifactId', 'type', 'label', 'fileName', 'originalFileName', 'bytes', 'contentType',
	'capturedAt', 'sessionId', 'environmentId', 'device', 'os', 'osVersion', 'browser',
	'browserVersion', 'launchedEngine', 'observedUserAgent', 'viewport', 'executionLevel',
	'executionProvider', 'evidenceHeader'
];

test('new saves preserve all legacy keys and add only the required integrity digest without optional Phase 3 fields', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const meta = store.save({ id: 'p3-legacy' }, { fileName: 'shot.png', bytes: PNG });
	assert.deepStrictEqual(Object.keys(meta).sort(), [...LEGACY_KEYS, 'integrity'].sort());
	assert.deepStrictEqual(meta.integrity, { algorithm: 'sha256', sha256: createHash('sha256').update(PNG).digest('hex') });
	assert.equal(meta.checkId, undefined);
	assert.equal(meta.projectId, undefined);
	assert.equal(meta.executionId, undefined);
	assert.equal(meta.scrollPosition, undefined);
	assert.equal(meta.deviceProfile, undefined);
	assert.equal(meta.url, undefined);
});

test('save stamps checkId, projectId, executionId, deviceProfile, url and scrollPosition when provided', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const meta = store.save(
		{ id: 'p3-stamped' },
		{
			fileName: 'NAV-004-failure.png', bytes: PNG, type: 'screenshot', label: 'NAV-004',
			checkId: 'NAV-004', projectId: '3542', executionId: 'exec-77', deviceProfile: 'desktop',
			url: 'http://127.0.0.1:4311/demo/qa-lab/navlab',
			scrollPosition: { scrollTop: 100, maxScrollTop: 801 }
		}
	);
	assert.equal(meta.checkId, 'NAV-004');
	assert.equal(meta.projectId, '3542');
	assert.equal(meta.executionId, 'exec-77');
	assert.equal(meta.deviceProfile, 'desktop');
	assert.equal(meta.url, 'http://127.0.0.1:4311/demo/qa-lab/navlab');
	assert.deepEqual(meta.scrollPosition, { scrollTop: 100, maxScrollTop: 801 });
	// Sidecar on disk round-trips the new fields.
	const disk = store.get('p3-stamped', meta.artifactId);
	assert.equal(disk.meta.checkId, 'NAV-004');
	assert.deepEqual(disk.meta.scrollPosition, { scrollTop: 100, maxScrollTop: 801 });
});

test('path-traversal checkIds are rejected; scoped ids keep their unit prefix', () => {
	const store = createArtifactStore({ root: tempRoot() });
	// Phase 4.3: a scoped checkId like "navigation:/help" is a legitimate
	// identifier and MUST round-trip intact (it used to be basename-truncated
	// to "help", breaking check→evidence association in the Results UI).
	const scoped = store.save({ id: 'p3-scoped' }, { fileName: 'x.png', bytes: PNG, checkId: 'navigation:/help' });
	assert.equal(scoped.checkId, 'navigation:/help');
	const { meta: disk } = store.get('p3-scoped', scoped.artifactId);
	assert.equal(disk.checkId, 'navigation:/help');
	// Genuinely hostile ids are still rejected outright.
	const meta = store.save({ id: 'p3-evil' }, { fileName: 'x.png', bytes: PNG, checkId: '../../etc/passwd' });
	assert.ok(!('checkId' in meta), `traversal checkId rejected, got ${meta.checkId}`);
	const entries = fs.readdirSync(path.dirname(store.get('p3-evil', meta.artifactId).meta.fileName));
	// Nothing escaped the artifact directory.
	for (const entry of entries) assert.ok(!entry.includes('..'), entry);
});

test('non-string provenance fields never emit a sidecar key', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const meta = store.save({ id: 'p3-empty' }, { fileName: 'x.png', bytes: PNG, checkId: '', projectId: undefined, url: 42, deviceProfile: {} });
	assert.ok(!('checkId' in meta), 'empty string checkId emits no key');
	assert.ok(!('projectId' in meta), 'undefined projectId emits no key');
	assert.ok(!('url' in meta), 'non-string url emits no key');
	assert.ok(!('deviceProfile' in meta), 'object deviceProfile emits no key');
	const { meta: disk } = store.get('p3-empty', meta.artifactId);
	assert.ok(!('url' in disk) && !('checkId' in disk), 'disk sidecar matches');
});

test('backslash/control-char values are rejected, not silently orphaned', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const meta = store.save({ id: 'p3-bs' }, { fileName: 'x.png', bytes: PNG, checkId: 'NAV\\1', deviceProfile: 'desk\u0007top' });
	assert.ok(!('checkId' in meta), 'backslash checkId rejected outright');
	assert.ok(!('deviceProfile' in meta), 'control-char deviceProfile rejected outright');
	// The artifact remains fully readable — never a self-orphan.
	const { meta: disk } = store.get('p3-bs', meta.artifactId);
	assert.equal(disk.artifactId, meta.artifactId);
});

test('saveEvidencePair stores two real artifacts, both tagged with the checkId', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const { before, after } = saveEvidencePair(store, { id: 'p3-pair' }, {
		checkId: 'SCR-006', before: PNG, after: Buffer.from('89504e470d0a1a0a00', 'hex'),
		deviceProfile: 'desktop', url: '/demo/qa-lab/scroll-lab', scrollPosition: { scrollTop: 100 }
	});
	assert.match(before.fileName, /SCR-006-before\.png$/);
	assert.match(after.fileName, /SCR-006-after\.png$/);
	assert.equal(before.checkId, 'SCR-006');
	assert.equal(after.checkId, 'SCR-006');
	assert.equal(before.deviceProfile, 'desktop');
	assert.deepEqual(after.scrollPosition, { scrollTop: 100 });
	const listed = store.list('p3-pair');
	assert.equal(listed.length, 2);
	const bytesBefore = store.get('p3-pair', before.artifactId).bytes;
	const bytesAfter = store.get('p3-pair', after.artifactId).bytes;
	assert.ok(bytesBefore.length > 0 && bytesAfter.length > 0, 'both halves are real buffers');
	assert.equal(bytesBefore.toString('hex'), PNG.toString('hex'));
});

test('saveEvidencePair refuses placeholder halves', () => {
	const store = createArtifactStore({ root: tempRoot() });
	assert.throws(() => saveEvidencePair(store, { id: 'p3-no-before' }, { checkId: 'SCR-006', before: Buffer.alloc(0), after: PNG }),
		/before screenshot bytes are required/i);
	assert.throws(() => saveEvidencePair(store, { id: 'p3-no-after' }, { checkId: 'SCR-006', before: PNG, after: null }),
		/after screenshot bytes are required/i);
	assert.throws(() => saveEvidencePair(store, { id: 'p3-no-id' }, { before: PNG, after: PNG }),
		/valid check id/i);
});

test('a failed second save leaves no orphaned before-half', () => {
	const store = createArtifactStore({ root: tempRoot() });
	// Store that accepts the first save but fails the second (simulated write error).
	const failing = {
		save: (session, meta) => store.save(session, meta),
		remove: (sessionId, artifactId) => store.remove(sessionId, artifactId)
	};
	let calls = 0;
	const flaky = {
		save: (session, meta) => {
			calls++;
			if (calls === 2) throw new Error('simulated disk failure');
			return store.save(session, meta);
		},
		remove: (sessionId, artifactId) => store.remove(sessionId, artifactId)
	};
	assert.throws(() => saveEvidencePair(flaky, { id: 'p3-orphan' }, { checkId: 'SCR-006', before: PNG, after: PNG }), /simulated disk failure/);
	assert.equal(store.list('p3-orphan').length, 0, 'before-half was rolled back');
	// Sanity: the pair helper is unchanged for a healthy store.
	saveEvidencePair(failing, { id: 'p3-orphan' }, { checkId: 'SCR-006', before: PNG, after: PNG });
	assert.equal(store.list('p3-orphan').length, 2);
});
