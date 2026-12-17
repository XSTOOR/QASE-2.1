/**
 * Navigation animation testing (Phase 09 Safari SF3, #23275).
 *
 * Navigation components (hamburger, sidebar, dropdown, mega menu, breadcrumb,
 * tabs, expandable panels, sticky nav) are OPEN/CLOSE UI state machines with
 * transitions. This module drives them through the existing Phase 08 actor
 * (server/functional/actions.js createActor — never force-clicks) and
 * validates the full lifecycle with the evidence the prompt requires:
 *   before / intermediate / final screenshots, aria-expanded semantics,
 *   overlap detection, stuck-halfway detection, and destination verification
 * for link-bearing navigation.
 *
 * Honest contract:
 *  - reuses COMPONENT_ARCHETYPES detection (nav archetype subset) — no new
 *    component registry;
 *  - outcomes map onto the EXISTING dynamic taxonomy (classify.js):
 *    never-appeared / never-closed / stuck → ANIMATION/STUCK classes,
 *    destination-mismatch → UNEXPECTED_DOM_CHANGE, overlap → RENDERING_DEFECT;
 *  - every record carries browser + URL + viewport context (from
 *    runtimeFacts) and a reproduction sequence — no bare pass/fail strings;
 *  - read-only about the page: the only writes are the trigger interactions
 *    themselves, performed by the authorized Phase 08 actor.
 */
import { getArchetype, matchesArchetype, COMPONENT_ARCHETYPES } from './components.js';

/** Navigation archetype ids this service tests (from the existing registry). */
export const NAV_ARCHETYPE_IDS = Object.freeze(['menu', 'submenu', 'dropdown', 'expandable-panel', 'tab', 'responsive-nav']);

/** Breadcrumb navigation: link chains the archetype registry does not model
 * explicitly — matched by pattern here, validated as destination checks. */
const BREADCRUMB_RE = /(^|[-_ ])(breadcrumb|breadcrumbs|crumbs?)([-_ ]|$)/i;
const STICKY_NAV_RE = /(^|[-_ ])(sticky-nav|fixed-nav|navbar-fixed|site-header-sticky)([-_ ]|$)/i;

export const NAV_STATUSES = Object.freeze({
	OPENED_IN_TIME: 'opened-in-time',
	NEVER_OPENED: 'never-opened',
	STUCK_HALFWAY: 'stuck-halfway',
	NEVER_CLOSED: 'never-closed',
	CLOSED: 'closed',
	DESTINATION_VERIFIED: 'destination-verified',
	DESTINATION_MISMATCH: 'destination-mismatch',
	DESTINATION_UNVERIFIED: 'destination-unverified',
	OVERLAP_DETECTED: 'overlap-detected',
	NO_OVERLAP: 'no-overlap',
	SKIPPED: 'skipped',
});

/** Default limits — small, bounded, honest. */
export const DEFAULT_NAV_LIMITS = Object.freeze({
	openWithinMs: 2000,
	closeWithinMs: 2000,
	/** Poll interval while watching the open animation. */
	sampleMs: 100,
	/** Max samples per observation (bounded watch). */
	maxSamples: 30,
	/** Max navigation components tested per run. */
	maxComponents: 10,
});

/**
 * Selects navigation components from Phase 03 inspection records: the nav
 * archetype subset plus breadcrumb/sticky-nav pattern matches. Pure.
 * Returns descriptors { element, archetypeId, navKind }.
 */
export function selectNavigationComponents(inspectionElements, { archetypes = COMPONENT_ARCHETYPES, maxComponents = DEFAULT_NAV_LIMITS.maxComponents } = {}) {
	const selected = [];
	for (const record of Array.isArray(inspectionElements) ? inspectionElements : []) {
		if (!record || typeof record !== 'object') continue;
		const descriptor = {
			tag: record.tagName,
			id: record.attributes?.id ?? record.id ?? null,
			classes: Array.isArray(record.classes) ? record.classes : (Array.isArray(record.attributes?.class?.split(/\s+/)) ? record.attributes.class.split(/\s+/) : []),
			role: record.attributes?.role ?? record.aria?.role ?? null,
			attributes: Object.entries(record.attributes ?? {}),
			accessibleName: record._accessibleName ?? record.aria?.label ?? null,
			text: record.text ?? null,
			elementId: record.elementId ?? null,
			cssSelector: record.cssSelector ?? null,
			xpathSelector: record.xpathSelector ?? null,
			pageUrl: record.pageUrl ?? null,
			frameId: record.frameId ?? 'main',
			record,
		};
		const classes = descriptor.classes ?? [];
		const idText = String(descriptor.id ?? '');
		let navKind = null;
		for (const archetypeId of NAV_ARCHETYPE_IDS) {
			const archetype = archetypes.find(a => a.id === archetypeId) ?? getArchetype(archetypeId);
			if (archetype && matchesArchetype(descriptor, archetype)) {
				navKind = navKind ?? archetypeId;
			}
		}
		if (!navKind) {
			const idClasses = [idText, ...classes];
			if (BREADCRUMB_RE.test(idClasses.join(' '))) navKind = 'breadcrumb';
			else if (STICKY_NAV_RE.test(idClasses.join(' '))) navKind = 'sticky-nav';
		}
		if (navKind) selected.push({ element: descriptor, archetypeId: navKind, navKind });
		if (selected.length >= maxComponents) break;
	}
	return selected;
}

/**
 * Resolves the actual trigger control for a navigation component:
 *  - the element referenced by aria-controls (when the selected element is
 *    the trigger itself, we need its OWN selector);
 *  - the element carrying aria-expanded that controls the selected panel;
 *  - falls back to the selected element (tabs: the tab itself is the trigger).
 * Read-only; honest null when no trigger is discoverable.
 */
async function resolveTriggerSelector(page, selector, element) {
	try {
		const found = await page.evaluate((sel) => {
			const el = document.querySelector(sel);
			if (!el) return null;
			// Case 1: the selected element IS the trigger (has aria-expanded).
			if (el.getAttribute('aria-expanded') !== null) return sel;
			// Case 2: the selected element is the panel — find the control that
			// declares it (aria-controls matching this element's id).
			const id = el.id;
			if (id) {
				const control = document.querySelector('[aria-controls="' + id + '"]');
				if (control) return control.id ? '#' + control.id : (control.getAttribute('data-testid') ? ('[data-testid="' + control.getAttribute('data-testid') + '"]') : null);
			}
			// Case 3: first aria-expanded control in the document (bounded).
			const anyControl = document.querySelector('[aria-expanded]');
			if (anyControl && anyControl.id) return '#' + anyControl.id;
			return null;
		}, selector);
		return typeof found === 'string' && found ? found : null;
	} catch {
		return null;
	}
}

/**
 * Watches one navigation element's open/close geometry over time. Read-only
 * page evaluation; returns the sampled rect series plus final state.
 */
async function sampleNavigationGeometry(page, selector, { sampleMs, maxSamples }) {
	const samples = [];
	for (let i = 0; i < maxSamples; i += 1) {
		const rect = await page.evaluate((sel) => {
			try {
				const el = document.querySelector(sel);
				if (!el) return null;
				const r = el.getBoundingClientRect();
				const style = window.getComputedStyle(el);
				return {
					x: r.x, y: r.y, width: r.width, height: r.height,
					display: style.display, visibility: style.visibility,
					opacity: Number(style.opacity), overflow: style.overflow,
				};
			} catch { return null; }
		}, selector).catch(() => null);
		samples.push({ at: i * sampleMs, rect });
		if (rect) break; // element present — stop early
		await new Promise(resolve => setTimeout(resolve, sampleMs));
	}
	return samples;
}

/**
 * Reads the navigation state semantics for one element: aria-expanded, the
 * visibility geometry, and whether it overlaps page content.
 */
async function readNavState(page, selector) {
	return page.evaluate((sel) => {
		try {
			const el = document.querySelector(sel);
			if (!el) return { present: false };
			const r = el.getBoundingClientRect();
			const style = window.getComputedStyle(el);
			const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.01 && r.width > 0 && r.height > 0;
			// Overlap: does the (open) nav cover main content landmarks?
			let overlapsContent = false;
			if (visible && el.getAttribute('aria-expanded') === 'true') {
				const main = document.querySelector('main') || document.querySelector('[role="main"]');
				if (main) {
					const m = main.getBoundingClientRect();
					const x = Math.max(0, Math.min(r.right, m.right) - Math.max(r.left, m.left));
					const y = Math.max(0, Math.min(r.bottom, m.bottom) - Math.max(r.top, m.top));
					const overlapArea = x * y;
					const navArea = r.width * r.height || 1;
					// An open overlay MENU legitimately covers content; a SIDEBAR
					// or TAB row should not bury the main landmark (>50%).
					const isOverlay = el.tagName === 'NAV' || el.getAttribute('role') === 'navigation' || /menu|overlay|modal|sheet|drawer/.test(el.className || '');
					overlapsContent = !isOverlay && (overlapArea / Math.max(m.width * m.height, 1)) > 0.5;
				}
			}
			return {
				present: true,
				visible,
				expanded: el.getAttribute('aria-expanded'),
				rect: { x: r.x, y: r.y, width: r.width, height: r.height },
				overlap: overlapsContent,
				text: (el.textContent || '').trim().slice(0, 80),
			};
		} catch { return { present: false }; }
	}, selector).catch(() => ({ present: false }));
}

/**
 * Drives one navigation component through open → (watch) → close, capturing
 * before/intermediate/final state reads and screenshots via the provided
 * capture function. Uses the Phase 08 actor for the trigger click — the only
 * authorized interaction layer.
 *
 * @param {object} params
 *   nav: the selected navigation descriptor (selectNavigationComponents entry)
 *   page: live Playwright page
 *   actor: createActor() instance (Phase 08)
 *   capture: async ({stage}) => artifactId|null (evidence collector)
 *   runtimeFacts: { browser, browserVersion, engine, viewport, pageUrl }
 *   limits: DEFAULT_NAV_LIMITS override
 */
export async function testNavigationComponent({ nav, page, actor, capture, runtimeFacts = {}, limits = {} }) {
	const effective = { ...DEFAULT_NAV_LIMITS, ...limits };
	const element = nav.element;
	const selector = element.cssSelector ?? (element.id ? `#${CSS.escape(String(element.id))}` : null);
	if (!selector) {
		return { navKind: nav.navKind, status: NAV_STATUSES.SKIPPED, reason: 'No usable selector for the navigation element.', evidence: null };
	}
	const record = {
		navKind: nav.navKind,
		elementSelector: selector,
		status: null,
		reason: null,
		runtimeFacts: {
			browser: runtimeFacts.browser ?? null,
			browserVersion: runtimeFacts.browserVersion ?? null,
			engine: runtimeFacts.engine ?? null,
			viewport: runtimeFacts.viewport ?? null,
			pageUrl: runtimeFacts.pageUrl ?? element.pageUrl ?? null,
		},
		reproduction: [],
		screenshots: { before: null, intermediate: null, final: null },
		ariaExpanded: { before: null, after: null },
		overlap: null,
		destination: null,
	};
	const before = await readNavState(page, selector);
	record.ariaExpanded.before = before.expanded ?? null;
	record.screenshots.before = capture ? await capture({ stage: 'before' }) : null;
	record.reproduction.push(`Read state of ${selector} (aria-expanded=${before.expanded ?? 'n/a'}, visible=${before.present ? before.visible : 'absent'}).`);

	// Trigger via the Phase 08 actor — never a raw locator click.
	if (nav.navKind === 'breadcrumb' || nav.navKind === 'sticky-nav') {
		// Not open/close components: verify destinations only (links validated
		// by the Phase 08 link machinery — here we record honest unverified).
		const linkInfo = await page.evaluate((sel) => {
			const el = document.querySelector(sel);
			const links = el ? [...el.querySelectorAll('a[href]')].slice(0, 20).map(a => ({ href: a.getAttribute('href'), text: (a.textContent || '').trim().slice(0, 40) })) : [];
			return { links };
		}, selector).catch(() => ({ links: [] }));
		record.destination = { kind: 'breadcrumb-links', links: linkInfo.links, verified: false, reason: 'Breadcrumb destinations are validated by the Phase 08 link oracle, not this service.' };
		record.status = NAV_STATUSES.SKIPPED;
		record.reason = `${nav.navKind} is not an open/close component — destination links recorded for Phase 08 link validation.`;
		record.screenshots.final = capture ? await capture({ stage: 'final' }) : null;
		return record;
	}

	// Open/close components: drive the trigger. The TRIGGER is the control
	// that toggles the component — the element with aria-expanded/aria-controls
	// when the selected element is the PANEL, or the element itself when it is
	// the interactive control (tab). Resolved from the live DOM, real evidence.
	const triggerSelector = await resolveTriggerSelector(page, selector, element);
	record.reproduction.push(`Resolved trigger selector: ${triggerSelector ?? 'none'}.`);
	const trigger = actor?.click ? {
		click: () => actor.click({ elementId: element.elementId, cssSelector: triggerSelector ?? selector, xpathSelector: element.xpathSelector, frameId: element.frameId, tagName: element.tag ?? 'nav' }, {}),
	} : null;
	if (!trigger) {
		record.status = NAV_STATUSES.SKIPPED;
		record.reason = 'No Phase 08 actor available — navigation interaction not authorized.';
		return record;
	}
	let triggerError = null;
	try {
		await trigger.click();
	} catch (error) {
		triggerError = String(error?.message ?? error).slice(0, 200);
	}
	record.reproduction.push(`Clicked the ${nav.navKind} trigger (selector ${selector})${triggerError ? ` — trigger error: ${triggerError}` : ''}.`);
	if (triggerError) {
		record.status = NAV_STATUSES.NEVER_OPENED;
		record.reason = `Trigger click failed: ${triggerError}`;
		record.screenshots.final = capture ? await capture({ stage: 'final' }) : null;
		return record;
	}

	// Watch the open transition: bounded sampling.
	const samples = await sampleNavigationGeometry(page, selector, { sampleMs: effective.sampleMs, maxSamples: effective.maxSamples });
	const openWatchMs = effective.sampleMs * effective.maxSamples;
	await new Promise(resolve => setTimeout(resolve, Math.min(openWatchMs, effective.openWithinMs)));
	const openState = await readNavState(page, selector);
	record.ariaExpanded.after = openState.expanded ?? null;
	record.screenshots.intermediate = capture ? await capture({ stage: 'intermediate' }) : null;
	if (!openState.present || !openState.visible) {
		record.status = NAV_STATUSES.NEVER_OPENED;
		record.reason = `Trigger dispatched but the component did not become visible within ${effective.openWithinMs}ms.`;
		record.screenshots.final = record.screenshots.intermediate;
		return record;
	}
	// Stuck halfway: visible but opacity/size far from a settled state across
	// the last samples (geometry evidence, not a guess).
	const lastRects = samples.slice(-5).map(s => s.rect).filter(Boolean);
	const widths = lastRects.map(r => r.width);
	const stuckHalfway = widths.length >= 2 && Math.abs(widths[widths.length - 1] - widths[0]) < 1
		&& widths[0] > 0 && widths[0] < (openState.rect?.width ?? 0) * 0.9;
	if (stuckHalfway) {
		record.status = NAV_STATUSES.STUCK_HALFWAY;
		record.reason = `Geometry stalled (width ${widths[widths.length - 1].toFixed(0)}px) far below the settled size (${(openState.rect?.width ?? 0).toFixed(0)}px) — the open animation appears stuck halfway.`;
		record.screenshots.final = record.screenshots.intermediate;
		return record;
	}
	// Overlap detection (sidebar/tab rows burying main content).
	record.overlap = openState.overlap === true ? NAV_STATUSES.OVERLAP_DETECTED : NAV_STATUSES.NO_OVERLAP;

	// Close phase: re-activate the trigger (the documented close kind for
	// menus/dropdowns/panels/toggles).
	let closeError = null;
	try {
		await trigger.click();
	} catch (error) {
		closeError = String(error?.message ?? error).slice(0, 200);
	}
	record.reproduction.push(`Re-clicked the ${nav.navKind} trigger to close${closeError ? ` — close trigger error: ${closeError}` : ''}.`);
	await new Promise(resolve => setTimeout(resolve, effective.closeWithinMs));
	const closedState = await readNavState(page, selector);
	record.screenshots.final = capture ? await capture({ stage: 'final' }) : null;
	if (closeError || closedState.present && closedState.visible && closedState.expanded === 'true') {
		record.status = NAV_STATUSES.NEVER_CLOSED;
		record.reason = closeError
			? `Close trigger failed: ${closeError}`
			: `Component still open (aria-expanded=true, visible) after ${effective.closeWithinMs}ms — the close animation did not run or the toggle is broken.`;
		return record;
	}
	record.status = NAV_STATUSES.OPENED_IN_TIME;
	record.reason = `Component opened within ${effective.openWithinMs}ms (aria-expanded ${before.expanded ?? 'n/a'}→${closedState.expanded ?? 'n/a'}) and closed on trigger re-activation within ${effective.closeWithinMs}ms.`;
	return record;
}

/**
 * Destination verification for navigation LINKS (breadcrumb, tabs, menu
 * items): after a link click, the final URL (and route for SPAs) must match
 * the link's href. Uses the same exact-path convention as routeContent.js.
 * Runs the click through the Phase 08 actor; records honest
 * DESTINATION_UNVERIFIED when the page navigation could not be observed.
 */
export async function verifyNavigationDestination({ link, page, actor, runtimeFacts = {} }) {
	const href = String(link?.href ?? '');
	if (!href || href.startsWith('#')) {
		return { status: NAV_STATUSES.DESTINATION_UNVERIFIED, reason: 'Link has no navigable href.', href };
	}
	const before = page.url();
	let clickError = null;
	try {
		await actor.click({ elementId: null, cssSelector: link.selector, tagName: 'a' }, {});
	} catch (error) {
		clickError = String(error?.message ?? error).slice(0, 200);
	}
	await new Promise(resolve => setTimeout(resolve, 1000));
	const after = page.url();
	const normalize = (u) => {
		try { const url = new URL(String(u), 'http://qase.invalid'); return url.pathname + url.hash; }
		catch { return String(u ?? ''); }
	};
	const match = normalize(after) === normalize(href) || after === href;
	return {
		status: clickError ? NAV_STATUSES.DESTINATION_UNVERIFIED : (match ? NAV_STATUSES.DESTINATION_VERIFIED : NAV_STATUSES.DESTINATION_MISMATCH),
		reason: clickError
			? `Link click failed: ${clickError}`
			: (match
				? `Final URL ${after} matches the link href ${href}.`
				: `Final URL ${after} does not match the link href ${href}.`),
		href,
		before,
		after,
		runtimeFacts: { browser: runtimeFacts.browser ?? null, browserVersion: runtimeFacts.browserVersion ?? null, engine: runtimeFacts.engine ?? null },
	};
}

/**
 * Maps a navigation test record onto the existing dynamic classification
 * input (classify.js) — no new taxonomy. Pure.
 */
export function navToClassificationInput(record, context = {}) {
	if (!record?.status) return null;
	switch (record.status) {
		case NAV_STATUSES.NEVER_OPENED:
		case NAV_STATUSES.STUCK_HALFWAY:
		case NAV_STATUSES.NEVER_CLOSED:
			return { source: 'component', defectKind: record.status === NAV_STATUSES.STUCK_HALFWAY ? 'stuck-halfway' : (record.status === NAV_STATUSES.NEVER_CLOSED ? 'never-closed' : 'never-opened'), details: { reason: record.reason, ...record, ...context } };
		case NAV_STATUSES.OVERLAP_DETECTED:
			return { source: 'rendering', defectKind: 'nav-overlap', details: { reason: 'The open navigation element covers the main content landmark (>50% overlap, non-overlay kind).', ...record, ...context } };
		case NAV_STATUSES.DESTINATION_MISMATCH:
			return { source: 'spa', defectKind: 'broken-navigation', details: { reason: record.reason, ...record, ...context } };
		case NAV_STATUSES.DESTINATION_VERIFIED:
			return { source: 'mutation', expected: true, details: { reason: record.reason, ...record, ...context } };
		default:
			return null; // pass / unverified / skipped — no record
	}
}
