/**
 * Visual regression diff (DOM Intelligence Phase 5, #22034).
 *
 * Pixel-level comparison of two PNG buffers (baseline vs post-interaction)
 * using pixelmatch. Only invoked for defect-flagged scopes, never as a
 * blanket screenshot sweep — visual diffs are EVIDENCE, not a detector:
 * a diff alone is never a finding; it supports a rule-detected defect.
 *
 * No DB persistence of its own — evidence refs ride the report + findings.
 */
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';

const DEFAULT_VISUAL_OPTIONS = Object.freeze({
	threshold: 0.1,          // per-pixel color distance (pixelmatch convention)
	includeAA: false,         // anti-aliasing pixels excluded (noise)
	alpha: 0.1,
	diffColor: [255, 0, 255], // magenta
});

/**
 * Compares two PNG buffers. Honest shapes: size mismatch reports a
 * `sizeMismatch` result with both dimensions instead of failing.
 */
export function compareScreenshots(baselinePng, currentPng, { threshold, includeAA, alpha } = {}) {
	if (!Buffer.isBuffer(baselinePng) || baselinePng.length === 0) return { ok: false, error: 'baseline PNG missing' };
	if (!Buffer.isBuffer(currentPng) || currentPng.length === 0) return { ok: false, error: 'current PNG missing' };
	let a, b;
	try {
		a = PNG.sync.read(baselinePng);
		b = PNG.sync.read(currentPng);
	} catch (error) {
		return { ok: false, error: `PNG decode failed: ${String(error?.message ?? error).slice(0, 200)}` };
	}
	if (a.width !== b.width || a.height !== b.height) {
		return {
			ok: true,
			sizeMismatch: true,
			baseline: { width: a.width, height: a.height },
			current: { width: b.width, height: b.height },
			diffPixels: 0,
			totalPixels: a.width * a.height,
		};
	}
	const options = { ...DEFAULT_VISUAL_OPTIONS, ...(threshold != null ? { threshold } : {}), ...(includeAA != null ? { includeAA } : {}), ...(alpha != null ? { alpha } : {}) };
	const diff = new PNG({ width: a.width, height: b.height });
	const diffPixels = pixelmatch(a.data, b.data, diff.data, a.width, a.height, options);
	return {
		ok: true,
		diffPixels,
		totalPixels: a.width * a.height,
		diffRatio: a.width * a.height > 0 ? diffPixels / (a.width * a.height) : 0,
		diffPng: PNG.sync.write(diff),
	};
}

/**
 * Builds a visual-evidence descriptor for a finding: the diff image only
 * when it exists, always the honest numbers.
 */
export function visualEvidence(result, { maxRatio = 0.5 } = {}) {
	if (!result?.ok) return null;
	if (result.sizeMismatch) {
		return { kind: 'size-mismatch', baseline: result.baseline, current: result.current };
	}
	return {
		kind: 'pixel-diff',
		diffPixels: result.diffPixels,
		totalPixels: result.totalPixels,
		diffRatio: Number(result.diffRatio?.toFixed(4) ?? 0),
		notable: result.diffRatio > 0.0001,
	};
}
