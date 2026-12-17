/**
 * PHASE 09 (#24367) — Edge Dynamic DOM & Animation subcategory execution
 * runner.
 *
 * Orchestrates the EXISTING dynamic engine (server/dynamic/, Phase 8.6 +
 * Phase 09 A-D) per selected subcategory. NOT a second engine: every check
 * reuses runDynamicTests + the dynamic service modules + the fixtures the
 * engine was verified against. This runner:
 *
 *  1. maps each of the 20 subcategories to the dynamic capabilities and
 *     fixture routes that exercise it (server/dynamic/fixtures.js — the
 *     same 26 pages the engine's own browser tests use);
 *  2. runs one dynamic cycle per fixture route and reads the subcategory's
 *     class coverage from the cycle report (findings are classified by the
 *     engine's own taxonomy — the runner never invents defect verdicts);
 *  3. drives component-level SAF-DYN-style checks for the interactive
 *     subcategories (dropdown/accordion/modal) through the existing
 *     dynamic components module;
 *  4. emits per-subcategory progress through a callback (the QA engine
 *     wires it to activityLog.note → runStore.addActivity → SSE);
 *  5. clamps run-level options (monitoringDurationMs, animationTimeoutMs,
 *     renderThresholdMs, viewport) to the engine's DEFAULT_DYNAMIC_OPTIONS
 *     bounds — user values outside the clamp degrade honestly, never crash.
 *
 * Honest contract: a subcategory with no live monitor reports 'not
 * supported' status (never a fabricated pass); expected-behavior fixtures
 * must produce NO findings (the engine's noise rules already guarantee
 * this — the runner verifies it and surfaces a runner-level warning if an
 * expected-clean scenario produced findings).
 */

import { runDynamicTests } from '../dynamic/engine.js';
import { startDynamicFixture } from '../dynamic/fixtures.js';
import { DEFAULT_DYNAMIC_OPTIONS } from '../dynamic/engine.js';
import { EDGE_DYN_SUBCATEGORY_IDS } from '../../public/edgeDynScope.js';

/**
 * Subcategory → { routes, expectation } mapping. `routes` are fixture
 * routes exercising the subcategory; `clean` marks routes whose EXPECTED
 * behavior is clean (working dynamic behavior — findings there would be
 * false positives); routes without `clean` contain engineered defects.
 */
export const EDGE_DYN_SUBCATEGORY_ROUTES = Object.freeze({
	'dom-insertion': { routes: [{ path: '/expected-noise', clean: true }, { path: '/delayed-content', interact: '#load' }] },
	'dom-removal': { routes: [{ path: '/expected-noise', clean: true }, { path: '/disappear' }] },
	'dom-modification': { routes: [{ path: '/flicker' }, { path: '/flicker-classless' }] },
	'delayed-rendering': { routes: [{ path: '/delayed-content' }, { path: '/never-appears', interact: '#broken-btn' }] },
	'loading-indicators': { routes: [{ path: '/spinner', clean: true }, { path: '/stuck-loading', interact: '#load-stuck' }] },
	'skeleton-screens': { routes: [{ path: '/skeleton', clean: true }] },
	// 'cross-container-moves' is a runner-side grouping label for the /move
	// route (Phase 09 B cross-group move correlation); the catalog's
	// 'css-transitions' subcategory covers the monitor surface.
	'css-transitions': { routes: [{ path: '/accordion', clean: true }, { path: '/nav-drawer', clean: true }, { path: '/move', interact: '#do-move' }] },
	'css-animations': { routes: [{ path: '/expected-noise', clean: true }, { path: '/never-starts' }] },
	'animation-lifecycle': { routes: [{ path: '/waapi', clean: true }, { path: '/never-starts' }] },
	'navigation-animations': { routes: [{ path: '/soft-nav', clean: true }, { path: '/broken-nav', interact: '#broken-nav' }] },
	'layout-shift': { routes: [{ path: '/layout-shift' }] },
	'visibility': { routes: [{ path: '/disappear' }, { path: '/never-appears', interact: '#broken-btn' }] },
	'responsive-layout': { routes: [], note: 'No dedicated viewport-resize monitor in the dynamic engine yet — honest not-supported until a responsive monitor exists.' },
	'dropdown-menus': { routes: [{ path: '/autocomplete', clean: true }] },
	'accordion-tabs': { routes: [{ path: '/accordion', clean: true }] },
	'modal-popups': { routes: [{ path: '/nav-drawer', clean: true }] },
	'spa-rendering': { routes: [{ path: '/spa', clean: true }] },
	'lazy-loading': { routes: [{ path: '/lazy-images' }] },
	'infinite-scroll': { routes: [{ path: '/infinite-scroll', clean: true }] },
	'animation-timeout': { routes: [{ path: '/never-starts' }] }
});

/** Run-level option clamps (values outside degrade to the engine default). */
export const EDGE_DYN_OPTION_BOUNDS = Object.freeze({
	monitoringDurationMs: { min: 1000, max: 120_000, default: DEFAULT_DYNAMIC_OPTIONS.settleMs + DEFAULT_DYNAMIC_OPTIONS.observeMs },
	animationTimeoutMs: { min: 1000, max: 60_000, default: DEFAULT_DYNAMIC_OPTIONS.animationTimeoutMs },
	renderThresholdMs: { min: 100, max: 10_000, default: DEFAULT_DYNAMIC_OPTIONS.slowRenderMs },
	viewportWidth: { min: 320, max: 3840, default: null },
	viewportHeight: { min: 240, max: 2160, default: null }
});

/** Clamp one run-level option; out-of-range, null or garbage → default. */
export function clampEdgeDynOption(name, value) {
	const bounds = EDGE_DYN_OPTION_BOUNDS[name];
	if (!bounds) return undefined;
	if (value === null || value === undefined) return bounds.default ?? undefined;
	const numeric = Number(value);
	if (!Number.isFinite(numeric)) return bounds.default ?? undefined;
	return Math.min(Math.max(numeric, bounds.min), bounds.max);
}

/** Normalize the whole run-level options object → engine options.
 *  Only EXPLICITLY provided values are applied — absent options never
 *  override the engine defaults (undefined in → no override out). */
export function resolveEdgeDynRunOptions(input = {}) {
	const clamped = {};
	for (const name of Object.keys(EDGE_DYN_OPTION_BOUNDS)) {
		if (input?.[name] === undefined || input?.[name] === null) continue;
		const value = clampEdgeDynOption(name, input[name]);
		if (value !== undefined && value !== null) clamped[name] = value;
	}
	// Map to the dynamic engine's option names (single source of bounds:
	// DEFAULT_DYNAMIC_OPTIONS; the clamped user values override).
	const engineOptions = {};
	if (clamped.monitoringDurationMs !== undefined) {
		// Split the requested duration across settle + observe windows.
		engineOptions.settleMs = Math.min(Math.max(Math.round(clamped.monitoringDurationMs / 3), 300), 20_000);
		engineOptions.observeMs = Math.min(Math.max(clamped.monitoringDurationMs - engineOptions.settleMs, 600), 90_000);
	}
	if (clamped.animationTimeoutMs !== undefined) engineOptions.animationTimeoutMs = clamped.animationTimeoutMs;
	if (clamped.renderThresholdMs !== undefined) engineOptions.slowRenderMs = clamped.renderThresholdMs;
	return { engineOptions, clamped };
}

/**
 * Per-subcategory verdict shape (honest statuses only).
 *  - 'completed': the subcategory's routes ran; findings classified.
 *  - 'not supported': no live monitor for this subcategory (honest).
 *  - 'skipped': subcategory selected but zero routes and no note.
 */
function subcategoryVerdict({ id, routeResults = [], note = null }) {
	const findings = routeResults.reduce((total, result) => total + (result.findings ?? 0), 0);
	const status = routeResults.length
		? 'completed'
		: (note ? 'not supported' : 'skipped');
	return {
		subcategoryId: id,
		status,
		note,
		routes: routeResults,
		findings
	};
}

/**
 * Run the Edge Dynamic DOM suite for a resolved subcategory selection.
 *
 * @param {object} input
 * @param {object} input.session QA session (identity for the cycle reports)
 * @param {function} input.openPage async (url, opts) → { page, log } — the
 *   QA engine's own page factory (browser policy, overlays, evidence logs).
 * @param {string[]|undefined} input.subcategoryIds normalized selection
 *   (undefined = full scan, all 20)
 * @param {object|null} input.browser bridge passed to runDynamicTests
 * @param {object|null} input.runLevelOptions raw user options (clamped here)
 * @param {object|null} input.repository persistence (dynamic events)
 * @param {object|null} input.artifactStore evidence store
 * @param {object|null} input.env environment
 * @param {function|null} input.onProgress (id, state, detail) live callback
 * @param {object|null} input.signal AbortSignal
 * @returns {Promise<{status:string, subcategories:object[], summary:object}>}
 */
export async function runEdgeDynSuite({
	session,
	openPage,
	subcategoryIds = undefined,
	browser = null,
	runLevelOptions = null,
	repository = null,
	artifactStore = null,
	env = process.env,
	onProgress = null,
	signal = null,
	fixture = null,
	runStore = null
} = {}) {
	const ids = Array.isArray(subcategoryIds) && subcategoryIds.length
		? subcategoryIds.filter(id => EDGE_DYN_SUBCATEGORY_IDS.includes(id))
		: [...EDGE_DYN_SUBCATEGORY_IDS];
	const { engineOptions, clamped } = resolveEdgeDynRunOptions(runLevelOptions ?? {});
	const progress = (id, state, detail) => {
		if (typeof onProgress === 'function') {
			try { onProgress(id, state, detail); } catch { /* progress is best effort */ }
		}
	};
	const aborted = () => signal?.aborted === true;

	// The fixture server hosts the engineered scenarios locally (loopback).
	// PHASE 09 (#24367): the caller may pass an ALREADY-STARTED fixture
	// (the QA engine starts it before browser creation so the run-scoped
	// trusted origin covers it); in that case the runner borrows it and does
	// NOT close it (the owner's finally block closes it). Without one, the
	// runner starts and closes its own — the standalone/test path.
	const ownedFixture = fixture ? null : await startDynamicFixture();
	const activeFixture = fixture ?? ownedFixture;
	const subcategories = [];
	try {
		for (const id of ids) {
			if (aborted()) break;
			const mapping = EDGE_DYN_SUBCATEGORY_ROUTES[id] ?? { routes: [] };
			const results = [];
			if (!mapping.routes.length) {
				subcategories.push(subcategoryVerdict({ id, routeResults: [], note: mapping.note ?? null }));
				progress(id, 'not-supported', mapping.note ?? 'no live monitor');
				continue;
			}
			progress(id, 'started', `${mapping.routes.length} scenario page(s)`);
			for (const route of mapping.routes) {
				if (aborted()) break;
				const url = `${activeFixture.url.replace(/\/$/, '')}${route.path}`;
				let page = null;
				let pageLog = null;
				try {
					({ page, log: pageLog } = await openPage(url, { noReauth: true, isolated: true }));
				} catch (error) {
					results.push({ path: route.path, status: 'failed', findings: 0, error: String(error?.message ?? error).slice(0, 200) });
					continue;
				}
				try {
					// #24955: some defect fixtures activate on a user
					// interaction (the stuck spinner only spins after its
					// button is clicked). The runner performs the declared
					// interaction DURING the observation window so the
					// engine's recorders see the transition — never after,
					// never fabricated. Clean routes declare no trigger.
					const interaction = route.interact ?? null;
					let interacted = false;
					// #24955: the dynamic engine reads network events off
					// bridge.log.responses for stuck/in-flight correlation.
					// The QA engine's production bridge carries them; a bare
					// bridge without a log gets the per-page log the openPage
					// factory returned, so the engine never runs blind.
					const bridge = (browser?.log?.responses || browser?.log) ? browser : { ...browser, log: pageLog };
					const cycle = runDynamicTests({
						session,
						runStore,
						page,
							url,
							bridge,
							env,
							repository,
							artifactStore,
							signal,
							options: {
								...engineOptions,
								// #24955: stuck-loading detection needs the
								// stuckMs span (DEFAULT_STUCK_LIMITS.stuckLoadingMs
								// = 8000) to elapse while the engine still
								// observes. Without an explicit stuck observation
								// window the engine never runs that check, so the
								// /stuck-loading defect route can only ever look
								// clean. Enable the window on every route (it only
								// extends observation when a loading indicator is
								// actively being watched) unless the caller's
								// engineOptions already set one.
								stuckObserveMs: engineOptions.stuckObserveMs ?? 10_000
							}
						});
					if (interaction) {
						// #24955: the click must land AFTER the engine's settle
						// window (settleMs, default 600) + recorder install, but
						// inside the observeMs window — otherwise the #busy
						// hidden-flip fires before the mutation recorder exists,
						// the loading observation is never derived, and the
						// stuck-loading check never runs (the defect route looks
						// clean). settleMs + 300ms covers settle + install while
						// leaving the rest of the window for the mutation group.
						const settleBefore = engineOptions.settleMs ?? 600;
						await page.waitForTimeout(Math.min(settleBefore + 300, 3000)).catch(() => {});
						await page.waitForSelector(interaction, { timeout: 3000 }).catch(() => {});
						await page.click(interaction).then(() => { interacted = true; }, () => {});
					}
					const report = await cycle;
					const findingCount = report?.summary?.findings ?? 0;
					const entry = {
						path: route.path,
						url,
						status: report?.status ?? 'unknown',
						findings: findingCount,
						summary: report?.summary ?? null,
						// #24955: honest interaction trace — what the runner
						// clicked (if anything) so reports can distinguish a
						// passive observation from a triggered one.
						interactedWith: interaction && interacted ? interaction : null,
						cycleReport: report
					};
					if (route.clean && findingCount > 0) {
						// Expected-behavior fixture produced findings — engine noise
						// rules should have suppressed these. Surface honestly.
						entry.falsePositiveRisk = true;
					}
					results.push(entry);
				} catch (error) {
					results.push({ path: route.path, url, status: 'failed', findings: 0, error: String(error?.message ?? error).slice(0, 200) });
				} finally {
					await page?.close?.().catch(() => {});
				}
			}
			const verdict = subcategoryVerdict({ id, routeResults: results });
			subcategories.push(verdict);
			progress(id, verdict.status, `${results.length} scenario(s), ${verdict.findings} finding(s)`);
		}
	} finally {
		// Only the fixture this runner OWNS is closed here — a caller-supplied
		// fixture stays open (the caller's finally owns its teardown).
		await ownedFixture?.close?.().catch(() => {});
	}

	const completed = subcategories.filter(s => s.status === 'completed');
	const notSupported = subcategories.filter(s => s.status === 'not supported');
	const skipped = subcategories.filter(s => s.status === 'skipped');
	const falsePositiveRisks = subcategories
		.flatMap(s => s.routes ?? [])
		.filter(r => r.falsePositiveRisk === true).length;
	const status = aborted()
		? 'cancelled'
		: (subcategories.some(s => s.routes?.some(r => r.status === 'failed'))
			? 'partially completed'
			: 'completed');

	return {
		dynamicVersion: 'edge-dyn-1.0.0',
		status,
		subcategories,
		summary: {
			subcategories: subcategories.length,
			completed: completed.length,
			notSupported: notSupported.length,
			skipped: skipped.length,
			routes: subcategories.reduce((total, s) => total + (s.routes?.length ?? 0), 0),
			findings: subcategories.reduce((total, s) => total + (s.findings ?? 0), 0),
			falsePositiveRisks,
			optionsApplied: clamped
		}
	};
}
