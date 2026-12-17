/**
 * Phase 12 · T4 — CSS / layout module for the DOM Engine.
 *
 * Computes real layout facts for visible interactive elements on a page —
 * one page.evaluate pass, no styles beyond geometry, no values, no text
 * content — and emits ONLY the two layout signals that the page_audit
 * detector's multi-screen scroll pipeline (detectors/page.js auditPage)
 * structurally under-serves for the DOM Engine's per-page, one-pass
 * contract:
 *
 *   1. small touch targets (interactive element bounding box below the
 *      24×24 CSS-pixel minimum) — measured with real getBoundingClientRect
 *      geometry on the ACTUAL current viewport;
 *   2. unmanaged horizontal overflow (an element extending beyond the
 *      document's own scrollable width, or a fixed-width element wider
 *      than the viewport) — real geometry, no heuristics.
 *
 * HONESTY CONTRACT
 * - Candidates carry the a11y source convention established in Phase 6
 *   (detector prefix 'a11y.' was NOT used — this module is DOM-engine
 *   scoped: detectors are prefixed 'dom.css.' so QA fingerprints stay in
 *   their own namespace and never collide with page.* or a11y.*).
 * - Every candidate reports the REAL measured rect — no estimated sizes.
 * - Modules that cannot measure (evaluate failure) throw → orchestrator
 *   records status 'failed' with the reason (never silent, never success).
 */

/** Interactive tags per the a11y/keyboard conventions of this codebase. */
const INTERACTIVE_SELECTOR = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="tab"], [role="menuitem"], [role="option"]';

/** Minimum touch-target size (CSS px) — matches capabilities.js touch_targets. */
const TOUCH_TARGET_MIN = 24;

/**
 * @param {import('playwright').Page} page the run's page (already navigated)
 * @returns {Promise<{ touchTargets: Array, horizontalOverflow: Array, metrics: object }>}
 */
export async function collectLayoutFacts(page) {
	return page.evaluate(({ interactiveSelector, allSelector, touchMin }) => {
		const viewportWidth = document.documentElement.clientWidth;
		const viewportHeight = document.documentElement.clientHeight;
		const scrollWidth = document.documentElement.scrollWidth;
		const isSmall = rect => rect.width < touchMin || rect.height < touchMin;
		const touchTargets = [];
		const horizontalOverflow = [];
		const describeElement = element => {
			const rect = element.getBoundingClientRect();
			return {
				tag: element.tagName.toLowerCase(),
				id: element.id || null,
				role: element.getAttribute('role'),
				width: Math.round(rect.width),
				height: Math.round(rect.height),
				x: Math.round(rect.x),
				y: Math.round(rect.y),
				// Structural selector only — no text content, no values.
				selectorPath: (() => {
					const parts = [];
					let node = element;
					while (node && node.nodeType === 1 && parts.length < 5) {
						let part = node.tagName.toLowerCase();
						if (node.id) part += `#${node.id}`;
						else {
							const parent = node.parentElement;
							if (parent) {
								const siblings = [...parent.children].filter(c => c.tagName === node.tagName);
								if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
							}
						}
						parts.unshift(part);
						node = node.parentElement;
					}
					return parts.join(' > ');
				})()
			};
		};
		// Touch targets: INTERACTIVE elements only.
		for (const element of document.querySelectorAll(interactiveSelector)) {
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue; // not rendered
			if (isSmall(rect)) touchTargets.push(describeElement(element));
		}
		// Horizontal overflow: ANY element (a wide decorative div is as
		// much an overflow cause as a wide table).
		const clippedByScroller = element => {
			// The nearest ancestor whose overflow actually scrolls and whose
			// bounds clip this element: content inside a well-managed inner
			// scroller is intentionally reachable — NOT an overflow finding.
			let node = element.parentElement;
			while (node && node.nodeType === 1) {
				const style = getComputedStyle(node);
				const scrolls = ['auto', 'scroll', 'hidden'].includes(style.overflowX) || ['auto', 'scroll', 'hidden'].includes(style.overflow);
				if (scrolls) {
					const parentRect = node.getBoundingClientRect();
					const rect = element.getBoundingClientRect();
					if (rect.right > parentRect.right + 1 || rect.width > parentRect.width) return true;
					return false; // nearest scroller found and it clips nothing of this element
				}
				node = node.parentElement;
			}
			return false;
		};
		for (const element of document.querySelectorAll(allSelector)) {
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue; // not rendered
			// Real overflow, honest cases — an element is the overflow cause
			// when it pokes past the document's own scrollable width
			// (unreachable even with horizontal scrolling), or is itself
			// wider than the viewport (its own geometry forces page-level
			// overflow). Elements clipped by an inner scroller are NOT
			// flagged in either case: their content is intentionally
			// reachable (getBoundingClientRect reports pre-clip layout
			// geometry, so the scroller check applies to both conditions).
			if (rect.width > 0 && !clippedByScroller(element) && (rect.right > scrollWidth + 1 || rect.width > viewportWidth)) horizontalOverflow.push(describeElement(element));
		}
		// Page-level overflow: scrollable width exceeds the viewport.
		const pageOverflows = scrollWidth > viewportWidth;
		return {
			touchTargets,
			horizontalOverflow,
			metrics: {
				viewportWidth,
				viewportHeight,
				scrollWidth,
				pageOverflowsViewport: pageOverflows,
				viewport: `${viewportWidth}x${viewportHeight}`
			}
		};
	}, { interactiveSelector: INTERACTIVE_SELECTOR, allSelector: '*', touchMin: TOUCH_TARGET_MIN });
}

/**
 * Turns layout facts into QA candidates. Dedup key: real geometry +
 * selector path, so the same target measured at the same size is ONE
 * candidate; a different size or element is a distinct one.
 */
export function layoutCandidates(facts, url) {
	const candidates = [];
	for (const target of facts.touchTargets) {
		candidates.push({
			source: 'dom',
			detector: 'dom.css.small_touch_target',
			category: 'accessibility',
			severity: 'medium',
			confidence: 0.7,
			title: `Interactive element is only ${target.width}×${target.height}px — below the ${TOUCH_TARGET_MIN}×${TOUCH_TARGET_MIN}px touch-target minimum`,
			url,
			selector: target.selectorPath,
			actual: `${target.tag}${target.id ? `#${target.id}` : ''} measures ${target.width}×${target.height}px at (${target.x}, ${target.y}).`,
			expected: `Interactive elements are at least ${TOUCH_TARGET_MIN}×${TOUCH_TARGET_MIN}px so touch users can hit them.`,
			evidence: `Measured with getBoundingClientRect on the real viewport (${facts.metrics.viewport}); element selector: ${target.selectorPath}.`,
			data: {
				key: `dom-touch-${target.selectorPath}-${target.width}x${target.height}`,
				ignoreSelector: true,
				classification: 'potential_violation',
				wcag: [{ sc: '2.5.8', name: 'Target Size (Minimum)' }]
			}
		});
	}
	for (const item of facts.horizontalOverflow) {
		candidates.push({
			source: 'dom',
			detector: 'dom.css.horizontal_overflow_element',
			category: 'responsive',
			severity: 'medium',
			confidence: 0.75,
			title: `Element extends beyond the page's horizontal scroll extent`,
			url,
			selector: item.selectorPath,
			actual: `${item.tag}${item.id ? `#${item.id}` : ''} reaches x=${item.x + item.width} while the document scrolls to ${facts.metrics.scrollWidth}px.`,
			expected: 'Elements stay within the horizontally reachable content width.',
			evidence: `Real geometry via getBoundingClientRect; document scrollWidth ${facts.metrics.scrollWidth}px, viewport ${facts.metrics.viewport}.`,
			data: {
				key: `dom-overflow-${item.selectorPath}-${item.width}x${item.height}`,
				ignoreSelector: true,
				classification: 'potential_violation',
				wcag: []
			}
		});
	}
	return candidates;
}
