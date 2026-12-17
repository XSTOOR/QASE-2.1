/**
 * #24532 — Phase 2 · Scrolling engine: DOM-based scrolling tests.
 *
 * Runs ONE bounded scrolling check (SCR-### Check ID) against a live page
 * through the browser facade — never synthetic-only. Scenario types:
 *
 *   vertical            — scroll to bottom, assert maxScroll reached
 *   horizontal          — right scroll; unexpected overflow when scrollWidth
 *                         > viewport AND no legitimate scroller ancestor
 *   nested_container    — find overflow:auto/scroll elements, scroll them,
 *                         assert content reachable
 *   sticky_header       — fixed/sticky header obstruction hit-testing while
 *                         scrolling (content-under-sticky = defect)
 *   infinite_scroll     — scroll bottom repeatedly (<= limit), assert
 *                         content grows; no growth = broken
 *   lazy_loaded         — lazy-loading element states after scroll (reuse
 *                         dynamic/lazyLoading.js classification inputs)
 *   back_to_top         — scroll deep, click back-to-top candidate, assert
 *                         scrollTop returns to ~0
 *   scroll_restoration  — scroll, reload, compare position
 *
 * Every record: { checkId, type, initialPosition, finalPosition,
 * affectedElement, observed, status, screenshot } — real scroll execution,
 * real screenshot evidence on failure (`${checkId}-failure.png`), findings
 * through the existing candidate() pipeline, category `layout`.
 */

import { candidate } from './findings.js';
import { validateLazyLoading, lazyToClassificationInputs } from '../dynamic/lazyLoading.js';
import { detectStickyObstruction } from '../layout/sticky.js';

export const SCROLL_TYPES = Object.freeze({
	VERTICAL: 'vertical',
	HORIZONTAL: 'horizontal',
	NESTED_CONTAINER: 'nested_container',
	STICKY_HEADER: 'sticky_header',
	INFINITE_SCROLL: 'infinite_scroll',
	LAZY_LOADED: 'lazy_loaded',
	BACK_TO_TOP: 'back_to_top',
	SCROLL_RESTORATION: 'scroll_restoration'
});

/** detector / severity / failureType per scroll defect class. */
export const SCROLL_DEFECTS = Object.freeze({
	UNREACHABLE_CONTENT: { severity: 'high', failureType: 'Unreachable Content', detector: 'scrolling.unreachable_content' },
	UNEXPECTED_H_OVERFLOW: { severity: 'high', failureType: 'Unexpected Horizontal Overflow', detector: 'scrolling.unexpected_horizontal_overflow' },
	HIDDEN_BEHIND_STICKY: { severity: 'high', failureType: 'Content Hidden Behind Sticky Header', detector: 'scrolling.hidden_behind_sticky' },
	BROKEN_INFINITE_SCROLL: { severity: 'medium', failureType: 'Broken Infinite Scroll', detector: 'scrolling.broken_infinite_scroll' },
	CONTENT_DISAPPEARING: { severity: 'high', failureType: 'Disappearing Content on Scroll', detector: 'scrolling.content_disappearing' },
	BROKEN_BACK_TO_TOP: { severity: 'medium', failureType: 'Non-functional Back-to-Top', detector: 'scrolling.broken_back_to_top' },
	BROKEN_SCROLL_RESTORATION: { severity: 'low', failureType: 'Scroll Restoration Mismatch', detector: 'scrolling.broken_scroll_restoration' },
	BROKEN_LAZY_LOAD: { severity: 'medium', failureType: 'Lazy Content Not Loading', detector: 'scrolling.lazy_not_loaded' }
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Read the page's scroll geometry + lazy/sticky context in one evaluate.
 * Safe on any page (all fields optional in the returned object).
 */
async function readScrollState(page, selector = null) {
	return await page.evaluate(sel => {
		const doc = document.scrollingElement ?? document.documentElement;
		const target = sel ? document.querySelector(sel) : doc;
		const scroller = target ?? doc;
		const maxScroll = Math.max(0, (scroller.scrollHeight ?? 0) - scroller.clientHeight);
		return {
			ok: Boolean(target),
			scrollTop: scroller.scrollTop ?? 0,
			scrollLeft: scroller.scrollLeft ?? 0,
			maxScrollTop: maxScroll,
			maxScrollLeft: Math.max(0, (scroller.scrollWidth ?? 0) - scroller.clientWidth),
			clientWidth: scroller.clientWidth ?? 0,
			clientHeight: scroller.clientHeight ?? 0,
			scrollWidth: scroller.scrollHeight !== undefined ? scroller.scrollWidth : 0,
			scrollHeight: scroller.scrollHeight ?? 0,
			docScrollWidth: doc.scrollWidth,
			docClientWidth: doc.clientWidth,
			url: location.href,
			hasScrollerAncestor: Boolean(sel ? null : null)
		};
	}, selector).catch(() => null);
}

/**
 * Find a back-to-top candidate control on the page (real button detection).
 */
async function findBackToTop(page) {
	return await page.evaluate(() => {
		const candidates = [...document.querySelectorAll('button, a, [role="button"]')];
		const control = candidates.find(el => {
			const label = String(el.textContent ?? '').toLowerCase();
			const id = String(el.id ?? '').toLowerCase();
			return /back to top|back-to-top|top\b|scroll.?top/.test(label) || /back.?to.?top/.test(id);
		});
		if (!control) return null;
		const r = control.getBoundingClientRect();
		return {
			selector: control.id ? `#${control.id}` : null,
			label: String(control.textContent ?? '').trim().slice(0, 40),
			visible: r.width > 1 && r.height > 1,
			tag: control.tagName.toLowerCase()
		};
	}).catch(() => null);
}

/**
 * Run one scrolling check. Always returns a record; FAILED records carry a
 * finding through the candidate() pipeline and real screenshot evidence.
 */
export async function runScrollingCheck(check, {
	browser, page, artifactStore, session, saveEvidence = true
} = {}) {
	const checkId = String(check.checkId ?? '');
	if (!checkId) throw new Error('runScrollingCheck: checkId is required');
	const type = check.type;

	const record = {
		checkId, // the caller's id — stamped before execution, never regenerated
		type,
		url: page.url(),
		initialPosition: null,
		finalPosition: null,
		affectedElement: check.selector ?? null,
		observed: null,
		status: 'PASSED',
		outcome: null,
		screenshot: null,
		browser: browser?.engine ?? null,
		browserVersion: typeof browser?.version === 'function' ? browser.version() : browser?.version ?? null,
		timestamp: new Date().toISOString()
	};

	const failure = async (defect, observed, detail) => {
		record.outcome = defect;
		record.status = 'FAILED';
		// Preserve structured observations; the human message goes to detail.
		if (observed !== undefined && detail !== undefined) {
			if (typeof observed !== 'string') record.observed = observed; else record.observedDetail = observed;
			record.detail = detail;
		} else if (typeof observed === 'string') {
			record.observedDetail = observed;
			record.detail = detail;
		}
		const conf = SCROLL_DEFECTS[defect] ?? { severity: 'medium', failureType: String(defect), detector: `scrolling.${String(defect)}` };
		if (saveEvidence && artifactStore && session) {
			try {
				await browser?.hideCursor?.(page);
				const bytes = await page.screenshot({ type: 'png', fullPage: false, animations: 'allow', timeout: 10000 });
				const meta = await artifactStore.save(session, {
					type: 'screenshot',
					fileName: `${checkId}-failure.png`,
					bytes,
					label: checkId,
					// Phase 3 (#24591): scrolling failure screenshots carry the
					// check id, the page, the device profile AND the scroll
					// geometry observed at failure — the position is the defect.
					checkId,
					url: record.url ?? page.url?.(),
					deviceProfile: check.viewport ?? null,
					scrollPosition: record.finalPosition ?? record.initialPosition ?? null,
					projectId: session.projectId ?? null,
					executionId: session.executionId ?? session.id ?? null
				});
				const ref = { type: 'screenshot', id: meta?.artifactId ?? null, ref: `${checkId}-failure.png` };
				record.evidence = [ref];
				record.screenshot = { artifactId: ref.id, fileName: `${checkId}-failure.png`, bytes: bytes?.length ?? 0 };
			} catch (error) {
				record.screenshotError = String(error?.message ?? error).slice(0, 300);
			}
		}
		record.finding = scrollingFinding({
			checkId, type, defect: conf,
			url: record.url, selector: record.affectedElement,
			initialPosition: record.initialPosition,
			finalPosition: record.finalPosition,
			observed: typeof observed === 'string' ? observed : JSON.stringify(observed ?? null).slice(0, 500),
			detail, evidence: record.evidence ?? [],
			engine: record.browser, viewport: check.viewport
		});
	};

	// Each scenario type: bounded real scroll execution + honest classification.
	switch (type) {
		case SCROLL_TYPES.VERTICAL: {
			const before = await readScrollState(page);
			record.initialPosition = before ? { scrollTop: before.scrollTop, maxScrollTop: before.maxScrollTop } : null;
			// Scroll to the bottom and settle — if the page grows underneath
			// (infinite scroll, late layout), scroll again; a page is only
			// "unreachable" when scrollTop is STILL short of the limit after
			// the position has stabilized.
			let after = null;
			for (let attempt = 0; attempt < 4; attempt++) {
				await page.evaluate(() => { (document.scrollingElement ?? document.documentElement).scrollTop = 1e9; }).catch(() => {});
				await sleep(500);
				const still = await readScrollState(page);
				if (!after) { after = still; continue; }
				if (still && Math.abs((still.maxScrollTop ?? 0) - (after.maxScrollTop ?? 0)) < 5 && Math.abs((still.scrollTop ?? 0) - (after.maxScrollTop ?? 0)) < 10) { after = still; break; }
				after = still;
			}
			// Final bottom nudge: reach whatever the page settled at.
			await page.evaluate(() => { (document.scrollingElement ?? document.documentElement).scrollTop = 1e9; }).catch(() => {});
			await sleep(300);
			after = await readScrollState(page) ?? after;
			record.finalPosition = after ? { scrollTop: after.scrollTop, maxScrollTop: after.maxScrollTop } : null;
			// Unreachable: the scroller has more content than it can reach.
			if (after && after.maxScrollTop > 0 && after.scrollTop < after.maxScrollTop - 10) {
				await failure("UNREACHABLE_CONTENT", `Scrolled to the bottom but scrollTop is ${after.scrollTop} of ${after.maxScrollTop} — content below is unreachable`, 'The page refuses to scroll to its full height (scroll trap).');
			}
			break;
		}
		case SCROLL_TYPES.HORIZONTAL: {
			const state = await readScrollState(page);
			record.initialPosition = state ? { scrollLeft: state.scrollLeft, maxScrollLeft: state.maxScrollLeft } : null;
			// Unexpected overflow: document wider than viewport with no
			// legitimate horizontal scroller — reuse the pageAudit rule.
			const overflow = await page.evaluate(() => {
				const doc = document.scrollingElement ?? document.documentElement;
				if (doc.scrollWidth <= doc.clientWidth) return null;
				// Any element with a deliberate horizontal scroller makes the
				// overflow legitimate (a carousel, a table strip).
				const legitimate = [...document.querySelectorAll('body *')].some(el => {
					const s = getComputedStyle(el);
					return (s.overflowX === 'auto' || s.overflowX === 'scroll') && el.scrollWidth > el.clientWidth;
				});
				return { scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, legitimate };
			}).catch(() => null);
			record.observed = overflow;
			if (overflow && !overflow.legitimate) {
				await failure("UNEXPECTED_H_OVERFLOW", `Document is ${overflow.scrollWidth}px wide in a ${overflow.clientWidth}px viewport with no legitimate horizontal scroller`, 'Users see an unintended horizontal scrollbar / clipped content.');
			}
			break;
		}
		case SCROLL_TYPES.NESTED_CONTAINER: {
			const containers = await page.evaluate(() => {
				return [...document.querySelectorAll('body *')].filter(el => {
					const s = getComputedStyle(el);
					if (s.overflowY !== 'auto' && s.overflowY !== 'scroll') return false;
					if (el.scrollHeight <= el.clientHeight) return false;
					const r = el.getBoundingClientRect();
					return r.width > 50 && r.height > 50;
				}).slice(0, 4).map(el => {
					const selector = el.id ? `#${el.id}` : `${el.tagName.toLowerCase()}:nth-of-type(${[...el.parentElement.children].indexOf(el) + 1})`;
					return { selector, maxScrollTop: el.scrollHeight - el.clientHeight, clientHeight: el.clientHeight, scrollHeight: el.scrollHeight };
				});
			}).catch(() => []);
			if (containers.length === 0) {
				record.observed = 'no nested scrollable containers on the page';
				record.status = 'NOT_APPLICABLE';
				record.outcome = 'not_applicable';
				break;
			}
			record.observed = containers;
			const target = containers[0];
			record.affectedElement = target.selector;
			record.initialPosition = { scrollTop: 0, maxScrollTop: target.maxScrollTop };
			await page.evaluate(sel => {
				const el = document.querySelector(sel);
				if (el) el.scrollTop = 1e9;
			}, target.selector).catch(() => {});
			await sleep(300);
			const inner = await readScrollState(page, target.selector);
			record.finalPosition = inner ? { scrollTop: inner.scrollTop, maxScrollTop: inner.maxScrollTop } : null;
			if (inner && inner.maxScrollTop > 0 && inner.scrollTop < inner.maxScrollTop - 10) {
				await failure("UNREACHABLE_CONTENT", `Nested container ${target.selector} cannot scroll past ${inner.scrollTop} of ${inner.maxScrollTop}`, 'The inner container traps content below its scroll limit.');
			}
			break;
		}
		case SCROLL_TYPES.STICKY_HEADER: {
			// Reuse the committed sticky obstruction detector (hit-testing with
			// elementFromPoint at several scroll offsets). Finer offsets than
			// the layout default: sections land under a 56px sticky band at
			// many positions, so a denser ladder catches position-dependent
			// obstruction honestly.
			const { probe, findings } = await detectStickyObstruction(page, { scrollOffsets: [0, 300, 500, 700, 900, 1200] });
			record.observed = probe;
			record.initialPosition = { scrollTop: 0 };
			record.finalPosition = { scrollTop: 1200 };
			const obstructed = probe.ok && Array.isArray(probe.records) && probe.records.length > 0;			if (obstructed) {
				await failure("HIDDEN_BEHIND_STICKY", `Sticky header covers ${probe.records.length} content target(s) at scroll offsets: ${probe.records.map(b => b.scrollOffset ?? '?').join(', ')}`, 'Content scrolls under the sticky header and is not visible (missing scroll-margin/anchor offset).');
			}
			break;
		}
		case SCROLL_TYPES.INFINITE_SCROLL: {
			const growth = [];
			let lastHeight = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
			const limit = check.limit ?? 4;
			for (let round = 0; round < limit; round++) {
				// Bring the infinite region to the bottom of the viewport (the
				// loader's trigger condition), not just the page bottom — a
				// separate scroll trap elsewhere on the page must not mask the
				// loader's own behavior.
				await page.evaluate(() => {
					const region = document.querySelector('[data-infinite], [data-infinite-list], [data-load-more], .infinite-scroll');
					if (region) region.scrollIntoView({ block: 'end' });
					else (document.scrollingElement ?? document.documentElement).scrollTop = 1e9;
				}).catch(() => {});
				await sleep(400); // give the loader time to fetch/append
				const height = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
				const count = await page.evaluate(() => document.querySelectorAll('[data-infinite-item]').length).catch(() => null);
				growth.push({ round: round + 1, height, count });
				if (height === lastHeight && round >= 1) break; // loader stopped appending
				lastHeight = height;
			}
			record.observed = growth;
			const first = growth[0]?.count ?? growth[0]?.height ?? 0;
			const last = growth[growth.length - 1]?.count ?? growth[growth.length - 1]?.height ?? 0;
			// Broken: content did not grow after repeated bottom scrolls —
			// only a defect when the page ADVERTISES infinite scroll.
			const advertises = await page.evaluate(() => {
				return Boolean(document.querySelector('[data-infinite], [data-infinite-list], [data-load-more], .infinite-scroll, [data-infinite-item]'));
			}).catch(() => false);
			record.initialPosition = { itemCount: first };
			record.finalPosition = { itemCount: last };
			if (advertises && last <= first) {
				await failure("BROKEN_INFINITE_SCROLL", `Content count did not grow after ${growth.length} bottom scrolls (${first} → ${last}) despite an infinite-scroll region`, 'The infinite-scroll loader stops appending content before the list is exhausted.');
			}
			break;
		}
		case SCROLL_TYPES.LAZY_LOADED: {
			const report = await validateLazyLoading({ page, scroll: true });
			record.observed = lazyToClassificationInputs(report);
			const failed = Array.isArray(report?.elements) && report.elements.some(el => el.status === 'not-loading' || el.status === 'broken-on-approach');
			if (failed) {
				await failure("BROKEN_LAZY_LOAD", `${failed.length} lazy element(s) failed to load after scrolling`, 'Lazy images or content never materialize.');
			}
			break;
		}
		case SCROLL_TYPES.BACK_TO_TOP: {
			await page.evaluate(() => { (document.scrollingElement ?? document.documentElement).scrollTop = 2000; }).catch(() => {});
			await sleep(200);
			const deep = await readScrollState(page);
			record.initialPosition = deep ? { scrollTop: deep.scrollTop } : null;
			const control = await findBackToTop(page);
			record.observed = control;
			if (!control) {
				record.status = 'NOT_APPLICABLE';
				record.outcome = 'not_applicable';
				record.observed = 'no back-to-top control on the page';
				break;
			}
			// Click the REAL control (facade interact path where available).
			if (control.selector) {
				const locator = page.locator(control.selector).first();
				await locator.click({ timeout: 5000 }).catch(() => {});
			} else {
				await page.evaluate(() => {
					const control = [...document.querySelectorAll('button, a, [role="button"]')].find(el => /back to top|back-to-top|top\b/i.test(el.textContent ?? ''));
					control?.click?.();
				}).catch(() => {});
			}
			await sleep(600);
			const top = await readScrollState(page);
			record.finalPosition = top ? { scrollTop: top.scrollTop } : null;
			// Broken back-to-top: clicking it does not return near the top.
			if (top && top.scrollTop > 50) {
				await failure("BROKEN_BACK_TO_TOP", `Back-to-top clicked from ${record.initialPosition?.scrollTop ?? 'deep'} but scrollTop stopped at ${top.scrollTop} (expected ~0)`, 'The back-to-top control does not scroll the page back to the top.');
			}
			break;
		}
		case SCROLL_TYPES.SCROLL_RESTORATION: {
			await page.evaluate(() => { (document.scrollingElement ?? document.documentElement).scrollTop = 1500; }).catch(() => {});
			await sleep(200);
			const before = await readScrollState(page);
			record.initialPosition = before ? { scrollTop: before.scrollTop } : null;
			await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
			await sleep(500);
			const after = await readScrollState(page);
			record.finalPosition = after ? { scrollTop: after.scrollTop } : null;
			const mode = await page.evaluate(() => history.scrollRestoration).catch(() => null);
			record.observed = { scrollRestoration: mode };
			// Only a defect when the page explicitly promises restoration.
			if (mode === 'manual' && after && Math.abs((after.scrollTop ?? 0) - (before?.scrollTop ?? 1500)) > 100) {
				await failure("BROKEN_SCROLL_RESTORATION", `Page promises scrollRestoration=manual but returns scrollTop ${after.scrollTop} instead of ~${before?.scrollTop ?? 1500}`, 'Reload loses the user\'s scroll position despite manual restoration.');
			}
			break;
		}
		default:
			record.status = 'ERROR';
			record.outcome = 'unknown_scroll_type';
			record.observed = `unknown scroll type: ${String(type)}`;
	}

	return record;
}

/** Build the scrolling finding through the existing candidate() pipeline. */
function scrollingFinding({ checkId, type, defect, url, selector, initialPosition, finalPosition, observed, detail, evidence = [], engine, viewport }) {
	return candidate({
		detector: defect.detector,
		category: 'layout',
		severity: defect.severity,
		confidence: 0.9,
		title: `${defect.failureType} (${type} scroll test)`,
		url,
		selector,
		viewport,
		engine,
		expected: 'Content is fully reachable by scrolling; scroll behavior matches the page\'s contract.',
		actual: String(detail ?? ''),
		steps: [
			`Open ${url}`,
			`Run the ${type} scrolling check (${SCROLL_TYPE_LABELS[type] ?? type})`,
			`Observe scroll geometry: initial ${JSON.stringify(initialPosition ?? {})} → final ${JSON.stringify(finalPosition ?? {})}`
		],
		evidence: evidence.map(e => `${e.ref}: ${e.type}`).join('; ').slice(0, 4000),
		data: {
			checkId: String(checkId),
			module: 'Scrolling Testing',
			failureType: defect.failureType,
			scrollType: type,
			initialPosition: initialPosition ?? null,
			finalPosition: finalPosition ?? null,
			observed: observed ?? null,
			evidenceRefs: evidence
		},
		evidenceRefs: evidence.map(e => ({ type: e.type, id: e.id, ref: e.ref, ts: Date.now(), matchedOn: [String(checkId)] }))
	});
}

const SCROLL_TYPE_LABELS = Object.freeze({
	[SCROLL_TYPES.VERTICAL]: 'vertical scroll to bottom',
	[SCROLL_TYPES.HORIZONTAL]: 'horizontal overflow audit',
	[SCROLL_TYPES.NESTED_CONTAINER]: 'nested container scroll',
	[SCROLL_TYPES.STICKY_HEADER]: 'sticky header obstruction probe',
	[SCROLL_TYPES.INFINITE_SCROLL]: 'infinite scroll growth',
	[SCROLL_TYPES.LAZY_LOADED]: 'lazy-load validation',
	[SCROLL_TYPES.BACK_TO_TOP]: 'back-to-top control',
	[SCROLL_TYPES.SCROLL_RESTORATION]: 'scroll restoration after reload'
});
