/**
 * UIC-03 (#24545) — Style comparison engine (property groups A–E).
 *
 * Compares the computed styles / geometry of the SAME component (matched via
 * UIC-02 fingerprints) across pages, in five property groups from the master
 * prompt:
 *   A. Typography        — font-size, font-weight, font-family, line-height, letter-spacing, text-align
 *   B. Colors            — color, background-color, border color, outline color
 *   C. Dimensions        — width, height, padding, border-width, border-radius
 *   D. Positioning/Layout — position, display, margins, alignment (text-align, flex props)
 *   E. Visual effects    — box-shadow, text-shadow, opacity, transform, filter, backdrop-filter, cursor, transitions
 *
 * Comparison is tolerance-aware (per property, default tolerances, env/
 * config overridable at the engine layer later). Results carry exact
 * component, source pages, property differences with expected/actual values.
 * Variant-aware: approved variants (from later tickets) suppress diffs;
 * today an empty variant set compares everything honestly.
 *
 * Pure functions + a bounded in-page style collector for one occurrence.
 */
import { withTimeout } from '../../layout/internal.js';

/** Property groups (spec A–E). */
export const PROPERTY_GROUPS = Object.freeze({
	A_typography: Object.freeze([
		'font-size', 'font-weight', 'font-family', 'line-height', 'letter-spacing', 'text-align', 'text-transform', 'white-space'
	]),
	B_colors: Object.freeze([
		'color', 'background-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'outline-color', 'text-decoration-color'
	]),
	C_dimensions: Object.freeze([
		'width', 'height', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
		'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-radius'
	]),
	D_layout: Object.freeze([
		'position', 'display', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'box-sizing', 'justify-content', 'align-items'
	]),
	E_visual_effects: Object.freeze([
		'box-shadow', 'text-shadow', 'opacity', 'transform', 'filter', 'backdrop-filter', 'cursor', 'transition', 'z-index'
	])
});

export const PROPERTY_GROUP_IDS = Object.freeze(Object.keys(PROPERTY_GROUPS));

/** All compared properties (flattened, unique). */
export const COMPARED_PROPERTIES = Object.freeze([...new Set(Object.values(PROPERTY_GROUPS).flat())]);

/**
 * Default numeric tolerances (absolute). String properties compare exactly
 * after normalization; numeric px/% values compare within tolerance.
 * Env-overridable constants (QASE_UIC_*_TOLERANCE_PX) are read at engine
 * layer — these are the pure-function defaults.
 */
export const DEFAULT_TOLERANCES = Object.freeze({
	px: 2,          // dimensions, padding, borders, margins
	radiusPx: 2,
	opacity: 0.0,   // exact
	'font-size': 1,
	'line-height': 1.5,
	'letter-spacing': 0.5
});

/**
 * In-page style collector for ONE component occurrence (matched via
 * fingerprint). Accepts a selector path or element reference resolved by the
 * caller. Self-contained, read-only, __qase-conventions.
 */
export const COMPONENT_STYLE_SCRIPT = String.raw`
((selectorData) => {
  const element = (() => {
    if (!selectorData || !Array.isArray(selectorData.path) || selectorData.path.length === 0) return null;
    // Path steps are child-ordinals starting from <html> (documentElement).
    // A step of {type:'child', index} selects parent.children[index].
    let node = document.documentElement;
    for (let i = 0; i < selectorData.path.length; i++) {
      const step = selectorData.path[i];
      if (step.type === 'child') {
        const kids = node.children || [];
        node = kids[step.index];
      } else if (step.type === 'element') {
        const all = node.querySelectorAll('*');
        node = all[step.index];
      }
      if (!node) return null;
    }
    return node;
  })();
  if (!element || element.nodeType !== 1) return { ok: false, error: 'element not found' };
  const props = __QASE_PROPS__;
  const cs = getComputedStyle(element);
  const r = element.getBoundingClientRect();
  const style = {};
  for (const p of props) {
    try { style[p] = cs.getPropertyValue(p); } catch { style[p] = undefined; }
  }
  return {
    ok: true,
    rect: { x: Math.round(r.left + scrollX), y: Math.round(r.top + scrollY), width: Math.round(r.width), height: Math.round(r.height) },
    viewportRect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
    style,
    url: location.href,
    viewport: { width: innerWidth, height: innerHeight }
  };
})
`;

/**
 * Collect the A–E style block for one occurrence, resolved by an element
 * path captured at identification time (child-ordinal path within the
 * document — stable within a single page load).
 *
 * @param {object} page — live Playwright page
 * @param {Array<{type:'child'|'element', index:number}>} path — element path
 * @param {object} [options] — timeoutMs
 */
export async function collectComponentStyle(page, path, { timeoutMs = 10000 } = {}) {
	if (!page?.evaluate) return { ok: false, error: 'page.evaluate unavailable' };
	if (!Array.isArray(path) || path.length === 0) return { ok: false, error: 'no element path' };
	try {
		const script = `(${COMPONENT_STYLE_SCRIPT})(${JSON.stringify({ path })})`
			.replace('__QASE_PROPS__', JSON.stringify([...COMPARED_PROPERTIES]));
		const result = await withTimeout(page.evaluate(script), timeoutMs, 'component style collection timed out');
		return result ?? { ok: false, error: 'no result' };
	} catch (error) {
		return { ok: false, error: String(error?.message ?? error).slice(0, 300) };
	}
}

/** Normalize a computed value string for comparison. */
function normalizeValue(value) {
	if (value === undefined || value === null) return null;
	const text = String(value).trim().toLowerCase();
	if (text === '' || text === 'none' || text === 'initial' || text === 'inherit' || text === 'revert') return 'none';
	return text.replace(/\s+/g, ' ');
}

/** Parse a numeric value (px, em, %, plain number); returns number or null. */
function parseNumeric(value) {
	const text = String(value ?? '').trim();
	const match = /^(-?[\d.]+)(px|em|%|rem|pt)?$/.exec(text);
	if (!match) return null;
	return Number(match[1]);
}

/** Parse an rgb()/rgba()/hsl()/hex color into a comparable [r,g,b,a] tuple or null. */
function parseColor(value) {
	const text = String(value ?? '').trim();
	// FULL-string match only — shadow/gradient strings contain rgba() substrings
	// that must NOT be misread as a single color.
	const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)$/.exec(text);
	if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), rgb[4] === undefined ? 1 : Number(rgb[4])];
	const hsl = /^hsla?\(\s*([\d.]+)(?:deg)?[\s,]+([\d.]+)%?[\s,]+([\d.]+)%?(?:[\s,/]+([\d.]+))?\s*\)$/.exec(text);
	if (hsl) return hslToRgb(Number(hsl[1]), Number(hsl[2]) / 100, Number(hsl[3]) / 100, hsl[4] === undefined ? 1 : Number(hsl[4]));
	const hex = /^#([0-9a-f]{3,8})$/i.exec(text);
	if (hex) return hexToRgb(hex[1]);
	return null;
}

function hslToRgb(h, s, l, a) {
	const c = (1 - Math.abs(2 * l - 1)) * s;
	const hp = (h % 360) / 60;
	const x = c * (1 - Math.abs((hp % 2) - 1));
	const [r, g, b] = hp < 1 ? [c, x, 0] : hp < 2 ? [x, c, 0] : hp < 3 ? [0, c, x]
		: hp < 4 ? [0, x, c] : hp < 5 ? [x, 0, c] : [c, 0, x];
	const m = l - c / 2;
	return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255), a];
}

function hexToRgb(hex) {
	const full = hex.length === 3 || hex.length === 4
		? hex.split('').map(ch => ch + ch).join('')
		: hex;
	return [
		parseInt(full.slice(0, 2), 16),
		parseInt(full.slice(2, 4), 16),
		parseInt(full.slice(4, 6), 16),
		full.length >= 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1
	];
}

/** Tolerance lookup for one property. */
function toleranceFor(property, tolerances) {
	const t = { ...DEFAULT_TOLERANCES, ...(tolerances ?? {}) };
	if (property === 'font-size') return t['font-size'];
	if (property === 'line-height') return t['line-height'];
	if (property === 'letter-spacing') return t['letter-spacing'];
	if (property === 'opacity') return t.opacity;
	if (property === 'border-radius') return t.radiusPx;
	if (/(width|height|padding|margin|border-.*-width)/.test(property)) return t.px;
	return null; // strings/colors: semantic comparison
}

/**
 * Compare one property between two occurrences.
 * @returns {null|{property, group, expected, actual, difference: string, delta: number|null, severityHint: 'low'|'medium'|'high'}}
 */
export function compareProperty(property, expectedValue, actualValue, { group } = {}) {
	const expected = normalizeValue(expectedValue);
	const actual = normalizeValue(actualValue);
	if (expected === actual) return null;

	// Color comparison (rgb distance).
	const expectedColor = parseColor(expected);
	const actualColor = parseColor(actual);
	if (expectedColor && actualColor) {
		const distance = Math.max(
			Math.abs(expectedColor[0] - actualColor[0]),
			Math.abs(expectedColor[1] - actualColor[1]),
			Math.abs(expectedColor[2] - actualColor[2])
		);
		if (distance <= 2 && Math.abs(expectedColor[3] - actualColor[3]) <= 0.01) return null;
		return {
			property, group,
			expected: expectedValue, actual: actualValue,
			difference: `color distance ${distance}`,
			delta: distance,
			severityHint: distance > 40 ? 'high' : distance > 12 ? 'medium' : 'low'
		};
	}

	// Numeric comparison with tolerance.
	const expectedNum = parseNumeric(expected);
	const actualNum = parseNumeric(actual);
	if (expectedNum !== null && actualNum !== null) {
		const tolerance = toleranceFor(property, {});
		const delta = Math.abs(expectedNum - actualNum);
		if (tolerance !== null && delta <= tolerance) return null;
		return {
			property, group,
			expected: expectedValue, actual: actualValue,
			difference: `Δ ${delta}`,
			delta,
			severityHint: property === 'opacity' || property === 'z-index' ? 'medium'
				: delta > 3 * (tolerance ?? 1) ? 'high' : 'medium'
		};
	}

	// Font-family: compare as unordered font lists.
	if (property === 'font-family') {
		const expectedFonts = expected.split(',').map(f => f.trim().replace(/^['"]|['"]$/g, '')).sort();
		const actualFonts = actual.split(',').map(f => f.trim().replace(/^['"]|['"]$/g, '')).sort();
		if (expectedFonts.join('|') === actualFonts.join('|')) return null;
	}
	// Box/text-shadow: ignore order of shadow layers.
	if (property === 'box-shadow' || property === 'text-shadow') {
		const norm = value => String(value).split(',').map(s => s.trim().replace(/\s+/g, ' ')).sort().join(',');
		if (norm(expected) === norm(actual)) return null;
	}

	// String difference (display, position, transform, cursor…).
	return {
		property, group,
		expected: expectedValue, actual: actualValue,
		difference: 'value mismatch',
		delta: null,
		severityHint: ['display', 'position', 'cursor', 'text-align', 'font-weight'].includes(property) ? 'high' : 'medium'
	};
}

/**
 * Compare ALL A–E properties between two style blocks (one component, two
 * pages). Tolerance-aware; variant-suppressed properties are skipped.
 *
 * @param {{style:object, page:string, rect?:object}} baselineOccurrence
 * @param {{style:object, page:string, rect?:object}} candidateOccurrence
 * @param {{variantProperties?: string[]}} [options] — approved-variant property list (later tickets)
 * @returns {{ consistent: boolean, differences: Array, propertiesCompared: number,
 *   pages: { baseline: string, candidate: string } }}
 */
export function compareComponentStyles(baselineOccurrence, candidateOccurrence, { variantProperties = [] } = {}) {
	const suppressed = new Set(variantProperties);
	const differences = [];
	let compared = 0;
	for (const [groupId, properties] of Object.entries(PROPERTY_GROUPS)) {
		for (const property of properties) {
			if (suppressed.has(property)) continue;
			const expectedValue = baselineOccurrence?.style?.[property];
			const actualValue = candidateOccurrence?.style?.[property];
			if (expectedValue === undefined && actualValue === undefined) continue;
			compared++;
			const diff = compareProperty(property, expectedValue, actualValue, { group: groupId });
			if (diff) differences.push(diff);
		}
	}
	return {
		consistent: differences.length === 0,
		differences,
		propertiesCompared: compared,
		pages: { baseline: String(baselineOccurrence?.page ?? ''), candidate: String(candidateOccurrence?.page ?? '') }
	};
}

/**
 * Compare one component GROUP (from UIC-02 groupComponentsAcrossPages) across
 * all its occurrences: the FIRST occurrence is the baseline (page A), every
 * other occurrence is compared against it. Exact component, source pages,
 * property differences with actual values.
 *
 * Coverage-aware verdict: `consistent` is TRUE only when every non-baseline
 * page was actually compared AND every comparison passed. Missing style
 * blocks make the verdict FALSE with an honest note — a page never inspected
 * is never "consistent" (spec: never Passed without inspection).
 *
 * @param {object} group — {groupId, category, occurrences:[{page, rect, style?}]}
 * @param {Array<{page:string, style:object}>} occurrenceStyles — per-occurrence style blocks
 * @returns {{groupId, category, consistent, comparisons: Array, occurrenceCount, notes: string[]}}
 */
export function compareGroupOccurrences(group, occurrenceStyles, { variantProperties = [] } = {}) {
	const notes = [];
	const byPage = new Map(occurrenceStyles.map(entry => [entry.page, entry]));
	const comparisons = [];
	const occurrences = group?.occurrences ?? [];
	if (occurrences.length < 2) return { groupId: group?.groupId, category: group?.category, consistent: true, comparisons: [], occurrenceCount: occurrences.length, notes: ['fewer than 2 occurrences — nothing to compare'] };

	// Group occurrences by page (dedupe): first page is the baseline.
	const pages = [...new Set(occurrences.map(occurrence => occurrence.page))];
	const baselinePage = pages[0];
	const baselineStyle = byPage.get(baselinePage);
	if (!baselineStyle) return { groupId: group?.groupId, category: group?.category, consistent: false, comparisons: [], occurrenceCount: occurrences.length, notes: [`style block missing for baseline page ${baselinePage}`] };

	for (const page of pages.slice(1)) {
		const style = byPage.get(page);
		if (!style) { notes.push(`style block missing for page ${page} — occurrence not compared (honest gap)`); continue; }
		const result = compareComponentStyles(baselineStyle, style, { variantProperties });
		comparisons.push({
			pages: { baseline: baselinePage, candidate: page },
			...result
		});
	}
	// Coverage-aware: every non-baseline page must have been compared, else the
	// verdict is NOT consistent (vacuous truth is forbidden).
	const expectedComparisons = pages.length - 1;
	const fullyCovered = comparisons.length === expectedComparisons && expectedComparisons > 0;
	if (!fullyCovered) {
		notes.push(`comparison coverage ${comparisons.length}/${expectedComparisons} — uninspected pages can never be consistent`);
	}
	return {
		groupId: group.groupId,
		category: group.category,
		consistent: fullyCovered && comparisons.every(comparison => comparison.consistent),
		comparisons,
		occurrenceCount: occurrences.length,
		notes
	};
}
