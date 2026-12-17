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
	'top', 'right', 'bottom', 'left',
	'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
	'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
	'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
	'border-top-style', 'background-color', 'box-sizing', 'border-radius',
	'font-size', 'font-weight', 'line-height', 'text-align', 'text-overflow', 'white-space',
	'font-family', 'letter-spacing', 'word-break', 'overflow-wrap',
	'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-items', 'justify-content', 'align-content',
	'row-gap', 'column-gap',
	'grid-template-columns', 'grid-template-rows', 'gap',
	'transform', 'pointer-events'];

/** Technical elements never analyzed (no rendered layout semantics). */
const TECHNICAL_TAGS = new Set(['html', 'head', 'script', 'style', 'link', 'meta', 'title', 'noscript', 'template', 'base']);

/**
 * Property families users can toggle on/off via harvest properties config.
 * Each entry: [familyName, properties...]. The union of enabled families is
 * the property list the in-page script collects.
 */
const PROPERTY_FAMILIES = {
	core: ['display', 'visibility', 'opacity', 'position', 'z-index', 'overflow', 'overflow-x', 'overflow-y'],
	box: ['width', 'height', 'min-width', 'max-width', 'min-height', 'max-height', 'top', 'right', 'bottom', 'left',
		'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
		'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
		'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
		'border-top-style', 'background-color', 'box-sizing', 'border-radius'],
	typography: ['font-size', 'font-weight', 'line-height', 'text-align', 'text-overflow', 'white-space',
		'font-family', 'letter-spacing', 'word-break', 'overflow-wrap'],
	flex: ['flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink', 'flex-basis', 'align-items', 'justify-content', 'align-content', 'row-gap', 'column-gap'],
	grid: ['grid-template-columns', 'grid-template-rows', 'gap', 'row-gap', 'column-gap'],
	interactivity: ['transform', 'pointer-events'],
};

/** Resolves a configurable property list from options. */
export function resolveProperties({ extra = [], families = null } = {}) {
	const base = families && typeof families === 'object'
		? Object.entries(PROPERTY_FAMILIES)
			.filter(([name]) => families[name] !== false)
			.flatMap(([, props]) => props)
		: [...PROPERTIES];
	const merged = [...new Set([...base, ...(Array.isArray(extra) ? extra : [])])];
	return merged;
}

/** Selectors and rects for elements worth analyzing. */
const HARVEST_SCRIPT = String.raw`
(() => {
  if (window.__qaseLayoutHarvest) return window.__qaseLayoutHarvest;
  const PROP = __QASE_PROPS__;
  const SKIP_TAGS = new Set(['html','head','script','style','link','meta','title','noscript','template','base']);
  const OUT = { document: null, elements: [], hiddenElements: [], capped: false, viewport: { width: innerWidth, height: innerHeight }, unavailableProps: [] };
  try {
    const de = document.documentElement;
    OUT.document = { scrollWidth: de.scrollWidth, scrollHeight: de.scrollHeight, clientWidth: de.clientWidth, clientHeight: de.clientHeight };
  } catch {}
  const interactive = 'a,button,input,select,textarea,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=radio],label,summary,[onclick]';
  let nodes = [];
  try { nodes = Array.from(document.querySelectorAll(interactive)); } catch {}
  const all = document.querySelectorAll('*');
  const LIMIT = __QASE_CAP__;
  const HIDDEN_LIMIT = Math.min(200, LIMIT);
  let count = 0;
  let hiddenCount = 0;
  const seen = new Set();
  const interactiveSel = (() => { try { return new Set(Array.from(document.querySelectorAll(interactive))); } catch { return new Set(); } })();
  const collect = node => {
    if (count >= LIMIT) { OUT.capped = true; return; }
    if (seen.has(node)) return;
    try {
      const tag = (node.tagName || '').toLowerCase();
      if (SKIP_TAGS.has(tag)) return;
      const r = node.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const cs = getComputedStyle(node);
      const style = {};
      for (const p of PROP) {
        try {
          const v = cs.getPropertyValue(p);
          if (v === '' || v === undefined) OUT.unavailableProps.push(p);
          style[p] = v;
        } catch { OUT.unavailableProps.push(p); }
      }
      // Sensitive values never leave the page: value of inputs etc. are not
      // collected at all — only geometry and styles.
      let id = '', classes = [];
      try { id = node.id || ''; } catch {}
      try { classes = Array.from(node.classList || []); } catch {}
      // Parent reference (tag+id+classes) for sibling-group rules
      // (alignment/spacing, #22117): describes the container without
      // holding a live DOM reference across the evaluate boundary.
      const parentRef = (function () {
        try {
          const p = node.parentElement;
          if (!p || p === document.body || p === document.documentElement) return null;
          return { tag: (p.tagName || '').toLowerCase(), id: p.id || '', classes: Array.from(p.classList || []) };
        } catch { return null; }
      })();
      let textLen = 0;
      try { textLen = (node.textContent || '').trim().length; } catch {}
      // Truncation intent: this element OR any ancestor set
      // text-overflow:ellipsis / white-space:nowrap / line-clamp.
      const truncIntent = (function () {
        try {
          let el = node;
          for (let depth = 0; el && el !== document.body && depth < 8; depth++) {
            const s = el === node ? cs : getComputedStyle(el);
            if (s.textOverflow === 'ellipsis') return true;
            if (s.webkitLineClamp && String(s.webkitLineClamp) !== 'none' && String(s.webkitLineClamp) !== '0' && String(s.webkitLineClamp) !== '') return true;
            if (s.display === '-webkit-box' || s.display === 'flex' && s.webkitLineClamp) return false;
            el = el.parentElement;
          }
          const bs = getComputedStyle(document.body);
          return bs.textOverflow === 'ellipsis';
        } catch { return false; }
      })();
      // Clipped by an ancestor: element rect extends beyond an
      // overflow-hidden ancestor's bounds.
      const clippedByAncestor = (function () {
        try {
          let el = node.parentElement;
          for (let depth = 0; el && el !== document.body && depth < 6; depth++) {
            const s = getComputedStyle(el);
            if ((s.overflow === 'hidden' || s.overflowX === 'hidden' || s.overflowY === 'hidden') && !s.textOverflow.includes('ellipsis')) {
              const ar = el.getBoundingClientRect();
              if (r.width > 1 && (r.left < ar.left - 2 || r.right > ar.right + 2 || r.top < ar.top - 2 || r.bottom > ar.bottom + 2)) return true;
            }
            el = el.parentElement;
          }
        } catch {}
        return false;
      })();
      // Multi-point hit-test (center + 3 corners region) — one free point
      // does not prove the element is usable.
      const hitPoints = (function () {
        const points = [];
        const w = Math.max(r.width, 1), h = Math.max(r.height, 1);
        points.push([r.left + w / 2, r.top + h / 2]);
        points.push([r.left + Math.min(8, w / 4), r.top + Math.min(8, h / 4)]);
        points.push([r.right - Math.min(8, w / 4), r.top + Math.min(8, h / 4)]);
        points.push([r.left + w / 2, r.bottom - Math.min(8, h / 4)]);
        let blocked = 0;
        for (const [px, py] of points) {
          try {
            if (px < 0 || py < 0 || px > innerWidth || py > innerHeight) { blocked++; continue; }
            const hit = document.elementFromPoint(px, py);
            if (hit && hit !== node && !node.contains(hit)) blocked++;
          } catch { blocked++; }
        }
        return { tested: points.length, blocked };
      })();
      const vp = { x: r.x, y: r.y, width: r.width, height: r.height };
      const scrollX = (window.scrollX || 0), scrollY = (window.scrollY || 0);
      const docRect = { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height,
        top: r.top + scrollY, right: r.right + scrollX, bottom: r.bottom + scrollY, left: r.left + scrollX };
      const intersectW = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0));
      const intersectH = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      const areaRatio = (r.width * r.height) > 0 ? (intersectW * intersectH) / (r.width * r.height) : 0;
      OUT.elements.push({
        tag, id, classes, parentRef,
        role: node.getAttribute && node.getAttribute('role') || '',
        rect: { x: r.x, y: r.y, width: r.width, height: r.height, top: r.top, right: r.right, bottom: r.bottom, left: r.left },
        docRect,
        style,
        textLen,
        truncIntent,
        clippedByAncestor,
        hitPoints,
        naturalWidth: (function () { try { return tag === 'img' ? Number(node.naturalWidth) || 0 : 0; } catch { return 0; } })(),
        naturalHeight: (function () { try { return tag === 'img' ? Number(node.naturalHeight) || 0 : 0; } catch { return 0; } })(),
        // Phase XB3 (Gap 6): the rendering state the image rules need —
        // load completion + the resolved source (currentSrc, empty for data:
        // URLs kept honest via src fallback). Value is the image URL, never
        // a user value: URLs are already part of every finding's evidence.
        imageComplete: (function () { try { return tag === 'img' ? Boolean(node.complete) : false; } catch { return false; } })(),
        imageSrc: (function () { try { return tag === 'img' ? String(node.currentSrc || node.src || '').slice(0, 300) : ''; } catch { return ''; } })(),
        clipped: (function () {
          try {
            if (!textLen) return false;
            const hides = cs.overflow === 'hidden' || cs.overflowX === 'hidden' || (cs.overflowY === 'hidden' && cs.overflowX === 'hidden');
            if (!hides) return false;
            return node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 1;
          } catch { return false; }
        })(),
        zeroSize: (r.width < 1 || r.height < 1),
        negativeDims: (r.width < 0 || r.height < 0),
        scrollWidth: (function () { try { return node.scrollWidth || 0; } catch { return 0; } })(),
        clientWidth: (function () { try { return node.clientWidth || 0; } catch { return 0; } })(),
        scrollHeight: (function () { try { return node.scrollHeight || 0; } catch { return 0; } })(),
        covered: hitPoints.tested > 0 && hitPoints.blocked === hitPoints.tested,
        partiallyCovered: hitPoints.blocked > 0 && hitPoints.blocked < hitPoints.tested,
        inViewport: (r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth) ? 'in-viewport'
          : ((r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) ? 'outside-viewport' : 'partially-in-viewport'),
        viewportIntersection: Math.round(areaRatio * 100) / 100,
      });
      seen.add(node);
      count++;
    } catch {}
  };
  // R5 hidden-subtree pass: interactive elements that are hidden (display:none,
  // visibility:hidden, opacity:0) or zero-rect — collected as RECORDS with a
  // hiddenReason, never silently dropped.
  const collectHidden = node => {
    if (hiddenCount >= HIDDEN_LIMIT) { OUT.capped = true; return; }
    if (seen.has(node)) return;
    try {
      if (!interactiveSel.has(node)) return;
      const tag = (node.tagName || '').toLowerCase();
      let id = ''; try { id = node.id || ''; } catch {}
      let classes = []; try { classes = Array.from(node.classList || []); } catch {}
      let role = ''; try { role = node.getAttribute('role') || ''; } catch {}
      const cs = getComputedStyle(node);
      const r = node.getBoundingClientRect();
      let reason = null;
      if (cs.display === 'none') reason = 'display:none';
      else if (cs.visibility === 'hidden' || cs.visibility === 'collapse') reason = 'visibility:hidden';
      else if (String(cs.opacity) === '0') reason = 'opacity:0';
      else if (r.width === 0 && r.height === 0) reason = 'zero-size';
      if (!reason) return;
      // Intentional hidden patterns are distinguished at classification time
      // via aria-hidden/template/hidden attributes recorded here.
      let intentional = false;
      try {
        if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true' || node.closest('[aria-hidden="true"]')) intentional = true;
      } catch {}
      OUT.hiddenElements.push({ tag, id, classes, role, hiddenReason: reason, intentional, rect: { width: r.width, height: r.height, x: r.x, y: r.y } });
      seen.add(node);
      hiddenCount++;
    } catch {}
  };
  for (const node of nodes) collect(node);
  for (const node of all) { if (count >= LIMIT) { OUT.capped = true; break; } collect(node); }
  try { for (const node of document.querySelectorAll(interactive)) collectHidden(node); } catch {}
  OUT.unavailableProps = [...new Set(OUT.unavailableProps)].slice(0, 20);
  window.__qaseLayoutHarvest = OUT;
  return OUT;
})()
`;

const DEFAULT_PROPERTY_LIMITS = Object.freeze({ maxElements: 500, timeoutMs: 4000 });

/**
 * Harvests per-element styles + rects via one Playwright evaluate call.
 * Works on every engine. Never throws — returns { ok: false, error }.
 * `properties` (from resolveProperties) customizes the collected set.
 */
export async function harvestLayout(page, { maxElements = DEFAULT_PROPERTY_LIMITS.maxElements, timeoutMs = DEFAULT_PROPERTY_LIMITS.timeoutMs, properties = null } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	try {
		const props = Array.isArray(properties) && properties.length ? properties : PROPERTIES;
		const script = HARVEST_SCRIPT
			.replace('__QASE_CAP__', String(Math.max(1, maxElements)))
			.replace('__QASE_PROPS__', JSON.stringify(props));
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
export const LAYOUT_PROPERTY_FAMILIES = Object.freeze(Object.keys(PROPERTY_FAMILIES));
export const PROPERTY_FAMILY_MEMBERS = Object.freeze(PROPERTY_FAMILIES);
