/**
 * Computed-style + geometry extraction (DOM Intelligence Phase 5, #22034).
 *
 * Two extraction paths, capability-honest:
 *  - CDP: CSS.getComputedStyleForNode via the qa/cdp domEngine façade when
 *    the run browser is Chromium and exposes browser.cdp.
 *  - Playwright evaluate: a single in-page script (the __qase-prefix
 *    convention) collecting per-element computed styles AND rects in one
 *    round trip. Works on every engine, including Firefox/WebKit.
 *
 * Rects are transform-aware by construction (getBoundingClientRect already
 * applies transforms); a ±2px tolerance is applied by consumers.
 */
import { withTimeout } from './internal.js';

/** Properties recorded per element (bounded, relevant to layout defects). */
const PROPERTIES = ['display', 'visibility', 'opacity', 'position', 'z-index', 'overflow', 'overflow-x', 'overflow-y',
	'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'box-sizing',
	'font-size', 'line-height', 'text-overflow', 'white-space', 'transform'];

/** Selectors and rects for elements worth analyzing. */
const HARVEST_SCRIPT = String.raw`
(() => {
  if (window.__qaseLayoutHarvest) return window.__qaseLayoutHarvest;
  const PROP = ['display','visibility','opacity','position','z-index','overflow','overflow-x','overflow-y','width','height','min-width','max-width','min-height','max-height','margin-top','margin-right','margin-bottom','margin-left','padding-top','padding-right','padding-bottom','padding-left','box-sizing','font-size','line-height','text-overflow','white-space','transform'];
  const OUT = { document: null, elements: [], capped: false, viewport: { width: innerWidth, height: innerHeight } };
  try {
    const de = document.documentElement;
    OUT.document = { scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight, clientWidth: de.clientWidth, clientHeight: de.clientHeight };
  } catch {}
  const interactive = 'a,button,input,select,textarea,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=radio],label,summary,[onclick]';
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(interactive)); } catch {}
  const all = document.querySelectorAll('*');
  const LIMIT = __QASE_CAP__;
  let count = 0;
  const seen = new Set();
  const collect = node => {
    if (count >= LIMIT) { OUT.capped = true; return; }
    if (seen.has(node)) return;
    try {
      const r = node.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const cs = getComputedStyle(node);
      const style = {};
      for (const p of PROP) style[p] = cs.getPropertyValue(p);
      // Sensitive values never leave the page: value of inputs etc. are not
      // collected at all — only geometry and styles.
      let id = '', classes = [];
      try { id = node.id || ''; } catch {}
      try { classes = Array.from(node.classList || []); } catch {}
      let tag = ''; try { tag = (node.tagName || '').toLowerCase(); } catch {}
      let textLen = 0;
      try { textLen = (node.textContent || '').trim().length; } catch {}
      OUT.elements.push({
        tag, id, classes,
        role: node.getAttribute && node.getAttribute('role') || '',
        rect: { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left },
        style,
        textLen,
        clipped: (function () {
          try {
            if (!textLen) return false;
            const hides = cs.overflow === 'hidden' || cs.overflowX === 'hidden' || (cs.overflowY === 'hidden' && cs.overflowX === 'hidden');
            if (!hides) return false;
            return node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1;
          } catch { return false; }
        })(),
        zeroSize: (r.width < 1 || r.height < 1),
        covered: (function () {
          try {
            if (!r.width || !r.height) return false;
            const cx = r.left + Math.min(r.width / 2, 8);
            const cy = r.top + Math.min(r.height / 2, 8);
            const hit = document.elementFromPoint(cx, cy);
            return !!hit && hit !== node && !node.contains(hit);
          } catch { return false; }
        })(),
        inViewport: (r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth) ? 'in-viewport'
          : ((r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) ? 'outside-viewport' : 'partially-in-viewport'),
      });
      seen.add(node);
      count++;
    } catch {}
  };
  for (const node of nodes) collect(node);
  for (const node of all) { if (count >= LIMIT) { OUT.capped = true; break; } collect(node); }
  window.__qaseLayoutHarvest = OUT;
  return OUT;
})()
`;

const DEFAULT_PROPERTY_LIMITS = Object.freeze({ maxElements: 500, timeoutMs: 4000 });

/**
 * Harvests per-element styles + rects via one Playwright evaluate call.
 * Works on every engine. Never throws — returns { ok: false, error }.
 */
export async function harvestLayout(page, { maxElements = DEFAULT_PROPERTY_LIMITS.maxElements, timeoutMs = DEFAULT_PROPERTY_LIMITS.timeoutMs } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const script = HARVEST_SCRIPT.replace('__QASE_CAP__', String(Math.max(1, maxElements)));
		const result = await withTimeout(page.evaluate(script), timeoutMs, 'layout harvest timed out');
		if (!result || typeof result !== 'object') return { ok: false, error: 'harvest returned no data' };
		return { ok: true, ...result };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/**
 * CDP path: computed styles for a node via CSS.getComputedStyleForNode.
 * Used when a domEngine façade is available (Chromium) — returns raw style
 * entries; callers filter to PROPERTIES. Honest unsupported shape otherwise.
 */
export async function cdpComputedStyle(domEngine, page, nodeId) {
	if (!domEngine?.styles) return { ok: false, unsupported: true, reason: 'domEngine.styles unavailable' };
	try {
		const result = await domEngine.styles(page, nodeId);
		if (result?.unsupported || result?.frameUnavailable) return result;
		if (!result?.ok) return { ok: false, error: result?.error ?? 'styles failed' };
		return { ok: true, computedStyles: result.computedStyles ?? [] };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/** Filters CDP computedStyles entries to the recorded PROPERTIES set. */
export function filterProperties(computedStyles = []) {
	if (!Array.isArray(computedStyles)) return {};
	const out = {};
	for (const entry of computedStyles) {
		if (entry?.name && PROPERTIES.includes(entry.name)) out[entry.name] = String(entry.value ?? '').slice(0, 120);
	}
	return out;
}

export const LAYOUT_PROPERTIES = Object.freeze(PROPERTIES);
