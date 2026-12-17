/**
 * Infinite scroll validation (Phase 09 Safari SF4, #23276).
 *
 * Infinite scroll pages append batches of content as the user scrolls near
 * the bottom. This module validates the loop BOUNDED:
 *  - max iterations (never an unbounded scroll);
 *  - duplicate-content detection (the same batch fingerprint appearing twice
 *    with no new content → a repeated-loading loop / broken pagination);
 *  - load-more trigger evidence (did new content actually arrive per cycle?);
 *  - repeated loading loops (a spinner that keeps re-appearing with no new
 *    content — the stuck-loading family).
 *
 * The scroll itself is performed through a bounded, page-level script that
 * only scrolls (never clicks); loading detection reuses the main-content
 * fingerprint convention from routeContent.js (Jaccard similarity), and the
 * results map onto the EXISTING dynamic taxonomy via classify.js —
 * incomplete-dynamic-content / unexpected-dom-change — no new taxonomy.
 *
 * Honest contract: a page that never adds content is only a finding when the
 * page PROMISES more content (a sentinel/loading element present or an
 * explicit has-more API/attr); otherwise it is recorded as no-more-content
 * and skipped.
 */
import { contentSimilarity, mainContentFingerprint } from './routeContent.js';

export const DEFAULT_SCROLL_LIMITS = Object.freeze({
	/** Max scroll cycles — the bounded loop. */
	maxIterations: 5,
	/** Wait per cycle for new content to arrive. */
	settleMs: 800,
	/** Similarity below which content counts as NEW (0..1). */
	newContentSimilarity: 0.999,
	/** How close to the bottom (px) triggers the load. */
	bottomProximityPx: 600,
});

export const SCROLL_STATUSES = Object.freeze({
	MORE_CONTENT_LOADED: 'more-content-loaded',
	DUPLICATE_CONTENT: 'duplicate-content',
	NO_MORE_CONTENT: 'no-more-content',
	LOADING_LOOP: 'loading-loop',
	ENDED_EARLY: 'ended-early',
	SKIPPED: 'skipped',
});

/**
 * Reads the live page state for one scroll cycle: main-content fingerprint,
 * document height, scroll position, and loading-sentinel presence.
 */
async function readScrollState(page) {
	return page.evaluate(() => {
		const main = document.querySelector('main') || document.querySelector('[role="main"]') || document.body;
		const text = main ? String(main.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 4000) : '';
		// Loading sentinels: elements that promise more content.
		let sentinel = null;
		for (const el of document.querySelectorAll('[class*="load-more"],[id*="load-more"],[class*="sentinel"],[class*="infinite"],[data-infinite-scroll],.spinner:not([hidden]),[class*="loading"]:not([hidden])')) {
			if (el && el.getBoundingClientRect().height >= 0) { sentinel = { tag: el.tagName.toLowerCase(), id: el.id || null, class: String(el.className).slice(0, 80) }; break; }
		}
		return {
			text,
			documentHeight: document.documentElement.scrollHeight,
			viewportHeight: window.innerHeight,
			scrollY: window.scrollY,
			sentinel,
		};
	}).catch(() => null);
}

/**
 * Runs the BOUNDED infinite-scroll validation loop.
 *
 * @param {object} params
 *   page: live Playwright page
 *   options: DEFAULT_SCROLL_LIMITS overrides
 *   runtimeFacts: { browser, browserVersion, engine, viewport, pageUrl }
 * @returns honest record: per-cycle evidence + final status + classification
 *   input via the existing taxonomy.
 */
export async function validateInfiniteScroll({ page, options = {}, runtimeFacts = {} } = {}) {
	const limits = { ...DEFAULT_SCROLL_LIMITS, ...options };
	const record = {
		status: null,
		reason: null,
		cycles: [],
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
		record.status = SCROLL_STATUSES.SKIPPED;
		record.reason = 'No live page for infinite-scroll validation.';
		return record;
	}
	const first = await readScrollState(page);
	if (!first) {
		record.status = SCROLL_STATUSES.SKIPPED;
		record.reason = 'Page state could not be read.';
		return record;
	}
	let previousFingerprint = mainContentFingerprint(first.text);
	let duplicateCount = 0;
	let loadedCount = 0;
	record.reproduction.push(`Read initial state: content ${first.text.length} chars, document height ${first.documentHeight}px, sentinel ${first.sentinel ? 'present' : 'absent'}.`);

	for (let i = 0; i < limits.maxIterations; i += 1) {
		// Bounded scroll toward the bottom — page-level, never clicks.
		const scrolled = await page.evaluate((proximity) => {
			const target = Math.max(0, document.documentElement.scrollHeight - window.innerHeight - proximity);
			if (window.scrollY >= target - 10) {
				// Already at the effective bottom; try a full scroll.
				window.scrollTo(0, document.documentElement.scrollHeight);
			} else {
				window.scrollTo(0, target);
			}
			return { scrollY: window.scrollY, documentHeight: document.documentElement.scrollHeight };
		}, limits.bottomProximityPx).catch(() => null);
		if (!scrolled) break;
		record.reproduction.push(`Cycle ${i + 1}: scrolled to ${scrolled.scrollY}px (document ${scrolled.documentHeight}px).`);
		// Wait for the app to react (bounded).
		await new Promise(resolve => setTimeout(resolve, limits.settleMs));
		const state = await readScrollState(page);
		if (!state) break;
		const fingerprint = mainContentFingerprint(state.text);
		const similarity = contentSimilarity(previousFingerprint, fingerprint);
		const newContent = similarity < limits.newContentSimilarity;
		record.cycles.push({
			cycle: i + 1,
			scrollY: scrolled.scrollY,
			documentHeight: state.documentHeight,
			contentChars: state.text.length,
			similarity: Number(similarity.toFixed(4)),
			newContent,
			sentinel: state.sentinel,
		});
		if (newContent) {
			loadedCount += 1;
			duplicateCount = 0;
		} else {
			duplicateCount += 1;
		}
		previousFingerprint = fingerprint;
		// Repeated loading loop: sentinel present + no new content for 2 cycles.
		if (duplicateCount >= 2 && state.sentinel) {
			record.status = SCROLL_STATUSES.LOADING_LOOP;
			record.reason = `Loading sentinel remains after ${duplicateCount} consecutive cycles with no new content (similarity ${similarity.toFixed(3)}) — the page appears stuck in a repeated loading loop.`;
			return record;
		}
		// Duplicate content with NO sentinel: the page simply ended.
		if (duplicateCount >= 2 && !state.sentinel && loadedCount > 0) {
			// Content loaded earlier, then stopped: possible duplicate pagination.
			record.status = SCROLL_STATUSES.DUPLICATE_CONTENT;
			record.reason = `Content loaded in ${loadedCount} earlier cycle(s), then no new content for ${duplicateCount} consecutive cycles and no load-more sentinel — scroll exhausted (possible duplicate pagination).`;
			return record;
		}
		// No sentinel and content never loaded: the page is simply finite —
		// an honest observation, never a finding.
	}
	// Loop ended by iteration bound.
	if (loadedCount > 0) {
		record.status = SCROLL_STATUSES.MORE_CONTENT_LOADED;
		record.reason = `${loadedCount} of ${limits.maxIterations} cycles appended new content — infinite scroll is loading.`;
	} else if (record.cycles.length && record.cycles[record.cycles.length - 1]?.sentinel) {
		record.status = SCROLL_STATUSES.ENDED_EARLY;
		record.reason = `No new content within ${limits.maxIterations} cycles despite a load-more sentinel being present — possible broken pagination.`;
	} else {
		record.status = SCROLL_STATUSES.NO_MORE_CONTENT;
		record.reason = `No new content within ${limits.maxIterations} cycles and no sentinel — the page has no more content to load (recorded, not a finding).`;
	}
	return record;
}

/**
 * Maps a scroll validation record onto the existing classification input.
 * Only LOADING_LOOP and ENDED_EARLY are defect candidates; duplicate/no-more
 * are observations; more-content-loaded is a pass (expected change).
 */
export function scrollToClassificationInput(record, context = {}) {
	if (!record?.status) return null;
	switch (record.status) {
		case SCROLL_STATUSES.LOADING_LOOP:
			return { source: 'network', defectKind: 'stuck-loading', details: { reason: record.reason, ...record, ...context } };
		case SCROLL_STATUSES.ENDED_EARLY:
			return { source: 'network', defectKind: 'lazy-content-missing', details: { reason: record.reason, ...record, ...context } };
		case SCROLL_STATUSES.MORE_CONTENT_LOADED:
			return { source: 'mutation', expected: true, details: { reason: record.reason, cycles: record.cycles, ...context } };
		default:
			return null; // duplicate / no-more / skipped — observation only
	}
}
