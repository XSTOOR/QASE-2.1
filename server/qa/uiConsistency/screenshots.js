/**
 * UIC-09 (#24551) — Screenshot comparison & evidence (component level).
 *
 * The existing layout/visual machinery compares PAGE-level screenshots as
 * evidence. This module adds COMPONENT-level screenshot comparison for the
 * UI-consistency engine: clip each occurrence of a matched component group out
 * of the page (bounding-box isolation via Playwright's screenshot clip — the
 * browser rasterizes the region, no server-side cropping library), compare the
 * two clips with the same pixelmatch engine, produce a diff overlay PNG with
 * the differing region highlighted, and persist before/after/diff artifacts
 * through the existing artifactStore (ART- ids).
 *
 * Contract:
 *   - Only same-viewport, same-deviceScaleFactor clips are compared (guard
 *     inherited from the page-level convention; component clips additionally
 *     require bounding boxes from the SAME viewport pass).
 *   - Bounding-box isolation: the clip region is the component's border box
 *     (+ configurable padding). Anything outside the box is never compared.
 *   - Noise handling: anti-aliasing pixels excluded (pixelmatch includeAA
 *     false), plus a configurable ignoreRatio floor — diffs below the floor
 *     are reported (honest numbers) but never escalate a finding.
 *   - Nothing is fabricated: a size mismatch between clips is reported as
 *     'size-mismatch' with both boxes, never force-compared.
 *   - Diff overlay: pixelmatch's magenta overlay on the component clip.
 *     Screenshot artifacts ride the existing artifactStore conventions.
 *
 * Reuses: layout/visual.js compareScreenshots (pixelmatch engine),
 * artifactStore.save — no new storage, no new rasterizer.
 */
import { PNG } from 'pngjs';
import { compareScreenshots } from '../../layout/visual.js';

/** Default comparison thresholds (pixelmatch conventions, overridable). */
export const DEFAULT_SCREENSHOT_OPTIONS = Object.freeze({
	threshold: 0.1,      // per-pixel color distance
	includeAA: false,    // AA pixels excluded (noise)
	alpha: 0.1,
	padding: 0,          // clip padding px around the border box
	ignoreRatio: 0.001   // diffs below this ratio are honest-but-notable only
});

/** Clamp padding (0–40px) and ignoreRatio (0–0.05) to sane bounds. */
function clampOptions(options = {}) {
	const padding = Number(options.padding);
	const ignoreRatio = Number(options.ignoreRatio);
	return {
		threshold: Number.isFinite(Number(options.threshold)) ? Number(options.threshold) : DEFAULT_SCREENSHOT_OPTIONS.threshold,
		includeAA: options.includeAA === true,
		alpha: Number.isFinite(Number(options.alpha)) ? Number(options.alpha) : DEFAULT_SCREENSHOT_OPTIONS.alpha,
		padding: Number.isFinite(padding) ? Math.min(40, Math.max(0, Math.trunc(padding))) : 0,
		ignoreRatio: Number.isFinite(ignoreRatio) ? Math.min(0.05, Math.max(0, ignoreRatio)) : DEFAULT_SCREENSHOT_OPTIONS.ignoreRatio
	};
}

/**
 * Capture a component-clip screenshot. The clip rect comes from the
 * element's boundingBox() on the LIVE page (real geometry, never estimated).
 *
 * @param {object} page live Playwright page (caller-owned)
 * @param {object} locator Playwright locator for the component occurrence
 * @param {object} [options] {padding, fullViewportFallback}
 * @returns {Promise<{ok, png, clip, viewport}>}
 */
export async function captureComponentClip(page, locator, { padding = 0 } = {}) {
	if (!page?.screenshot || !locator?.boundingBox) return { ok: false, reason: 'live page + locator required' };
	try {
		const box = await locator.boundingBox();
		if (!box || !Number.isFinite(box.width) || !Number.isFinite(box.height) || box.width <= 0 || box.height <= 0) {
			return { ok: false, reason: 'element has no visible bounding box (hidden or zero-sized)' };
		}
		const pad = Math.min(40, Math.max(0, Math.trunc(Number(padding) || 0)));
		const clip = {
			x: Math.max(0, box.x - pad),
			y: Math.max(0, box.y - pad),
			width: Math.ceil(box.width + pad * 2),
			height: Math.ceil(box.height + pad * 2)
		};
		const png = await page.screenshot({ clip });
		if (!png?.length) return { ok: false, reason: 'screenshot produced no bytes' };
		const viewport = page.viewportSize?.() ?? null;
		// DSF stamp, derived honestly from the raster: the browser rasterizes
		// the clip rect at the context's deviceScaleFactor, so
		// pngWidth / clip.width ≈ dsf. Guarded against decode cost by reading
		// only the PNG header (width/height are the first 8 bytes after the
		// signature — IHDR).
		let deviceScaleFactor = null;
		try {
			// PNG signature (8) + length (4) + 'IHDR' (4) → width at offset 16.
			if (png.length > 24 && png[12] === 0x49 && png[13] === 0x48 && png[14] === 0x44 && png[15] === 0x52) {
				const rasterWidth = png.readUInt32BE(16);
				if (rasterWidth > 0 && clip.width > 0) {
					const derived = rasterWidth / clip.width;
					deviceScaleFactor = derived >= 0.5 && derived <= 4 ? Math.round(derived * 2) / 2 : null;
				}
			}
		} catch { /* header read failed — dsf stays null, honestly */ }
		return { ok: true, png, clip, viewport, deviceScaleFactor, boundingBox: box };
	} catch (error) {
		return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
	}
}

/**
 * Compare two component clips (same component, two pages or two engines at the
 * same viewport). Same-size guard, honest numbers, diff overlay PNG, noise
 * classification via ignoreRatio.
 *
 * @returns {{ok, status: 'diff'|'size-mismatch'|'skipped', diffPixels, totalPixels, diffRatio, notable, diffPng?}}
 */
export function compareComponentClips(baseline, current, options = {}) {
	if (!baseline?.ok || !baseline?.png) return { ok: false, status: 'skipped', reason: baseline?.reason ?? 'baseline clip missing' };
	if (!current?.ok || !current?.png) return { ok: false, status: 'skipped', reason: current?.reason ?? 'current clip missing' };
	// Only same-viewport clips compare (the page-level convention). A clip
	// without viewport provenance is skipped honestly rather than compared
	// blind. DSF mismatch likewise skips (page-level convention).
	const bv = baseline.viewport ?? null;
	const cv = current.viewport ?? null;
	if (!bv || !cv) {
		return { ok: true, status: 'skipped', reason: 'clip has no viewport provenance — comparison requires it' };
	}
	if (bv.width !== cv.width || bv.height !== cv.height) {
		return {
			ok: true,
			status: 'skipped',
			reason: `viewport mismatch: ${bv.width}×${bv.height} vs ${cv.width}×${cv.height} — only matching viewports are compared`
		};
	}
	const bDsf = baseline.deviceScaleFactor ?? null;
	const cDsf = current.deviceScaleFactor ?? null;
	if (bDsf !== null && cDsf !== null && bDsf !== cDsf) {
		return {
			ok: true,
			status: 'skipped',
			reason: `deviceScaleFactor mismatch: ${bDsf} vs ${cDsf} — comparisons require matching dsf`
		};
	}
	const opts = clampOptions(options);
	const result = compareScreenshots(baseline.png, current.png, {
		threshold: opts.threshold,
		includeAA: opts.includeAA,
		alpha: opts.alpha
	});
	if (!result.ok) return { ok: false, status: 'skipped', reason: result.error ?? 'comparison failed' };
	if (result.sizeMismatch) {
		return {
			ok: true,
			status: 'size-mismatch',
			baseline: { width: result.baseline.width, height: result.baseline.height },
			current: { width: result.current.width, height: result.current.height }
		};
	}
	const diffRatio = result.diffRatio ?? 0;
	return {
		ok: true,
		status: 'diff',
		diffPixels: result.diffPixels,
		totalPixels: result.totalPixels,
		diffRatio: Number(diffRatio.toFixed(4)),
		// Noise floor: below ignoreRatio the diff is recorded but not notable.
		notable: diffRatio > opts.ignoreRatio,
		ignoreRatio: opts.ignoreRatio,
		diffPng: result.diffPng
	};
}

/**
 * Persist the component evidence set (before clip, after clip, diff overlay)
 * into the existing artifactStore. Mirrors saveEvidencePair semantics (no
 * orphaned halves): any failure cleans up what was saved.
 *
 * @returns {Promise<{ok, artifacts: {before, after, diff?}}|{ok:false, reason}>}
 */
export async function persistComponentEvidence(artifactStore, session, { componentKey, before, after, diff, label = null } = {}) {
	if (!artifactStore || typeof artifactStore.save !== 'function') return { ok: false, reason: 'no artifact store' };
	if (!before?.png) return { ok: false, reason: 'before clip required' };
	if (!after?.png) return { ok: false, reason: 'after clip required' };
	const key = String(componentKey ?? 'component').replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);
	const saved = [];
	try {
		const beforeMeta = artifactStore.save(session, {
			type: 'screenshot',
			fileName: `uic-${key}-before.png`,
			bytes: before.png,
			label: label ? `${label} — before` : `UIC component ${key} — before`
		});
		saved.push(beforeMeta.artifactId);
		const afterMeta = artifactStore.save(session, {
			type: 'screenshot',
			fileName: `uic-${key}-after.png`,
			bytes: after.png,
			label: label ? `${label} — after` : `UIC component ${key} — after`
		});
		saved.push(afterMeta.artifactId);
		let diffId = null;
		if (diff?.diffPng) {
			const diffMeta = artifactStore.save(session, {
				type: 'screenshot',
				fileName: `uic-${key}-diff.png`,
				bytes: diff.diffPng,
				label: label ? `${label} — diff overlay` : `UIC component ${key} — diff overlay`
			});
			diffId = diffMeta.artifactId;
			saved.push(diffId);
		}
		return { ok: true, artifacts: { before: beforeMeta.artifactId, after: afterMeta.artifactId, ...(diffId ? { diff: diffId } : {}) } };
	} catch (error) {
		// No orphaned halves: remove what was already saved.
		for (const id of saved) {
			try { artifactStore.remove?.(session?.id, id); } catch { /* best effort */ }
		}
		return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
	}
}
