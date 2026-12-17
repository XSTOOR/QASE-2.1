/**
 * Phase 06 §11 — rendered stacking-context analysis.
 *
 * The engine NEVER concludes stacking from raw z-index: the value only
 * orders elements that establish (or participate in the same) stacking
 * context. This module produces the RENDERED stacking picture:
 *
 *  - collectStackingContexts(page, options): one in-page evaluate that
 *    walks the element tree and records, for every element that
 *    ESTABLISHES a stacking context, its context identity, the parent
 *    stacking context, the z-index, and a DOM-order index — plus every
 *    positioned element with the context it participates in.
 *  - paintOrderOf(a, b, stack): rendered paint-order decision between two
 *    collected elements with a cited basis — never the bare z-index.
 *
 * CONTEXT_RULES documents the reasons an element establishes a context
 * (spec: evidence must be rendered and documented, not assumed).
 *
 * Capability-honest: if the walk cannot run (detached page, frame
 * unreachable, navigation mid-measurement), the collector returns
 * { ok: false, reason } and callers fall back — rules never fabricate
 * paint order.
 */
import { rectsOverlap } from './internal.js';

/** Documented reasons an element establishes a stacking context (MDN). */
export const CONTEXT_RULES = Object.freeze({
	ROOT: 'document root',
	FIXED_OR_STICKY: 'position:fixed/sticky always establishes a context (Chromium)',
	POSITIONED_Z: 'positioned (non-static) with non-auto z-index',
	OPACITY: 'opacity < 1',
	TRANSFORM: 'transform other than none',
	FILTER: 'filter other than none',
	CLIP_PATH: 'clip-path other than none',
	MIX_BLEND: 'mix-blend-mode other than normal',
	WILL_CHANGE: 'will-change naming a stacking-context property',
	ISOLATION: 'isolation: isolate',
	CONTAIN: 'contain: paint/layout/strict/content',
	FLEX_GRID_Z: 'flex/grid child with non-auto z-index',
});

/**
 * The in-page walk — pure serializable output, no node references.
 * __QASE_CAP__ bounds the walk on very large DOMs.
 * paintRank approximates CSS painting order inside one context:
 *   0 = negative z-index, 1 = flow/auto/zero, 2 = positive z-index.
 */
const STACKING_SCRIPT = String.raw`
(() => {
  const OUT = { ok: true, contexts: [], elements: [], capped: false, rootZ: 'auto' };
  const PROP = ['position', 'z-index', 'opacity', 'transform', 'filter', 'clip-path',
    'mix-blend-mode', 'will-change', 'isolation', 'contain', 'display'];
  const SKIP = new Set(['html','head','script','style','link','meta','title','noscript','template','base']);
  const CAP = __QASE_CAP__;
  let emitted = 0;
  let serial = 0;

  const describes = node => {
    if (!node || node.nodeType !== 1) return null;
    try {
      return {
        tag: (node.tagName || '').toLowerCase(),
        id: node.id || '',
        classes: Array.from(node.classList || []),
        role: (node.getAttribute && node.getAttribute('role')) || ''
      };
    } catch { return null; }
  };

  const establishes = (s, node) => {
    if (node === document.documentElement) return true;
    if (s.position === 'fixed' || s.position === 'sticky') return true;
    if (s.position !== 'static' && s.zIndex !== 'auto' && s.zIndex !== '') return true;
    if (Number(s.opacity) < 1) return true;
    if (s.transform && s.transform !== 'none') return true;
    if (s.filter && s.filter !== 'none') return true;
    if (s.clipPath && s.clipPath !== 'none') return true;
    if (s.mixBlendMode && s.mixBlendMode !== 'normal') return true;
    if (s.isolation === 'isolate') return true;
    if (s.contain && /\b(paint|strict|content)\b/.test(s.contain)) return true;
    const will = String(s.willChange || '');
    if (/(^|[\s,])(transform|opacity|filter|top|left|clip-path)([\s,]|$)/.test(will)) return true;
    return false;
  };

  const reasonFor = (s, node) => {
    if (node === document.documentElement) return 'document root';
    if (s.position === 'fixed' || s.position === 'sticky') return 'position:' + s.position;
    if (s.position !== 'static' && s.zIndex !== 'auto' && s.zIndex !== '') return 'position:' + s.position + ' + z-index:' + s.zIndex;
    if (Number(s.opacity) < 1) return 'opacity:' + s.opacity;
    if (s.transform && s.transform !== 'none') return 'transform';
    if (s.filter && s.filter !== 'none') return 'filter';
    if (s.clipPath && s.clipPath !== 'none') return 'clip-path';
    if (s.mixBlendMode && s.mixBlendMode !== 'normal') return 'mix-blend-mode:' + s.mixBlendMode;
    if (s.isolation === 'isolate') return 'isolation:isolate';
    if (s.contain && /\b(paint|strict|content)\b/.test(s.contain)) return 'contain:' + s.contain;
    if (String(s.willChange || '') && /(^|[\s,])(transform|opacity|filter|top|left|clip-path)([\s,]|$)/.test(String(s.willChange))) return 'will-change:' + s.willChange;
    return 'unknown';
  };

  const paintRank = z => {
    if (z === '' || z === 'auto') return 1;
    const n = Number(z);
    if (!Number.isFinite(n)) return 1;
    if (n < 0) return 0;
    if (n === 0) return 1;
    return 2;
  };

  try { OUT.rootZ = getComputedStyle(document.documentElement).zIndex || 'auto'; } catch {}

  const walk = (node, contextId, domIndex) => {
    if (emitted >= CAP) { OUT.capped = true; return; }
    const tag = (node.tagName || '').toLowerCase();
    // html IS walked (it is the root context) — skip only other technical tags.
    if (node !== document.documentElement && SKIP.has(tag)) return;
    let cs = null;
    try { cs = getComputedStyle(node); } catch { return; }
    const isRoot = node === document.documentElement;
    const establishing = establishes(cs, node);
    // The documentElement's context is the root context ('root'); every
    // other establishing element gets a fresh id under its parent.
    const thisId = establishing ? (isRoot ? 'root' : 'ctx' + (++serial)) : contextId;
    const z = cs.zIndex || 'auto';
    if (establishing) {
      OUT.contexts.push({
        contextId: thisId,
        parentId: contextId,
        describes: describes(node),
        z,
        paintRank: paintRank(z),
        domIndex,
        reason: reasonFor(cs, node),
        rect: (() => { try { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; } catch { return null; } })(),
      });
      emitted++;
    }
    // Every positioned element participates in layering — record it with
    // its participating context (used for conflict/coverage analysis).
    if (!isRoot && cs.position !== 'static') {
      OUT.elements.push({
        describes: describes(node),
        contextId: thisId,
        z,
        paintRank: paintRank(z),
        domIndex,
        position: cs.position,
        rect: (() => { try { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; } catch { return null; } })(),
      });
    }
    let childIndex = 0;
    for (const child of node.children || []) {
      walk(child, thisId, domIndex + '.' + childIndex);
      childIndex++;
    }
  };
  walk(document.documentElement, 'root', '0');
  return OUT;
})();
`;

/** Serialized element descriptor for evidence strings. */
export function stackingIdOf(describe) {
	if (!describe) return 'unknown';
	const parts = [];
	if (describe.tag) parts.push(describe.tag);
	if (describe.id) parts.push('#' + describe.id);
	if (Array.isArray(describe.classes) && describe.classes.length) parts.push('.' + describe.classes.join('.'));
	return parts.join('') || 'element';
}

/** Runs the stacking walk on a live page (one evaluate). */
export async function collectStackingContexts(page, { maxElements = 500, timeoutMs = 4000 } = {}) {
	try {
		const expression = STACKING_SCRIPT.replace('__QASE_CAP__', String(Math.max(1, Number(maxElements) || 500)));
		const result = await page.evaluate(expression, undefined, { timeout: Math.max(100, Number(timeoutMs) || 4000) });
		if (!result || typeof result !== 'object' || result.ok !== true) {
			return { ok: false, reason: 'stacking walk returned no result', contexts: [], elements: [] };
		}
		return {
			ok: true,
			contexts: result.contexts ?? [],
			elements: result.elements ?? [],
			capped: result.capped === true,
			rootZ: result.rootZ ?? 'auto',
		};
	} catch (error) {
		return { ok: false, reason: String(error?.message ?? error).slice(0, 200), contexts: [], elements: [] };
	}
}

function parseZ(value) {
	if (value === null || value === undefined || value === '' || value === 'auto') return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/** domIndex prefix proves subtree containment ('0.1.2' under '0.1'). */
function domIndexUnder(ancestorIndex, index) {
	if (ancestorIndex === index) return true;
	if (ancestorIndex === '0') return index !== '0';
	return String(index).startsWith(ancestorIndex + '.');
}

/**
 * Rendered paint-order decision between two collected stacking elements.
 * Returns { top, bottom, basis, evidence } where basis is one of
 *   'same-context-z'     — same context, differing z-index orders them
 *   'same-context-order' — same context, equal/auto z: DOM order paints later
 *   'ancestor-context'   — one element's establishing ancestor contains the
 *                          other element: containment, cite both sides
 *   'sibling-contexts'   — contexts are siblings in a shared parent context
 *   'indeterminate'      — cannot be resolved from the collected data
 */
export function paintOrderOf(a, b, stack) {
	if (!a || !b || !stack?.ok) return { top: null, basis: 'indeterminate', evidence: 'stacking contexts not collected' };
	const byContext = new Map((stack.contexts ?? []).map(ctx => [ctx.contextId, ctx]));
	const aCtx = byContext.get(a.contextId);
	const bCtx = byContext.get(b.contextId);
	if (!aCtx || !bCtx) {
		return { top: null, basis: 'indeterminate', evidence: 'stacking context of one element was not collected' };
	}

	if (a.contextId === b.contextId) {
		const za = parseZ(a.z);
		const zb = parseZ(b.z);
		// z-index:auto stacks as 0 — it loses to any positive z and beats
		// any negative z, so a number/auto pair is still decided by z.
		const comparable = (za !== null || zb !== null);
		if (comparable && (za ?? 0) !== (zb ?? 0)) {
			const top = (za ?? 0) > (zb ?? 0) ? a : b;
			return {
				top,
				bottom: top === a ? b : a,
				basis: 'same-context-z',
				evidence: `${stackingIdOf(a.describes)} (z:${a.z}) and ${stackingIdOf(b.describes)} (z:${b.z}) participate in context ${aCtx.contextId} (${aCtx.reason}); z-index orders them within that context`,
			};
		}
		const top = a.domIndex > b.domIndex ? a : b;
		return {
			top,
			bottom: top === a ? b : a,
			basis: 'same-context-order',
			evidence: `${stackingIdOf(a.describes)} and ${stackingIdOf(b.describes)} participate in context ${aCtx.contextId} (${aCtx.reason}) with equal/auto z-index — document order paints ${stackingIdOf(top.describes)} later`,
		};
	}

	// One element sits inside the subtree of the other's establishing element.
	const aInsideB = domIndexUnder(bCtx.domIndex, a.domIndex);
	const bInsideA = domIndexUnder(aCtx.domIndex, b.domIndex);
	if (aInsideB || bInsideA) {
		const outer = aInsideB ? b : a;
		const inner = aInsideB ? a : b;
		const outerCtx = aInsideB ? bCtx : aCtx;
		const innerZ = parseZ(inner.z);
		const innerChild = innerZ !== null && innerZ > 0;
		const top = innerChild ? inner : outer;
		return {
			top,
			bottom: top === inner ? outer : inner,
			basis: 'ancestor-context',
			evidence: `${stackingIdOf(outer.describes)} establishes the context (${outerCtx.contextId}, ${outerCtx.reason}) containing ${stackingIdOf(inner.describes)}${innerChild ? `; the contained element has z:${inner.z} which paints above its context establishing ancestor in Chromium` : `; the contained element has z:${inner.z ?? 'auto'} which does not lift it above the establishing element`}`,
		};
	}

	// Different contexts, no containment: walk up to the shared parent
	// context and compare the child contexts inside it.
	const chainOf = ctx => {
		const chain = [];
		let cur = ctx;
		let guard = 0;
		while (cur && guard < 50) { chain.push(cur); cur = byContext.get(cur.parentId); guard++; }
		return chain;
	};
	const aChain = chainOf(aCtx);
	const bChain = chainOf(bCtx);
	const bIds = new Set(bChain.map(c => c.contextId));
	const shared = aChain.find(c => bIds.has(c.contextId));
	if (shared) {
		const aIn = aChain[aChain.indexOf(shared) - 1] ?? aCtx;
		const bIn = bChain[bChain.indexOf(shared) - 1] ?? bCtx;
		const za = parseZ(aIn.z);
		const zb = parseZ(bIn.z);
		if (za !== null && zb !== null && za !== zb) {
			const aWins = za > zb;
			return {
				top: aWins ? a : b,
				bottom: aWins ? b : a,
				basis: 'sibling-contexts',
				evidence: `contexts of ${stackingIdOf(a.describes)} (z:${aIn.z}) and ${stackingIdOf(b.describes)} (z:${bIn.z}) are siblings under shared context ${shared.contextId} (${shared.reason}); the higher z-index context paints above`,
			};
		}
		const aWins = aIn.domIndex > bIn.domIndex;
		return {
			top: aWins ? a : b,
			bottom: aWins ? b : a,
			basis: 'sibling-contexts',
			evidence: `contexts of ${stackingIdOf(a.describes)} and ${stackingIdOf(b.describes)} are siblings under shared context ${shared.contextId} (${shared.reason}) with equal/auto z-index — document order paints ${stackingIdOf((aWins ? a : b).describes)} later`,
		};
	}
	return { top: null, basis: 'indeterminate', evidence: 'no shared stacking context resolved — stacking inconclusive' };
}

/**
 * Phase 06 §11: stacking-context-conflict rule.
 *
 * Flags an interactive element that SHOULD overlay page content (open
 * dropdown, modal, popover — established via intent role/class or the
 * option'ed selector) but is hit-tested as covered by ordinary page
 * content: the rendered paint order puts it BEHIND. Evidence is the
 * rendered paint-order decision from paintOrderOf — never raw z-index.
 * Also used with harvest records: an interactive element reported fully
 * covered whose coverer is not an exempt overlay.
 */
const OVERLAY_INTENT_CLASSES = [/dropdown|^menu$|menu-|submenu|popover|tooltip|modal|dialog|overlay|combobox|listbox|autocomplete|suggestion/i];
const OVERLAY_INTENT_ROLES = new Set(['menu', 'listbox', 'tooltip', 'dialog', 'alertdialog', 'combobox', 'tree', 'grid']);
const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'option']);

function hasOverlayIntent(describe) {
	const classes = Array.isArray(describe?.classes) ? describe.classes : [];
	return OVERLAY_INTENT_CLASSES.some(rx => classes.some(c => rx.test(c))) ||
		OVERLAY_INTENT_ROLES.has(describe?.role ?? '');
}

function isInteractiveDescribe(describe) {
	if (INTERACTIVE_TAGS.has(describe?.tag)) return true;
	if (INTERACTIVE_ROLES.has(describe?.role)) return true;
	return false;
}

/**
 * @param {object} stack   collectStackingContexts() result
 * @param {object} options { intents: selectors describing overlay intent (already validated by the caller) }
 */
export function ruleStackingContextConflict(stack, options = {}) {
	const findings = [];
	if (!stack?.ok || !Array.isArray(stack.elements)) return findings;
	// Candidates: overlay-intent elements that are interactive or contain
	// interactive elements (via intent classes on their own descriptor).
	const candidates = stack.elements.filter(e => hasOverlayIntent(e.describes) && boxRect(e.rect));
	for (const candidate of candidates) {
		const candidateRect = boxRect(candidate.rect);
		// Ordinary (non-overlay-intent) positioned page content that
		// geometrically overlaps the candidate.
		const occluders = stack.elements.filter(other =>
			other !== candidate &&
			!hasOverlayIntent(other.describes) &&
			boxRect(other.rect) && rectsOverlap(candidateRect, boxRect(other.rect), false) > 0
		);
		for (const occluder of occluders) {
			const order = paintOrderOf(candidate, occluder, stack);
			if (order.top === occluder) {
				// Rendered paint order puts ordinary content ABOVE the
				// overlay-intent element — a genuine stacking conflict.
				findings.push({
					rule: 'stacking-context-conflict',
					class: 'Verified Layout Defect',
					evidence: { paintOrder: order.basis, rendered: true },
					severity: 'high',
					key: `stack:${stackingIdOf(candidate.describes)}:${stackingIdOf(occluder.describes)}`,
					title: 'Overlay element is rendered behind page content',
					expected: 'Dropdowns, menus, modals and popovers paint above ordinary page content.',
					actual: `Overlay element ${stackingIdOf(candidate.describes)} (position:${candidate.position}, z:${candidate.z}) is painted BELOW ${stackingIdOf(occluder.describes)} (position:${occluder.position}, z:${occluder.z}) which overlaps it. ${order.evidence}.`,
					stacking: order.evidence,
					elements: [describeToRecord(candidate), describeToRecord(occluder)],
				});
			}
		}
	}
	return findings;
}

/** {x,y,width,height} → {left,top,right,bottom} for internal.js helpers. */
function boxRect(rect) {
	if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
	return { left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height };
}

/** Convert a stacking descriptor into a harvest-like element record so
 * downstream selector/evidence plumbing (recordSelector) can process it. */
function describeToRecord(entry) {
	return {
		tag: entry.describes?.tag ?? 'div',
		id: entry.describes?.id ?? '',
		classes: Array.isArray(entry.describes?.classes) ? entry.describes.classes : [],
		role: entry.describes?.role ?? '',
		rect: entry.rect ?? null,
	};
}

/** Cite the collected contexts in reports (documented evidence, spec). */
export function stackingEvidenceNote(stack) {
	if (!stack || !stack.ok) {
		return stack?.reason ? `stacking contexts unavailable: ${stack.reason}` : 'stacking contexts not collected';
	}
	const counts = {};
	for (const ctx of stack.contexts ?? []) {
		const key = String(ctx.reason ?? 'unknown').split(':')[0];
		counts[key] = (counts[key] ?? 0) + 1;
	}
	const summary = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([reason, n]) => `${reason}(${n})`).join(', ');
	return `${stack.contexts.length} stacking contexts (reasons: ${summary || 'none'})${stack.capped ? ' — walk capped' : ''}`;
}
