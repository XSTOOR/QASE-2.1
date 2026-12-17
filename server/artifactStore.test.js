import assert from 'node:assert';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArtifactStore, executionMetadataFor } from './artifactStore.js';

function tempRoot() {
	// A unique directory per store instance keeps tests isolated.
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-artifacts-'));
}

test('QA screenshots retain their own viewport and action without changing the run or older artifacts', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const desktop = { width: 1440, height: 900 };
	const mobile = { width: 390, height: 844 };
	const session = { id: 'qa-evidence', runtimeFacts: { viewport: desktop } };
	const image = { fileName: 'shot.jpg', bytes: Buffer.from('test') };
	const first = store.save(session, image);
	const checkId = 'navigation:/catalog';
	const capture = store.save(session, { ...image, viewport: mobile, checkId, controlIndex: 0 });
	const saved = store.get(session.id, capture.artifactId).meta;
	assert.deepStrictEqual(saved.viewport, mobile);
	assert.strictEqual(saved.checkId, checkId);
	assert.strictEqual(saved.controlIndex, 0);
	assert.deepStrictEqual(session.runtimeFacts.viewport, desktop);
	assert.deepStrictEqual(store.get(session.id, first.artifactId).meta, first);
	assert.deepStrictEqual(store.save(session, image).viewport, desktop);
});

test('executionMetadataFor prefers recorded runtime facts over requested level', () => {
	const meta = executionMetadataFor(
		{ executionLevel: 'SIMULATED', runtimeFacts: { executionLevel: 'REAL_DEVICE', provider: 'lab-x' } },
		{ level: 'SIMULATED', provider: 'local' }
	);
	assert.equal(meta.executionLevel, 'REAL_DEVICE');
	assert.equal(meta.executionProvider, 'lab-x');
});

test('executionMetadataFor falls back to session level, then bridge, then null', () => {
	assert.equal(executionMetadataFor({ executionLevel: 'VIRTUAL_DEVICE' }).executionLevel, 'VIRTUAL_DEVICE');
	assert.equal(executionMetadataFor({}, { level: 'SIMULATED', provider: 'local-simulation' })
		.executionLevel, 'SIMULATED');
	assert.equal(executionMetadataFor({}).executionLevel, null);
});

test('save stamps full environment + execution metadata and survives listing', () => {
	const store = createArtifactStore({ root: tempRoot });
	const png = Buffer.from('89504e470d0a1a0a', 'hex');
	const meta = store.save(
		{
			id: 'run-1',
			environmentSnapshot: {
				envId: 'ENV-AND-GALS24-14-CHR-138', device: 'Samsung Galaxy S24', os: 'android',
				osVersion: '14', browser: 'Chrome', browserVersion: '138'
			},
			executionLevel: 'SIMULATED',
			executionProviderActual: 'local-simulation'
		},
		{ type: 'screenshot', fileName: 'shot.png', bytes: png }
	);
	assert.match(meta.artifactId, /^ART-[0-9A-F]{8}$/);
	assert.equal(meta.executionLevel, 'SIMULATED');
	assert.equal(meta.executionProvider, 'local-simulation');
	assert.equal(meta.device, 'Samsung Galaxy S24');
	assert.equal(meta.osVersion, '14');
	assert.equal(meta.browser, 'Chrome');
	assert.equal(meta.contentType, 'image/png');
	assert.equal(meta.bytes, png.length);

	const listed = store.list('run-1');
	assert.ok(listed.some(entry => entry.artifactId === meta.artifactId));
});

test('get returns bytes + metadata; unknown ids return null', () => {
	const store = createArtifactStore({ root: tempRoot });
	store.save({ id: 'run-2' }, { fileName: 'a.png', bytes: Buffer.from('hi') });
	const found = store.get('run-2', store.list('run-2')[0].artifactId);
	assert.ok(found);
	assert.equal(found.bytes.toString(), 'hi');
	assert.equal(found.meta.executionLevel, null); // honestly absent, not faked
	assert.equal(store.get('run-2', 'ART-NOPE'), null);
	assert.equal(store.get('../etc', 'x'), null);
});

test('removeAll prunes artifacts without orphans', () => {
	const store = createArtifactStore({ root: tempRoot });
	store.save({ id: 'run-3' }, { fileName: 'a.png', bytes: Buffer.from('x') });
	assert.equal(store.list('run-3').length, 1);
	assert.equal(store.removeAll('run-3'), true);
	assert.equal(store.list('run-3').length, 0);
	assert.equal(store.removeAll('run-3'), false);
});

test('repeated filenames preserve immutable bytes for every artifact', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const first = store.save({ id: 'repeat-run' }, { fileName: 'final.jpg', bytes: Buffer.from('first') });
	const second = store.save({ id: 'repeat-run' }, { fileName: 'final.jpg', bytes: Buffer.from('second') });
	assert.notEqual(first.fileName, second.fileName);
	assert.equal(store.get('repeat-run', first.artifactId).bytes.toString(), 'first');
	assert.equal(store.get('repeat-run', second.artifactId).bytes.toString(), 'second');
});

test('JSON evidence payloads never appear as metadata entries', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const meta = store.save({ id: 'json-run' }, { fileName: 'evidence.json', bytes: Buffer.from(JSON.stringify({ type: 'evidence-bundle' })) });
	assert.deepEqual(store.list('json-run').map(item => item.artifactId), [meta.artifactId]);
});

test('independent worker and API stores retrieve evidence from the shared root', () => {
	const root = tempRoot();
	const worker = createArtifactStore({ root });
	const meta = worker.save({ id: 'shared-run' }, { fileName: 'frame.jpg', bytes: Buffer.from('evidence') });
	const api = createArtifactStore({ root });
	assert.equal(api.list('shared-run').length, 1);
	assert.equal(api.get('shared-run', meta.artifactId).bytes.toString(), 'evidence');
});

// ---- P14-2 (#25129): evidence integrity -------------------------------------

test('save persists a sha256 digest that verifies on read', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const png = Buffer.from('89504e470d0a1a0a6789', 'hex');
	const meta = store.save({ id: 'integ-run' }, { fileName: 'shot.png', bytes: png });
	assert.equal(meta.integrity.algorithm, 'sha256');
	assert.match(meta.integrity.sha256, /^[a-f0-9]{64}$/);
	const found = store.get('integ-run', meta.artifactId);
	assert.ok(found);
	// get() succeeds exactly because the digest matched.
	assert.equal(found.bytes.length, png.length);
	const withVerdict = store.getWithIntegrity('integ-run', meta.artifactId);
	assert.deepEqual(withVerdict.integrity, { verified: true, reason: null });
});

test('tampered bytes fail the read honestly (QASE_ARTIFACT_INTEGRITY), never serve', () => {
	const root = fixedRoot();
	const store = createArtifactStore({ root });
	const meta = store.save({ id: 'tamper-run' }, { fileName: 'shot.png', bytes: Buffer.from('original-evidence') });
	// Mutate the stored bytes behind the store's back.
	const filePath = path.join(dirOf(root, 'tamper-run'), meta.fileName);
	fs.writeFileSync(filePath, Buffer.from('tampered-evidence'));
	assert.throws(() => store.get('tamper-run', meta.artifactId), error => {
		assert.equal(error.code, 'QASE_ARTIFACT_INTEGRITY');
		assert.equal(error.reason, 'checksum-mismatch');
		return true;
	});
	// getWithIntegrity reports the same verdict without throwing.
	const verdict = store.getWithIntegrity('tamper-run', meta.artifactId);
	assert.equal(verdict.integrity.verified, false);
	assert.equal(verdict.integrity.reason, 'checksum-mismatch');
});

test('legacy sidecar without a digest reads unverified, never fabricated-clean', () => {
	const root = fixedRoot();
	const store = createArtifactStore({ root });
	const meta = store.save({ id: 'legacy-run' }, { fileName: 'old.png', bytes: Buffer.from('legacy') });
	// Strip the integrity field from the sidecar (pre-P14-2 shape).
	const sidecarPath = path.join(dirOf(root, 'legacy-run'), `${meta.artifactId}.json`);
	const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
	delete sidecar.integrity;
	fs.writeFileSync(sidecarPath, JSON.stringify(sidecar));
	const verdict = store.getWithIntegrity('legacy-run', meta.artifactId);
	assert.deepEqual(verdict.integrity, { verified: false, reason: 'missing-digest' });
	// getWithIntegrity still exposes the legacy bytes (readable, honestly
	// unverified); get() refuses anything unverified, including legacy.
	assert.equal(verdict.bytes.toString(), 'legacy');
	assert.throws(() => store.get('legacy-run', meta.artifactId), /Artifact integrity failure \(missing-digest\)/);
});

test('an invalid digest in the sidecar is rejected, not compared', () => {
	const root = fixedRoot();
	const store = createArtifactStore({ root });
	const meta = store.save({ id: 'bad-digest-run' }, { fileName: 'a.png', bytes: Buffer.from('x') });
	const sidecarPath = path.join(dirOf(root, 'bad-digest-run'), `${meta.artifactId}.json`);
	const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
	sidecar.integrity.sha256 = 'not-a-hex-digest';
	fs.writeFileSync(sidecarPath, JSON.stringify(sidecar));
	const verdict = store.getWithIntegrity('bad-digest-run', meta.artifactId);
	assert.equal(verdict.integrity.reason, 'invalid-digest');
	assert.throws(() => store.get('bad-digest-run', meta.artifactId), /Artifact integrity failure \(invalid-digest\)/);
});

test('image magic bytes correct the declared content type honestly', () => {
	const store = createArtifactStore({ root: tempRoot() });
	const pngBytes = Buffer.from('89504e470d0a1a0a6789', 'hex');
	const pngMeta = store.save({ id: 'sniff-run' }, { fileName: 'real.png', bytes: pngBytes });
	assert.equal(pngMeta.contentType, 'image/png');
	// A .png whose bytes are actually a JPEG reports image/jpeg — never silently wrong.
	const jpegBytes = Buffer.from('ffd8ffe000104a464946', 'hex');
	const mislabeled = store.save({ id: 'sniff-run' }, { fileName: 'fake.png', bytes: jpegBytes });
	assert.equal(mislabeled.contentType, 'image/jpeg');
	// A non-image payload keeps its extension-based type (JSON evidence, etc.).
	const jsonMeta = store.save({ id: 'sniff-run' }, { fileName: 'evidence.json', bytes: Buffer.from('{}') });
	assert.equal(jsonMeta.contentType, 'application/json');
	// A .txt artifact whose bytes are a real PNG reports image/png.
	const txtMeta = store.save({ id: 'sniff-run' }, { fileName: 'image-as.txt', bytes: pngBytes });
	assert.equal(txtMeta.contentType, 'image/png');
});

/** Resolves a fixed temp root directory (test helper). */
function fixedRoot() {
	return fs.mkdtempSync(path.join(os.tmpdir(), 'qase-artifacts-fixed-'));
}

/** Path of a session directory inside a fixed root. */
function dirOf(root, sessionId) {
	return path.join(root, sessionId);
}
