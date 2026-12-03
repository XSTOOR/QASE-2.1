/**
 * DOM change detection around one action: snapshot the page before a control
 * is clicked, after its panel opens and after it closes, and report changes
 * the action should not have caused.
 *
 * - An overlay (menu, dialog, popover) that opens on top of the page must not
 *   move the content under it: the classic case is a scrollbar removed by
 *   overflow:hidden that jumps the whole page sideways.
 * - Opening a panel must not make unrelated content disappear.
 * - Closing it must return the page as it was: same scroll position, same
 *   values in form fields, same content.
 *
 * In-flow panels (accordions) push content down by design, so movement is only
 * judged for overlays.
 */
import { candidate } from '../findings.js';

export const DOM_CHANGE_FIX = {
	page_shift_on_open: 'Keep the page still when an overlay opens: if you lock scrolling with overflow:hidden, reserve the scrollbar space (scrollbar-gutter: stable, or padding-right equal to the scrollbar width) and do not change the layout of content under the overlay.',
	content_lost_on_open: 'Opening a menu or dialog must only add content. Check the open handler for code that re-renders, hides or replaces unrelated parts of the page.',
	state_lost_after_close: 'Restore the page when the overlay closes: keep the scroll position (do not scroll to top), keep what the user typed in form fields, and do not re-render the page underneath.'
};

/**
 * Visible landmarks of the page outside `exclude` (selectors): headings, text,
 * links, buttons, images and form fields, with position and field values.
 */
export async function snapshotPage(page, { exclude = [] } = {}) {
	return page.evaluate(excluded => {
		const skip = excluded.flatMap(selector => { try { return [...document.querySelectorAll(selector)]; } catch { return []; } });
		const outside = element => !skip.some(node => node === element || node.contains(element) || element.contains(node));
		const keyOf = element => {
			const text = (element.getAttribute('aria-label') || element.textContent || element.getAttribute('alt') || element.getAttribute('name') || element.getAttribute('src') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
			return `${element.tagName.toLowerCase()}|${element.id || ''}|${text}`;
		};
		const items = [];
		const seen = new Map();
		for (const element of document.querySelectorAll('h1, h2, h3, p, a[href], button, img, li, label, input:not([type="hidden"]), textarea, select')) {
			if (items.length >= 220) break;
			if (!outside(element)) continue;
			const rect = element.getBoundingClientRect();
			if (rect.width < 2 || rect.height < 2) continue;
			const visible = element.checkVisibility ? element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) : getComputedStyle(element).visibility !== 'hidden';
			if (!visible) continue;
			let key = keyOf(element);
			const count = (seen.get(key) ?? 0) + 1;
			seen.set(key, count);
			if (count > 1) key = `${key}#${count}`;
			const field = ['INPUT', 'TEXTAREA', 'SELECT'].includes(element.tagName) ? (element.type === 'checkbox' || element.type === 'radio' ? String(element.checked) : String(element.value ?? '')) : undefined;
			items.push({ key, x: Math.round(rect.left + scrollX), y: Math.round(rect.top + scrollY), ...(field !== undefined ? { field } : {}) });
		}
		return { items, scrollX: Math.round(scrollX), scrollY: Math.round(scrollY), width: document.documentElement.clientWidth };
	}, exclude).catch(() => undefined);
}

/** What changed between two snapshots, ignoring keys in `ignore`. */
export function diffSnapshots(before, after) {
	if (!before || !after) return undefined;
	const now = new Map(after.items.map(item => [item.key, item]));
	const removed = [];
	const shifted = [];
	const fieldsChanged = [];
	for (const item of before.items) {
		const match = now.get(item.key);
		if (!match) { removed.push(item.key); continue; }
		const dx = match.x - item.x;
		const dy = match.y - item.y;
		if (Math.abs(dx) >= 6 || Math.abs(dy) >= 6) shifted.push({ key: item.key, dx, dy });
		if (item.field !== undefined && match.field !== item.field) fieldsChanged.push(item.key);
	}
	return { removed, shifted, fieldsChanged, scrollJump: after.scrollY - before.scrollY, widthChange: after.width - before.width, compared: before.items.length };
}

const label = key => {
	const [tag, id, text] = key.split('|');
	return text ? `${tag} "${text.replace(/#\d+$/, '')}"` : `${tag}${id ? `#${id}` : ''}`;
};

/** Findings for an overlay that just opened (`diff` = before vs open). */
export function openChangeCandidates(diff, { overlay, modal = false, trigger, base }) {
	if (!diff || diff.compared < 5) return [];
	const out = [];
	// Most of the page moved the same way: the layout under the overlay jumped.
	if (overlay && diff.shifted.length >= Math.max(5, diff.compared * 0.5)) {
		const dx = median(diff.shifted.map(item => item.dx));
		const dy = median(diff.shifted.map(item => item.dy));
		if (Math.abs(dx) >= 6 || Math.abs(dy) >= 6) out.push(candidate({ ...base, detector: 'dom.page_shift_on_open', category: 'layout', severity: 'low', confidence: 0.75,
			title: `Opening "${trigger}" shifts the page underneath`,
			actual: `When the overlay opened, ${diff.shifted.length} of ${diff.compared} elements under it moved by about ${Math.abs(dx) >= 6 ? `${dx}px sideways` : ''}${Math.abs(dx) >= 6 && Math.abs(dy) >= 6 ? ' and ' : ''}${Math.abs(dy) >= 6 ? `${dy}px vertically` : ''}${diff.widthChange ? ` (the page width changed by ${diff.widthChange}px, usually a scrollbar removed)` : ''}.`,
			expected: 'The page under a menu or dialog stays still while it is open.', fix: DOM_CHANGE_FIX.page_shift_on_open, data: { key: `page_shift_on_open:${trigger}` } }));
	}
	// A modal dialog or full-screen menu may hide the page behind it on purpose.
	if (!modal && diff.removed.length >= 3 && diff.removed.length >= diff.compared * 0.1) {
		out.push(candidate({ ...base, detector: 'dom.content_lost_on_open', category: 'functional', severity: 'medium', confidence: 0.65,
			title: `Opening "${trigger}" makes other content disappear`,
			actual: `${diff.removed.length} element(s) outside the panel disappeared when it opened, for example ${diff.removed.slice(0, 3).map(label).join(', ')}.`,
			expected: 'Opening a panel adds content without removing unrelated parts of the page.', fix: DOM_CHANGE_FIX.content_lost_on_open, data: { key: `content_lost_on_open:${trigger}` } }));
	}
	return out;
}

/** Findings for the page after the panel closed again (`diff` = before vs closed). */
export function closeChangeCandidates(diff, { trigger, base }) {
	if (!diff || diff.compared < 5) return [];
	const problems = [];
	if (Math.abs(diff.scrollJump) >= 200) problems.push(`the page scrolled ${diff.scrollJump > 0 ? 'down' : 'up'} by ${Math.abs(diff.scrollJump)}px`);
	if (diff.fieldsChanged.length) problems.push(`${diff.fieldsChanged.length} form field(s) lost their value (${diff.fieldsChanged.slice(0, 3).map(label).join(', ')})`);
	if (diff.removed.length >= 3 && diff.removed.length >= diff.compared * 0.1) problems.push(`${diff.removed.length} element(s) are gone (${diff.removed.slice(0, 3).map(label).join(', ')})`);
	if (!problems.length) return [];
	return [candidate({ ...base, detector: 'dom.state_lost_after_close', category: 'functional', severity: diff.fieldsChanged.length ? 'medium' : 'low', confidence: 0.7,
		title: `Closing "${trigger}" does not restore the page`,
		actual: `After opening and closing it, ${problems.join('; ')}.`,
		expected: 'Closing a menu or dialog returns the page exactly as it was.', fix: DOM_CHANGE_FIX.state_lost_after_close, data: { key: `state_lost_after_close:${trigger}` } })];
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
}
