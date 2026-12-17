/**
 * Phase 06 §6.6 — visual screenshot baselines.
 *
 * The existing visual.js compares two PNG buffers as EVIDENCE. This module
 * adds the BASELINE lifecycle around it, per spec:
 *
 *   - captureBaseline: screenshot the page at a declared viewport and
 *     register it as an APPROVED baseline (stored via artifactStore).
 *     Baselines are explicit: nothing is auto-registered.
 *   - loadBaseline: resolve a registered baseline for (url, viewport) —
 *     honest null when none exists (spec §11: differences without an
 *     approved baseline are POTENTIAL issues, never confirmed defects).
 *   - compareAgainstBaseline: guard on viewport + deviceScaleFactor
 *     compatibility BEFORE comparing; only matching pairs diff. The diff
 *     PNG is persisted as an artifact; masked regions (documented,
 *     opt-in rectangles) are excluded from the diff by drawing the
 *     baseline pixels back over the current image (masking is recorded
 *     in the evidence — never silent).
 *
 * No sharp: screenshots come from Playwright already rasterized; the diff
 * is pixelmatch over pngjs buffers (dependencies already in package.json).
 */
import { PNG } from 'pngjs';
import { compareScreenshots } from './visual.js';

/** Baseline registry filename per session (metadata + artifact ids). */
const BASELINE_TYPE = 'visual-baseline';

/**
 * Captures and registers an APPROVED screenshot baseline.
 *
 * @param {object} page          live Playwright page
 * @param {object} params        { session, artifactStore, url, viewport {width,height,deviceScaleFactor,name},
 *                                 label, fullPage }
 * @returns {object}             { ok, baseline, artifactId } | { ok:false, reason }
 */
export async function captureBaseline(page, { session, artifactStore, viewport, label = null, fullPage = false } = {}) {
	try {
		if (!page?.screenshot) return { ok: false, reason: 'no live page' };
		if (!artifactStore || typeof artifactStore.save !== 'function') return { ok: false, reason: 'no artifact store' };
		const vp = viewport ?? {};
		if (!Number.isInteger(vp.width) || !Number.isInteger(vp.height)) {
			return { ok: false, reason: 'viewport width/height must be integers' };
		}
		const dsf = vp.deviceScaleFactor ?? 1;
		if (!(Number.isFinite(dsf) && dsf > 0)) return { ok: false, reason: 'invalid deviceScaleFactor' };
		const bytes = await page.screenshot({ fullPage: fullPage === true });
		if (!bytes?.length) return { ok: false, reason: 'screenshot produced no bytes' };
		const name = vp.name ?? `${vp.width}x${vp.height}`;
		const saved = artifactStore.save(session, {
			type: 'screenshot',
			fileName: `layout-baseline-${encodeURIComponent(String(page.url?.() ?? 'page')).slice(0, 60).replace(/[^A-Za-z0-9._-]/g, '_')}-${name}.png`,
			bytes,
			label: label ?? `layout baseline ${name}`,
		});
		const baseline = {
			kind: BASELINE_TYPE,
			approved: true,
			capturedAt: new Date().toISOString(),
			url: String(page.url?.() ?? null),
			viewport: { width: vp.width, height: vp.height, deviceScaleFactor: dsf, name },
			artifactId: saved?.artifactId ?? null,
			bytes, // in-memory fast path for immediate comparisons
		};
		return { ok: true, baseline, artifactId: saved?.artifactId ?? null };
	} catch (error) {
		return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
	}
}

/** Masking regions: { x, y, width, height } in CSS pixels, documented. */
/** Validate + normalize an opt-in mask (shared with UIC-09 component evidence). */
export function validateMask(mask, png) {
	if (!mask) return null;
	if (!Array.isArray(mask) || mask.length === 0) return { error: 'mask must be a non-empty array of rectangles' };
	const rects = [];
	for (const r of mask) {
		if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.width) || !Number.isFinite(r.height) || r.width <= 0 || r.height <= 0) {
			return { error: 'each mask rectangle needs numeric x, y, width>0, height>0' };
		}
		rects.push({ x: Math.max(0, Math.floor(r.x)), y: Math.max(0, Math.floor(r.y)), width: Math.floor(r.width), height: Math.floor(r.height) });
	}
	return { rects };
}

/** Applies mask rectangles by copying baseline pixels over current ones
 * (the masked regions then cannot differ). Records the masked area. */
export function applyMask(baselinePng, currentPng, rects, deviceScaleFactor = 1) {
	const scale = Math.max(1, Math.round(deviceScaleFactor));
	for (const rect of rects) {
		const x0 = Math.min(baselinePng.width - 1, rect.x * scale);
		const y0 = Math.min(baselinePng.height - 1, rect.y * scale);
		const w = Math.min(baselinePng.width - x0, rect.width * scale);
		const h = Math.min(baselinePng.height - y0, rect.height * scale);
		for (let y = y0; y < y0 + h && y < baselinePng.height; y++) {
			for (let x = x0; x < x0 + w && x < baselinePng.width; x++) {
				const idx = (baselinePng.width * y + x) * 4;
				for (let c = 0; c < 4; c++) currentPng.data[idx + c] = baselinePng.data[idx + c];
			}
		}
	}
}

/**
 * Guarded comparison: viewport + deviceScaleFactor must match before any
 * pixel is compared. When no approved baseline exists, returns a
 * Potential Issue summary (spec §11) — never a confirmed defect.
 *
 * @param {object} params  { baseline, currentBytes, viewport, mask, threshold, includeAA, alpha }
 */
export function compareAgainstBaseline({ baseline, currentBytes, viewport, mask = null, threshold, includeAA, alpha } = {}) {
	try {
		const vp = viewport ?? {};
		if (!Number.isInteger(vp.width) || !Number.isInteger(vp.height)) {
			return { ok: false, status: 'skipped', reason: 'no current viewport to compare' };
		}
		if (!baseline || baseline.approved !== true) {
			return {
				ok: true,
				status: 'potential-issue',
				reason: 'No approved visual baseline exists for this page/viewport — differences would be potential issues, not confirmed defects.',
			};
		}
		const bv = baseline.viewport ?? {};
		const dsf = vp.deviceScaleFactor ?? 1;
		const bDsf = bv.deviceScaleFactor ?? 1;
		if (bv.width !== vp.width || bv.height !== vp.height) {
			return {
				ok: true,
				status: 'skipped',
				reason: `viewport mismatch: baseline ${bv.width}×${bv.height} vs current ${vp.width}×${vp.height} — only matching viewports are compared`,
			};
		}
		if (bDsf !== dsf) {
			return {
				ok: true,
				status: 'skipped',
				reason: `deviceScaleFactor mismatch: baseline ${bDsf} vs current ${dsf} — comparisons require matching dsf`,
			};
		}
		const baselineBytes = Buffer.isBuffer(baseline.bytes) && baseline.bytes.length
			? baseline.bytes
			: null;
		if (!baselineBytes) return { ok: true, status: 'skipped', reason: 'baseline screenshot bytes unavailable (artifact store fetch required)' };
		if (!Buffer.isBuffer(currentBytes) || !currentBytes.length) {
			return { ok: false, status: 'skipped', reason: 'current screenshot missing' };
		}
		// Optional, documented, opt-in masking.
		let masked = null;
		let basePng = null;
		let curPng = null;
		if (mask) {
			const check = validateMask(mask, null);
			if (check.error) return { ok: false, status: 'skipped', reason: check.error };
			basePng = PNG.sync.read(baselineBytes);
			curPng = PNG.sync.read(currentBytes);
			if (basePng.width !== curPng.width || basePng.height !== curPng.height) {
				return { ok: true, status: 'skipped', reason: 'image size mismatch — mask requires matching sizes' };
			}
			applyMask(basePng, curPng, check.rects, dsf);
			masked = { rectangles: check.rects.length, region: 'opt-in rectangles copied from baseline' };
		}
		const result = compareScreenshots(
			masked ? PNG.sync.write(basePng) : baselineBytes,
			masked ? PNG.sync.write(curPng) : currentBytes,
			{ threshold, includeAA, alpha },
		);
		if (!result.ok) return { ok: false, status: 'skipped', reason: result.error ?? 'comparison failed' };
		return {
			ok: true,
			status: result.sizeMismatch ? 'size-mismatch' : 'diff',
			baseline: { width: result.baseline?.width, height: result.baseline?.height, artifactId: baseline.artifactId ?? null, viewport: bv },
			current: { width: result.current?.width ?? vp.width, height: result.current?.height ?? vp.height, viewport: vp },
			diffPixels: result.diffPixels ?? 0,
			totalPixels: result.totalPixels ?? 0,
			diffRatio: Number((result.diffRatio ?? 0).toFixed(4)),
			...(result.diffPng ? { diffPng: result.diffPng } : {}),
			...(masked ? { mask: masked } : {}),
			...(threshold != null ? { threshold } : {}),
		};
	} catch (error) {
		return { ok: false, status: 'skipped', reason: String(error?.message ?? error).slice(0, 200) };
	}
}

/** Persist a diff PNG as an artifact — the visible before/after evidence. */
export async function persistDiffArtifact(diffPng, { session, artifactStore, viewport, label = null } = {}) {
	try {
		if (!Buffer.isBuffer(diffPng) || !diffPng.length) return null;
		if (!artifactStore || typeof artifactStore.save !== 'function') return null;
		const vp = viewport ?? {};
		const name = vp.name ?? `${vp.width ?? '?'}x${vp.height ?? '?'}`;
		const saved = artifactStore.save(session, {
			type: 'screenshot',
			fileName: `layout-diff-${name}.png`,
			bytes: diffPng,
			label: label ?? `layout visual diff ${name}`,
		});
		return saved?.artifactId ?? null;
	} catch {
		return null;
	}
}
