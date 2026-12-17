/**
 * UCB-05 (#24464) — Cross-browser fan-out launcher selection.
 *
 * Pure module (no DOM APIs) shared by the QA launcher UI and its tests:
 * reads the per-run engine selection (checkbox group values), normalizes
 * it to the legal ENGINE_IDS subset, dedupes, caps at the fan-out bound,
 * and honestly returns null/[] when nothing is selected (single-engine runs
 * stay byte-identical — the env default then applies server-side).
 *
 * The PRIMARY run's engine is never chosen here: the fan-out adds engines
 * BEYOND the primary (the existing #23844 engineOverride pattern). Safari
 * is never offered — it is a browser environment, not an engine id
 * (SAF-CON-023 rule); the WebKit checkbox is labeled as the Safari ENGINE.
 */
/**
 * Engine ids duplicated from server/browserEngines.js (the public module
 * graph must not import server paths — the regression rule locked by
 * public tests). A test asserts this list equals ENGINE_IDS on the server.
 */
export const ENGINE_IDS = ['chromium', 'firefox', 'webkit', 'edge'];

/** Fan-out bound (mirrors crossBrowserFanout's QASE_CROSS_BROWSER_MAX_ENGINES cap 1..4). */
export const CROSS_BROWSER_LAUNCH_MAX = 4;

/** Engine ids the launcher may offer for additional fan-out cycles. */
export const LAUNCHER_FANOUT_ENGINES = ['chromium', 'edge', 'firefox', 'webkit'];

/** Honest labels (same strings as crossBrowserDashboard ENGINE_LABELS). */
export const FANOUT_ENGINE_LABELS = {
	chromium: 'Chromium',
	edge: 'Microsoft Edge (branded binary)',
	firefox: 'Firefox',
	webkit: 'WebKit (Safari engine)'
};

/**
 * Normalize a raw selection (checked checkbox values from the launcher).
 * Returns [] when nothing valid is selected — callers treat [] as "no
 * per-run selection; the env default applies" (never an error).
 */
export function normalizeCrossBrowserEngines(values) {
	if (!Array.isArray(values)) return [];
	const seen = new Set();
	const out = [];
	for (const value of values) {
		if (typeof value !== 'string') continue;
		const id = value.trim().toLowerCase();
		if (!LAUNCHER_FANOUT_ENGINES.includes(id) || seen.has(id)) continue;
		seen.add(id);
		out.push(id);
	}
	return out.slice(0, CROSS_BROWSER_LAUNCH_MAX);
}

/** True when the id is legal for the launcher fan-out (id + bounds). */
export function isLauncherFanoutEngine(id) {
	return typeof id === 'string' && LAUNCHER_FANOUT_ENGINES.includes(id.trim().toLowerCase());
}
