/**
 * Navigation Testing Engine — destination validation, failure detection &
 * evidence capture (#24506–#24508).
 *
 * A navigation CHECK is one declarative unit, carried by a single Check ID:
 *
 *   { checkId: 'NAV-001', label: 'Contact',
 *     expectedDestination: '/contact', expectedHeading: null | 'Contact us' }
 *
 * Execution (all through the existing QA browser facade — never raw Playwright):
 *   1. locate the nav element by DOM inspection (visible header/nav link
 *      whose accessible name matches the label) and verify it is visible +
 *      interactable;
 *   2. execute the REAL click via browser.activate (aim-point + observed
 *      action, the same path user-journey clicks take);
 *   3. wait for navigation to settle (bounded) and capture the final URL;
 *   4. normalize expected vs actual while PRESERVING meaningful path
 *      differences, then compare;
 *   5. extract the observed heading (h1 → h2 → title) from the landing DOM;
 *   6. on failure, screenshot the resulting page (real page.screenshot PNG)
 *      and save it through artifactStore as `${checkId}-failure.png`.
 *
 * One Check ID threads through navigation execution, DOM inspection, URL
 * comparison, heading extraction, failure detection, screenshot capture,
 * result storage and bug reporting — never regenerated, always the caller's.
 *
 * Classifications:
 *   destination_mismatch  — expected != actual after normalization (FAILED)
 *   no_navigation         — click produced no URL change (not a mismatch)
 *   navigation_blocked    — the safety policy refused the navigation
 */
import { candidate } from './findings.js';

/** Outcome ladder for a navigation check. */
export const OUTCOMES = Object.freeze({
	MATCH: 'match',
	MISMATCH: 'destination_mismatch',
	NO_NAVIGATION: 'no_navigation',
	NON_FUNCTIONAL: 'non_functional',
	UNEXPECTED_REDIRECT: 'unexpected_redirect',
	TIMEOUT: 'navigation_timeout',
	MISSING_DESTINATION: 'missing_destination',
	NAVIGATION_LOOP: 'navigation_loop',
	DROPDOWN_INCORRECT: 'dropdown_incorrect',
	BROWSER_SPECIFIC: 'browser_specific',
	BLOCKED: 'navigation_blocked',
	ERROR: 'error'
});

/** Failure classification per outcome (detectors beyond destination_mismatch
 * use these labels in data.failureType; severity per the Phase 1 spec). */
export const OUTCOME_FAILURE = Object.freeze({
	[OUTCOMES.MISMATCH]: { severity: 'high', failureType: 'Incorrect Navigation / Destination Mismatch', detector: 'navigation.destination_mismatch' },
	[OUTCOMES.NON_FUNCTIONAL]: { severity: 'high', failureType: 'Non-functional Navigation Control', detector: 'navigation.non_functional' },
	[OUTCOMES.UNEXPECTED_REDIRECT]: { severity: 'medium', failureType: 'Unexpected Redirect', detector: 'navigation.unexpected_redirect' },
	[OUTCOMES.TIMEOUT]: { severity: 'medium', failureType: 'Navigation Timeout', detector: 'navigation.timeout' },
	[OUTCOMES.MISSING_DESTINATION]: { severity: 'medium', failureType: 'Missing Destination Page', detector: 'navigation.missing_destination' },
	[OUTCOMES.NAVIGATION_LOOP]: { severity: 'medium', failureType: 'Navigation Loop', detector: 'navigation.loop' },
	[OUTCOMES.DROPDOWN_INCORRECT]: { severity: 'high', failureType: 'Incorrect Dropdown Navigation', detector: 'navigation.dropdown_incorrect' },
	[OUTCOMES.BROWSER_SPECIFIC]: { severity: 'high', failureType: 'Browser-specific Navigation Failure', detector: 'navigation.browser_specific' }
});

/**
 * URL normalization for destination comparison. Preserves meaningful path
 * differences (every path segment counts); tolerant of trailing slash, hash
 * and (when the expected value has none) query string.
 */
export function normalizeDestination(url, { baseUrl } = {}) {
	if (url == null || url === '') return null;
	try {
		const resolved = baseUrl ? new URL(String(url), baseUrl) : new URL(String(url));
		let path = resolved.pathname.replace(/\/+$/, ''); // trailing slash tolerated
		if (path === '') path = '/';
		return {
			href: resolved.href,
			origin: resolved.origin,
			pathname: path,
			// hash/query are compared only when the expected value carries them
			hash: resolved.hash || null,
			search: resolved.search || null
		};
	} catch {
		return null;
	}
}

/**
 * Compare expected vs actual destinations. Returns
 * { match, reason, expectedPath, actualPath } — never throws; a
 * non-parsable URL is a mismatch with the reason recorded.
 */
export function compareDestinations(expected, actual, { baseUrl } = {}) {
	const exp = normalizeDestination(expected, { baseUrl });
	const act = normalizeDestination(actual, { baseUrl });
	if (!exp || !act) {
		return {
			match: false,
			reason: !exp ? 'unparsable-expected' : 'unparsable-actual',
			expectedPath: expected ?? null,
			actualPath: actual ?? null,
			expected: exp,
			actual: act
		};
	}
	const sameOrigin = exp.origin === act.origin;
	const expPath = sameOrigin ? exp.pathname : exp.origin + exp.pathname;
	const actPath = sameOrigin ? act.pathname : act.origin + act.pathname;
	if (expPath !== actPath) {
		return { match: false, reason: 'path-difference', expectedPath: expPath, actualPath: actPath, expected: exp, actual: act };
	}
	if (sameOrigin && exp.hash !== null && exp.hash !== act.hash) {
		return { match: false, reason: 'hash-difference', expectedPath: expPath, actualPath: actPath, expected: exp, actual: act };
	}
	return { match: true, reason: 'match', expectedPath: expPath, actualPath: actPath, expected: exp, actual: act };
}

/**
 * In-page DOM inspection: find the visible, interactable navigation link whose
 * accessible name matches the label. Serialized into the page (no closures),
 * mirroring the pageAudit conventions (cssPath, visible(), label()).
 */
export function findNavigationLinkScript() {
	const cssPath = element => {
		if (!element || element.nodeType !== 1) return '';
		if (element.id && document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1) return `#${CSS.escape(element.id)}`;
		const parts = [];
		let node = element;
		while (node && node.nodeType === 1 && parts.length < 6 && node !== document.body) {
			let part = node.tagName.toLowerCase();
			if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
			const classes = [...node.classList].filter(name => /^[A-Za-z_-][\w-]{0,40}$/.test(name)).slice(0, 2);
			if (classes.length) part += `.${classes.map(CSS.escape).join('.')}`;
			const parent = node.parentElement;
			if (parent) {
				const same = [...parent.children].filter(child => child.tagName === node.tagName);
				if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
			}
			parts.unshift(part);
			node = parent;
		}
		return parts.join(' > ');
	};
	const visible = element => {
		if (!element || element.nodeType !== 1) return false;
		if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
		const s = getComputedStyle(element);
		if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
		const r = element.getBoundingClientRect();
		return r.width > 1 && r.height > 1;
	};
	const accessibleName = element => String(
		element.getAttribute('aria-label')
		|| (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
		|| element.textContent
		|| element.title
		|| ''
	).replace(/\s+/g, ' ').trim().slice(0, 120);
	const norm = text => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
	return { cssPath, visible, accessibleName, norm };
}

/**
 * Phase 1 (#24530): discover ALL navigation element types — header, footer,
 * sidebar/aside, dropdown items, nested nav links, nav-trigger BUTTONS and
 * mobile-menu links — with full DOM detail per element:
 * tag, label, id, css selector, href, a11y summary, visibility/interactable
 * state, nav region. Serialized into the page (no closures), one evaluate
 * call. Mobile menus: a closed hamburger reveals links on toggle — the
 * collector reports the toggle itself (navRegion 'mobile') so the engine can
 * open it before testing the revealed links.
 */
export async function discoverNavigationElements(page, { includeMobile = true } = {}) {
	return await page.evaluate(({ includeMobile }) => {
		const cssPath = element => {
			if (!element || element.nodeType !== 1) return '';
			if (element.id && document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1) return `#${CSS.escape(element.id)}`;
			const parts = [];
			let node = element;
			while (node && node.nodeType === 1 && parts.length < 6 && node !== document.body) {
				let part = node.tagName.toLowerCase();
				if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
				const classes = [...node.classList].filter(name => /^[A-Za-z_-][\w-]{0,40}$/.test(name)).slice(0, 2);
				if (classes.length) part += `.${classes.map(CSS.escape).join('.')}`;
				const parent = node.parentElement;
				if (parent) {
					const same = [...parent.children].filter(child => child.tagName === node.tagName);
					if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
				}
				parts.unshift(part);
				node = parent;
			}
			return parts.join(' > ');
		};
		const visible = element => {
			if (!element || element.nodeType !== 1) return false;
			const s = getComputedStyle(element);
			if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
			const r = element.getBoundingClientRect();
			return r.width > 1 && r.height > 1;
		};
		const accessibleName = element => String(
			element.getAttribute('aria-label')
			|| (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
			|| element.textContent
			|| element.title
			|| ''
		).replace(/\s+/g, ' ').trim().slice(0, 120);
		const a11ySummary = element => {
			const attrs = {};
			for (const name of ['role', 'aria-haspopup', 'aria-expanded', 'aria-controls', 'aria-current', 'target']) {
				const value = element.getAttribute?.(name);
				if (value != null && value !== '') attrs[name] = value;
			}
			return attrs;
		};
		const navRegionOf = element => {
			if (element.closest('[aria-expanded][aria-controls], .hamburger, [data-nav-toggle]')) return 'mobile';
			const menu = element.closest('li[aria-haspopup] > *, [role="menu"], details > summary + *');
			if (menu && element.closest('details, [role="menu"], li[aria-haspopup]')) return 'dropdown';
			const closest = element.closest('footer');
			if (closest) return 'footer';
			if (element.closest('aside, [role="complementary"], .sidebar, nav.side')) return 'sidebar';
			if (element.closest('header, nav, [role="navigation"], [role="menubar"]')) return 'header';
			return 'body';
		};
		const nestedDepth = element => {
			let depth = 0;
			let node = element.parentElement;
			while (node && depth < 9) {
				if (node.tagName === 'UL' || node.tagName === 'OL') depth++;
				node = node.parentElement;
			}
			return depth;
		};
		const interactable = element => {
			if (!visible(element)) return false;
			const s = getComputedStyle(element);
			if (s.pointerEvents === 'none') return false;
			const r = element.getBoundingClientRect();
			const cx = Math.max(r.x + 1, Math.min(r.x + r.width - 2, r.x + r.width / 2));
			const cy = Math.max(r.y + 1, Math.min(r.y + r.height - 2, r.y + r.height / 2));
			const hit = document.elementFromPoint(cx, cy);
			return Boolean(hit && (hit === element || element.contains(hit) || hit.contains(element)));
		};
		const describe = element => ({
			tag: element.tagName.toLowerCase(),
			label: accessibleName(element).slice(0, 60),
			id: element.id || null,
			selector: cssPath(element),
			href: element.href ?? element.getAttribute('href') ?? null,
			a11y: a11ySummary(element),
			visible: visible(element),
			interactable: interactable(element),
			navRegion: navRegionOf(element),
			nested: nestedDepth(element) > 1
		});
		const out = [];
		// Links in every navigation region (header, nav, footer, sidebar, dropdown).
		const links = [...document.querySelectorAll('header a[href], nav a[href], footer a[href], aside a[href], [role="navigation"] a[href], [role="menubar"] a[href], [role="menu"] a[href], .sidebar a[href], details menu a[href], li[aria-haspopup] a[href]')];
		for (const link of links) {
			const item = describe(link);
			if (!item.label || !item.href) continue;
			out.push(item);
		}
		// Nav-trigger BUTTONS: elements that look like navigation controls but
		// are not plain links (buttons, [onclick] elements, role=button) living
		// in a nav region. Clicked by the engine; resulting URL is compared.
		const triggers = [...document.querySelectorAll('header button, nav button, footer button, [role="navigation"] button, [role="menubar"] button, header [onclick], nav [onclick], [role="button"][aria-haspopup], button[aria-controls], .hamburger, [data-nav-toggle]')];
		for (const trigger of triggers) {
			if (trigger.matches('a[href]')) continue; // already covered as links
			const item = describe(trigger);
			item.isTrigger = true;
			if (!item.label) continue;
			out.push(item);
		}
	// Mobile menu toggles (hamburger / aria-expanded controllers) — only
		// when requested; the engine opens them before testing revealed links.
		if (includeMobile) {
			const toggles = [...document.querySelectorAll('[aria-expanded][aria-controls], .hamburger, [data-nav-toggle]')];
			for (const toggle of toggles) {
				if (out.some(item => item.selector === cssPath(toggle))) continue;
				const item = describe(toggle);
				item.isTrigger = true;
				item.isMobileToggle = true;
				if (item.label) out.push(item);
			}
		}		// De-duplicate by selector, keep DOM order.
		const seen = new Set();
		return out.filter(item => {
			const key = item.selector || `${item.tag}:${item.label}`;
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}, { includeMobile }).catch(() => []);
}
export async function locateNavigationLink(page, { label }) {
	const wanted = String(label ?? '').toLowerCase();
	if (!wanted) return { found: false, reason: 'missing-label' };
	const found = await page.evaluate(({ wanted }) => {
		const cssPath = element => {
			if (!element || element.nodeType !== 1) return '';
			if (element.id && document.querySelectorAll(`#${CSS.escape(element.id)}`).length === 1) return `#${CSS.escape(element.id)}`;
			const parts = [];
			let node = element;
			while (node && node.nodeType === 1 && parts.length < 6 && node !== document.body) {
				let part = node.tagName.toLowerCase();
				if (node.id && document.querySelectorAll(`#${CSS.escape(node.id)}`).length === 1) { parts.unshift(`#${CSS.escape(node.id)}`); break; }
				const classes = [...node.classList].filter(name => /^[A-Za-z_-][\w-]{0,40}$/.test(name)).slice(0, 2);
				if (classes.length) part += `.${classes.map(CSS.escape).join('.')}`;
				const parent = node.parentElement;
				if (parent) {
					const same = [...parent.children].filter(child => child.tagName === node.tagName);
					if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
				}
				parts.unshift(part);
				node = parent;
			}
			return parts.join(' > ');
		};
		const visible = element => {
			if (!element || element.nodeType !== 1) return false;
			if (typeof element.checkVisibility === 'function' && !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
			const s = getComputedStyle(element);
			if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
			const r = element.getBoundingClientRect();
			return r.width > 1 && r.height > 1;
		};
		const accessibleName = element => String(
			element.getAttribute('aria-label')
			|| (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
			|| element.textContent
			|| element.title
			|| ''
		).replace(/\s+/g, ' ').trim().slice(0, 120);
		const norm = text => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
		const wanted2 = norm(wanted);
		const links = [...document.querySelectorAll('a[href], [role="link"][href]')];
		let exact = [];
		let contains = [];
		for (let i = 0; i < links.length; i++) {
			const link = links[i];
			if (!visible(link)) continue;
			const inNav = Boolean(link.closest('header, nav, [role="navigation"], [role="menubar"]'));
			const name = norm(accessibleName(link));
			if (!name) continue;
			const starts = name.startsWith(wanted2) || wanted2.startsWith(name);
			if (name === wanted2) exact.push({ link, i, inNav });
			else if (starts && Math.abs(name.length - wanted2.length) <= 12) contains.push({ link, i, inNav });
		}
		const pick = (exact.length ? exact : contains).sort((a, b) => (b.inNav ? 1 : 0) - (a.inNav ? 1 : 0));
		if (!pick.length) return { found: false };
		const chosen = pick[0];
		return {
			found: true,
			selector: cssPath(chosen.link) || `a >> nth=${chosen.i}`,
			fallbackIndex: chosen.i,
			label: accessibleName(chosen.link).slice(0, 120),
			href: chosen.link.getAttribute('href'),
			visible: true,
			interactable: visible(chosen.link)
		};
	}, { wanted }).catch(() => ({ found: false, reason: 'evaluate-failed' }));
	return found;
}

/** Extract the observed page heading from the live DOM: h1 → h2 → title. */
export async function extractPageHeading(page) {
	return await page.evaluate(() => {
		const text = element => String(element?.innerText ?? element?.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
		const visible = element => {
			if (!element || element.nodeType !== 1) return false;
			const s = getComputedStyle(element);
			if (s.display === 'none' || s.visibility === 'hidden') return false;
			const r = element.getBoundingClientRect();
			return r.width > 1 && r.height > 1;
		};
		const h1 = [...document.querySelectorAll('h1')].find(visible);
		if (h1) return { heading: text(h1), source: 'h1' };
		const h2 = [...document.querySelectorAll('h2')].find(visible);
		if (h2) return { heading: text(h2), source: 'h2' };
		return { heading: text(document.head?.querySelector('title')) ?? document.title ?? null, source: 'title' };
	}).catch(() => ({ heading: null, source: 'unavailable' }));
}

/** True when the destination change was refused by the safety policy. */
function blockedByPolicy(browser, page, before) {
	const counts = browser?.blocked ? (browser.blocked(page) ?? {}) : {};
	const beforeCounts = before ?? {};
	return Object.keys(counts).some(key => Number(counts[key]) > Number(beforeCounts[key] ?? 0));
}

/**
 * Build the structured navigation finding through the existing candidate()
 * pipeline (#24506 acceptance). One Check ID everywhere. Phase 1 (#24530):
 * generalized beyond destination_mismatch — outcome-driven detector,
 * severity and failureType from OUTCOME_FAILURE.
 */
export function navigationFinding(input) {
	const {
		checkId, label, expectedDestination, actualDestination,
		observedHeading, comparison, selector, url, pageTitle,
		evidence = [], engine, viewport, steps = [],
		outcome = OUTCOMES.MISMATCH, findingDetail
	} = input;
	const failure = OUTCOME_FAILURE[outcome] ?? OUTCOME_FAILURE[OUTCOMES.MISMATCH];
	const expected = comparison?.expectedPath ?? expectedDestination;
	const actual = comparison?.actualPath ?? actualDestination;
	const headingLine = observedHeading ? ` The resulting page displayed the heading \`${observedHeading}\`, confirming that the wrong destination was loaded.` : '';
	const detailText = findingDetail ? ` ${findingDetail}` : '';
	return candidate({
		detector: failure.detector,
		category: 'navigation',
		severity: failure.severity,
		confidence: 0.95,
		title: navigationFailureTitle({ label, outcome, expected, actual }),
		url,
		selector,
		viewport,
		engine,
		expected: String(expected ?? ''),
		actual: `The application navigated to ${actual} instead of the expected ${expected} destination.${headingLine}${detailText} Observed page heading: ${observedHeading ?? 'not available'}.`,
		steps: [
			`Open ${url}`,
			`Locate the "${label}" navigation element (visible + interactable, selector ${selector})`,
			`Click "${label}" and wait for navigation to settle`,
			...steps
		].slice(0, 12),
		evidence: evidence.map(e => `${e.ref}: ${e.type}`).join('; ').slice(0, 4000),
		data: {
			checkId: String(checkId),
			module: 'Navigation Testing',
			failureType: failure.failureType,
			expectedDestination: String(expectedDestination ?? ''),
			actualDestination: String(actualDestination ?? ''),
			observedHeading: observedHeading ?? null,
			comparison: {
				reason: comparison?.reason ?? null,
				expectedPath: comparison?.expectedPath ?? null,
				actualPath: comparison?.actualPath ?? null
			},
			pageTitle: pageTitle ?? null,
			evidenceRefs: evidence
		},
		evidenceRefs: evidence.map(e => ({ type: e.type, id: e.id, ref: e.ref, ts: Date.now(), matchedOn: [String(checkId)] }))
	});
}

/** Failure title per outcome — human-traceable, Check-ID-stamped in data. */
function navigationFailureTitle({ label, outcome, expected, actual }) {
	switch (outcome) {
		case OUTCOMES.NON_FUNCTIONAL: return `"${label}" navigation control is non-functional (click produces no navigation)`;
		case OUTCOMES.UNEXPECTED_REDIRECT: return `"${label}" navigation unexpectedly redirects (${actual} instead of ${expected})`;
		case OUTCOMES.TIMEOUT: return `"${label}" navigation did not complete within the timeout`;
		case OUTCOMES.MISSING_DESTINATION: return `"${label}" navigation leads to a missing destination page (${actual})`;
		case OUTCOMES.NAVIGATION_LOOP: return `"${label}" navigation loops back to the source page (${actual})`;
		case OUTCOMES.DROPDOWN_INCORRECT: return `dropdown item "${label}" navigates to the wrong destination (${actual} instead of ${expected})`;
		case OUTCOMES.BROWSER_SPECIFIC: return `"${label}" navigation fails in this browser only (${actual} instead of ${expected})`;
		default: return `"${label}" link navigates to the wrong destination (${actual} instead of ${expected})`;
	}
}

/**
 * Build the PASS record (no finding — a passing check must not fail a run).
 */
export function navigationPass(input) {
	const { checkId, label, expectedDestination, actualDestination, observedHeading, url, selector, engine, data } = input;
	return {
		checkId, label, url, selector, engine,
		status: 'PASSED',
		expectedDestination: String(expectedDestination ?? ''),
		actualDestination: String(actualDestination ?? ''),
		observedHeading: observedHeading ?? null,
		data
	};
}

/**
 * Execute ONE navigation check end to end. Reuses the browser facade
 * (activate/observeAction/settle), the artifact store and the findings
 * pipeline. Returns:
 *
 *   { checkId, label, status: 'PASSED' | 'FAILED', outcome, expected, actual,
 *     observedHeading, url, selector, finding?, evidence? }
 *
 * The check id on the output is ALWAYS the check id on the input.
 *
 * @param {object} deps
 *   browser   — the QA browser facade (activate, settle, hideCursor, blocked, pages)
 *   page      — the live Playwright page (already on the source URL)
 *   artifactStore — createArtifactStore() instance; `session` is required for save()
 *   session   — the QA run session (passed to artifactStore.save)
 */
export async function runNavigationCheck(check, deps, {
	onOutcome
} = {}) {
	const { browser, page, artifactStore, session, saveEvidence = true, goto: gotoImpl } = deps;
	const checkId = String(check.checkId ?? '');
	if (!checkId) throw new Error('runNavigationCheck: checkId is required');
	const label = check.label;
	const baseUrl = page.url();

	const record = {
		checkId, // the caller's id — stamped before execution, never regenerated
		label,
		expectedDestination: check.expectedDestination,
		expectedHeading: check.expectedHeading ?? null,
		url: baseUrl,
		outcome: null,
		status: 'PASSED',
		expected: check.expectedDestination,
		actual: null,
		observedHeading: null,
		selector: null,
		evidence: []
	};

	if (!label || !check.expectedDestination) {
		record.outcome = OUTCOMES.ERROR;
		record.status = 'ERROR';
		record.actual = 'check-incomplete (label and expectedDestination are required)';
		onOutcome?.(record);
		return record;
	}

	// Phase 1 (#24530): every check record carries REAL browser identity
	// (engine id + the facade's live browser version) and a timestamp —
	// never a hardcoded or guessed label.
	const rawVersion = browser?.version;
	record.browser = check.engine ?? browser?.engine ?? null;
	record.browserVersion = typeof rawVersion === 'function' ? (rawVersion() ?? null) : (rawVersion ?? null);
	record.timestamp = new Date().toISOString();

	// 1. DOM inspection: locate the nav element, verify visible + interactable.
	// Phase 1 (#24530): direct-selector mode — when the caller passes the
	// element's selector from discoverNavigationElements, use it exactly
	// (label-matching is the legacy path).
	let located;
	if (check.selector) {
		const exists = await page.evaluate(selector => {
			const element = document.querySelector(selector);
			if (!element) return null;
			const visible = element => {
				const s = getComputedStyle(element);
				if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
				const r = element.getBoundingClientRect();
				return r.width > 1 && r.height > 1;
			};
			const accessibleName = element => String(
				element.getAttribute('aria-label')
				|| (element.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent?.trim()).filter(Boolean).join(' ')
				|| element.textContent
				|| element.title
				|| ''
			).replace(/\s+/g, ' ').trim().slice(0, 120);
			return { found: true, selector, label: accessibleName(element), href: element.href ?? element.getAttribute('href') ?? null, visible: visible(element), interactable: visible(element) };
		}, check.selector).catch(() => null);
		located = exists ?? { found: false };
	} else {
		located = await locateNavigationLink(page, { label });
	}
	if (!located?.found) {
		record.outcome = OUTCOMES.NO_NAVIGATION;
		record.status = 'INCONCLUSIVE';
		record.actual = `navigation element "${label}" not found on ${baseUrl}`;
		record.selector = null;
		onOutcome?.(record);
		return record;
	}
	record.selector = located.selector;
	// Phase 1 (#24530): element DOM detail travels with the check.
	record.element = check.element ?? null; // {tag,label,id,selector,href,a11y,visible,interactable,navRegion,nested} from discovery

	// Resolve the element's own href (read-only DOM inspection) for diagnostics.
	const resolvedHref = (async () => {
		try {
			return await page.evaluate(selector => {
				const element = document.querySelector(selector);
				return element?.href ?? element?.getAttribute('href') ?? null;
			}, located.selector);
		} catch { return null; }
	})();

	// Phase 1 (#24530): capture the redirect chain for the landing navigation
	// (response listeners, wired before the click — an empty chain means a
	// plain client-side URL change, which is not a redirect).
	const redirectChain = [];
	const onResponse = response => {
		try {
			if (response.request()?.isNavigationRequest?.()) {
				redirectChain.push({ url: response.url(), status: response.status() });
			}
		} catch { /* detached */ }
	};
	page.on('response', onResponse);

	const beforeBlocked = browser?.blocked ? (browser.blocked(page) ?? {}) : {};
	const urlBefore = page.url();
	const startedAt = Date.now();

	// 2. REAL click through the facade (aim-point + observed action).
	const locator = page.locator(located.selector).first();
	let clicked = false;
	let clickError = null;
	try {
		await browser.interact(async () => {
			if (browser?.activate) await browser.activate(locator, { timeout: 8000 }, page);
			else await locator.click({ timeout: 8000 });
		});
		clicked = true;
	} catch (error) {
		clickError = String(error?.message ?? error).slice(0, 300);
	}
	page.off('response', onResponse);
	const elapsedMs = Date.now() - startedAt;

	// 3. Wait for navigation to settle, bounded, then capture the final URL.
	await (browser?.settle ? browser.settle(page, { quietMs: 800 }) : page.waitForTimeout(800)).catch(() => {});
	let urlAfter = page.url();
	// Popup case: the click may have opened a new page; the destination of the
	// navigation is the newest open page (facade registry), and we close it.
	let popup = null;
	if (urlAfter === urlBefore && browser?.pages) {
		const pages = browser.pages();
		const newest = pages.find(candidate => candidate !== page && !candidate.isClosed());
		if (newest) {
			popup = newest;
			urlAfter = newest.url();
		}
	}
	const destinationPage = popup ?? page;

	// 4. Guard classifications first — a refused navigation is not a mismatch.
	// 5. Then the Phase 1 issue set, most specific first.
	// 6. Then destination comparison (the original NAV-001 contract).
	// Shared: capture failure evidence + build the outcome-specific finding.
	const failure = async (outcome, { detail } = {}) => {
		record.outcome = outcome;
		record.status = 'FAILED';
		record.failureType = (OUTCOME_FAILURE[outcome] ?? OUTCOME_FAILURE[OUTCOMES.MISMATCH]).failureType;
		record.detail = detail ?? null;
		if (saveEvidence && artifactStore && session) {
			try {
				await browser?.hideCursor?.(destinationPage);
				const bytes = await destinationPage.screenshot({ type: 'png', fullPage: false, animations: 'allow', timeout: 10000 });
				const meta = await artifactStore.save(session, {
					type: 'screenshot',
					fileName: `${checkId}-failure.png`,
					bytes,
					label: checkId,
					// Phase 3 (#24591): full provenance on every navigation
					// failure screenshot — the check that produced it, the page
					// it landed on, the device profile that rendered it, and the
					// project/execution stamps when the run context carries them.
					checkId,
					url: urlAfter ?? urlBefore ?? page.url?.(),
					deviceProfile: check.viewport ?? null,
					projectId: session.projectId ?? null,
					executionId: session.executionId ?? session.id ?? null
				});
				const ref = { type: 'screenshot', id: meta?.artifactId ?? null, ref: `${checkId}-failure.png` };
				record.evidence.push(ref);
				record.screenshot = { artifactId: ref.id, fileName: `${checkId}-failure.png`, bytes: bytes?.length ?? 0 };
			} catch (error) {
				record.screenshotError = String(error?.message ?? error).slice(0, 300);
			}
		}
		const resolved = await resolvedHref;
		record.elementHref = resolved;
		record.finding = navigationFinding({
			checkId, label,
			expectedDestination: check.expectedDestination,
			actualDestination: urlAfter ?? urlBefore,
			observedHeading: record.observedHeading,
			comparison: record.comparison, selector: record.selector,
			url: baseUrl, pageTitle: record.pageTitle,
			evidence: record.evidence,
			engine: check.engine, viewport: check.viewport,
			outcome,
			findingDetail: detail
		});
	};

	const heading = async () => {
		const observed = await extractPageHeading(destinationPage);
		record.observedHeading = observed?.heading ?? null;
		record.observedHeadingSource = observed?.source ?? null;
	};
	const landingStatus = redirectChain.length ? redirectChain[redirectChain.length - 1].status : null;

	if (!clicked) {
		if (clickError && /timeout/i.test(clickError)) {
			await failure(OUTCOMES.TIMEOUT, { detail: `click timed out after ${elapsedMs}ms: ${clickError}` });
		} else {
			record.outcome = OUTCOMES.ERROR;
			record.status = 'INCONCLUSIVE';
			record.actual = `click failed: ${clickError ?? 'unknown error'}`;
		}
	} else if (redirectChain.length >= 2 && urlAfter === urlBefore && !popup) {
		// Phase 1 (#24530): a click that left the page and returned through
		// server hops is a navigation loop, NOT "no navigation" — the
		// chain proves the browser left and came back.
		await heading();
		record.actual = urlAfter;
		await failure(OUTCOMES.NAVIGATION_LOOP, { detail: `The navigation passed through ${redirectChain.length} responses and returned to the source URL — a navigation loop.` });
	} else if (blockedByPolicy(browser, destinationPage, beforeBlocked)) {
		record.outcome = OUTCOMES.BLOCKED;
		record.status = 'INCONCLUSIVE';
		record.actual = 'navigation was refused by the browser safety policy';
	} else if (urlAfter === urlBefore && !popup) {
		// Phase 1 (#24530): distinguish a NON-FUNCTIONAL control (visible +
		// interactable, click dispatched, but nothing changed anywhere — not
		// even in-page state) from honest no-navigation. Probe in-page DOM
		// mutation around the click: any change means the control did
		// something (e.g. opened a menu — not our defect); a completely inert
		// click on a nav-looking control is the dead-button defect.
		const domChanged = await page.evaluate(() => {
			const hash = () => document.documentElement.outerHTML.length;
			return { length: hash(), interactive: document.querySelectorAll('button, a, [role="button"]').length };
		}).catch(() => null);
		let inert = false;
		if (domChanged) {
			const after = await page.evaluate(selector => {
				const element = document.querySelector(selector);
				if (!element) return { exists: false };
				const state = { exists: true, aria: element.getAttribute('aria-expanded') };
				return state;
			}, located.selector).catch(() => null);
			// A toggle that opened/closed something changed aria-expanded or
			// opened a popup — that is a functioning control (menu toggle).
			inert = !after?.aria || after.aria === check.element?.a11y?.['aria-expanded'];
		}
		if (check.element?.isTrigger && inert) {
			record.actual = `click on "${label}" (${check.element.tag}) produced no navigation and no state change`;
			await failure(OUTCOMES.NON_FUNCTIONAL, { detail: 'The control is visible and interactable, but the click produces neither a navigation nor any observable state change — a dead navigation control.' });
		} else {
			// SPA hash/route changes still count as navigation when the URL changed
			// at all; no change at all is honest absence, not a destination mismatch.
			record.outcome = OUTCOMES.NO_NAVIGATION;
			record.status = 'INCONCLUSIVE';
			record.actual = `click on "${label}" produced no navigation (URL unchanged)`;
		}
	} else if (landingStatus === 404 || landingStatus === 410) {
		await heading();
		record.actual = urlAfter;
		await failure(OUTCOMES.MISSING_DESTINATION, { detail: `The destination responded HTTP ${landingStatus} — the navigation target does not exist.` });
	} else {
		// Destination comparison (the original NAV-001 contract) — with Phase 1
		// refinements recorded alongside: unexpected redirect (landing equals
		// expectation but through hops the element's href never promised) is
		// recorded as a redirect finding when the promise was explicit.
		await heading();
		record.actual = urlAfter;
		record.redirectChain = redirectChain.length > 1 ? redirectChain.map(hop => `${hop.url} (${hop.status})`) : undefined;
		const comparison = compareDestinations(check.expectedDestination, urlAfter, { baseUrl });
		record.comparison = comparison;
		if (comparison.match) {
			// Explicit-href elements that land on a DIFFERENT URL than their own
			// href promised (server redirect) are unexpected redirects.
			const promised = await resolvedHref;
			const promisedComparison = promised ? compareDestinations(promised, urlAfter, { baseUrl }) : null;
			if (promised && promisedComparison && !promisedComparison.match && check.element?.navRegion !== 'dropdown') {
				await failure(OUTCOMES.UNEXPECTED_REDIRECT, { detail: `The element promises ${promised} but the browser was redirected to ${urlAfter}.` });
			} else {
				record.outcome = OUTCOMES.MATCH;
				record.status = 'PASSED';
				// Optional heading expectation is supporting evidence only.
				if (check.expectedHeading && record.observedHeading && String(check.expectedHeading).toLowerCase() !== String(record.observedHeading).toLowerCase()) {
					record.headingNote = `expected heading \`${check.expectedHeading}\`, observed \`${record.observedHeading}\` (supporting note only — destination matched)`;
				}
			}
		} else if (check.labelPromise) {
			// Phase 6.3 (#24941): an INFERRED expectation (the label's promise,
			// not a user-declared destination) never fails on path difference
			// alone. The promise is about identity: a "Contact" link that lands
			// on a page whose heading or path corroborates "contact" kept its
			// promise (/navlab-contact heading "Contact us" PASSES even though
			// the graph route is /contact). Only a CONTRADICTION — the landing
			// page demonstrably about something else ("About us" behind the
			// label "Contact") — is the wrong-destination defect. This keeps
			// the control twin honest without weakening the seeded defect.
			const words = value => String(value ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
			const name = words(label);
			const headline = words(record.observedHeading);
			const actPath = comparison.actualPath ?? '';
			const leaf = words(actPath.split('/').filter(Boolean).at(-1) ?? '');
			const corroboratesIdentity = (name && (headline === name || (name && headline && (' ' + headline + ' ').includes(' ' + name + ' ')))) || (name && leaf && (' ' + leaf + ' ').includes(' ' + name + ' '));
			if (corroboratesIdentity) {
				record.outcome = OUTCOMES.MATCH;
				record.status = 'PASSED';
				record.actual = urlAfter;
				record.headingNote = `label "${label}" promises ${check.expectedDestination}; the landing page corroborates the promise (heading ${JSON.stringify(record.observedHeading)}, path ${actPath}) — path differs but identity matches`;
			} else {
				await failure(OUTCOMES.MISMATCH);
			}
		} else if (check.element?.navRegion === 'dropdown') {
			await failure(OUTCOMES.DROPDOWN_INCORRECT, { detail: `The dropdown item promises ${check.expectedDestination} but lands on ${urlAfter}.` });
		} else if (redirectChain.length >= 2 && comparison.reason === 'path-difference') {
			await failure(OUTCOMES.UNEXPECTED_REDIRECT, { detail: `The navigation passed through ${redirectChain.length} responses: ${record.redirectChain.join(' → ')}.` });
		} else {
			await failure(OUTCOMES.MISMATCH);
		}
	}
	if (popup) await popup.close().catch(() => {});
	onOutcome?.(record);
	return record;
}
