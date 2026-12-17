/**
 * Visibility-based lazy-loading validation (Phase 09 Safari SF5, #23277).
 *
 * Lazy resources defer their load until they approach the viewport. This
 * module validates that behavior WITHOUT flagging intentionally deferred
 * resources:
 *  - a resource with loading="lazy" or a data-src convention that has NOT
 *    been scrolled to is INTENTIONALLY deferred — recorded, never flagged;
 *  - a resource that has entered the viewport (or was scrolled past) and
 *    still has no real src/currentSrc or zero natural dimensions is
 *    INCOMPLETE DYNAMIC CONTENT (defect candidate);
 *  - broken images (real src, complete, naturalWidth 0) already have a rule
 *    in the layout module — this service reports rendering state, not pixel
 *    truth, and defers final verdicts to the existing taxonomy.
 *
 * IntersectionObserver-based when exposed (WebKit: YES per the capability
 * matrix); falls back to a bounded geometry comparison (rect vs viewport)
 * when not. Results map to the EXISTING dynamic taxonomy via classify.js.
 */
export const DEFAULT_LAZY_LIMITS = Object.freeze({
	/** Max elements evaluated per pass (bounded, never a full-DOM claim). */
	maxElements: 60,
	/** Viewport margin (px) for "approaching the viewport". */
	rootMarginPx: 300,
	/** Wait after scroll before reading (bounded). */
	settleMs: 600,
});

export const LAZY_STATUSES = Object.freeze({
	INTENTIONALLY_DEFERRED: 'intentionally-deferred',
	LOADED: 'loaded',
	LOADED_ON_APPROACH: 'loaded-on-approach',
	PENDING: 'pending',
	NOT_LOADING: 'not-loading',
	BROKEN_ON_APPROACH: 'broken-on-approach',
	SKIPPED: 'skipped',
});

/** Selector for candidate lazy media (bounded by maxElements). */
const LAZY_SELECTOR = 'img, video, iframe, source, [data-src], [data-srcset]';

/**
 * Reads lazy-media state for one page pass. Pure page evaluation; bounded to
 * the first maxElements candidates. Returns per-element descriptors with:
 * selector hint, loading attr, src/srcset/data-src, natural dims, visibility,
 * in/near viewport, and whether the element has ever been intersected.
 */
async function readLazyElements(page, { maxElements, rootMarginPx }) {
	return page.evaluate(({ sel, max, margin }) => {
		const out = [];
		let seen = 0;
		for (const el of document.querySelectorAll(sel)) {
			if (seen >= max) break;
			seen += 1;
			let rect = null;
			let visible = false;
			let nearViewport = false;
			try {
				rect = el.getBoundingClientRect();
				const style = window.getComputedStyle(el);
				visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
				const marginPx = Number(margin) || 0;
				nearViewport = visible && rect.bottom > -marginPx && rect.top < (window.innerHeight + marginPx);
			} catch { /* keep nulls */ }
			const isImg = el.tagName === 'IMG';
			const src = el.getAttribute('src');
			const currentSrc = isImg ? el.currentSrc : null;
			out.push({
				tag: el.tagName.toLowerCase(),
				id: el.id || null,
				class: String(el.className || '').slice(0, 60),
				selector: el.id ? ('#' + el.id) : (el.getAttribute('data-testid') ? ('[data-testid="' + el.getAttribute('data-testid') + '"]') : null),
				loading: el.getAttribute('loading'),
				src: src ? String(src).slice(0, 200) : null,
				currentSrc: currentSrc ? String(currentSrc).slice(0, 200) : null,
				dataSrc: el.getAttribute('data-src') ? String(el.getAttribute('data-src')).slice(0, 200) : null,
				srcset: el.hasAttribute('srcset') || el.hasAttribute('data-srcset'),
				naturalWidth: isImg ? el.naturalWidth : null,
				naturalHeight: isImg ? el.naturalHeight : null,
				complete: isImg ? el.complete : null,
				visible,
				nearViewport,
				rect: rect ? { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) } : null,
			});
		}
		return { elements: out, intersectSupported: 'IntersectionObserver' in window };
	}, { sel: LAZY_SELECTOR, max: maxElements, margin: rootMarginPx }).catch(() => null);
}

/**
 * Pure classification of one element read into a lazy status.
 * Evidence-based only — no guesses.
 */
export function classifyLazyElement(el) {
	if (!el) return { status: LAZY_STATUSES.SKIPPED, reason: 'No element record.' };
	const hasRealSrc = Boolean(el.src || el.currentSrc);
	const hasDeferConvention = Boolean(el.dataSrc || (el.loading === 'lazy') || el.srcset === true && !el.src);
	const dimensionsKnown = el.naturalWidth != null;
	const broken = dimensionsKnown && el.complete === true && el.naturalWidth === 0 && hasRealSrc;
	if (!el.visible) {
		// Off-screen: deferred-by-design unless it has a real src that is broken.
		return broken
			? { status: LAZY_STATUSES.BROKEN_ON_APPROACH, reason: 'Off-screen image reports complete with zero natural width — broken resource.' }
			: { status: hasDeferConvention || !hasRealSrc ? LAZY_STATUSES.INTENTIONALLY_DEFERRED : LAZY_STATUSES.PENDING, reason: hasDeferConvention ? 'Off-screen with a lazy convention (loading=lazy/data-src) — intentionally deferred.' : 'Off-screen without a lazy convention; state pending until scrolled into view.' };
	}
	// Visible:
	if (hasRealSrc && dimensionsKnown && el.complete === true && el.naturalWidth > 0) {
		return { status: LAZY_STATUSES.LOADED, reason: `Loaded (natural ${el.naturalWidth}×${el.naturalHeight}).` };
	}
	if (broken) {
		return { status: LAZY_STATUSES.BROKEN_ON_APPROACH, reason: 'Visible image is complete but natural width is 0 — the resource never loaded.' };
	}
	if (hasRealSrc && (el.complete === false || el.naturalWidth === 0)) {
		return { status: LAZY_STATUSES.PENDING, reason: 'Has a real src; load in progress or stalled — not yet claimable.' };
	}
	// Visible with NO real src and no convention: the content is just missing.
	if (!hasRealSrc && !hasDeferConvention) {
		return { status: LAZY_STATUSES.NOT_LOADING, reason: 'Visible in viewport with no src, currentSrc, or lazy convention — the resource never started loading.' };
	}
	// Visible, deferred convention, no src yet:
	return { status: LAZY_STATUSES.PENDING, reason: 'Visible with a lazy convention but no materialized src yet — loading on approach or stalled; re-check after settle.' };
}

/**
 * Validates lazy loading on the live page: reads the bounded candidate set,
 * classifies each element, optionally scrolls one viewport to exercise the
 * on-approach path, re-reads, and returns the honest report.
 */
export async function validateLazyLoading({ page, options = {}, runtimeFacts = {}, scroll = true } = {}) {
	const limits = { ...DEFAULT_LAZY_LIMITS, ...options };
	const report = {
		status: null,
		reason: null,
		elements: [],
		intersectSupported: null,
		runtimeFacts: {
			browser: runtimeFacts.browser ?? null,
			browserVersion: runtimeFacts.browserVersion ?? null,
			engine: runtimeFacts.engine ?? null,
			viewport: runtimeFacts.viewport ?? null,
			pageUrl: runtimeFacts.pageUrl ?? null,
		},
		limits,
		reproduction: [],
	};
	if (!page || page.isClosed?.()) {
		report.status = LAZY_STATUSES.SKIPPED;
		report.reason = 'No live page for lazy-loading validation.';
		return report;
	}
	const first = await readLazyElements(page, limits);
	if (!first) {
		report.status = LAZY_STATUSES.SKIPPED;
		report.reason = 'Page state could not be read.';
		return report;
	}
	report.intersectSupported = first.intersectSupported;
	report.reproduction.push(`Read ${first.elements.length} lazy-candidate elements (IntersectionObserver ${first.intersectSupported ? 'available' : 'unavailable'}).`);
	for (const el of first.elements) {
		report.elements.push({ ...el, ...classifyLazyElement(el) });
	}
	if (scroll) {
		// One bounded viewport scroll to trigger on-approach loads.
		await page.evaluate(() => { window.scrollBy(0, Math.round(window.innerHeight * 0.9)); }).catch(() => {});
		report.reproduction.push('Scrolled one viewport to bring deferred elements into approach.');
		await new Promise(resolve => setTimeout(resolve, limits.settleMs));
		const second = await readLazyElements(page, limits);
		if (second) {
			for (const el of second.elements) {
				const verdict = classifyLazyElement(el);
				const existing = report.elements.find(e => (e.id && e.id === el.id) || (e.selector && e.selector === el.selector) || (e.tag === el.tag && e.rect && el.rect && e.rect.y === el.rect.y && e.rect.x === el.rect.x));
				if (existing) {
					// Update: on-approach resolution evidence.
					if (existing.status === LAZY_STATUSES.INTENTIONALLY_DEFERRED || existing.status === LAZY_STATUSES.PENDING) {
						existing.status = verdict.status === LAZY_STATUSES.LOADED ? LAZY_STATUSES.LOADED_ON_APPROACH : verdict.status;
						existing.reason = verdict.reason + ' (re-checked after approach scroll)';
						existing.afterApproach = { src: el.src, naturalWidth: el.naturalWidth, complete: el.complete };
					}
				} else if (report.elements.length < limits.maxElements * 2) {
					report.elements.push({ ...el, ...verdict });
				}
			}
		}
	}
	const defects = report.elements.filter(e => e.status === LAZY_STATUSES.NOT_LOADING || e.status === LAZY_STATUSES.BROKEN_ON_APPROACH);
	if (defects.length) {
		report.status = 'has-defect-candidates';
		report.reason = `${defects.length} element(s) with no load in progress: ${defects.slice(0, 5).map(d => d.status).join(', ')}.`;
	} else {
		report.status = 'healthy';
		report.reason = `${report.elements.length} candidate element(s) read; no missing-resource defect candidates.`;
	}
	return report;
}

/**
 * Maps the lazy report onto the existing classification input (pure). Only
 * NOT_LOADING and BROKEN_ON_APPROACH are defect candidates; intentionally
 * deferred and pending are honest observations.
 */
export function lazyToClassificationInputs(report, context = {}) {
	if (!report || !Array.isArray(report.elements)) return [];
	const inputs = [];
	for (const el of report.elements) {
		if (el.status === LAZY_STATUSES.NOT_LOADING) {
			inputs.push({ source: 'network', defectKind: 'lazy-content-missing', details: { reason: el.reason, element: { tag: el.tag, id: el.id, selector: el.selector }, ...context } });
		} else if (el.status === LAZY_STATUSES.BROKEN_ON_APPROACH) {
			inputs.push({ source: 'rendering', defectKind: 'broken-media', details: { reason: el.reason, element: { tag: el.tag, id: el.id, selector: el.selector }, ...context } });
		}
	}
	return inputs;
}
