/**
 * Internal shared helpers for the layout engine (Phase 5, #22034).
 * Small local utilities kept private to server/layout/ so the module set
 * has no cross-phase import coupling beyond what it reuses deliberately.
 */

/** Rejects after `ms` with a labeled error; never cancels the underlying promise. */
export function withTimeout(promise, ms, label = 'operation') {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Clamps an integer with a fallback. */
export function bounded(value, fallback, min, max) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, Math.round(n)));
}

/** Overlap ratio of two rects (and px² area when `withArea`). */
export function rectsOverlap(a, b, withArea = false) {
	if (!a || !b) return withArea ? { ratio: 0, areaPx: 0 } : 0;
	const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
	const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
	const inter = x * y;
	if (inter <= 0) return withArea ? { ratio: 0, areaPx: 0 } : 0;
	const smaller = Math.min(
		(a.right - a.left) * (a.bottom - a.top),
		(b.right - b.left) * (b.bottom - b.top),
	);
	if (smaller <= 0) return withArea ? { ratio: 0, areaPx: 0 } : 0;
	const ratio = inter / smaller;
	return withArea ? { ratio, areaPx: inter } : ratio;
}

/** True when a contains b (with tolerance). */
export function rectContains(a, b, tolerance = 2) {
	if (!a || !b) return false;
	return b.left >= a.left - tolerance && b.right <= a.right + tolerance &&
		b.top >= a.top - tolerance && b.bottom <= a.bottom + tolerance;
}
