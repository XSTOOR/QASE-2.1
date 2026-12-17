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
import { paintOrderOf, stackingIdOf, ruleStackingContextConflict } from './stacking.js';

/** Elements that legitimately overlay others (data-driven noise rules). */
const OVERLAY_INTENT_CLASSES = [/^dropdown|^menu|^-menu$|submenu|popover|tooltip|modal|overlay|combobox|listbox|autocomplete|suggestion|sticky|floating|fixed-nav|navbar-fixed/i];
const OVERLAY_INTENT_ROLES = ['menu', 'listbox', 'tooltip', 'dialog', 'alertdialog', 'combobox', 'tree', 'grid', 'popup'];
const ANCESTOR_OVERLAY_CLASSES = [/dropdown|menu|popover|tooltip|modal|overlay|combobox|listbox|nav|sticky|floating/i];
/** Overflow containers that legitimately scroll (data-driven whitelist). */
const LEGIT_SCROLL_CLASSES = [/scrollable|scroll-area|table-wrap|code-block|pre-wrap|carousel|feed|timeline/i];
const LEGIT_SCROLL_ROLES = ['region', 'grid', 'table'];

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
export function ruleOverlappingInteractive(harvest, viewport, options = {}) {
	const opts = arguments.length > 2 ? options : (viewport ?? {});
	const { overlapRatio = 0.2 } = opts ?? {};
	const findings = [];
	const elements = (harvest?.elements ?? []).filter(e => isVisible(e));
	for (let i = 0; i < elements.length; i++) {
		for (let j = i + 1; j < elements.length; j++) {
			const a = elements[i];
			const b = elements[j];
			const { ratio, areaPx } = rectsOverlap(a.rect, b.rect, true);
			if (ratio >= overlapRatio && isInteractive(a) && isInteractive(b) && !isContainerPair(a, b)) {
				// Phase 06 §11: stacking evidence is the RENDERED paint order
				// when the caller supplied the collected stacking-contexts
				// walk (options.stacking). Raw z-index is only cited as
				// descriptive metadata, never as the decision.
				let stacking = null;
				let paintBasis = null;
				if (opts?.stacking?.ok) {
					const aEntry = findStackingEntry(opts.stacking, a);
					const bEntry = findStackingEntry(opts.stacking, b);
					if (aEntry && bEntry) {
						const order = paintOrderOf(aEntry, bEntry, opts.stacking);
						if (order.top) {
							const topDescribe = order.top === aEntry ? aEntry.describes : bEntry.describes;
							stacking = `rendered paint order: ${stackingIdOf(topDescribe)} paints on top — ${order.evidence}`;
							paintBasis = order.basis;
						}
					}
				}
				if (!stacking) {
					// Honest fallback: descriptor only, explicitly NOT a
					// stacking conclusion.
					const zIndexA = a.style?.['z-index'];
					const zIndexB = b.style?.['z-index'];
					stacking = `stacking not resolved (context walk unavailable) — z-index values ${zIndexA ?? 'auto'}/${zIndexB ?? 'auto'} are descriptive only; paint order not concluded`;
				}
				const hitA = a.hitPoints?.tested > 0 ? (a.hitPoints.blocked === a.hitPoints.tested ? 'blocked' : 'partially blocked') : 'untested';
				const hitB = b.hitPoints?.tested > 0 ? (b.hitPoints.blocked === b.hitPoints.tested ? 'blocked' : 'partially blocked') : 'untested';
				findings.push({
					rule: 'overlapping-interactive',
					class: 'Verified Layout Defect',
					evidence: { geometry: true, hitTest: hitA !== 'untested' || hitB !== 'untested', ...(paintBasis ? { paintOrder: paintBasis } : {}) },
					severity: hitA === 'blocked' || hitB === 'blocked' ? 'high' : 'medium',
					key: `overlap:${idOf(a)}:${idOf(b)}`,
					title: 'Two interactive elements overlap',
					expected: 'Interactive elements do not overlap each other on screen.',
					actual: `Element ${idOf(a)} and ${idOf(b)} overlap by ${Math.round(ratio * 100)}% of the smaller element (${Math.round(areaPx)}px²); ${stacking}; hit-tests: ${idOf(a)} ${hitA}, ${idOf(b)} ${hitB}.`,
					elements: [a, b],
					overlapAreaPx: Math.round(areaPx),
					stacking,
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
		const textLenOk = record.textLen > 0;
		if (record.clipped && textLenOk && !record.truncIntent) {
			findings.push({
				rule: 'text-overflow-clipped',
				class: 'Verified Layout Defect',
				evidence: { geometry: true },
				severity: 'low',
				key: `clip:${idOf(record)}`,
				title: 'Text is clipped without an ellipsis or scroll',
				expected: 'Text content is fully visible or visibly truncated (ellipsis).',
				actual: `Element ${idOf(record)} clips its text content (scrollWidth exceeds clientWidth under overflow hidden).`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R2b: element extends beyond a non-scrolling ancestor (clipped by parent). */
export function ruleClippedByParent(harvest) {
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (record.clippedByAncestor !== true) continue;
		if (isInteractive(record)) {
			findings.push({
				rule: 'clipped-by-parent',
				class: 'Verified Layout Defect',
				evidence: { geometry: true },
				severity: 'medium',
				key: `clip-parent:${idOf(record)}`,
				title: 'Interactive element extends beyond an overflow-hidden ancestor',
				expected: 'Interactive elements remain fully visible within their containers.',
				actual: `Element ${idOf(record)} extends beyond the bounds of an overflow-hidden ancestor.`,
				elements: [record],
			});
		} else if (record.textLen > 0) {
			findings.push({
				rule: 'clipped-by-parent',
				class: 'Potential Layout Defect',
				evidence: { geometry: true },
				severity: 'low',
				key: `clip-parent:${idOf(record)}`,
				title: 'Content extends beyond an overflow-hidden ancestor',
				expected: 'Content is fully visible within its container or intentionally truncated.',
				actual: `Element ${idOf(record)} extends beyond an overflow-hidden ancestor (content may be visually cut).`,
				elements: [record],
			});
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
			class: 'Verified Layout Defect',
			evidence: { geometry: true },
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

/** R4b: element-level container overflow (child wider/taller than its
 * non-scrolling parent) and vertical document overflow. */
export function ruleContainerOverflow(harvest, options = {}) {
	const { slackPx = 2 } = options ?? {};
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		const style = record.style ?? {};
		const scrolls = (style.overflow === 'auto' || style.overflow === 'scroll' ||
			style['overflow-x'] === 'auto' || style['overflow-x'] === 'scroll' ||
			style['overflow-y'] === 'auto' || style['overflow-y'] === 'scroll');
		if (scrolls) continue; // a scroll container is a legitimate pattern
		if (hasLegitScrollIntent(record)) continue;
		if (record.clippedByAncestor) continue; // reported by ruleClippedByParent
		// Images wider than their rendered box.
		if (record.tag === 'img' && record.naturalWidth > 0 && record.rect?.width > 0 &&
			record.naturalWidth > record.rect.width + 4 && !/contain|cover/.test(String(style['object-fit'] ?? ''))) {
			findings.push({
				rule: 'image-overflow',
				class: 'Potential Layout Defect',
				evidence: { geometry: true },
				severity: 'low',
				key: `img-overflow:${idOf(record)}`,
				title: 'Image is wider than its container',
				expected: 'Images scale to fit their containers unless intentionally cropped.',
				actual: `Image ${idOf(record)} natural width ${Math.round(record.naturalWidth)}px exceeds its rendered width ${Math.round(record.rect.width)}px.`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R4d: broken images (naturalWidth === 0 after load) and aspect-ratio
 * distortion (natural ratio rendered materially differently). Phase XB3
 * (Gap 6): the DOM-engine layout module checks image RENDERING state, not
 * just img presence — same criteria as the QA-mode pageAudit detector, so
 * per-engine layout cycles catch them too. */
export function ruleImageRendering(harvest, options = {}) {
	const { distortionThreshold = 1.15, maxFindings = 6 } = options ?? {};
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (record.tag !== 'img') continue;
		if (!isVisible(record)) continue;
		const naturalWidth = Number(record.naturalWidth) || 0;
		const naturalHeight = Number(record.naturalHeight) || 0;
		if (record.imageComplete === false && naturalWidth === 0) continue; // still loading — never a defect yet
		// Broken image: loaded (complete) but no natural size.
		if (record.imageComplete && naturalWidth === 0 && record.imageSrc) {
			findings.push({
				rule: 'broken-image',
				class: 'Image/Media Defect',
				evidence: { rendering: true },
				severity: 'medium',
				key: `img-broken:${idOf(record)}:${record.imageSrc.slice(0, 80)}`,
				title: 'Image failed to load',
				expected: 'Images referenced by the page load and render.',
				actual: `Image ${idOf(record)} loaded (complete) with naturalWidth 0 — src ${record.imageSrc.slice(0, 120)} did not render.`,
				elements: [record],
			});
			if (findings.length >= maxFindings) return findings;
			continue;
		}
		// Aspect-ratio distortion: natural ratio vs rendered ratio.
		if (naturalWidth > 0 && naturalHeight > 0 && record.rect?.width > 4 && record.rect?.height > 4) {
			const natural = naturalWidth / naturalHeight;
			const rendered = record.rect.width / record.rect.height;
			const style = record.style ?? {};
			// object-fit contain/cover legitimately changes the rendered box ratio.
			if (/contain|cover|fill/.test(String(style['object-fit'] ?? ''))) continue;
			const distortion = rendered > natural ? rendered / natural : natural / rendered;
			if (distortion >= distortionThreshold) {
				findings.push({
					rule: 'image-aspect-distortion',
					class: 'Image/Media Defect',
					evidence: { geometry: true, rendering: true },
					severity: 'low',
					key: `img-aspect:${idOf(record)}`,
					title: 'Image aspect ratio is distorted',
					expected: 'Images keep their natural aspect ratio (use object-fit or set one dimension to auto).',
					actual: `Image ${idOf(record)} natural ratio ${natural.toFixed(2)} is rendered at ${rendered.toFixed(2)} (${Math.round(record.rect.width)}×${Math.round(record.rect.height)}).`,
					elements: [record],
				});
				if (findings.length >= maxFindings) return findings;
			}
		}
	}
	return findings;
}


export function ruleVerticalOverflow(harvest, options = {}) {
	const { factor = 4 } = options ?? {};
	const findings = [];
	const doc = harvest?.document;
	const vh = harvest?.viewport?.height ?? 0;
	if (doc && vh && doc.scrollHeight > vh * factor + 400) {
		findings.push({
			rule: 'vertical-overflow',
			class: 'Informational',
			evidence: { geometry: true },
			severity: 'low',
			key: `v-overflow:document:${Math.round(doc.scrollHeight)}`,
			title: 'Page is unusually tall relative to the viewport',
			expected: 'Vertical length is intentional for long content.',
			actual: `Document scrollHeight ${doc.scrollHeight}px is more than ${factor}× the viewport height ${vh}px.`,
			elements: [],
		});
	}
	return findings;
}

/** R5: interactive element covered by a non-ancestor (multi-point hit test). */
export function ruleCoveredInteractive(harvest) {
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (!isInteractive(record)) continue;
		if (record.covered === true) {
			findings.push({
				rule: 'covered-interactive',
				class: 'Verified Layout Defect',
				evidence: { hitTest: true },
				impact: 'blocked-interaction',
				severity: 'high',
				key: `covered:${idOf(record)}`,
				title: 'Interactive element is covered by another element',
				expected: 'Interactive elements receive their own pointer events.',
				actual: `Hit-testing ${idOf(record)} at ${record.hitPoints?.tested ?? 0} point(s) landed on other elements at every point (interaction blocked).`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R5b: hidden interactive elements (display:none / visibility:hidden /
 * opacity:0 / zero-size) recorded by the hidden-subtree harvest pass. */
export function ruleHiddenInteractive(harvest) {
	const findings = [];
	for (const record of harvest?.hiddenElements ?? []) {
		if (record.intentional) {
			findings.push({
				rule: 'hidden-interactive',
				class: 'Expected Behavior',
				evidence: { intent: true },
				key: `hidden:${idOf(record)}`,
				title: 'Interactive element is intentionally hidden',
				expected: 'The element is hidden by design (hidden/aria-hidden).',
				actual: `Element ${idOf(record)} is hidden (${record.hiddenReason}) with an intentional hidden marker.`,
				elements: [record],
			});
			continue;
		}
		findings.push({
			rule: 'hidden-interactive',
			class: 'Potential Layout Defect',
			evidence: { ambiguous: true },
			severity: 'low',
			key: `hidden:${idOf(record)}`,
			title: 'Interactive element is hidden without an intentional marker',
			expected: 'Interactive elements are visible, or hidden intentionally (hidden/aria-hidden).',
			actual: `Element ${idOf(record)} is not rendered (${record.hiddenReason}) and carries no intentional-hidden marker — manual review.`,
			elements: [record],
		});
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
				class: 'Verified Layout Defect',
				evidence: { geometry: true },
				severity: 'medium',
				key: `zero:${idOf(record)}`,
				title: 'Interactive element has zero width or height',
				expected: 'Interactive elements are large enough to see and tap.',
				actual: `Element ${idOf(record)} is visible but rendered at ${Math.round(record.rect.width)}×${Math.round(record.rect.height)}.`,
				elements: [record],
			});
		}
		// Negative or invalid measurements: flagged for validation, never
		// auto-defects (a transform can produce a transient negative rect).
		if (record.negativeDims === true) {
			findings.push({
				rule: 'negative-dimensions',
				class: 'Inconclusive',
				evidence: { ambiguous: true },
				severity: 'low',
				key: `neg:${idOf(record)}`,
				title: 'Element reports negative rendered dimensions',
				expected: 'Rendered dimensions are zero or positive.',
				actual: `Element ${idOf(record)} renders at ${Math.round(record.rect.width)}×${Math.round(record.rect.height)} — negative dimensions suggest a broken layout or mid-transition measurement.`,
				elements: [record],
			});
		}
	}
	return findings;
}

/** R6b: interactive element visible but non-interactable (pointer-events:none). */
export function rulePointerEventsNone(harvest) {
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (!isInteractive(record)) continue;
		if (String(record.style?.['pointer-events'] ?? '') !== 'none') continue;
		findings.push({
			rule: 'pointer-events-none',
			class: 'Potential Layout Defect',
			evidence: { ambiguous: true },
			severity: 'medium',
			key: `penone:${idOf(record)}`,
			title: 'Visible interactive element ignores pointer events',
			expected: 'Visible interactive elements respond to pointer input.',
			actual: `Element ${idOf(record)} is visible but has pointer-events: none — it cannot be clicked while shown (intentional overlay triggers do this).`,
			elements: [record],
		});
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
				class: 'Verified Layout Defect',
				evidence: { geometry: true },
				severity: 'high',
				key: `resp-min:${idOf(record)}:${vw}`,
				title: 'Element minimum width exceeds the viewport',
				expected: 'Content adapts to the viewport width.',
				actual: `Element ${idOf(record)} has min-width ${minWidth}px which exceeds the ${vw}px viewport.`,
				elements: [record],
				viewport: viewport?.name,
			});
		}
		// Fixed width breaking responsive: width set in px larger than viewport
		// (only when the element does not fit at all).
		const width = parsePx(record.style?.width);
		if (width && vw && width > vw + 2 && isInteractive(record)) {
			findings.push({
				rule: 'fixed-width-break',
				class: 'Potential Layout Defect',
				evidence: { geometry: true },
				severity: 'medium',
				key: `resp-fix:${idOf(record)}:${vw}`,
				title: 'Fixed-width interactive element exceeds the viewport',
				expected: 'Interactive elements fit the viewport width.',
				actual: `Element ${idOf(record)} has fixed width ${width}px which exceeds the ${vw}px viewport.`,
				elements: [record],
				viewport: viewport?.name,
			});
		}
	}
	return findings;
}

/** R7b: overlap-rate spike at small viewports (responsive collapse). */
export function ruleResponsiveOverlapSpike(harvest, viewport) {
	const findings = [];
	const elements = (harvest?.elements ?? []).filter(e => isVisible(e) && isInteractive(e));
	if (elements.length < 2) return findings;
	let overlapping = 0;
	for (let i = 0; i < elements.length; i++) {
		for (let j = i + 1; j < elements.length; j++) {
			if (rectsOverlap(elements[i].rect, elements[j].rect) >= 0.2 && !isContainerPair(elements[i], elements[j])) overlapping++;
		}
	}
	const rate = overlapping / elements.length;
	if (rate >= 0.3) {
		findings.push({
			rule: 'responsive-overlap-spike',
			class: 'Verified Layout Defect',
			evidence: { geometry: true },
			severity: 'high',
			key: `resp-spike:${viewport?.name ?? harvest?.viewport?.width}:${Math.round(rate * 100)}`,
			title: 'Interactive elements collapse onto each other at this viewport',
			expected: 'Responsive layouts keep interactive elements separate at every viewport.',
			actual: `${overlapping} of ${elements.length} interactive elements overlap (${Math.round(rate * 100)}%) at ${viewport?.name ?? `${harvest?.viewport?.width}px`} — layout does not adapt.`,
			elements: [],
			viewport: viewport?.name,
		});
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
	['clipped-by-parent', ruleClippedByParent],
	['outside-viewport', ruleOutsideViewport],
	['horizontal-overflow', ruleHorizontalOverflow],
	['container-overflow', ruleContainerOverflow],
	['image-rendering', ruleImageRendering],
	['element-content-overflow', ruleElementContentOverflow],
	['vertical-overflow', ruleVerticalOverflow],
	['covered-interactive', ruleCoveredInteractive],
	['hidden-interactive', ruleHiddenInteractive],
	['zero-size-interactive', ruleZeroSizeInteractive],
	['pointer-events-none', rulePointerEventsNone],
	['sibling-misalignment', ruleSiblingMisalignment],
	['unusual-spacing', ruleUnusualSpacing],
	['broken-responsive', ruleResponsiveBreakage],
	['responsive-overlap-spike', ruleResponsiveOverlapSpike],
	['stacking-context-conflict', ruleStackingContextConflictOverHarvest],
]);

/** Phase 06 §11: bridge — the stacking-context-conflict rule runs over the
 * collected stacking walk (engine passes options.stacking), reusing the
 * pure rule from stacking.js. Never fabricated: no stack → no findings. */
export function ruleStackingContextConflictOverHarvest(harvest, viewport, options) {
	if (!options?.stacking) return [];
	return ruleStackingContextConflict(options.stacking, options);
}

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

function hasLegitScrollIntent(record) {
	return classList(record).some(c => LEGIT_SCROLL_CLASSES.some(rx => rx.test(c))) ||
		LEGIT_SCROLL_ROLES.includes(record.role) || record.tag === 'pre';
}

function parseZ(value) {
	if (value === null || value === undefined) return null;
	const n = Number(value);
	return Number.isFinite(n) ? n : null;
}

/**
 * Phase 06 §11: match a harvested element record to its stacking-walk entry
 * (same tag/id identity — classes are ignored because the harvest descriptor
 * and walk descriptor may carry different class subsets). Returns the walk
 * entry or null when the element was not collected.
 */
function findStackingEntry(stack, record) {
	if (!stack?.ok || !Array.isArray(stack.elements)) return null;
	const tag = String(record.tag ?? '').toLowerCase();
	const id = record.id ?? '';
	for (const entry of stack.elements) {
		if (entry.describes?.tag === tag && entry.describes?.id === id) return entry;
	}
	return null;
}

/** #22117 — Alignment rule: siblings within a shared parent that are
 * misaligned beyond tolerance while their peers line up. Honest classification:
 * flagged only when ≥3 same-role/peer siblings share a common baseline (row or
 * column) and one deviates beyond tolerance — a lone deviation is Inconclusive.
 */
export function ruleSiblingMisalignment(harvest, options = {}) {
	const { tolerancePx = 4 } = options ?? {};
	const findings = [];
	const byParent = new Map();
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		const p = record.parentRef;
		if (!p) continue;
		const key = `${p.tag}|${p.id}|${p.classes.join('.')}`;
		if (!byParent.has(key)) byParent.set(key, []);
		byParent.get(key).push(record);
	}
	for (const [key, siblings] of byParent) {
		if (siblings.length < 3) continue; // too few peers to define alignment
		// Row alignment: tops aligned within tolerance and one sibling off.
		const tops = siblings.map(r => Math.round(r.rect?.top ?? NaN)).filter(Number.isFinite);
		const bottoms = siblings.map(r => Math.round(r.rect?.bottom ?? NaN)).filter(Number.isFinite);
		const modes = values => {
			const counts = new Map();
			for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
			return counts;
		};
		const checkAxis = (values, axis) => {
			if (values.length < 3) return;
			const counts = modes(values);
			// The dominant value is the shared baseline.
			let dominant = null, dominantCount = 0;
			for (const [v, c] of counts) { if (c > dominantCount) { dominant = v; dominantCount = c; } }
			if (dominantCount < 2) return; // no consensus baseline
			const outliers = siblings.filter(r => {
				const v = Math.round(r.rect?.[axis] ?? NaN);
				return Number.isFinite(v) && Math.abs(v - dominant) > tolerancePx;
			});
			if (dominantCount >= 2 && outliers.length === 1) {
				const out = outliers[0];
				// One finding per outlier element: a misaligned element deviates on
				// both axes together — top and bottom edges carry the same defect.
				if (findings.some(f => f.key === `align:${key}:${idOf(out)}`)) return;
				findings.push({
					rule: 'sibling-misalignment',
					class: 'Potential Layout Defect',
					evidence: { geometry: true },
					severity: 'low',
					key: `align:${key}:${idOf(out)}`,
					title: 'Element is misaligned with its sibling group',
					expected: `Elements sharing container ${key} align on a common ${axis === 'top' ? 'top' : 'bottom'} edge (±${tolerancePx}px).`,
					actual: `Element ${idOf(out)} sits ${Math.round(Math.abs(Math.round(out.rect?.[axis] ?? 0) - dominant))}px off the shared ${axis} baseline of ${dominantCount} aligned siblings.`,
					elements: [out],
				});
			}
		};
		checkAxis(tops, 'top');
		checkAxis(bottoms, 'bottom');
	}
	return findings;
}

/** #22117 — Spacing rule: interactive elements closer than a readable
 * minimum gap within the same parent (touching controls hurt tap targets).
 * Informational unless the gap is zero (controls overlapping visually
 * without hit-test overlap — e.g. margin collapse) — then Potential.
 */
export function ruleUnusualSpacing(harvest, options = {}) {
	const { minGapPx = 6, zeroGapSeverity = 'low' } = options ?? {};
	const findings = [];
	const byParent = new Map();
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (!isInteractive(record)) continue;
		const p = record.parentRef;
		if (!p) continue;
		const key = `${p.tag}|${p.id}|${p.classes.join('.')}`;
		if (!byParent.has(key)) byParent.set(key, []);
		byParent.get(key).push(record);
	}
	for (const [key, siblings] of byParent) {
		if (siblings.length < 2) continue;
		// Sort by vertical position; check consecutive gaps.
		const sorted = [...siblings].sort((a, b) => (a.rect?.top ?? 0) - (b.rect?.top ?? 0));
		for (let i = 1; i < sorted.length; i++) {
			const a = sorted[i - 1], b = sorted[i];
			const ra = a.rect, rb = b.rect;
			if (!ra || !rb) continue;
			// Only compare siblings in the same horizontal band (a column of controls).
			const sameColumn = Math.abs((ra.left + ra.width / 2) - (rb.left + rb.width / 2)) < Math.max(ra.width, rb.width);
			if (!sameColumn) continue;
			const gap = (rb.top ?? 0) - (ra.bottom ?? 0);
			if (gap < 0) continue; // overlap handled by the overlap rule
			if (gap === 0) {
				findings.push({
					rule: 'unusual-spacing',
					class: 'Potential Layout Defect',
					evidence: { geometry: true },
					severity: zeroGapSeverity,
					key: `spacing:${key}:${idOf(a)}-${idOf(b)}`,
					title: 'Adjacent controls have zero vertical gap',
					expected: `Interactive controls in container ${key} keep a readable gap (≥${minGapPx}px).`,
					actual: `Controls ${idOf(a)} and ${idOf(b)} sit flush against each other with no vertical gap.`,
					elements: [a, b],
				});
			} else if (gap > 0 && gap < minGapPx) {
				findings.push({
					rule: 'unusual-spacing',
					class: 'Informational',
					evidence: { geometry: true },
					severity: 'low',
					key: `spacing:${key}:${idOf(a)}-${idOf(b)}`,
					title: 'Adjacent controls have a very tight gap',
					expected: `Interactive controls in container ${key} keep a readable gap (≥${minGapPx}px).`,
					actual: `Controls ${idOf(a)} and ${idOf(b)} are only ${Math.round(gap)}px apart vertically.`,
					elements: [a, b],
				});
			}
		}
	}
	return findings;
}

/** #22117 — Element-level container overflow: a non-scrolling element whose
 * content escapes its box (scrollWidth > clientWidth). Extends the image-only
 * rule to any element, honoring the legit-scroll whitelist. */
export function ruleElementContentOverflow(harvest, options = {}) {
	const { slackPx = 4 } = options ?? {};
	const findings = [];
	for (const record of harvest?.elements ?? []) {
		if (!isVisible(record)) continue;
		if (hasLegitScrollIntent(record)) continue;
		const style = record.style ?? {};
		const scrolls = (style.overflow === 'auto' || style.overflow === 'scroll' ||
			style['overflow-x'] === 'auto' || style['overflow-x'] === 'scroll' ||
			style['overflow-y'] === 'auto' || style['overflow-y'] === 'scroll');
		if (scrolls) continue;
		// Harvested `clipped` flag: scrollWidth/scrollHeight vs client dims
		// under overflow:hidden — the element-level container-overflow signal.
		if (record.clipped) continue; // already reported as Text Overflow
		if (typeof record.scrollWidth === 'number' && typeof record.clientWidth === 'number' &&
			record.clientWidth > 0 && record.scrollWidth > record.clientWidth + slackPx) {
			findings.push({
				rule: 'element-content-overflow',
				class: 'Potential Layout Defect',
				evidence: { geometry: true },
				severity: 'low',
				key: `el-overflow:${idOf(record)}`,
				title: 'Element content exceeds its box without scrolling',
				expected: 'Content fits the element box or the element scrolls/expands.',
				actual: `Element ${idOf(record)} scrollWidth ${record.scrollWidth}px exceeds clientWidth ${record.clientWidth}px by ${record.scrollWidth - record.clientWidth}px with no scroll container.`,
				elements: [record],
			});
		}
	}
	return findings;
}
