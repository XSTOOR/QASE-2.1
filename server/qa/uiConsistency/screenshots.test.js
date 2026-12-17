/**
 * UIC-09 (#24551) — component screenshot comparison unit tests (pure parts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import {
	DEFAULT_SCREENSHOT_OPTIONS,
	captureComponentClip,
	compareComponentClips,
	persistComponentEvidence
} from './screenshots.js';

function solidPng(width, height, [r, g, b]) {
	const png = new PNG({ width, height });
	for (let i = 0; i < png.data.length; i += 4) {
		png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
	}
	return PNG.sync.write(png);
}

test('exports and defaults: thresholds, AA off, padding bounded (#24551)', () => {
	assert.equal(DEFAULT_SCREENSHOT_OPTIONS.includeAA, false, 'anti-aliasing excluded by default (noise)');
	assert.ok(DEFAULT_SCREENSHOT_OPTIONS.threshold > 0 && DEFAULT_SCREENSHOT_OPTIONS.threshold <= 1);
	assert.ok(DEFAULT_SCREENSHOT_OPTIONS.ignoreRatio >= 0);
});

test('captureComponentClip: refuses without live page/locator (#24551)', async () => {
	const none = await captureComponentClip(null, null);
	assert.equal(none.ok, false);
	const noPage = await captureComponentClip(null, {});
	assert.equal(noPage.ok, false);
	assert.match(noPage.reason, /live page/);
});

test('compareComponentClips: identical clips → diff 0, not notable (#24551)', () => {
	const png = solidPng(50, 20, [200, 30, 40]);
	const a = { ok: true, png, viewport: { width: 1280, height: 800 } };
	const b = { ok: true, png, viewport: { width: 1280, height: 800 } };
	const result = compareComponentClips(a, b);
	assert.equal(result.ok, true);
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 0);
	assert.equal(result.diffRatio, 0);
	assert.equal(result.notable, false);
});

test('compareComponentClips: real pixel differences detected with honest numbers (#24551)', () => {
	const a = { ok: true, png: solidPng(50, 20, [0, 0, 0]), viewport: { width: 1280, height: 800 } };
	const b = { ok: true, png: solidPng(50, 20, [255, 0, 0]), viewport: { width: 1280, height: 800 } };
	const result = compareComponentClips(a, b);
	assert.equal(result.status, 'diff');
	assert.equal(result.diffPixels, 1000, 'all pixels differ');
	assert.equal(result.diffRatio, 1);
	assert.equal(result.notable, true);
	assert.ok(result.diffPng?.length > 0, 'diff overlay produced');
});

test('compareComponentClips: ignoreRatio noise floor — small diffs honest but not notable (#24551)', () => {
	// 2 of 50*20=1000 pixels differ → ratio 0.002
	const aPng = new PNG({ width: 50, height: 20 });
	const bPng = new PNG({ width: 50, height: 20 });
	for (let i = 0; i < aPng.data.length; i += 4) {
		aPng.data[i] = 100; aPng.data[i + 1] = 100; aPng.data[i + 2] = 100; aPng.data[i + 3] = 255;
		bPng.data[i] = 100; bPng.data[i + 1] = 100; bPng.data[i + 2] = 100; bPng.data[i + 3] = 255;
	}
	// A few strongly-differing pixels → ratio above the 0.001 default floor
	// (per-pixel color distance large enough to be a REAL diff, not AA noise)
	for (const offset of [0, 4, 8, 12]) {
		aPng.data[offset] = 255; aPng.data[offset + 1] = 0; aPng.data[offset + 2] = 0;
		bPng.data[offset] = 0; bPng.data[offset + 1] = 0; bPng.data[offset + 2] = 255;
	}
	const a = { ok: true, png: PNG.sync.write(aPng), viewport: { width: 1280, height: 800 } };
	const b = { ok: true, png: PNG.sync.write(bPng), viewport: { width: 1280, height: 800 } };
	// default ignoreRatio 0.001 → 0.002 > 0.001 IS notable; with a higher floor
	const defaultFloor = compareComponentClips(a, b);
	assert.equal(defaultFloor.diffPixels, 4);
	assert.equal(defaultFloor.notable, true, 'above default floor');
	const raised = compareComponentClips(a, b, { ignoreRatio: 0.01 });
	assert.equal(raised.notable, false, 'below raised floor — honest but not notable');
	assert.equal(raised.diffPixels, 4, 'numbers still reported');
});

test('compareComponentClips: viewport mismatch skipped honestly (#24551)', () => {
	const png = solidPng(50, 20, [0, 0, 0]);
	const a = { ok: true, png, viewport: { width: 1280, height: 800 } };
	const b = { ok: true, png, viewport: { width: 375, height: 667 } };
	const result = compareComponentClips(a, b);
	assert.equal(result.status, 'skipped');
	assert.match(result.reason, /viewport mismatch/);
});

test('compareComponentClips: null viewport provenance skipped; DSF mismatch skipped (#24551)', () => {
	const png = solidPng(50, 20, [0, 0, 0]);
	// missing viewport → never compared blind
	const blind = compareComponentClips(
		{ ok: true, png, viewport: null },
		{ ok: true, png, viewport: { width: 1280, height: 800 } }
	);
	assert.equal(blind.status, 'skipped');
	assert.match(blind.reason, /no viewport provenance/);
	// DSF 1 vs 2 → skipped even with matching viewport size
	const dsf = compareComponentClips(
		{ ok: true, png, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 },
		{ ok: true, png, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }
	);
	assert.equal(dsf.status, 'skipped');
	assert.match(dsf.reason, /deviceScaleFactor mismatch/);
	// unknown DSF on one side → comparison proceeds (guard requires both)
	const unknownDsf = compareComponentClips(
		{ ok: true, png, viewport: { width: 1280, height: 800 }, deviceScaleFactor: null },
		{ ok: true, png, viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }
	);
	assert.equal(unknownDsf.status, 'diff');
});

test('compareComponentClips: size mismatch reported, never force-compared (#24551)', () => {
	const a = { ok: true, png: solidPng(50, 20, [0, 0, 0]), viewport: { width: 1280, height: 800 } };
	const b = { ok: true, png: solidPng(50, 21, [0, 0, 0]), viewport: { width: 1280, height: 800 } };
	const result = compareComponentClips(a, b);
	assert.equal(result.status, 'size-mismatch');
	assert.deepEqual(result.baseline, { width: 50, height: 20 });
	assert.deepEqual(result.current, { width: 50, height: 21 });
});

test('compareComponentClips: missing clips refused (#24551)', () => {
	const none = compareComponentClips(null, null);
	assert.equal(none.ok, false);
	assert.equal(none.status, 'skipped');
	const failed = compareComponentClips({ ok: false, reason: 'hidden' }, { ok: true, png: solidPng(10, 10, [0, 0, 0]) });
	assert.equal(failed.status, 'skipped');
	assert.match(failed.reason, /hidden/);
});

test('persistComponentEvidence: artifacts saved with ART ids, no orphans on failure (#24551)', async () => {
	const store = {
		saves: [],
		save(session, entry) {
			const id = `ART-${String(this.saves.length + 1).padStart(8, '0')}`;
			this.saves.push({ id, ...entry });
			return { artifactId: id };
		},
		remove(sessionId, id) { this.saves = this.saves.filter(s => s.id !== id); }
	};
	const session = { id: 'sess-1' };
	const before = { png: solidPng(10, 10, [0, 0, 0]) };
	const after = { png: solidPng(10, 10, [255, 255, 255]) };
	const diff = { diffPng: solidPng(10, 10, [255, 0, 255]) };
	const result = await persistComponentEvidence(store, session, { componentKey: 'btn-primary', before, after, diff, label: 'CTA button' });
	assert.equal(result.ok, true);
	assert.match(result.artifacts.before, /^ART-/);
	assert.match(result.artifacts.after, /^ART-/);
	assert.match(result.artifacts.diff, /^ART-/);
	assert.equal(store.saves.length, 3);
	// no store → honest refusal
	const noStore = await persistComponentEvidence(null, session, { componentKey: 'x', before, after });
	assert.equal(noStore.ok, false);
	// missing after → refusal, and the before half never persisted
	const missing = await persistComponentEvidence(store, session, { componentKey: 'x', before });
	assert.equal(missing.ok, false);
	assert.equal(store.saves.length, 3, 'no orphaned artifacts');
});

test('persistComponentEvidence: failing store cleans up all saved halves (#24551)', async () => {
	let calls = 0;
	const store = {
		saves: [],
		save(session, entry) {
			calls++;
			if (calls === 3) throw new Error('disk full');
			const id = `ART-${String(calls).padStart(8, '0')}`;
			this.saves.push({ id, ...entry });
			return { artifactId: id };
		},
		remove(sessionId, id) { this.saves = this.saves.filter(s => s.id !== id); }
	};
	const result = await persistComponentEvidence(store, { id: 's' }, {
		componentKey: 'k',
		before: { png: solidPng(10, 10, [0, 0, 0]) },
		after: { png: solidPng(10, 10, [0, 0, 0]) },
		diff: { diffPng: solidPng(10, 10, [255, 0, 255]) }
	});
	assert.equal(result.ok, false);
	assert.equal(store.saves.length, 0, 'orphans removed after failed save');
});
