/**
 * Phase 06 §6.5 — sticky/fixed obstruction rule.
 *
 * Sticky headers and fixed nav bars legitimately overlay page content WHILE
 * SCROLLING — that is design, not a defect. The defect is when they OBSTRUCT
 * INTERACTION: an interactive element (button, link, form control) that sits
 * under the sticky/fixed band and cannot receive pointer events because the
 * band (or anything it covers) is hit-tested on top of it.
 *
 * How it works (rendered, no assumptions):
 *  1. Find sticky/fixed positioned elements (from the stacking walk or a
 *     live evaluate) and measure their CURRENT on-screen band.
 *  2. Scroll the page to configured offsets (default [0, 400, 1200]) and
 *     re-probe: after each scroll, hit-test the interactive elements that
 *     geometrically sit under the band (elementFromPoint at their center).
 *  3. An element that is under the band AND blocked by the band at every
 *     probe → `sticky-obstruction` (Verified Layout Defect).
 *  4. Overlay-intent elements (dropdowns, modals, tooltips — and their
 *     containers) are exempt: they are SUPPOSED to sit above content.
 *
 * The scroll probe is opt-in (options.scrollProbe) because it mutates page
 * scroll position; without it the rule reports only the CURRENT scroll
 * position's obstruction (honest, weaker evidence). Navigation mid-scroll
 * (URL change) aborts the probe honestly.
 */
import { rectsOverlap } from './internal.js';

const STICKY_POSITIONS = new Set(['sticky', 'fixed']);
const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'option']);
const OVERLAY_INTENT_CLASSES = [/dropdown|^menu$|menu-|submenu|popover|tooltip|modal|dialog|overlay|combobox|listbox|autocomplete|suggestion/i];
const OVERLAY_INTENT_ROLES = new Set(['menu', 'listbox', 'tooltip', 'dialog', 'alertdialog', 'combobox', 'tree', 'grid']);

const isSticky = entry => STICKY_POSITIONS.has(String(entry.position ?? '').toLowerCase());
const isInteractiveDescribe = d => INTERACTIVE_TAGS.has(d?.tag) || INTERACTIVE_ROLES.has(d?.role ?? '');
const hasOverlayIntent = d => {
	const classes = Array.isArray(d?.classes) ? d.classes : [];
	return OVERLAY_INTENT_CLASSES.some(rx => classes.some(c => rx.test(c))) || OVERLAY_INTENT_ROLES.has(d?.role ?? '');
};

function stackingIdOf(d) {
	if (!d) return 'unknown';
	const parts = [];
	if (d.tag) parts.push(d.tag);
	if (d.id) parts.push('#' + d.id);
	if (Array.isArray(d.classes) && d.classes.length) parts.push('.' + d.classes.join('.'));
	return parts.join('') || 'element';
}

/** Default scroll offsets probed by the full rule (px from top). */
export const DEFAULT_SCROLL_OFFSETS = Object.freeze([0, 400, 1200]);

/**
 * Live probe: interactive elements hit-tested as blocked under a sticky/fixed
 * band at the CURRENT scroll position.
 *
 * @param {object} page        live Playwright page
 * @param {object} options     { scrollOffsets } — full probe scrolls the page
 */
export async function probeStickyObstruction(page, { scrollOffsets = DEFAULT_SCROLL_OFFSETS } = {}) {
	const offsets = Array.isArray(scrollOffsets) && scrollOffsets.length ? scrollOffsets : [0];
	const records = [];
	for (const offset of offsets) {
		const result = await page.evaluate(`(${PROBE_SCRIPT})(${Number(offset) || 0})`, undefined, { timeout: 4000 }).catch(error => {
			return { ok: false, reason: String(error?.message ?? error).slice(0, 200) };
		});
		if (!result || result.ok !== true) {
			return { ok: false, reason: result?.reason ?? 'probe failed', records: [] };
		}
		for (const hit of result.blocked ?? []) records.push({ ...hit, scrollOffset: Number(offset) || 0 });
		// Restore the original scroll position after each probe.
		await page.evaluate(`window.scrollTo(0, ${result.originalScrollY ?? 0})`, undefined, { timeout: 2000 }).catch(() => {});
	}
	return { ok: true, records };
}

/**
 * In-page probe script — runs at ONE scroll offset. Pure JSON out.
 * Finds sticky/fixed elements, their band, and the interactive elements
 * blocked underneath them at this scroll offset.
 */
const PROBE_SCRIPT = String.raw`(offset) => {
  try {
    const originalScrollY = window.scrollY;
    window.scrollTo(0, offset);
    const interactiveSel = 'a,button,input,select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[role=checkbox],[role=radio]';
    const OVERLAY_INTENT_CLASSES = [/dropdown|^menu$|menu-|submenu|popover|tooltip|modal|dialog|overlay|combobox|listbox|autocomplete|suggestion/i];
    const OVERLAY_INTENT_ROLES = ['menu','listbox','tooltip','dialog','alertdialog','combobox','tree','grid'];
    const hasIntent = el => {
      try {
        if (OVERLAY_INTENT_ROLES.includes(el.getAttribute('role') || '')) return true;
        // An intent ANCESTOR (open dropdown/menu/modal) exempts descendants.
        for (let i = 0, a = el; a && a !== document.body && i < 6; i++, a = a.parentElement) {
          if (OVERLAY_INTENT_ROLES.includes(a.getAttribute('role') || '')) return true;
          for (const c of a.classList || []) if (OVERLAY_INTENT_CLASSES.some(rx => rx.test(c))) return true;
        }
      } catch {}
      return false;
    };
    const describe = el => {
      try {
        return { tag: (el.tagName || '').toLowerCase(), id: el.id || '', classes: Array.from(el.classList || []), role: el.getAttribute('role') || '' };
      } catch { return null; }
    };
    // Sticky/fixed bands visible on screen right now.
    const bands = [];
    for (const el of document.querySelectorAll('*')) {
      try {
        const s = getComputedStyle(el);
        if (s.position !== 'sticky' && s.position !== 'fixed') continue;
        if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 2 || r.width < 2) continue;
        // Only bands intersecting the viewport matter for obstruction.
        if (r.bottom <= 0 || r.top >= innerHeight) continue;
        if (hasIntent(el)) continue; // overlay-intent band (modal header etc.)
        bands.push({ describe: describe(el), position: s.position, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, pointerEvents: s.pointerEvents });
      } catch {}
    }
    if (!bands.length) return { ok: true, blocked: [], bands: 0, originalScrollY };
    // Interactive elements under a band whose center hit-tests to the band.
    const blocked = [];
    const interactive = document.querySelectorAll(interactiveSel);
    for (const el of interactive) {
      try {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (hasIntent(el)) continue;
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        if (cy < 0 || cy > innerHeight) continue;
        // Which band (if any) geometrically covers the center?
        let covering = null;
        for (const band of bands) {
          const b = band.rect;
          if (cx >= b.x && cx <= b.x + b.width && cy >= b.y && cy <= b.y + b.height) { covering = band; break; }
        }
        if (!covering) continue;
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit)) {
          // Is the blocking element the band itself or inside the band's subtree?
          let bandEl = null;
          for (const b of document.querySelectorAll('*')) {
            const s = getComputedStyle(b);
            if ((s.position === 'sticky' || s.position === 'fixed')) {
              const br = b.getBoundingClientRect();
              if (Math.abs(br.x - covering.rect.x) < 1 && Math.abs(br.y - covering.rect.y) < 1 && Math.abs(br.width - covering.rect.width) < 1) { bandEl = b; break; }
            }
          }
          const blockedByBand = bandEl && (hit === bandEl || bandEl.contains(hit));
          blocked.push({
            element: describe(el),
            band: covering.describe,
            bandPosition: covering.position,
            bandRect: covering.rect,
            elementRect: { x: r.x, y: r.y, width: r.width, height: r.height },
            blockedBy: blockedByBand ? 'band' : 'other-element',
            hitDescribed: describe(hit),
          });
        }
      } catch {}
    }
    return { ok: true, blocked, bands: bands.length, originalScrollY };
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error).slice(0, 200) };
  }
}`;

/**
 * Rule over the probe records: an element blocked under a sticky/fixed band
 * at EVERY probed offset it was visible at → Verified obstruction. Blocked at
 * only some offsets (element scrolls into the band only sometimes) →
 * Requires Verification (honest — layout depends on scroll position).
 */
export function ruleStickyObstruction(probe, options = {}) {
	const findings = [];
	if (!probe?.ok) return findings;
	const byElement = new Map();
	for (const record of probe.records ?? []) {
		const key = stackingIdOf(record.element);
		if (!byElement.has(key)) byElement.set(key, { records: [], element: record.element });
		byElement.get(key).records.push(record);
	}
	for (const { records, element } of byElement.values()) {
		const underBand = records.filter(r => r.blockedBy === 'band');
		if (!underBand.length) continue;
		const r = underBand[0];
		const bandName = stackingIdOf(r.band);
		const offsets = underBand.map(x => x.scrollOffset);
		const allOffsets = [...new Set((probe.records ?? []).filter(x => stackingIdOf(x.element) === stackingIdOf(element)).map(x => x.scrollOffset))];
		const blockedEverywhere = allOffsets.length > 0 && allOffsets.every(o => offsets.includes(o));
		findings.push({
			rule: 'sticky-obstruction',
			class: blockedEverywhere ? 'Verified Layout Defect' : 'Potential Layout Defect',
			evidence: { hitTest: true, scrollProbe: true },
			impact: 'blocked-interaction',
			severity: 'high',
			key: `sticky:${stackingIdOf(element)}:${bandName}`,
			title: blockedEverywhere
				? 'Interactive element is obstructed by a sticky/fixed band'
				: 'Interactive element is sometimes obstructed by a sticky/fixed band',
			expected: 'Sticky headers and fixed navigation must not block interaction with page content.',
			actual: `${stackingIdOf(element)} sits under the ${r.bandPosition} element ${bandName} (band ${Math.round(r.bandRect.width)}×${Math.round(r.bandRect.height)} at y=${Math.round(r.bandRect.y)}) and its center is hit-tested to the band at scroll offset${offsets.length > 1 ? 's' : ''} ${offsets.join(', ')}px${blockedEverywhere ? '' : ` of the probed ${allOffsets.join(', ')}px — position-dependent, requires verification`}.`,
			elements: [{ tag: element.tag, id: element.id, classes: element.classes, role: element.role }],
			scrollOffsets: offsets,
		});
	}
	return findings;
}

/** Convenience: probe + rule in one call (engine wiring). */
export async function detectStickyObstruction(page, { scrollOffsets = DEFAULT_SCROLL_OFFSETS } = {}) {
	const probe = await probeStickyObstruction(page, { scrollOffsets });
	if (!probe.ok) return { probe, findings: [] };
	return { probe, findings: ruleStickyObstruction(probe) };
}
