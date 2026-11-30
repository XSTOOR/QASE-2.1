/**
 * Layout analysis status vocabulary (DOM Intelligence Engine Phase 5, #22034).
 *
 * Same honest-status conventions as every other DOM engine phase:
 * 'completed' / 'partially completed' (WITH SPACE) / 'failed' / 'skipped',
 * plus aggregate ordering failed > partial > skipped > completed.
 */
export const LAYOUT_VERSION = '1.0.0';

export const LAYOUT_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

/** Viewport packs used by the responsive cycle (desktop / tablet / mobile). */
export const LAYOUT_VIEWPORTS = Object.freeze([
	{ name: 'desktop', width: 1280, height: 800 },
	{ name: 'tablet', width: 768, height: 1024 },
	{ name: 'mobile', width: 375, height: 667 },
]);

/** Aggregates a list of statuses into one honest run-level status. */
export function aggregateLayoutStatus(statuses) {
	const list = Array.isArray(statuses) ? statuses.filter(Boolean) : [];
	if (list.length === 0) return LAYOUT_STATUS.COMPLETED;
	if (list.includes(LAYOUT_STATUS.FAILED)) return LAYOUT_STATUS.FAILED;
	if (list.includes(LAYOUT_STATUS.PARTIAL)) return LAYOUT_STATUS.PARTIAL;
	if (list.every(s => s === LAYOUT_STATUS.SKIPPED)) return LAYOUT_STATUS.SKIPPED;
	return LAYOUT_STATUS.COMPLETED;
}

/** Mutable report skeleton with a finalize() stamp. */
export function createLayoutReport({ url, viewport } = {}) {
	const report = {
		version: LAYOUT_VERSION,
		url: url ?? null,
		viewport: viewport ?? null,
		status: LAYOUT_STATUS.COMPLETED,
		startedAt: Date.now(),
		completedAt: null,
		summary: { properties: 0, elements: 0, defects: 0, findings: 0, viewports: 0, responsive: null },
		capabilities: {},
		records: [],
		findings: [],
	};
	return {
		report,
		finalize() {
			report.completedAt = Date.now();
			return report;
		},
	};
}
