'use strict';
/**
 * Phase 06 §6.6 unit tests — visual baselines (pure functions; browser
 * coverage rides the real-Chromium matrix in ticket #22441).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { captureBaseline, compareAgainstBaseline, persistDiffArtifact } from './visualBaseline.js';

function solidPng(width, height, [r, g, b]) {
	const png = new PNG({ width, height });
	for (let i = 0; i < png.data.length; i += 4) {
		png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
	}
	return PNG.sync.write(png);
}

function baselineFor(bytes, viewport) {
	return { kind: 'visual-baseline', approved: true, capturedAt: 'now', url: 'http://x/', viewport, artifactId: 'ART-1', bytes };
}

test('no approved baseline → Potential Issue summary, never a confirmed defect', () => {
	const result = compareAgainstBaseline({ baseline: null, currentBytes: solidPng(10, 10, [0, 0, 0]), viewport: { width: 10, height: 10 } });
	assert.equal(result.ok, true);
	assert.equal(result.status, 'potential-issue');
	assert.match(result.reason, /No approved visual baseline/);
});

test('viewport mismatch is skipped honestly (guard before any pixels)', () => {
	const result = compareAgainstBaseline({
		baseline: baselineFor(solidPng(10, 10, [0, 0, 0]), { width: 10, height: 10, deviceScaleFactor: 1 }),
		currentBytes: solidPng(20, 20, [0, 0, 0]),
		viewport: { width: 20, height: 20 },
	});
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /viewport mismatch/);
});

test('deviceScaleFactor mismatch is skipped (only matching dsf compares)', () => {
	const result = compareAgainstBaseline({
		baseline: baselineFor(solidPng(10, 10, [0, 0, 0]), { width: 10, height: 10, deviceScaleFactor: 2 }),
		currentBytes: solidPng(10, 10, [0, 0, 0]),
		viewport: { width: 10, height: 10, deviceScaleFactor: 1 },
	});
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /deviceScaleFactor mismatch/);
});

test('identical screenshots at matching viewport → zero diff', () => {
	const png = solidPng(12, 12, [40, 80, 120]);
	const result = compareAgainstBaseline({
		baseline: baselineFor(png, { width: 12, height: 12, deviceScaleFactor: 1 }),
		currentBytes: PNG.sync.read(png).data && png, // same bytes
		viewport: { width: 12, height: 12, deviceScaleFactor: 1 },
	});
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 0);
	assert.equal(result.diffRatio, 0);
});

test('changed pixels are reported with a diff PNG', () => {
	const a = solidPng(12, 12, [10, 10, 10]);
	const b = solidPng(12, 12, [200, 200, 200]);
	const result = compareAgainstBaseline({
		baseline: baselineFor(a, { width: 12, height: 12, deviceScaleFactor: 1 }),
		currentBytes: b,
		viewport: { width: 12, height: 12, deviceScaleFactor: 1 },
	});
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 144, 'all 12×12 pixels differ');
	assert.ok(result.diffRatio > 0.9);
	assert.ok(Buffer.isBuffer(result.diffPng) && result.diffPng.length > 0);
});

test('opt-in masking excludes regions and is documented in the evidence', () => {
	// Build a 10×10 baseline and a current with one quadrant changed.
	const base = new PNG({ width: 10, height: 10 });
	const cur = new PNG({ width: 10, height: 10 });
	for (let y = 0; y < 10; y++) {
		for (let x = 0; x < 10; x++) {
			const idx = (10 * y + x) * 4;
			base.data[idx] = 0; base.data[idx + 1] = 0; base.data[idx + 2] = 0; base.data[idx + 3] = 255;
			const changed = x < 5 && y < 5; // top-left quadrant
			cur.data[idx] = changed ? 255 : 0; cur.data[idx + 1] = 0; cur.data[idx + 2] = 0; cur.data[idx + 3] = 255;
		}
	}
	const baseBuf = PNG.sync.write(base);
	const result = compareAgainstBaseline({
		baseline: baselineFor(baseBuf, { width: 10, height: 10, deviceScaleFactor: 1 }),
		currentBytes: PNG.sync.write(cur),
		viewport: { width: 10, height: 10, deviceScaleFactor: 1 },
		mask: [{ x: 0, y: 0, width: 5, height: 5 }], // mask exactly the changed quadrant
	});
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 0, 'masked region does not diff');
	assert.equal(result.mask.rectangles, 1, 'masking documented');
	assert.match(result.mask.region, /opt-in/);
});

test('invalid mask is skipped with a reason, never silently ignored', () => {
	const png = solidPng(10, 10, [0, 0, 0]);
	const result = compareAgainstBaseline({
		baseline: baselineFor(png, { width: 10, height: 10, deviceScaleFactor: 1 }),
		currentBytes: png,
		viewport: { width: 10, height: 10, deviceScaleFactor: 1 },
		mask: [{ x: 'left', y: 0, width: 5, height: 5 }],
	});
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /numeric x, y/);
});

test('captureBaseline requires integer viewport and an artifact store', async () => {
	const store = { save: () => ({ artifactId: 'ART-TEST' }) };
	const page = { url: () => 'http://x/', screenshot: async () => Buffer.from([1, 2, 3]) };
	const badVp = await captureBaseline(page, { session: { id: 's1' }, artifactStore: store, viewport: { width: 640, height: 480.5 } });
	assert.equal(badVp.ok, false);
	assert.match(badVp.reason, /integers/);
	const noStore = await captureBaseline(page, { session: { id: 's1' }, artifactStore: null, viewport: { width: 640, height: 480 } });
	assert.equal(noStore.ok, false);
	assert.match(noStore.reason, /no artifact store/);
});

test('captureBaseline registers an approved baseline through the store', async () => {
	const saved = [];
	const store = { save: (session, spec) => { saved.push(spec); return { artifactId: 'ART-AB12' }; } };
	const page = { url: () => 'http://x/page', screenshot: async () => Buffer.from([137, 80, 78, 71]) };
	const result = await captureBaseline(page, {
		session: { id: 's1' }, artifactStore: store,
		viewport: { width: 375, height: 667, deviceScaleFactor: 2, name: 'mobile' },
	});
	assert.equal(result.ok, true);
	assert.equal(result.artifactId, 'ART-AB12');
	assert.equal(result.baseline.approved, true);
	assert.deepEqual(result.baseline.viewport, { width: 375, height: 667, deviceScaleFactor: 2, name: 'mobile' });
	assert.equal(saved[0].type, 'screenshot');
	assert.match(saved[0].fileName, /^layout-baseline-/);
});

test('persistDiffArtifact stores the diff PNG and returns the id', async () => {
	const saved = [];
	const store = { save: (session, spec) => { saved.push(spec); return { artifactId: 'ART-DIFF1' }; } };
	const id = await persistDiffArtifact(Buffer.from([1, 2, 3, 4]), { session: { id: 's1' }, artifactStore: store, viewport: { width: 1280, height: 800, name: 'desktop' } });
	assert.equal(id, 'ART-DIFF1');
	assert.equal(saved[0].type, 'screenshot');
	assert.match(saved[0].fileName, /^layout-diff-desktop/);
	// Honest null when there is nothing to persist.
	assert.equal(await persistDiffArtifact(null, { session: { id: 's1' }, artifactStore: store }), null);
	assert.equal(await persistDiffArtifact(Buffer.from([1]), { session: { id: 's1' }, artifactStore: null }), null);
});

test('baseline bytes from the artifact store can be used when provided', () => {
	const png = solidPng(8, 8, [9, 9, 9]);
	const result = compareAgainstBaseline({
		baseline: { approved: true, viewport: { width: 8, height: 8, deviceScaleFactor: 1 }, bytes: png, artifactId: 'A' },
		currentBytes: png,
		viewport: { width: 8, height: 8, deviceScaleFactor: 1 },
	});
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 0);
});
