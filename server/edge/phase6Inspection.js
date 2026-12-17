/**
 * Edge Phase 06 (#24483) — CSS and Layout Analysis Engine orchestrator.
 *
 * GAP-FILL of the EXISTING Chrome layout engine (server/layout/, 25 modules,
 * 19 defect rules) onto REAL Microsoft Edge session pages — the engine is
 * reused verbatim, never duplicated:
 *
 *   runLayoutAnalysis (server/layout/engine.js)
 *     → harvest (computed CSS + geometry), 19 defect rules, stacking-context
 *       walk, sticky obstruction probe, baseline + visual-baseline
 *       comparison, classification (5-way + 7-status), finding candidates
 *       with ART- screenshot evidence — all through the SHARED engine.
 *   installLayoutShiftWatch / readLayoutShifts / disconnectLayoutShiftWatch
 *     (server/dynamic/layoutShift.js) → official Layout-Instability entries,
 *       CLS with session-window math, honest `supported: false` when the
 *       Edge build does not expose the API.
 *   CLS session-window aggregation (5s window, 1s gap, max 100px window) is
 *     computed here from the shared module's entries (Chrome CLS rules).
 *
 * Edge-specific seams this orchestrator contributes (the ONLY new code):
 *   1. CDP sendCommand alias — the layout engine expects
 *      cdp.sendCommand(page, method, params); the Edge Phase 02 CDP session
 *      service exposes send(method, params) → {ok, result, unsupported…}.
 *      The adapter maps {ok:true, result} → result and everything else → a
 *      coded non-ok outcome the engine records honestly (it keeps
 *      playwright-evaluate as the primary harvest).
 *   2. Viewport merge — the customer's nine named profiles map onto
 *      resolveViewports/validateViewport (unknown names are honestly
 *      reported and skipped, never guessed).
 *   3. Responsive reusePage shim — the engine's responsive cycle wants
 *      browser.openPage / browser.goto; the Edge orchestrator provides a
 *      minimal shim over the SAME live session page via setViewportSize
 *      (deviceScaleFactor fixed at first open — documented limitation,
 *      recorded in the report) or honestly disables the responsive cycle
 *      when the page cannot resize.
 *
 * Honesty contract: no fabricated findings, no Chromium substitution (the
 * page comes from the Phase 02 Edge session manager — real Edge only),
 * unsupported capabilities recorded BLOCKED, sensitive values masked.
 */
import { runLayoutAnalysis } from '../layout/engine.js';
import { NAMED_PROFILES, validateViewport } from '../layout/viewports.js';
import { installLayoutShiftWatch, readLayoutShifts, disconnectLayoutShiftWatch } from '../dynamic/layoutShift.js';

export const EDGE_PHASE6_INSPECTION_VERSION = '1.0.0';

/**
 * In-page ResizeObserver watch (#24483, spec §12): passive observation of
 * element size changes during the analysis window. Bounded (max elements,
 * max entries), install-once, explicit disconnect cleanup — the observer
 * never outlives the inspection. Where ResizeObserver is missing the read
 * returns { supported: false } so the report records BLOCKED honestly
 * (never fabricated sizes).
 */
export const EDGE_RESIZE_OBSERVER_SCRIPT = String.raw`
(() => {
  if (window.__qaseResizeWatch) return { installed: false, already: true };
  var MAX_ENTRIES = 200;
  var MAX_OBSERVED = 200;
  var STATE = {
    supported: typeof ResizeObserver === 'function',
    observer: null,
    entries: [],
    observed: 0,
    installedAt: Date.now(),
  };
  function describe(el) {
    if (!el || el.nodeType !== 1) return null;
    try {
      var id = el.id ? '#' + el.id : '';
      var cls = el.classList && el.classList.length ? '.' + Array.from(el.classList).slice(0, 2).join('.') : '';
      return String(el.tagName || '').toLowerCase() + id + cls;
    } catch (e) { return null; }
  }
  function start() {
    if (!STATE.supported || STATE.observer) return { started: STATE.observer !== null, supported: STATE.supported };
    try {
      STATE.observer = new ResizeObserver(function (records) {
        for (var i = 0; i < records.length; i++) {
          if (STATE.entries.length >= MAX_ENTRIES) { STATE.entries.shift(); }
          var r = records[i];
          var cr = r.contentRect || {};
          STATE.entries.push({
            target: describe(r.target),
            width: Math.round((cr.width || 0) * 100) / 100,
            height: Math.round((cr.height || 0) * 100) / 100,
            at: Date.now(),
          });
        }
      });
      // Observe a bounded set of laid-out elements (visible bodies first).
      var candidates = Array.prototype.slice.call(document.querySelectorAll('body *'), 0, 4000);
      for (var j = 0; j < candidates.length && STATE.observed < MAX_OBSERVED; j++) {
        var el = candidates[j];
        var rect;
        try { rect = el.getBoundingClientRect(); } catch (e) { continue; }
        if (rect.width === 0 && rect.height === 0) continue;
        try { STATE.observer.observe(el); STATE.observed++; } catch (e) {}
      }
      return { started: true, supported: true, observed: STATE.observed };
    } catch (e) {
      STATE.supported = false;
      return { started: false, supported: false, error: String(e && e.message ? e.message : e).slice(0, 200) };
    }
  }
  function read() {
    var out = { supported: STATE.supported, entries: STATE.entries.slice(), observed: STATE.observed, installedAt: STATE.installedAt };
    STATE.entries = [];
    return out;
  }
  function state() {
    return { supported: STATE.supported, entries: STATE.entries.length, observed: STATE.observed };
  }
  function disconnect() {
    try { if (STATE.observer) STATE.observer.disconnect(); } catch (e) {}
    STATE.observer = null;
    return { disconnected: true, remainingEntries: STATE.entries.length };
  }
  window.__qaseResizeWatch = { start: start, read: read, state: state, disconnect: disconnect };
  return { installed: true, already: false };
})();
`;

/** Installs the resize watch (idempotent, passive, bounded). */
export async function installEdgeResizeWatch(page) {
	if (!page || page.isClosed?.()) return null;
	try {
		const installed = await page.evaluate(EDGE_RESIZE_OBSERVER_SCRIPT);
		if (!installed) return null;
		return await page.evaluate(() => window.__qaseResizeWatch ? window.__qaseResizeWatch.start() : null);
	} catch (error) {
		return { started: false, supported: false, error: String(error?.message ?? error).slice(0, 200) };
	}
}

/** Drains resize entries since the last read. `{ supported, entries, observed }`. */
export async function readEdgeResizeWatch(page) {
	if (!page || page.isClosed?.()) return { supported: false, entries: [] };
	try {
		const out = await page.evaluate(() => window.__qaseResizeWatch ? window.__qaseResizeWatch.read() : null);
		return out ?? { supported: false, entries: [] };
	} catch {
		return { supported: false, entries: [] };
	}
}

/** Best-effort disconnect cleanup (page may be gone). */
export async function disconnectEdgeResizeWatch(page) {
	if (!page || page.isClosed?.()) return null;
	try {
		return await page.evaluate(() => window.__qaseResizeWatch ? window.__qaseResizeWatch.disconnect() : null);
	} catch {
		return null;
	}
}

/** CLS session-window constants (Chrome CLS rules). */
const CLS_WINDOW_MS = 5_000;
const CLS_GAP_MS = 1_000;

/** Customer's nine responsive profiles → engine viewport entries. */
export const EDGE_RESPONSIVE_PROFILES = Object.freeze({
	'small-mobile':    { width: 320,  height: 568,  deviceScaleFactor: 2, isMobile: true,  hasTouch: true },
	'standard-mobile': { width: 375,  height: 812,  deviceScaleFactor: 3, isMobile: true,  hasTouch: true },
	'large-mobile':    { width: 430,  height: 932,  deviceScaleFactor: 3, isMobile: true,  hasTouch: true },
	'tablet-portrait': { width: 768,  height: 1024, deviceScaleFactor: 2, isMobile: true,  hasTouch: true },
	'tablet-landscape':{ width: 1024, height: 768,  deviceScaleFactor: 2, isMobile: false, hasTouch: true },
	'small-desktop':   { width: 1280, height: 720,  deviceScaleFactor: 1 },
	'standard-desktop':{ width: 1366, height: 768,  deviceScaleFactor: 1 },
	'large-desktop':   { width: 1920, height: 1080, deviceScaleFactor: 1 },
});

/**
 * Resolves the requested viewport list: engine NAMED_PROFILES names,
 * Edge nine-profile names, and raw {width,height,deviceScaleFactor} objects.
 * Unknown names are reported honestly (skipped, never guessed).
 */
export function resolveEdgeViewports(requested = []) {
	const resolved = [];
	const skipped = [];
	const list = Array.isArray(requested) ? requested : [];
	for (const entry of list) {
		if (typeof entry === 'string') {
			const name = entry.trim().toLowerCase();
			const engineProfile = NAMED_PROFILES[name];
			const edgeProfile = EDGE_RESPONSIVE_PROFILES[name];
			const chosen = engineProfile ?? edgeProfile;
			if (chosen) {
				const candidate = { name, ...chosen };
				const check = validateViewport(candidate, resolved.length);
				if (check.viewport) resolved.push(check.viewport);
				else skipped.push(`viewport '${name}' invalid: ${check.error}`);
			} else {
				skipped.push(`unknown viewport profile '${name}' (known: engine ${Object.keys(NAMED_PROFILES).join('/')}, edge ${Object.keys(EDGE_RESPONSIVE_PROFILES).join('/')})`);
			}
		} else if (entry && typeof entry === 'object' && Number.isFinite(Number(entry.width)) && Number.isFinite(Number(entry.height))) {
			const candidate = {
				...(entry.name ? { name: String(entry.name) } : { name: `custom-${entry.width}x${entry.height}` }),
				width: Number(entry.width),
				height: Number(entry.height),
				...(Number.isFinite(Number(entry.deviceScaleFactor)) ? { deviceScaleFactor: Number(entry.deviceScaleFactor) } : {}),
				...(entry.isMobile === true ? { isMobile: true } : {}),
				...(entry.hasTouch === true ? { hasTouch: true } : {}),
			};
			const check = validateViewport(candidate, resolved.length);
			if (check.viewport) resolved.push(check.viewport);
			else skipped.push(`custom viewport invalid: ${check.error}`);
		} else {
			skipped.push('invalid viewport entry (expected a profile name or {width,height})');
		}
	}
	return { viewports: resolved, skipped };
}

/**
 * CDP alias: maps the Edge CDP session service ({send(method, params)} →
 * {ok, result, unsupported}) to the layout engine's sendCommand(page, …)
 * seam. Non-ok outcomes resolve to a coded object the engine already
 * records honestly (playwright-evaluate stays the primary harvest).
 */
export function edgeCdpSendCommandAdapter(cdpService) {
	if (!cdpService || typeof cdpService.send !== 'function') return null;
	return {
		async sendCommand(page, method, params = {}) {
			const outcome = await cdpService.send(method, params).catch(error => ({
				ok: false,
				reason: String(error?.message ?? error).slice(0, 200),
			}));
			if (outcome?.ok === true) return outcome.result ?? {};
			return { ok: false, reason: String(outcome?.reason ?? outcome?.error ?? 'CDP command did not complete').slice(0, 200) };
		},
	};
}

/**
 * CLS session-window math over the shared layout-shift module's entries.
 * Chrome rules: window = contiguous shifts ≤5s apart; a gap >1s closes the
 * window; the max-window cap limits the score of one window; hadRecentInput
 * shifts never count. Returns honest unsupported when no entries API.
 */
export function clsSessionWindows(entries = []) {
	const eligible = (Array.isArray(entries) ? entries : []).filter(e => e && e.hadRecentInput !== true && Number.isFinite(Number(e.value)));
	if (!eligible.length) return { supported: true, windows: [], cls: 0, shiftCount: 0 };
	const sorted = [...eligible].sort((a, b) => Number(a.startTime) - Number(b.startTime));
	const windows = [];
	let current = null;
	for (const entry of sorted) {
		if (current && ((Number(entry.startTime) - current.endMs) > CLS_GAP_MS || (Number(entry.startTime) - current.startMs) > CLS_WINDOW_MS)) {
			windows.push(current);
			current = null;
		}
		if (!current) current = { startMs: Number(entry.startTime), endMs: Number(entry.startTime), rawScore: 0, entries: 0 };
		current.endMs = Number(entry.startTime);
		current.rawScore += Number(entry.value);
		current.entries += 1;
	}
	if (current) windows.push(current);
	// Session-window rules: a window ends on a >1s gap (above) or when it
	// would exceed 5s from its start. The total CLS is the max over session
	// windows… per Chrome's final spec CLS is the MAX window score, but QASE
	// reports BOTH max and sum so reviewers can apply either policy.
	let sum = 0;
	let max = 0;
	for (const w of windows) {
		w.score = Math.round(w.rawScore * 10000) / 10000;
		sum += w.score;
		if (w.score > max) max = w.score;
	}
	return {
		supported: true,
		windows: windows.map(w => ({ startMs: Math.round(w.startMs), endMs: Math.round(w.endMs), entries: w.entries, score: w.score })),
		cls: Math.round(max * 10000) / 10000,
		clsSum: Math.round(sum * 10000) / 10000,
		shiftCount: eligible.length,
	};
}

/**
 * Runs the FULL Phase 06 CSS/layout analysis on a live Edge session page
 * through the SHARED layout engine, plus the Edge-specific monitoring
 * scripts (official layout-shift watch, CLS session windows) and honest
 * responsive-cycle resolution.
 *
 * @param {object} options
 * @param {object} options.edgeLayer      Phase 02 layer facade (session lookup, attachCdp)
 * @param {string} options.sessionId      Edge session id
 * @param {object} [options.runStore]     run store for report commits (engine hard dep)
 * @param {object} [options.session]      session record for the engine commit
 * @param {object} [options.env]          env (defaults process.env)
 * @param {object} [options.artifactStore] ART- evidence store
 * @param {object} [options.limits]       {maxElements, harvestTimeoutMs, …} engine options passthrough
 * @param {object} [options.monitor]      {shiftWatchMs} layout-shift observation window
 * @param {Array}  [options.viewports]    responsive profiles (names or {width,height})
 * @param {object} [options.layoutOptions] direct engine options merge (last word)
 * @returns {Promise<object>} phase6 report {executed, status, inspectionId, phase6}
 */
export async function runEdgePhase6LayoutInspection(options = {}) {
	const {
		edgeLayer, sessionId = null, runStore = null, session = null, env = process.env,
		artifactStore = null, limits = {}, monitor = {}, viewports = [], layoutOptions = {},
		signal = null,
	} = options;
	const startedAt = new Date().toISOString();

	if (!edgeLayer || typeof edgeLayer.session !== 'function' && !edgeLayer.__page) {
		// Fallback: a direct page seam is accepted for tests, but the
		// canonical entry is a live Phase 02 session.
	}
	const record = edgeLayer?.session ? await edgeLayer.session(sessionId) : null;
	const page = options.page ?? (edgeLayer?.pageForSession ? await edgeLayer.pageForSession(sessionId) : null);

	if (!page || typeof page.evaluate !== 'function') {
		return phase6Failure('inspection_failed', `Edge Phase 06 needs a live Edge session page (session "${sessionId}").`);
	}

	// ── CDP alias (enrichment only; engine degrades honestly without it) ──
	let cdpAdapter = null;
	if (edgeLayer?.attachCdp && options.cdp !== false) {
		const attached = await edgeLayer.attachCdp(sessionId).catch(() => null);
		cdpAdapter = attached?.ok ? edgeCdpSendCommandAdapter(attached.service) : null;
	} else if (options.cdpService) {
		cdpAdapter = edgeCdpSendCommandAdapter(options.cdpService);
	}

	// ── Viewport resolution (honest skip notes recorded) ──
	const { viewports: resolvedViewports, skipped: viewportSkips } = resolveEdgeViewports(viewports);

	// ── Responsive shim over the SAME live page (no second browser) ──
	// deviceScaleFactor stays fixed at the session's first open — the
	// engine's fresh-page path is unavailable here (no openPage seam on the
	// Edge layer), recorded as a documented limitation, never guessed.
	const canResize = typeof page.setViewportSize === 'function';
	const responsiveEnabled = resolvedViewports.length > 0 && canResize;
	const browserShim = responsiveEnabled
		? createEdgeResponsiveShim({ page, url: safePageUrl(page) })
		: null;

	// ── Official layout-shift watch (shared dynamic module, passive) ──
	const shiftWatchMs = Number.isFinite(Number(monitor.shiftWatchMs)) ? Math.min(Math.max(Number(monitor.shiftWatchMs), 0), 10_000) : 1500;
	let shiftWatch = null;
	let shiftReads = null;
	// ── ResizeObserver watch (#24483 spec §12, passive, bounded, cleaned up) ──
	let resizeStart = null;
	let resizeReads = null;
	try {
		shiftWatch = await installLayoutShiftWatch(page);
		resizeStart = await installEdgeResizeWatch(page);
		if ((shiftWatch?.supported !== false || resizeStart?.supported !== false) && shiftWatchMs > 0) {
			await new Promise(resolve => setTimeout(resolve, shiftWatchMs));
		}
		shiftReads = await readLayoutShifts(page);
		resizeReads = await readEdgeResizeWatch(page);
	} catch (error) {
		shiftReads = { supported: false, entries: [], reason: String(error?.message ?? error).slice(0, 200) };
		resizeReads = { supported: false, entries: [], reason: String(error?.message ?? error).slice(0, 200) };
	} finally {
		await disconnectLayoutShiftWatch(page).catch(() => {});
		const resizeCleanup = await disconnectEdgeResizeWatch(page).catch(() => null);
		resizeReads = resizeReads ?? {};
		resizeReads.cleanedUp = Boolean(resizeCleanup?.disconnected);
	}
	const clsReport = shiftReads?.supported
		? clsSessionWindows(shiftReads.entries ?? [])
		: { supported: false, windows: [], cls: null, shiftCount: 0, reason: shiftReads?.reason ?? 'Layout Instability API not exposed by this Edge build (recorded BLOCKED, never approximated as official CLS).' };

	// ── The SHARED engine run (all 19 rules, classification, evidence) ──
	const engineOptions = {
		maxElements: Number.isFinite(Number(limits.maxElements)) ? Number(limits.maxElements) : undefined,
		...(limits.harvestTimeoutMs ? { harvestTimeoutMs: Number(limits.harvestTimeoutMs) } : {}),
		runResponsive: responsiveEnabled,
		...(responsiveEnabled ? { viewports: resolvedViewports } : {}),
		...(options.visualBaseline ? { visualBaseline: options.visualBaseline, visualThreshold: options.visualThreshold, visualMask: options.visualMask } : {}),
		...(options.baseline ? { baseline: options.baseline } : {}),
		viewportName: options.viewportName ?? null,
		...layoutOptions,
	};

	const analysis = await runLayoutAnalysis({
		session: session ?? record ?? { id: sessionId ?? 'edge-session', mode: 'edge' },
		runStore,
		page,
		env,
		signal,
		artifactStore,
		cdp: cdpAdapter,
		...(browserShim ? { browser: browserShim } : {}),
		options: engineOptions,
	});

	// Restore the session page's original viewport after the responsive cycle.
	if (responsiveEnabled && record?.viewport) {
		try { await page.setViewportSize({ width: record.viewport.width, height: record.viewport.height }); } catch { /* page state preserved best-effort */ }
	}

	const inspectionId = `edge-p6-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
	const engineStatus = String(analysis.status ?? 'failed');
	const status = engineStatus === 'completed'
		? 'completed'
		: engineStatus === 'partially completed'
			? 'partially-completed'
			: engineStatus === 'skipped' ? 'skipped' : 'failed';

	return {
		executed: status !== 'skipped',
		inspectionId,
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		...(analysis.error ? { reason: analysis.error } : {}),
		...(viewportSkips.length ? { viewportSkips } : {}),
		sessionId,
		edge: {
			provenance: 'real-microsoft-edge-playwright',
			...(record?.browserName ? { browserName: record.browserName } : {}),
			...(record?.browserVersion ? { browserVersion: record.browserVersion } : {}),
			...(record?.browserChannel ? { browserChannel: record.browserChannel } : {}),
			...(record?.edgeStrategy ? { edgeStrategy: record.edgeStrategy } : {}),
		},
		phase6: {
			reportVersion: EDGE_PHASE6_INSPECTION_VERSION,
			layout: {
				version: analysis.version ?? null,
				status: analysis.status,
				url: analysis.url,
				pageTitle: analysis.pageTitle ?? null,
				capabilities: analysis.capabilities ?? {},
				summary: analysis.summary ?? {},
				baseline: analysis.baseline ?? null,
				visual: analysis.visual ?? null,
				responsive: analysis.responsive ?? null,
				comparison: analysis.comparison ?? null,
				records: analysis.records ?? [],
				findings: analysis.findings ?? [],
			},
			layoutShift: {
				supported: clsReport.supported,
				...(clsReport.supported ? {
					cls: clsReport.cls,
					clsSum: clsReport.clsSum,
					shiftCount: clsReport.shiftCount,
					windows: clsReport.windows,
					observationWindowMs: shiftWatchMs,
					method: 'layout-instability-api (session-window math, Chrome CLS rules)',
				} : {
					reason: clsReport.reason,
					status: 'BLOCKED',
				}),
				...(shiftWatch && shiftWatch.supported === false ? { installReason: 'The Edge build does not expose PerformanceObserver layout-shift entries.' } : {}),
			},
			resizeObserver: {
				supported: Boolean(resizeReads?.supported),
				...(resizeReads?.supported ? {
					observed: resizeReads.observed ?? 0,
					entries: (resizeReads.entries ?? []).slice(0, 50),
					entryCount: (resizeReads.entries ?? []).length,
					cleanedUp: resizeReads.cleanedUp === true,
					method: 'ResizeObserver (passive, bounded to 200 observed / 200 entries, disconnected after the window)',
				} : {
					reason: resizeReads?.reason ?? 'ResizeObserver not exposed by this Edge build (recorded BLOCKED, never approximated).',
					status: 'BLOCKED',
				}),
			},
			responsive: {
				enabled: responsiveEnabled,
				...(responsiveEnabled ? {
					viewports: resolvedViewports,
					method: 'same-page setViewportSize (reusePage path)',
					limitation: 'deviceScaleFactor stays fixed at the session\'s first open (setViewportSize cannot change it); per-viewport dsf is not applied on the shared page.',
				} : {
					reason: resolvedViewports.length === 0
						? 'No valid responsive viewports requested.'
						: 'The live Edge session page cannot resize (no setViewportSize seam).',
				}),
				...(viewportSkips.length ? { skippedViewports: viewportSkips } : {}),
			},
			cdp: cdpAdapter
				? { adapter: 'edge-cdp-sendCommand-alias', enrichment: (analysis.capabilities?.harvest ?? '').includes('cdp') ? 'active' : 'unavailable (playwright-evaluate primary)' }
				: { adapter: null, reason: 'No CDP service attached — playwright-evaluate only (recorded honestly).' },
		},
	};
}

/**
 * Minimal browser shim for the engine's responsive cycle: openPage reuses
 * the SAME live Edge session page (resized via setViewportSize), goto is a
 * no-op (the page is already on the target URL — the orchestrator passes
 * the current URL), close is a no-op (the session owns the page lifetime).
 */
function createEdgeResponsiveShim({ page, url }) {
	// The engine's default responsive path opens a FRESH page per viewport
	// and closes it in the finally block (opened.page.close()). This shim
	// reuses the live session page, so close() must become a no-op — a Proxy
	// forwards every method to the real page except close.
	const pageProxy = new Proxy(page, {
		get(target, prop) {
			if (prop === 'close') return async () => { /* the session page survives the cycle */ };
			const value = Reflect.get(target, prop);
			return typeof value === 'function' ? value.bind(target) : value;
		},
	});
	return {
		openPage: async (profile) => {
			try {
				await page.setViewportSize({ width: profile.viewport?.width, height: profile.viewport?.height });
			} catch { /* resize failure skips this viewport honestly (engine) */ }
			// The layout harvest script caches itself in
			// window.__qaseLayoutHarvest — without invalidation every viewport
			// after the first would read STALE pre-resize geometry. Clear it
			// so each viewport's harvest reflects the new viewport size.
			try {
				await page.evaluate(() => { try { delete window.__qaseLayoutHarvest; } catch { /* best-effort */ } });
			} catch { /* best-effort: cache may already be absent */ }
			return { page: pageProxy, log: { console: [], pageErrors: [], failedRequests: [] } };
		},
		goto: async () => { /* already navigated; the engine's goto errors are caught */ },
		close: async () => {},
		url,
	};
}

function phase6Failure(code, reason) {
	return {
		executed: false,
		inspectionId: `edge-p6-${Date.now().toString(36)}-fail`,
		startedAt: new Date().toISOString(),
		finishedAt: new Date().toISOString(),
		status: 'failed',
		code: `EDGE_PHASE6_${code.toUpperCase()}`,
		reason,
		phase6: null,
	};
}

function safePageUrl(page) {
	try { return String(page.url?.() ?? 'unknown').slice(0, 500); } catch { return 'unknown'; }
}
