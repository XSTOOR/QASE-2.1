/**
 * In-page render sampling scripts (Phase 8.5).
 *
 * `__qaseRenderSampler`: passive, bounded-interval sampling of scoped
 * elements' visibility / rect / opacity / visibility, rAF-coalesced, one
 * evaluate per read. NEVER modifies the DOM. Install-once guard, per-document
 * like every __qase script.
 */

export const RENDER_SAMPLE_SCRIPT = String.raw`
(() => {
  if (window.__qaseRenderSampler) return { installed: false, already: true };

  const MAX_SCOPE = 30;
  const MAX_TEXT = 80;
  const STATE = {
    scope: [],          // descriptors: { selector, label }
    samples: [],        // per-read sample rows: [{ scopeIndex, t, visible, opacity, visibility, rect, fingerprint }]
    cap: 2000,
    lastRead: 0,
    sampleSeq: 0,
    timers: [],
    installedAt: Date.now(),
  };

  function fingerprintOf(el) {
    if (!el || el.nodeType !== 1) return null;
    var text = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    return (el.tagName ? String(el.tagName).toLowerCase() : '') + '|' + (el.id ? '#' + el.id : '') + '|' + text;
  }

  // Phase 09 D8: id-less scopes. When a selector fails to resolve (no id, no
  // unique class), fall back to matching by tag + text snippet from the
  // scope descriptor. Read-only; first match wins, last fingerprint is kept
  // for continuity when the text changes.
  function findByText(entry) {
    if (!entry.tag || !entry.text) return null;
    try {
      var candidates = document.querySelectorAll(entry.tag);
      var wanted = String(entry.text).replace(/\s+/g, ' ').trim().toLowerCase();
      for (var i = 0; i < candidates.length; i++) {
        var el = candidates[i];
        var text = (el.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (text && text.indexOf(wanted) === 0) return el;
      }
    } catch (e) {}
    return null;
  }

  function resolveScopeElement(entry) {
    if (entry.selector) {
      try { var el = document.querySelector(entry.selector); if (el) return el; } catch (e) {}
    }
    return findByText(entry);
  }

  function scope() { return STATE.scope.slice(0, MAX_SCOPE); }

  function sampleScope() {
    var t = Date.now();
    var batch = [];
    var entries = scope();
    // Phase 09 C: document scroll at sample time — viewport-relative rect
    // drift that matches the scroll delta is movement-from-scroll, NOT a
    // layout shift (disambiguation happens in renderingDefects.js).
    var scrollX = window.scrollX || window.pageXOffset || 0;
    var scrollY = window.scrollY || window.pageYOffset || 0;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var el = resolveScopeElement(entry);
      if (!el) {
        batch.push({ scopeIndex: i, label: entry.label, t: t, present: false, visible: false, opacity: null, visibility: null, rect: null, scrollX: scrollX, scrollY: scrollY, fingerprint: entry.lastFingerprint || null });
        continue;
      }
      var style = null;
      try { style = window.getComputedStyle(el); } catch (e) {}
      var rect = null;
      try {
        var r = el.getBoundingClientRect();
        rect = { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, width: Math.round(r.width * 10) / 10, height: Math.round(r.height * 10) / 10 };
      } catch (e) {}
      var visible = false;
      if (style) {
        visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0 && rect && rect.width > 0 && rect.height > 0;
      }
      var fp = fingerprintOf(el);
      entry.lastFingerprint = fp;
      batch.push({
        scopeIndex: i,
        label: entry.label,
        t: t,
        present: true,
        visible: visible,
        opacity: style ? Math.round(Number(style.opacity) * 1000) / 1000 : null,
        visibility: style ? String(style.visibility) : null,
        rect: rect,
        scrollX: scrollX,
        scrollY: scrollY,
        fingerprint: fp,
      });
    }
    if (STATE.samples.length >= STATE.cap) return batch;
    STATE.samples.push.apply(STATE.samples, batch);
    STATE.sampleSeq += 1;
    return batch;
  }

  // rAF-coalesced: at most one sample per frame per scheduled tick.
  var pending = null;
  function rafSample() {
    if (pending) return;
    pending = window.requestAnimationFrame(function () {
      pending = null;
      sampleScope();
    });
  }

  function start(intervalMs) {
    stop();
    var ms = Math.max(50, Math.min(1000, Number(intervalMs) || 150));
    var timer = window.setInterval(function () { rafSample(); }, ms);
    STATE.timers.push(timer);
    return { started: true, intervalMs: ms };
  }

  function stop() {
    for (var i = 0; i < STATE.timers.length; i++) { window.clearInterval(STATE.timers[i]); }
    STATE.timers = [];
  }

  function setScope(descriptors) {
    STATE.scope = [];
    if (!Array.isArray(descriptors)) return { scopeSize: 0 };
    for (var i = 0; i < descriptors.length && i < MAX_SCOPE; i++) {
      var d = descriptors[i];
      if (d && typeof d.selector === 'string' && d.selector) {
        STATE.scope.push({ selector: d.selector, label: String(d.label || '').slice(0, 80), tag: typeof d.tag === 'string' ? d.tag.toLowerCase() : null, text: typeof d.text === 'string' ? d.text.slice(0, 80) : null, lastFingerprint: null });
      }
    }
    return { scopeSize: STATE.scope.length };
  }

  window.__qaseRenderSampler = {
    setScope: setScope,
    start: start,
    stop: stop,
    sampleOnce: sampleScope,
    read: function () {
      var out = { samples: STATE.samples.slice(), sampleSeq: STATE.sampleSeq, scope: STATE.scope.map(function (s) { return { selector: s.selector, label: s.label }; }), dropped: 0, installedAt: STATE.installedAt };
      STATE.samples = [];
      return out;
    },
    state: function () {
      return { scopeSize: STATE.scope.length, timers: STATE.timers.length, samples: STATE.samples.length, cap: STATE.cap };
    },
  };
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

/**
 * Installs the sampler and sets the scope. `descriptors`:
 * [{ selector, label }]. Idempotent — install is guarded in-page.
 */
export async function installRenderSampler(page, { descriptors = [], intervalMs = 150 } = {}) {
	let installed = await evaluate(page, RENDER_SAMPLE_SCRIPT);
	if (!installed) return null;
	if (descriptors.length) await evaluate(page, d => window.__qaseRenderSampler.setScope(d), descriptors);
	if (intervalMs) await evaluate(page, ms => window.__qaseRenderSampler.start(ms), intervalMs);
	return installed;
}

/** Drains samples since the last read. */
export async function readRenderSampler(page) {
	const out = await evaluate(page, () => window.__qaseRenderSampler ? window.__qaseRenderSampler.read() : null);
	return out ?? null;
}

/** One immediate sample (used at window boundaries). */
export async function sampleOnce(page) {
	const out = await evaluate(page, () => window.__qaseRenderSampler ? window.__qaseRenderSampler.sampleOnce() : null);
	return out ?? null;
}
