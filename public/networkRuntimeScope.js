/**
 * PHASE 10N (#24353) — Network & Runtime Validation subcategory scope.
 *
 * Browser-safe shared definition (same pattern as domScopeCatalog.js: lives
 * in public/, imports nothing outside public/, so the statically-served
 * frontend module graph resolves). The server-side helper
 * (server/networkRuntime/scope.js) re-exports everything from here and adds
 * the server-only resolveNetworkRuntimeScope(); qaScopeCatalog.js imports
 * THIS file, never a server path.
 *
 * The Microsoft Edge Network and JavaScript Runtime Validation Engine has
 * 21 subcategories (spec §11 + #24928 media/worker/manifest family). The scope values below have exactly one
 * definition: this module feeds the launcher UI (via qaScopeCatalog.js),
 * the API normalization and the persistence layer.
 *
 * HONESTY CONTRACT
 * - The engine is env-flag gated (QASE_NETWORK_RUNTIME_VALIDATION, default
 *   off), same convention as the existing runtime diagnostics flags.
 * - A subcategory without a real monitor surface today is marked
 *   monitored: false with an honest reason — it can be SELECTED and
 *   PERSISTED (the spec requires 20 spec subcategories selectable), but the
 *   execution engine (ticket #24354) reports it honestly when the
 *   underlying monitor for that dimension is not yet wired.
 */

/** Parent scope value (added to QA_SCOPE_OPTIONS by qaScopeCatalog.js). */
export const NETWORK_RUNTIME_SCOPE_VALUE = 'network-runtime';

/**
 * The 21 subcategories (spec §11 order + the #24928 media/worker/manifest resource family). `monitored` reflects the REAL
 * executable surface after Phase 10N: 'live' = collected during the live
 * Edge session by the existing runtime diagnostics + new Phase 10N
 * monitors; 'passive' = collected by the end-of-run passive harvest.
 * Every entry is honestly annotated for the execution engine's report.
 */
export const NETWORK_RUNTIME_SUBCATEGORIES = [
	{ id: 'http-request-monitoring',     label: 'HTTP Request Monitoring',               monitored: 'live' },
	{ id: 'http-response-validation',    label: 'HTTP Response Validation',              monitored: 'live' },
	{ id: 'failed-request-detection',    label: 'Failed Network Request Detection',      monitored: 'live' },
	{ id: 'http-error-status',           label: 'HTTP 4xx/5xx Detection',                monitored: 'live' },
	{ id: 'javascript-resource',         label: 'JavaScript Resource Validation',        monitored: 'live' },
	{ id: 'css-resource',                label: 'CSS Resource Validation',               monitored: 'live' },
	{ id: 'image-resource',              label: 'Image Resource Validation',             monitored: 'live' },
	{ id: 'font-resource',               label: 'Font Resource Validation',               monitored: 'live' },
	{ id: 'media-worker-resource',       label: 'Media / Worker / Manifest Resource Validation', monitored: 'live' },
	{ id: 'console-error',               label: 'Console Error Monitoring',              monitored: 'live' },
	{ id: 'uncaught-exception',          label: 'Uncaught Exception Detection',          monitored: 'live' },
	{ id: 'unhandled-rejection',         label: 'Unhandled Promise Rejection Detection', monitored: 'live' },
	{ id: 'cors-validation',             label: 'CORS Validation',                       monitored: 'live' },
	{ id: 'mixed-content',               label: 'Mixed Content Detection',               monitored: 'live' },
	{ id: 'websocket-monitoring',        label: 'WebSocket Monitoring',                  monitored: 'live' },
	{ id: 'streaming-monitoring',        label: 'Streaming Connection Monitoring',       monitored: 'live' },
	{ id: 'api-response-validation',     label: 'API Response Validation',               monitored: 'live' },
	{ id: 'network-performance',         label: 'Network Performance Analysis',          monitored: 'live' },
	{ id: 'page-loading-performance',    label: 'Page Loading Performance',              monitored: 'live' },
	{ id: 'resource-size',               label: 'Resource Size Analysis',                monitored: 'live' },
	{ id: 'browser-runtime-diagnostics', label: 'Browser Runtime Diagnostics',          monitored: 'live' }
];

/** Whitelist ids (canonical order preserved). */
export const NETWORK_RUNTIME_SUBCATEGORY_IDS = NETWORK_RUNTIME_SUBCATEGORIES.map(sub => sub.id);

const SUBCATEGORY_BY_ID = new Map(NETWORK_RUNTIME_SUBCATEGORIES.map(sub => [sub.id, sub]));

/** Parent category entry carried in QA_SCOPE_OPTIONS (qaScopeCatalog.js). */
export const NETWORK_RUNTIME_CATEGORY = {
	value: NETWORK_RUNTIME_SCOPE_VALUE,
	label: 'Microsoft Edge network and JavaScript runtime validation: HTTP requests, responses, resource failures, console errors, uncaught exceptions, CORS, mixed content, WebSocket, streaming, performance and diagnostics, correlated with DOM findings',
	friendly: 'Microsoft Edge Network & Runtime Validation',
	group: 'uiux',
	subcategories: NETWORK_RUNTIME_SUBCATEGORIES
};

/**
 * Normalizes a Network & Runtime subcategory selection from the launcher.
 * Unknown ids are dropped (whitelist against the 20 spec subcategories);
 * duplicates collapse; an empty/invalid result returns undefined, meaning
 * "category selected, full scan" (all subcategories) — the spec's default
 * for a checked parent with no narrowing. Selecting all 21 is also
 * undefined (full-scan semantics).
 */
export function normalizeNetworkRuntimeSelection(values) {
	let input = values;
	if (typeof input === 'string') {
		try { input = JSON.parse(input); } catch { return undefined; }
	}
	if (!Array.isArray(input)) return undefined;
	const known = new Set(NETWORK_RUNTIME_SUBCATEGORY_IDS);
	const out = [];
	for (const value of input) {
		if (typeof value === 'string' && known.has(value) && !out.includes(value)) out.push(value);
	}
	// Every subcategory selected ≡ full scan ≡ undefined (no narrowing).
	if (out.length === 0 || out.length === NETWORK_RUNTIME_SUBCATEGORY_IDS.length) return undefined;
	return out;
}
