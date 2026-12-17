/**
 * Layout Instability API observer (Phase 09 C, R5).
 *
 * Passive performance-observer for `layout-shift` entries where supported.
 * Records shift score, source elements (impact fraction + distance) — never
 * modifies anything. Where the API is missing, readLayoutShifts() returns
 * { supported: false } so the engine records the capability honestly instead
 * of fabricating shifts.
 *
 * Per-document install-once like every __qase script.
 */

export const LAYOUT_SHIFT_SCRIPT = String.raw`
(() => {
  if (window.__qaseLayoutShiftWatch) return { installed: false, already: true };

  var MAX_ENTRIES = 100;
  var STATE = {
    entries: [],
    sources: [],
    installedAt: Date.now(),
    supported: ('PerformanceObserver' in window)
      && (typeof PerformanceObserver.supportedEntryTypes !== 'undefined'
        ? PerformanceObserver.supportedEntryTypes.indexOf('layout-shift') !== -1
        : true),
    observer: null,
  };

  function describe(node) {
    if (!node || node.nodeType !== 1) return null;
    try {
      var text = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      return String(node.tagName || '').toLowerCase() + '|' + (node.id ? '#' + node.id : '') + '|' + text;
    } catch (e) { return null; }
  }

  function start() {
    if (!STATE.supported || STATE.observer) return { started: STATE.observer !== null, supported: STATE.supported };
    try {
      STATE.observer = new PerformanceObserver(function (list) {
        var records = list.getEntries();
        for (var i = 0; i < records.length; i++) {
          var entry = records[i];
          if (entry.entryType !== 'layout-shift') continue;
          var sources = [];
          try {
            var src = entry.sources || [];
            for (var j = 0; j < src.length && sources.length < 5; j++) {
              sources.push({
                node: describe(src[j].node),
                previousRect: src[j].previousRect ? [src[j].previousRect.x, src[j].previousRect.y, src[j].previousRect.width, src[j].previousRect.height] : null,
                currentRect: src[j].currentRect ? [src[j].currentRect.x, src[j].currentRect.y, src[j].currentRect.width, src[j].currentRect.height] : null,
              });
            }
          } catch (e) {}
          if (STATE.entries.length >= MAX_ENTRIES) STATE.entries.shift();
          STATE.entries.push({
            startTime: entry.startTime,
            value: entry.value,
            hadRecentInput: entry.hadRecentInput === true,
            sources: sources,
          });
        }
      });
      STATE.observer.observe({ type: 'layout-shift', buffered: true });
      return { started: true, supported: true };
    } catch (e) {
      STATE.supported = false;
      return { started: false, supported: false, error: String(e && e.message ? e.message : e).slice(0, 200) };
    }
  }

  function read() {
    var out = { supported: STATE.supported, entries: STATE.entries.slice(), installedAt: STATE.installedAt };
    STATE.entries = [];
    return out;
  }

  function state() {
    return { supported: STATE.supported, entries: STATE.entries.length, installedAt: STATE.installedAt };
  }

  function disconnect() {
    try { if (STATE.observer) STATE.observer.disconnect(); } catch (e) {}
    STATE.observer = null;
  }

  window.__qaseLayoutShiftWatch = { start: start, read: read, state: state, disconnect: disconnect };
  return { installed: true, already: false };
})();
`;

async function evaluate(page, script, arg) {
	if (!page || page.isClosed?.()) return null;
	try {
		return await page.evaluate(script, arg);
	} catch {
		return null;
	}
}

/** Installs the layout-shift watch (idempotent, passive). */
export async function installLayoutShiftWatch(page) {
	const installed = await evaluate(page, LAYOUT_SHIFT_SCRIPT);
	if (!installed) return null;
	const started = await evaluate(page, () => window.__qaseLayoutShiftWatch.start());
	return started;
}

/** Drains shift entries since the last read. `{ supported, entries }`. */
export async function readLayoutShifts(page) {
	const out = await evaluate(page, () => window.__qaseLayoutShiftWatch ? window.__qaseLayoutShiftWatch.read() : null);
	return out ?? { supported: false, entries: [] };
}

/** Best-effort disconnect (page may be gone). */
export async function disconnectLayoutShiftWatch(page) {
	return evaluate(page, () => window.__qaseLayoutShiftWatch ? window.__qaseLayoutShiftWatch.disconnect() : null);
}
