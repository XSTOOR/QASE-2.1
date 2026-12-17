/**
 * Phase 12 (#22877) · EvidenceCaptureService tests.
 *
 * Ticket requirements covered:
 * - policy modes minimal/standard/full + unknown → standard (fail closed)
 * - manifest per finding: captured / available / absent / failed states
 * - no fabricated evidence: empty fields are "absent", never blank captured
 * - video only referenced when the artifact store actually holds one
 * - sensitive region screenshots skipped (password input)
 * - capture failure recorded transparently, never thrown, never placeholder
 * - runtime/network/console records sanitized (redaction applied)
 * - attachEvidenceManifest is additive — existing evidence untouched
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	EVIDENCE_CAPTURE_VERSION, EVIDENCE_MODES, capturePolicy, evidenceMode,
	buildEvidenceManifest, captureFindingScreenshot, attachEvidenceManifest, summarizeManifest,
} from './evidence.js';

test('evidenceMode resolves configured modes and fails closed to standard', () => {
	assert.equal(evidenceMode({}), 'standard');
	assert.equal(evidenceMode({ QASE_EVIDENCE_MODE: 'minimal' }), 'minimal');
	assert.equal(evidenceMode({ QASE_EVIDENCE_MODE: 'FULL' }), 'full');
	assert.equal(evidenceMode({ QASE_EVIDENCE_MODE: 'bogus' }), 'standard');
	assert.equal(evidenceMode({ QASE_EVIDENCE_MODE: '' }), 'standard');
	assert.deepEqual([...EVIDENCE_MODES], ['minimal', 'standard', 'full']);
});

test('capturePolicy maps modes to capture intents; overrides win', () => {
	const minimal = capturePolicy({ QASE_EVIDENCE_MODE: 'minimal' });
	assert.equal(minimal.captures.video, false);
	assert.equal(minimal.captures.screenshot, true);
	const full = capturePolicy({ QASE_EVIDENCE_MODE: 'full' });
	assert.equal(full.captures.video, true);
	const overridden = capturePolicy({ QASE_EVIDENCE_MODE: 'minimal' }, { video: true });
	assert.equal(overridden.captures.video, true);
});

test('manifest marks screenshot captured when the finding has an artifactId', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1', url: 'https://app.test/x', artifactId: 'ART-11111111', capturedAt: 123, selector: '#x' } });
	const shot = manifest.entries.find(e => e.kind === 'screenshot');
	assert.equal(shot.status, 'captured');
	assert.equal(shot.artifactId, 'ART-11111111');
	assert.equal(shot.pageUrl, 'https://app.test/x');
});

test('manifest records screenshot absent honestly when nothing was captured', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1' } });
	const shot = manifest.entries.find(e => e.kind === 'screenshot');
	assert.equal(shot.status, 'absent');
	assert.ok(shot.reason.length > 10);
	assert.ok(!('artifactId' in shot));
});

test('manifest carries DOM evidence from snapshot references + element context', () => {
	const manifest = buildEvidenceManifest({
		finding: { id: 'f1', url: 'https://app.test/x', element: { fingerprint: 'fp1', tag: 'button' } },
		snapshotReferences: ['snap-1', 'snap-2'],
	});
	const dom = manifest.entries.find(e => e.kind === 'dom');
	assert.equal(dom.status, 'available');
	assert.deepEqual(dom.snapshotReferences.map(r => r.snapshotId), ['snap-1', 'snap-2']);
	assert.equal(dom.element.fingerprint, 'fp1');
});

test('manifest records DOM absent when no snapshot and no element context', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1' } });
	const dom = manifest.entries.find(e => e.kind === 'dom');
	assert.equal(dom.status, 'absent');
	assert.ok(dom.reason);
});

test('runtime-network records only include signals correlated to the finding (URL match), sanitized', () => {
	const signals = [
		{ type: 'network', id: 'net-1', url: 'https://app.test/api/orders', method: 'POST', status: 500, ts: 10 },
		{ type: 'network', id: 'net-2', url: 'https://other.test/zzz', method: 'GET', status: 200, ts: 11 },
		{ type: 'console', id: 'console-1', url: 'https://app.test/x', text: 'Uncaught TypeError: boom', ts: 12 },
	];
	const manifest = buildEvidenceManifest({ finding: { id: 'f1', url: 'https://app.test/x' }, signals });
	const runtime = manifest.entries.find(e => e.kind === 'runtime-network');
	assert.equal(runtime.status, 'available');
	const ids = runtime.records.map(r => r.id);
	assert.ok(ids.includes('net-1') || ids.includes('console-1'));
	assert.ok(!ids.includes('net-2'));
});

test('runtime-network absent when no signals match', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1', url: 'https://app.test/x' }, signals: [{ type: 'network', id: 'net-1', url: 'https://other.test/z', method: 'GET', status: 200 }] });
	const runtime = manifest.entries.find(e => e.kind === 'runtime-network');
	assert.equal(runtime.status, 'absent');
});

test('interaction evidence surfaces expected/actual pair; absent otherwise', () => {
	const withPair = buildEvidenceManifest({ finding: { id: 'f1', url: 'https://app.test/x', expected: 'Form submits', actual: 'Nothing happens' } });
	const interaction = withPair.entries.find(e => e.kind === 'interaction');
	assert.equal(interaction.status, 'available');
	assert.equal(interaction.expected, 'Form submits');
	assert.equal(interaction.actual, 'Nothing happens');

	const without = buildEvidenceManifest({ finding: { id: 'f2' } });
	assert.equal(without.entries.find(e => e.kind === 'interaction').status, 'absent');
});

test('video is referenced only when the artifact store holds a video artifact', () => {
	const withVideo = buildEvidenceManifest({
		finding: { id: 'f1' },
		videoArtifacts: [{ artifactId: 'ART-VIDEO001', type: 'video', contentType: 'video/webm', capturedAt: 99 }],
	});
	const video = withVideo.entries.find(e => e.kind === 'video');
	assert.equal(video.status, 'available');
	assert.equal(video.ref.artifactId, 'ART-VIDEO001');
	assert.ok(video.note.includes('may not align'));

	const withoutVideo = buildEvidenceManifest({ finding: { id: 'f1' }, videoArtifacts: [] });
	const absent = withoutVideo.entries.find(e => e.kind === 'video');
	assert.equal(absent.status, 'absent');
	assert.ok(absent.reason.includes('No session recording'));

	// A video record WITHOUT an artifactId must NOT be claimed available.
	const idless = buildEvidenceManifest({ finding: { id: 'f1' }, videoArtifacts: [{ type: 'video' }] });
	assert.equal(idless.entries.find(e => e.kind === 'video').status, 'absent');
});

test('minimal mode does not include a video entry', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1' }, policy: capturePolicy({ QASE_EVIDENCE_MODE: 'minimal' }) });
	assert.ok(!manifest.entries.some(e => e.kind === 'video'));
});

test('manifest records a FAILED capture with honest error, never a placeholder', async () => {
	// captureFindingScreenshot with an unusable page → attempted, failed, error recorded.
	const result = await captureFindingScreenshot({ page: null, finding: { id: 'f1' } });
	assert.equal(result.attempted, true);
	assert.equal(result.status, 'failed');
	assert.ok(result.error.length > 5);
	assert.ok(result.failedAt);
});

test('captureFindingScreenshot skips sensitive regions by policy', async () => {
	const result = await captureFindingScreenshot({
		page: { isClosed: () => false },
		finding: { id: 'f1', element: { elementType: 'password-input' } },
	});
	assert.equal(result.attempted, false);
	assert.ok(result.reason.includes('Sensitive region'));
});

test('captureFindingScreenshot records artifact-store failure honestly', async () => {
	const failingStore = { save: () => { throw new Error('disk full'); } };
	const page = {
		isClosed: () => false,
		screenshot: async () => Buffer.from('png'),
	};
	const result = await captureFindingScreenshot({ page, artifactStore: failingStore, session: { id: 's1' }, finding: { id: 'f1' } });
	assert.equal(result.attempted, true);
	assert.equal(result.status, 'failed');
	assert.equal(result.error, 'disk full');
});

test('captureFindingScreenshot captures and returns artifactId on success', async () => {
	const store = { save: () => ({ artifactId: 'ART-CAPTURE1' }) };
	const page = { isClosed: () => false, screenshot: async () => Buffer.from('png') };
	const result = await captureFindingScreenshot({ page, artifactStore: store, session: { id: 's1' }, finding: { id: 'f1' } });
	assert.equal(result.status, 'captured');
	assert.equal(result.artifactId, 'ART-CAPTURE1');
});

test('captureFindingScreenshot records timeout as failure, not absence', async () => {
	const page = { isClosed: () => false, screenshot: async () => { throw new Error('Timeout 2000ms exceeded'); } };
	const result = await captureFindingScreenshot({ page, artifactStore: { save: () => ({ artifactId: 'X' }) }, session: { id: 's1' }, finding: { id: 'f1' } });
	assert.equal(result.attempted, true);
	assert.equal(result.status, 'failed');
});

test('attachEvidenceManifest is additive and flags failed captures', () => {
	const finding = { id: 'f1', evidence: 'original evidence', evidenceRefs: [{ type: 'console', id: 'c1' }], artifactId: 'ART-ORIGINAL' };
	const manifest = buildEvidenceManifest({ finding });
	manifest.entries.push({ kind: 'screenshot', status: 'failed', error: 'page closed', failedAt: '2026-12-04T00:00:00Z' });
	attachEvidenceManifest(finding, manifest);
	assert.equal(finding.evidence, 'original evidence');
	assert.deepEqual(finding.evidenceRefs, [{ type: 'console', id: 'c1' }]);
	assert.equal(finding.artifactId, 'ART-ORIGINAL');
	assert.equal(finding.evidenceManifest.version, EVIDENCE_CAPTURE_VERSION);
	assert.deepEqual(finding.evidenceCaptureIssues, ['screenshot']);
});

test('summarizeManifest returns honest counts', () => {
	const manifest = buildEvidenceManifest({ finding: { id: 'f1' } });
	const summary = summarizeManifest(manifest);
	assert.ok(summary.entries >= 3);
	assert.equal(summary.byStatus.failed, 0);
	assert.ok(summary.byKind.screenshot === 1);
});

test('manifest redacts sensitive tokens in network/console record text', () => {
	const signals = [
		{ type: 'console', id: 'console-1', url: 'https://app.test/x', text: 'token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig failed', ts: 1 },
	];
	const manifest = buildEvidenceManifest({ finding: { id: 'f1', url: 'https://app.test/x' }, signals });
	const record = manifest.entries.find(e => e.kind === 'runtime-network').records[0];
	assert.ok(!record.text.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
	assert.ok(record.text.includes('«redacted»'));
});

test('manifest caps entries at the hard limit', () => {
	const snapshotReferences = Array.from({ length: 500 }, (_, i) => `snap-${i}`);
	const manifest = buildEvidenceManifest({ finding: { id: 'f1', element: {} }, snapshotReferences });
	// entries are per-kind, not per-ref: the dom entry's refs are capped instead
	const dom = manifest.entries.find(e => e.kind === 'dom');
	assert.equal(dom.snapshotReferences.length <= 40, true);
});

test('buildEvidenceManifest never throws on malformed input', () => {
	assert.doesNotThrow(() => buildEvidenceManifest({}));
	assert.doesNotThrow(() => buildEvidenceManifest({ finding: null, signals: 'garbage', snapshotReferences: null }));
	const manifest = buildEvidenceManifest({ finding: null });
	assert.equal(manifest.findingId, null);
	assert.ok(Array.isArray(manifest.entries));
});
