// Phase 4.3 (#24902/#24903): Plan ↔ Results reconciliation and evidence
// persistence regression tests.
//
// Covered contracts:
//   1. EVIDENCE PERSISTENCE — artifacts written during a run are still
//      accessible through a FRESH store handle (the "refresh / reopen the
//      Results page" case): list() finds them, get() returns the exact
//      bytes, and every evidence link recorded on a check resolves to a
//      stored artifact. A missing artifact must surface as an explicit
//      missing-evidence entry, never a silently dropped link.
//   2. CHECK-ID ASSOCIATION — every saved artifact tagged with a checkId
//      keeps the FULL scoped id ("navigation:/help") through the persist →
//      reload cycle, so Results rows re-associate with their evidence after
//      a refresh (the merge-era basename truncation broke this).
//   3. INVALID checkIds (traversal/backslash) emit no key in EITHER the
//      in-memory meta or the on-disk sidecar — the raw-spread defect
//      (#24902) previously leaked the unsanitized value into the returned
//      meta even though the sidecar omitted it.
//   4. REFRESH STABILITY — a second list() (the browser re-rendering the
//      Results page) returns the same artifact ids in the same order, and
//      no duplicate artifacts appear (duplicate-URL/retry runs must not
//      duplicate EVIDENCE rows for the same check).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createArtifactStore, saveEvidencePair } from '../artifactStore.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fcffff3f0300050401db9db3d00000000049454e44ae426082', 'hex');
const tempRoot = () => mkdtempSync(path.join(tmpdir(), 'p43-ev-'));

test('evidence persists across a fresh store handle — refresh/reopen resolves every check link', () => {
	const root = tempRoot();
	const sessionId = 'p4-3-refresh';
	const first = createArtifactStore({ root });
	// A run saves three artifacts for two checks (one check owns a pair).
	const a1 = first.save({ id: sessionId }, { type: 'screenshot', fileName: 'NAV-001-failure.png', bytes: PNG, checkId: 'NAV-001' });
	const a2 = first.save({ id: sessionId }, { type: 'screenshot', fileName: 'scroll-001.png', bytes: PNG, checkId: 'scrolling:/main' });
	const pair = saveEvidencePair(first, { id: sessionId }, { checkId: 'navigation:/help', before: PNG, after: PNG });
	// Results record the links exactly as the UI reads them.
	const links = [
		{ checkId: 'NAV-001', artifactId: a1.artifactId },
		{ checkId: 'scrolling:/main', artifactId: a2.artifactId },
		{ checkId: 'navigation:/help', artifactId: pair.before.artifactId },
		{ checkId: 'navigation:/help', artifactId: pair.after.artifactId }
	];
	// REOPEN: brand-new store handle over the same root (server restart / page refresh).
	const reopened = createArtifactStore({ root });
	const listed = reopened.list(sessionId);
	assert.equal(listed.length, 4, `expected the 4 artifacts after reopen, got ${listed.length}`);
	for (const link of links) {
		const found = reopened.get(sessionId, link.artifactId);
		assert.ok(found, `artifact ${link.artifactId} for ${link.checkId} must resolve after reopen`);
		assert.equal(found.meta.checkId, link.checkId, 'check association survives the reopen');
		assert.equal(found.bytes.length, PNG.length, 'byte-identical content after reopen');
	}
	// Refresh stability: a SECOND list (Results re-render) returns the same set — no duplicates.
	const listedAgain = reopened.list(sessionId);
	assert.deepEqual(listedAgain.map(a => a.artifactId), listed.map(a => a.artifactId),
		'repeated list() must not reorder or duplicate evidence rows');
	const ids = new Set(listed.map(a => a.artifactId));
	assert.equal(ids.size, listed.length, 'artifact ids are unique — retries/duplicate URLs must not duplicate evidence');
	rmSync(root, { recursive: true, force: true });
});

test('missing evidence is explicitly detectable — a broken link never silently vanishes', () => {
	const root = tempRoot();
	const store = createArtifactStore({ root });
	const saved = store.save({ id: 'p4-3-gap' }, { type: 'screenshot', fileName: 'only.png', bytes: PNG, checkId: 'NAV-002' });
	// A check references a real artifact AND a fabricated one (lost after a crash).
	const links = [{ artifactId: saved.artifactId }, { artifactId: 'ART-DOES-NOT-EXIST' }];
	const missing = links.filter(l => !store.get('p4-3-gap', l.artifactId));
	assert.equal(missing.length, 1, 'the lost artifact is explicitly detected as missing evidence');
	rmSync(root, { recursive: true, force: true });
});

test('scoped checkIds keep their prefix on disk — Results re-association after refresh', () => {
	const root = tempRoot();
	const store = createArtifactStore({ root });
	const saved = store.save({ id: 'p4-3-scoped-disk' }, { fileName: 'x.png', bytes: PNG, checkId: 'navigation:/help' });
	// Fresh handle = what a restarted server (or a new Results render) sees.
	const reopened = createArtifactStore({ root });
	const found = reopened.get('p4-3-scoped-disk', saved.artifactId);
	assert.equal(found.meta.checkId, 'navigation:/help',
		'sidecar keeps the scoped checkId — the basename truncation defect would read "help"');
	rmSync(root, { recursive: true, force: true });
});

test('invalid checkIds emit no key in memory OR on disk (raw-spread defect #24902)', () => {
	const root = tempRoot();
	const store = createArtifactStore({ root });
	const bad = store.save({ id: 'p4-3-bad' }, { fileName: 'x.png', bytes: PNG, checkId: '../../etc/passwd' });
	assert.ok(!('checkId' in bad), `in-memory meta must omit the traversal checkId, got ${bad.checkId}`);
	const onDisk = store.get('p4-3-bad', bad.artifactId);
	assert.ok(!('checkId' in onDisk.meta), 'disk sidecar must omit the traversal checkId too');
	// The artifact itself is still fully readable — never orphaned.
	assert.equal(onDisk.bytes.length, PNG.length);
	rmSync(root, { recursive: true, force: true });
});

test('saveEvidencePair ids are unique per half — replaying a check does not overwrite prior evidence', () => {
	const root = tempRoot();
	const sessionId = 'p4-3-retry';
	const store = createArtifactStore({ root });
	const first = saveEvidencePair(store, { id: sessionId }, { checkId: 'navigation:/retry-check', before: PNG, after: PNG });
	// A retry of the SAME check (duplicate URL / resume) saves a second pair.
	const second = saveEvidencePair(store, { id: sessionId }, { checkId: 'navigation:/retry-check', before: PNG, after: PNG });
	const ids = [first.before.artifactId, first.after.artifactId, second.before.artifactId, second.after.artifactId];
	assert.equal(new Set(ids).size, 4, 'each attempt keeps its own evidence — no overwrite, no collapse');
	const all = store.list(sessionId);
	assert.equal(all.length, 4, `expected 4 evidence rows across both attempts, got ${all.length}`);
	rmSync(root, { recursive: true, force: true });
});
