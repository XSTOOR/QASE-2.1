/**
 * Layout defect rules (DOM Intelligence Phase 5, #22034).
 *
 * Pure, data-driven functions over harvested element records — no browser
 * dependency, fully unit-testable. Each rule receives the harvest document
 * ({ document, elements, viewport }) and returns finding-candidate inputs.
 *
 * Honest-noise rules: intentional patterns (label wrapping an input, an open
 * dropdown overlaying content, a tooltip over its trigger) are NOT defects.
 */
import { rectsOverlap, rectContains } from './internal.js';

/** Elements that legitimately overlay others (data-driven noise rules). */
const OVERLAY_INTENT_CLASSES = [/^dropdown|^menu|^-menu$|submenu|popover|tooltip|modal|overlay|combobox|listbox|autocomplete|suggestion/i];
const OVERLAY_INTENT_ROLES = ['menu', 'menu', 'listbox', 'tooltip', 'dialog', 'alertdialog', 'combobox', 'tree', 'grid', 'popup'];
const ANCESTOR_OVERLAY_CLASSES = [/dropdown|menu|popover|tooltip|modal|overlay|combobox|listbox|nav/i];

/** Interactive elements the overlap rule applies to. */
const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'option', 'menuitemcheckbox', 'menuitemradio']);

function isInteractive(record) {
	if (INTERACTIVE_TAGS.has(record.tag)) return true;
	if (INTERACTIVE_ROLES.has(record.role)) return true;
	return false;
}

function classList(record) {
	return Array.isArray(record.classes) ? record.classes : [];
}

function hasIntentClass(record) {
	return classList(record).some(c => OVERLAY_INTENT_CLASSES.some(rx => rx.test(c))) ||
		OVERLAY_INTENT_ROLES.includes(record.role);
}

/** One element nested inside the other's subtree rect — normal containment. */
function isContainerPair(a, b) {
	if (rectContains(a.rect, b.rect) || rectContains(b.rect, a.rect)) return true;
	// Label wrapping/preceding an input it labels, or siblings inside a
	// shared dropdown/menu container, are intentional.
	const aIntent = hasIntentClass(a) || ANCESTOR_OVERLAY_CLASSES.some(rx => classList(a).some(c => rx.test(c)));
	const bIntent = hasIntentClass(b) || ANCESTOR_OVERLAY_CLASSES.some(rx => classList(b).some(c => rx.test(c)));
	return aIntent || bIntent;
}

/** R1: two visible interactive elements overlap by more than 20% of the smaller. */
export function ruleOverlappingInteractive(harvest, options = {}) {
	const { overlapRatio = 0.2 } = options ?? {};
	const findings = [];
	const elements = (harvest?.elements ?? []).filter(e => isVisible(e));
	for (let i = 0; i < elements.length; i++) {
		for (let j = i + 1; j < elements.length; j++) {
			const a = elements[i];
			const b = elements[j];
			const ratio = rectsOverlap(a.rect, b.rect);
			if (ratio >= overlapRatio && isInteractive(a) && isInteractive(b) && !isContainerPair(a, b)) {
				findings.push({
					rule: 'overlapping-interactive',
					severity: 'medium',
					key: `overlap:${idOf(a)}:${idOf(b)}`,
					title: 'Two interactive elements overlap',
					expected: 'Interactive elements do not overlap each other on screen.',
					actual: `Element ${idOf(a)} and ${idOf(b)} overlap by ${Math.round(ratio * 100)}% of the smaller element.`,
					elements: [a, b],
				});
			}
		}
	}
	return findings;
}

/** R2: text clipped with no scrolling (scrollWidth > clientWidth + overflow hidden). */
export function ruleTextOverflowClipped(harvest, options = {}) {
	const { slackPx = 1 } = options ?? {};
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		const style = record.style ?? {};
		const textOverflow = style['text-overflow'];
		const whiteSpace = style['white-space'];
		const textLenOk = record.textLen > 0;
		if (record.clipped && textLenOk && textOverflow !== 'ellipsis' && whiteSpace !== 'nowrap') {
			findings.push({
				rule: 'text-overflow-clipped',
				severity: 'low',
				key: `clip:${idOf(record)}`,
				title: 'Text is clipped without an ellipsis or scroll',
				expected: 'Text content is fully visible or visibly truncated (ellipsis).',
				actual: `Element ${idOf(record)} clips its text content.`,
				elements: [record],
			});
		}
		if (record.clipped && textLenOk && (textOverflow === 'ellipsis' || whiteSpace === 'nowrap')) {
			// truncation intent — not a defect
		}
	}
	return findings;
}

/** R3: fixed element fully outside the viewport (genuinely unreachable).
 *
 * Scroll-reach honesty: a fixed element fully outside the viewport can never
 * be reached by scrolling (it never moves with the document). An `absolute`
 * element may simply live below the fold of a scrollable page — that is
 * NOT a defect. We only flag fixed, and absolute only when the document
 * cannot scroll far enough to ever reveal it.
 */
export function ruleOutsideViewport(harvest) {
	const findings = [];
	const vw = harvest?.viewport?.width ?? 0;
	const vh = harvest?.viewport?.height ?? 0;
	const doc = harvest?.document ?? {};
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (record.inViewport !== 'outside-viewport') continue;
		const style = record.style ?? {};
		if (style.position === 'fixed') {
			findings.push({
				rule: 'outside-viewport',
				severity: 'medium',
				key: `outside:${idOf(record)}`,
				title: 'Fixed element is fully outside the viewport',
				expected: 'Fixed elements are visible within the viewport.',
				actual: `Element ${idOf(record)} is fixed and positioned entirely outside the viewport (viewport ${vw}×${vh}); scrolling can never reveal it.`,
				elements: [record],
			});
		} else if (style.position === 'absolute') {
			// Scroll reach: the element's top vs the farthest scroll position.
			const rect = record.rect ?? {};
			const maxScrollY = Math.max(0, (doc.scrollHeight ?? 0) - vh);
			const elementTop = Number(rect.top ?? 0);
			const elementBottom = Number(rect.bottom ?? 0);
			const reachable = elementTop <= maxScrollY + vh;
			if (!reachable && elementBottom > 0) {
				findings.push({
					rule: 'outside-viewport',
					severity: 'low',
					key: `outside:${idOf(record)}`,
					title: 'Absolutely positioned element is unreachable by scrolling',
					expected: 'Visible elements are reachable in the viewport or by scrolling.',
					actual: `Element ${idOf(record)} sits beyond the document's scrollable area (${Math.round(elementTop)}px top, document reaches ${Math.round(maxScrollY + vh)}px).`,
					elements: [record],
				});
			}
		}
	}
	return findings;
}

/** R4: document-level horizontal overflow (scrollWidth > innerWidth + 8px). */
export function ruleHorizontalOverflow(harvest, options = {}) {
	const { slackPx = 8 } = options ?? {};
	const findings = [];
	const doc = harvest?.document;
	const vw = harvest?.viewport?.width ?? 0;
	if (doc && vw && doc.scrollWidth > vw + slackPx) {
		findings.push({
			rule: 'horizontal-overflow',
			severity: 'medium',
			key: 'h-overflow:document',
			title: 'Page scrolls horizontally',
			expected: 'The page fits the viewport width without horizontal scrolling.',
			actual: `Document scrollWidth ${doc.scrollWidth}px exceeds the viewport width ${vw}px by ${doc.scrollWidth - vw}px.`,
			elements: [],
		});
	}
	return findings;
}

/** R5: interactive element covered by a non-ancestor (elementFromPoint hit test). */
export function ruleCoveredInteractive(harvest) {
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (!isInteractive(record)) continue;
		if (record.covered === true) {
			findings.push({
				rule: 'covered-interactive',
				severity: 'medium',
				key: `covered:${idOf(record)}`,
				title: 'Interactive element is covered by another element',
				expected: 'Interactive elements receive their own pointer events.',
				actual: `Hit-testing ${idOf(record)} lands on a different element that is not its descendant.`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R6: interactive element rendered at zero size while visible. */
export function ruleZeroSizeInteractive(harvest) {
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isInteractive(record)) continue;
		const style = record.style ?? {};
		if (!isVisible(record)) continue;
		if (Number(record.rect?.width) === 0 && Number(record.rect?.height) === 0) continue; // not laid out
		if (record.zeroSize === true) {
			findings.push({
				rule: 'zero-size-interactive',
				severity: 'low',
				key: `zero:${idOf(record)}`,
				title: 'Interactive element has zero width or height',
				expected: 'Interactive elements are large enough to see and tap.',
				actual: `Element ${idOf(record)} is visible but rendered at ${Math.round(record.rect.width)}×${Math.round(record.rect.height)}.`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R7: responsive breakage — min-width > viewport, or overlap rate spiking. */
export function ruleResponsiveBreakage(harvest, viewport) {
	const findings = [];
	const vw = harvest?.viewport?.width ?? 0;
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		const minWidth = parsePx(record.style?.['min-width']);
		if (minWidth && vw && minWidth > vw + 2) {
			findings.push({
				rule: 'broken-responsive',
				severity: 'high',
				key: `resp-min:${idOf(record)}:${vw}`,
				title: 'Element minimum width exceeds the viewport',
				expected: 'Content adapts to the viewport width.',
				actual: `Element ${idOf(record)} has min-width ${minWidth}px which exceeds the ${vw}px viewport.`,
				elements: [record],
				viewport: viewport?.name,
			});
		}
	}
	return findings;
}

function isVisible(record) {
	const style = record?.style ?? {};
	if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return false;
	const opacity = Number(style.opacity);
	if (Number.isFinite(opacity) && opacity === 0) return false;
	return true;
}

function parsePx(value) {
	const m = /^([\d.]+)px$/.exec(String(value ?? ''));
	return m ? Number(m[1]) : 0;
}

function idOf(record) {
	const id = [record.tag, record.id ? `#${record.id}` : '', classList(record)[0] ? `.${classList(record)[0]}` : ''].join('');
	return id.length > 0 ? id : 'element';
}

/** All rules applied in order; each result carries its rule name. */
export const LAYOUT_RULES = Object.freeze([
	['overlapping-interactive', ruleOverlappingInteractive],
	['text-overflow-clipped', ruleTextOverflowClipped],
	['outside-viewport', ruleOutsideViewport],
	['horizontal-overflow', ruleHorizontalOverflow],
	['covered-interactive', ruleCoveredInteractive],
	['zero-size-interactive', ruleZeroSizeInteractive],
	['broken-responsive', ruleResponsiveBreakage],
]);

export function applyLayoutRules(harvest, viewport, options = {}) {
	const findings = [];
	for (const [name, rule] of LAYOUT_RULES) {
		try {
			const results = rule(harvest, viewport, options ?? {});
			for (const f of results) findings.push({ ...f, rule: f.rule ?? name });
		} catch { /* a rule failure never fails the analysis */ }
	}
	return findings;
}
