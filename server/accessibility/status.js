/**
 * Accessibility analysis status vocabulary (DOM Intelligence Phase 6, #22035).
 */
export const A11Y_VERSION = '1.0.0';

export const A11Y_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
});

/** WCAG conformance levels referenced by the mapping. */
export const A11Y_LEVELS = Object.freeze(['A', 'AA']);

export function aggregateA11yStatus(statuses) {
	const list = Array.isArray(statuses) ? statuses.filter(Boolean) : [];
	if (list.length === 0) return A11Y_STATUS.COMPLETED;
	if (list.includes(A11Y_STATUS.FAILED)) return A11Y_STATUS.FAILED;
	if (list.includes(A11Y_STATUS.PARTIAL)) return A11Y_STATUS.PARTIAL;
	if (list.every(s => s === A11Y_STATUS.SKIPPED)) return A11Y_STATUS.SKIPPED;
	return A11Y_STATUS.COMPLETED;
}

export function createA11yReport({ url } = {}) {
	const report = {
		version: A11Y_VERSION,
		url: url ?? null,
		status: A11Y_STATUS.COMPLETED,
		startedAt: Date.now(),
		completedAt: null,
		axeVersion: null,
		capabilities: {},
		summary: { violations: 0, incomplete: 0, passes: 0, custom: 0, findings: 0 },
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
