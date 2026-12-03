/**
 * Animation checks that need no AI:
 *
 * - Stuck loaders: a spinner, skeleton, progress bar or aria-busy region that
 *   is still showing well after the page has loaded and gone quiet.
 * - Invisible click blockers: a transparent layer (a closed menu's backdrop,
 *   a faded-out dialog, a leftover overlay) that sits on top of real controls
 *   and swallows their clicks. Checked on load and after a menu closes.
 */
import { candidate } from '../findings.js';

export const ANIMATION_FIX = {
	stuck_loader: 'Make sure every loading state ends: hide the spinner/skeleton when the request finishes AND when it fails or times out, and clear aria-busy. Check for a rejected promise or an error that skips the code that hides it.',
	invisible_click_blocker: 'Remove the overlay from the layout when it is hidden (display: none, or pointer-events: none while invisible, or unmount it) instead of only fading it to opacity 0. Closed menus and dialogs must not leave a backdrop over the page.'
};

/** Visible loading indicators on the page now. */
export async function visibleLoaders(page) {
	return page.evaluate(() => {
		const pattern = /(^|[\s_-])(spin|spinner|loader|loading|skeleton|shimmer|progress)([\s_-]|$)/i;
		const out = [];
		const describe = element => element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map(name => `.${name}`).join('')}`;
		const shown = element => {
			const rect = element.getBoundingClientRect();
			if (rect.width < 8 || rect.height < 4) return false;
			for (let node = element; node; node = node.parentElement) {
				const style = getComputedStyle(node);
				if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) < 0.05) return false;
			}
			return rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight * 3;
		};
		for (const element of document.querySelectorAll('[aria-busy="true"], [role="progressbar"], [class], [id]')) {
			if (out.length >= 12) break;
			const name = `${element.id} ${element.className?.baseVal ?? element.className}`;
			const busy = element.getAttribute('aria-busy') === 'true';
			const indeterminate = element.getAttribute('role') === 'progressbar' && !element.hasAttribute('aria-valuenow');
			if (!busy && !indeterminate && !pattern.test(name)) continue;
			// A determinate progress bar or a "loading" class on a finished element with real content is not a loader.
			if (!busy && !indeterminate && (element.textContent ?? '').trim().length > 80) continue;
			if (!shown(element)) continue;
			// Only the outermost loader of a nested group.
			if (out.some(item => item.element.contains(element))) continue;
			out.push({ element, selector: describe(element), label: (element.getAttribute('aria-label') || element.textContent || '').trim().slice(0, 60), busy });
		}
		return out.map(({ selector, label, busy }) => ({ selector, label, busy }));
	}).catch(() => []);
}

/**
 * Loaders still showing after the page settled. Waits only when one is showing,
 * so pages without loaders cost nothing.
 */
export async function checkStuckLoaders(page, { url, viewport, waitMs = 7000, pollMs = 500 }) {
	const first = await visibleLoaders(page);
	if (!first.length) return [];
	// Poll instead of waiting the full time: most loaders finish in a second or two.
	const deadline = Date.now() + waitMs;
	let stuck = first;
	while (Date.now() < deadline) {
		await page.waitForTimeout(Math.min(pollMs, deadline - Date.now())).catch(() => {});
		const now = await visibleLoaders(page);
		stuck = now.filter(item => stuck.some(before => before.selector === item.selector));
		if (!stuck.length) return [];
	}
	return stuck.slice(0, 3).map(item => candidate({
		detector: 'motion.stuck_loader', category: 'animation', severity: 'medium', confidence: 0.75, url, viewport, selector: item.selector,
		title: `Loading indicator never finishes (${item.selector})`,
		actual: `${item.busy ? 'A region marked aria-busy' : 'A loading indicator'} (${item.selector}${item.label ? `, "${item.label}"` : ''}) was still showing ${Math.round(waitMs / 1000)} seconds after the page loaded and the network went quiet.`,
		expected: 'Loading indicators disappear once the content has loaded, or show an error if it failed.',
		steps: [`Open ${url} at the ${viewport} viewport`, `Wait ${Math.round(waitMs / 1000)} seconds`, `The loader ${item.selector} is still visible`],
		fix: ANIMATION_FIX.stuck_loader, data: { key: `stuck_loader:${item.selector}` }
	}));
}

/**
 * Controls on screen whose centre is covered by an invisible layer.
 * Returns [{ blocker, blocked: [labels] }], one entry per blocking layer.
 */
export async function findClickBlockers(page) {
	return page.evaluate(() => {
		const describe = element => element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}${[...element.classList].slice(0, 2).map(name => `.${name}`).join('')}`;
		const effectiveOpacity = element => { let value = 1; for (let node = element; node && node !== document.documentElement; node = node.parentElement) value *= Number(getComputedStyle(node).opacity); return value; };
		const paints = element => {
			const style = getComputedStyle(element);
			const background = style.backgroundColor;
			const transparent = !background || background === 'transparent' || /rgba\([^)]*,\s*0\)$/.test(background);
			return !transparent || style.backgroundImage !== 'none' || style.boxShadow !== 'none' || (element.textContent ?? '').trim().length > 0 || element.querySelector('img,svg,video,canvas');
		};
		const controls = [...document.querySelectorAll('a[href], button, [role="button"], input:not([type="hidden"]), select, textarea, summary')]
			.filter(element => {
				const rect = element.getBoundingClientRect();
				const style = getComputedStyle(element);
				return rect.width >= 8 && rect.height >= 8 && rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth
					&& style.visibility !== 'hidden' && style.display !== 'none' && style.pointerEvents !== 'none' && effectiveOpacity(element) > 0.2;
			})
			.slice(0, 60);
		const blockers = new Map();
		for (const control of controls) {
			const rect = control.getBoundingClientRect();
			const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
			if (!top || top === control || control.contains(top) || top.contains(control)) continue;
			// The covering layer is invisible: faded out, or a transparent box with nothing drawn.
			const invisible = effectiveOpacity(top) < 0.05 || !paints(top);
			if (!invisible) continue;
			const area = top.getBoundingClientRect();
			if (area.width * area.height < rect.width * rect.height) continue;
			const key = describe(top);
			if (!blockers.has(key)) blockers.set(key, []);
			blockers.get(key).push((control.getAttribute('aria-label') || control.textContent || control.getAttribute('name') || describe(control)).trim().replace(/\s+/g, ' ').slice(0, 40));
		}
		return [...blockers].map(([blocker, blocked]) => ({ blocker, blocked }));
	}).catch(() => []);
}

/** A finding for each invisible layer that blocks controls; `after` names what left it there. */
export function clickBlockerCandidates(blockers, { url, viewport, after, baseline = [] }) {
	const known = new Set(baseline.map(item => item.blocker));
	return blockers.filter(item => !known.has(item.blocker) && item.blocked.length).slice(0, 2).map(item => candidate({
		detector: 'motion.invisible_click_blocker', category: 'animation', severity: item.blocked.length >= 3 ? 'high' : 'medium', confidence: 0.8, url, viewport, selector: item.blocker,
		title: after ? `After closing "${after}", an invisible layer blocks clicks` : `An invisible layer blocks clicks on ${item.blocked.length} control${item.blocked.length === 1 ? '' : 's'}`,
		actual: `${item.blocker} is invisible but sits on top of ${item.blocked.slice(0, 5).map(label => `"${label}"`).join(', ')}${item.blocked.length > 5 ? ` and ${item.blocked.length - 5} more` : ''}, so clicks on them hit the layer instead.`,
		expected: 'Hidden menus, backdrops and overlays never catch clicks meant for the page.',
		steps: [`Open ${url} at the ${viewport} viewport`, ...(after ? [`Open "${after}"`, 'Close it (Escape)'] : []), `Click "${item.blocked[0]}": the click does not reach it`],
		fix: ANIMATION_FIX.invisible_click_blocker, data: { key: `invisible_click_blocker:${item.blocker}` }
	}));
}
