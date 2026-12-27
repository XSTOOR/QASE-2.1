/**
 * Interaction and animation detectors.
 *
 * For each toggle-like control (menus, dropdowns, accordions, tabs, dialogs,
 * hamburger buttons) the detector clicks it inside the read-only interaction
 * window and measures what really happens:
 *   - does anything change at all (dead controls)?
 *   - where does the opened UI end up: off-screen, behind other content,
 *     clipped by a container, never finishing its animation?
 *   - how does it animate: duration, animated layout properties, dropped frames?
 *   - can it be closed again with Escape / a second click; does focus move?
 * Desktop navigation submenus are also hovered to catch menus that close
 * before the pointer reaches them. A reduced-motion pass checks that motion
 * is reduced when the user asks for it.
 */
import { checkStuckLoaders, findClickBlockers, clickBlockerCandidates } from './animation.js';
import { snapshotPage, diffSnapshots, openChangeCandidates, closeChangeCandidates } from './domChange.js';
import { candidate } from '../findings.js';
import { domHealth, DOM_FIX } from './dom.js';
import { dialogOpener, waitForLateDialog } from '../lateDialog.js';
import { revealInLayout } from '../viewportAlign.js';

// Sign-in-with buttons hand off to another site; QASE blocks that navigation, so
// their spinner/loading state is a harness artifact, not an animation to grade.
const HANDOFF = /\b(continue|sign ?in|log ?in|sign ?up|register) with\b|\b(google|github|gitlab|apple|microsoft|facebook|linkedin|twitter|okta|sso|saml|oauth)\b/i;
const SPINNER = /spin|spinner|loader|loading|progress|skeleton|shimmer|pulse/i;

const DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|cancel (?:my )?(?:subscription|account|order)|pay|purchase|buy|checkout|place order|confirm|submit|send|transfer|book now|reset)\b/i;

export const MOTION_FIX = {
	dead_control: 'Wire the control to its handler (check for a JavaScript error, a missing event listener, or a click swallowed by an overlay), or render it as non-interactive if it has no action.',
	expanded_without_content: 'Make the control reveal the element referenced by aria-controls, and keep aria-expanded in sync with the real state.',
	aria_expanded_stale: 'Update aria-expanded (true/false) on the toggle whenever the controlled panel opens or closes.',
	opens_offscreen: 'Constrain the panel to the viewport: position it relative to the trigger with collision detection (flip/shift), use max-width: 100vw and check right-aligned menus on small screens.',
	opens_behind: 'Give the opened panel a stacking context above the page content (z-index on the positioned ancestor, avoid transform/overflow on parents that trap it) or render it in a portal at the end of <body>.',
	clipped_by_container: 'An ancestor with overflow: hidden cuts the panel off. Render the panel outside that container (portal), or remove overflow clipping from the ancestor.',
	animation_unfinished: 'Ensure the transition/animation ends in the final visible state (opacity: 1, transform: none). Check that transitionend handlers run and that classes are applied after the element is displayed.',
	slow_animation: 'Keep UI feedback animations short (150–300 ms for menus, under 500 ms for larger panels). Long animations make the interface feel unresponsive.',
	layout_animation: 'Animate transform and opacity instead of width/height/top/left/margin, which force layout on every frame and stutter on slower devices.',
	janky_animation: 'Reduce main-thread work during the animation (avoid layout-property animation, heavy scripts or large repaints); prefer transform/opacity with will-change on the animated element.',
	escape_does_not_close: 'Close menus and dialogs on Escape and return focus to the trigger (WAI-ARIA Authoring Practices).',
	focus_not_moved: 'Move focus into a dialog when it opens (first focusable element or the dialog itself) and trap focus until it closes.',
	scrollbar_shift: 'When locking body scroll for an overlay, compensate for the removed scrollbar (scrollbar-gutter: stable or padding-right equal to the scrollbar width).',
	submenu_hover_gap: 'Remove the gap between the menu item and its submenu, add a short close delay, or use a hover "safe triangle" so the submenu stays open while the pointer travels to it.',
	reduced_motion_ignored: 'Respect prefers-reduced-motion: wrap non-essential motion in @media (prefers-reduced-motion: no-preference) or shorten/disable it under reduce.',
	infinite_animation: 'Stop decorative infinite animations after a few cycles, or provide a pause control (WCAG 2.2.2) and honour reduced motion.'
};

/** Marks and returns toggle-like controls in priority order. */
async function findTriggers(page, limit, target, verifyOnly = false) {
	return page.evaluate(({ limit, destructive, handoff, target, verifyOnly }) => {
		const destructiveRe = new RegExp(destructive, 'i');
		const handoffRe = new RegExp(handoff, 'i');
		const visible = element => {
			const r = element.getBoundingClientRect();
			const s = getComputedStyle(element);
			return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05 && (target || r.bottom > 0) && r.top < document.documentElement.scrollHeight;
		};
		const name = element => String(element.getAttribute('aria-label') || element.innerText || element.title || '').replace(/\s+/g, ' ').trim();
		const pool = new Map();
		const score = (element, value) => { if (!pool.has(element) || pool.get(element) < value) pool.set(element, value); };
		for (const element of document.querySelectorAll('[aria-expanded],[aria-haspopup]:not([aria-haspopup=false])')) score(element, 10);
		for (const element of document.querySelectorAll('summary,[role=tab],[data-toggle],[data-bs-toggle],[data-toggle-target],[aria-controls]')) score(element, 8);
		for (const element of document.querySelectorAll('button,[role=button]')) {
			const text = name(element).slice(0, 60) + ' ' + (element.className?.toString?.() ?? '') + ' ' + (element.id ?? '');
			if (/menu|nav|hamburger|burger|toggle|more|options|filter|sort|expand|collapse|show|open|close|dropdown|accordion|faq|tab|☰|⋮|…/i.test(text)) score(element, 6);
			else if (!element.closest('form')) score(element, 3);
		}
		const out = [];
		// The limit selects the original plan. A later lookup must also see
		// duplicates and shifted matches beyond the last planned position.
		let match;
		if (!target) for (const marked of document.querySelectorAll('[data-qase-trigger]')) marked.removeAttribute('data-qase-trigger');
		for (const [element, value] of [...pool].sort((a, b) => b[1] - a[1])) {
			if (!target && out.length >= limit) break;
			const tag = element.tagName.toLowerCase();
			const fullName = name(element);
			if (target && (tag !== target.tag || fullName !== target.fullName)) continue;
			if (!visible(element)) continue;
			if ((element.form || element.closest('form')) && (element.type === 'submit' || element.type === 'reset' || element.matches('form button:not([type])'))) continue;
			if (element.tagName === 'A' && element.getAttribute('href') && !element.getAttribute('href').startsWith('#') && !element.hasAttribute('aria-expanded') && !element.hasAttribute('aria-haspopup')) continue;
			if (destructiveRe.test(fullName)) continue;
			if (handoffRe.test(fullName) || element.closest('a[target=_blank]')) continue;
			if (element.disabled || element.getAttribute('aria-disabled') === 'true') continue;
			const id = target?.id ?? `t${out.length}`;
			const selector = element.id ? `#${element.id}` : `${tag}${element.className && typeof element.className === 'string' && element.className.trim() ? '.' + element.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;
			const scope = element.parentElement?.closest('[id]')?.id ?? null;
			const state = ['role', 'type', 'href', 'aria-selected', 'aria-pressed', 'aria-haspopup', 'popovertarget',
				'data-toggle', 'data-bs-toggle', 'data-toggle-target', 'data-bs-target', 'form', 'formaction'].map(attr => element.getAttribute(attr));
			const item = { id, label: fullName.slice(0, 60) || tag, fullName, tag, expanded: element.getAttribute('aria-expanded'),
				controls: element.getAttribute('aria-controls'), priority: value, selector, scope, state };
			if (target) {
				if (JSON.stringify(item) !== JSON.stringify(target)) continue;
				if (match) return [];
				match = element;
			} else element.setAttribute('data-qase-trigger', id);
			out.push(item);
		}
		if (match) {
			const markers = document.querySelectorAll(`[data-qase-trigger="${target.id}"]`);
			if (verifyOnly) {
				if (markers.length !== 1 || markers[0] !== match || window.__qaseInteraction?.trigger !== match) return [];
			} else if (markers.length !== 1 || markers[0] !== match) {
				for (const el of markers) el.removeAttribute('data-qase-trigger');
				match.setAttribute('data-qase-trigger', target.id);
			}
		}
		return out;
	}, { limit, target, verifyOnly, destructive: DESTRUCTIVE.source, handoff: HANDOFF.source }).catch(() => []);
}

/** Records the pre-interaction state inside the page. */
async function arm(page, id, readOnlyPublic = false, following = false) {
	return page.evaluate(({ id, readOnlyPublic, following }) => {
		const trigger = document.querySelector(`[data-qase-trigger="${id}"]`);
		if (!trigger) return false;
		const visibleNow = new WeakSet();
		const positions = [];
		for (const element of document.body.querySelectorAll('*')) {
			const r = element.getBoundingClientRect();
			if (r.width > 0 && r.height > 0 && getComputedStyle(element).visibility !== 'hidden') {
				visibleNow.add(element);
				if (positions.length < 250 && r.top >= 0 && r.top < innerHeight && element.children.length === 0 && !trigger?.contains(element)) positions.push({ element, top: r.top, left: r.left });
			}
		}
		const record = { trigger, visibleNow, positions, mutations: 0, events: [], frames: [], url: location.href, scrollWidth: document.documentElement.clientWidth, start: performance.now() };
		// Some FAQ rows have no ID or expanded attribute. Only consider a
		// standalone question button paired with an existing, text-only answer.
		// Keep the answer in memory for comparison, never in the report.
		const row = trigger.parentElement;
		const answer = trigger.nextElementSibling;
		if (readOnlyPublic && row?.matches('.faq-item,.accordion-item,[data-faq],[data-accordion-item]')
			&& answer?.matches('p,div,section')) {
			const stateOf = (trigger, row, answer) => {
				if (!trigger.isConnected || trigger.parentElement !== row || trigger.nextElementSibling !== answer
					|| row.children.length !== 2 || !trigger.matches('button[type="button"]') || trigger.form
					|| trigger.closest('form,a,[contenteditable]') || trigger.matches('[form],[formaction],[aria-haspopup],[popovertarget],[command],[data-action]')
					|| !trigger.innerText.trim() || !answer.textContent.trim() || answer.childElementCount
					|| answer.matches('[tabindex],[contenteditable],[onclick]')) return;
				const rect = answer.getBoundingClientRect();
				const style = getComputedStyle(answer);
				const open = rect.width > 0 && rect.height > 0 && style.visibility === 'visible' && Number(style.opacity) > 0.05;
				if (!open && style.display !== 'none' && !answer.hidden) return;
				if (trigger.matches('[aria-expanded],[aria-controls]') || answer.hasAttribute('role')) {
					if (!trigger.id || !answer.id || trigger.getAttribute('aria-controls') !== answer.id
						|| trigger.getAttribute('aria-expanded') !== String(open) || answer.getAttribute('role') !== 'region'
						|| answer.getAttribute('aria-labelledby') !== trigger.id
						|| [trigger, answer].some(el => document.querySelectorAll('#' + CSS.escape(el.id)).length !== 1)) return;
				}
				const identity = JSON.stringify([row.id, row.getAttribute('data-faq'), trigger.innerText.trim(),
					answer.tagName, answer.id, answer.textContent.trim()]);
				return { identity, open };
			};
			record.faqState = () => stateOf(trigger, row, answer);
			// Keep the original nodes and answer states in this document only.
			// Later rows must still be untouched, closed siblings of this question.
			record.siblings = following ? window.__qaseFaqSequence?.siblings : new Map();
			if (!following && row.parentElement.childElementCount <= 100 && record.faqState()) {
				for (const sibling of row.parentElement.children) {
					const button = sibling.firstElementChild;
					const panel = button?.nextElementSibling;
					if (!sibling.matches('.faq-item,.accordion-item,[data-faq],[data-accordion-item]')
						|| !panel?.matches('p,div,section')) continue;
					const state = stateOf(button, sibling, panel);
					if (state && !state.open) record.siblings.set(button, { panel, sibling, group: row.parentElement, identity: state.identity });
				}
			}
			record.canFollow = button => {
				const saved = record.siblings?.get(button);
				const sibling = button?.parentElement;
				if (!saved || sibling !== saved.sibling || sibling?.parentElement !== saved.group || saved.group !== row.parentElement
					|| document.querySelector('dialog[open],[aria-modal=true],:popover-open')) return false;
				const state = stateOf(button, sibling, saved.panel);
				return state && !state.open && state.identity === saved.identity;
			};
		}
		delete window.__qaseFaqSequence;
		if (following && !record.canFollow?.(trigger)) return false;
		// Time the response of the panel this control actually opens. A progress
		// bar or a looping illustration may run for seconds after the UI is ready.
		const panelIds = (trigger?.getAttribute('aria-controls') || trigger?.getAttribute('popovertarget') || '').split(/\s+/).filter(Boolean);
		const panels = () => panelIds.map(key => document.getElementById(key)).filter(Boolean);
		const displayed = element => {
			const r = element.getBoundingClientRect();
			if (!r.width || !r.height || r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) return false;
			for (let node = element; node; node = node.parentElement) {
				const s = getComputedStyle(node);
				if (s.visibility === 'hidden' || Number(s.opacity) < 0.05) return false;
			}
			return true;
		};
		// Only allow a second timing sample for an identified public disclosure.
		// Recheck the exact panel and its purpose on both sides of the click.
		const standalone = readOnlyPublic && trigger.matches('button[type="button"]') && !trigger.form
			&& !trigger.closest('form,a,[contenteditable]') && !trigger.matches('[form],[formaction],[data-action],[command]');
		const panel = standalone && panelIds.length === 1 && trigger.id && panels()[0];
		if (panel && trigger.getAttribute('aria-controls') === panel.id && !displayed(panel)
			&& trigger.getAttribute('aria-expanded') === 'false') {
			const identify = open => {
				if (panels()[0] !== panel || trigger.getAttribute('aria-expanded') !== String(open)
					|| displayed(panel) !== open || trigger.form || trigger.closest('form,a,[contenteditable]')
					|| trigger.matches('[form],[formaction],[data-action],[command]')
					|| ![trigger, panel].every(el => el.isConnected && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1)) return;
				const label = panel.getAttribute('aria-label')?.trim();
				if (panel.matches('[role="dialog"]') && label && panel.hidden !== open)
					return JSON.stringify(['dialog', trigger.id, panel.id, label]);
				if (!/^(?:open )?(?:main |navigation )?menu$/i.test((trigger.getAttribute('aria-label') || trigger.innerText).trim())
					|| panel.querySelector('form,input,textarea,select,[contenteditable]')) return;
				const links = [...panel.querySelectorAll('a[href]')].filter(a => a.origin === location.origin);
				const paths = [...new Set(links.map(a => a.pathname))];
				if (paths.length >= 2 && paths.length <= 40 && (!open || links.some(displayed)))
					return JSON.stringify(['menu', trigger.id, panel.id, paths]);
			};
			record.closedKey = () => identify(false);
			record.disclosureKey = record.closedKey();
			record.disclosureOpen = () => record.disclosureKey && identify(true) === record.disclosureKey;
		}
		// An already active category can re-render the list without changing
		// aria-pressed. Require a change to the cards and verify their visibility.
		const group = standalone && trigger.closest('[role="group"][aria-label]');
		if (group && /filter/i.test(group.getAttribute('aria-label')) && trigger.dataset.cat) {
			const buttons = [...group.querySelectorAll('button[data-cat][aria-pressed]')];
			const categories = new Set(buttons.map(el => el.dataset.cat));
			const items = [...document.querySelectorAll('a[href][data-cat]')];
			if (buttons.includes(trigger) && buttons.length === categories.size && items.length >= 2 && items.length <= 100
				&& items.every(el => el.parentElement === items[0].parentElement && categories.has(el.dataset.cat))) {
				const category = trigger.dataset.cat;
				const expected = items.filter(el => /^all$/i.test(category) || el.dataset.cat === category);
				// Replaying a filter is safe only for the same labelled group, the
				// same starting selection and the same ordered set of local cards.
				if (expected.length && buttons.filter(el => el.getAttribute('aria-pressed') === 'true').length === 1
					&& items.every(el => el.origin === location.origin)
					&& !trigger.matches('[aria-haspopup],[popovertarget],[aria-controls],[onclick]')) {
					record.filterKey = JSON.stringify([group.getAttribute('aria-label'), category,
						buttons.map(el => [el.dataset.cat, el.getAttribute('aria-pressed')]),
						items.map(el => [el.dataset.cat, el.href])]);
				}
				record.filter = () => {
					if (trigger.dataset.cat !== category || !trigger.isConnected || !expected.length
						|| !buttons.every(el => el.isConnected && el.getAttribute('aria-pressed') === String(el === trigger))
						|| document.querySelectorAll('a[href][data-cat]').length !== items.length) return;
					for (const el of items) {
						if (!el.isConnected) return;
						const visible = !el.hidden && el.checkVisibility({ visibilityProperty: true, opacityProperty: true })
							&& el.getClientRects().length > 0;
						if (visible !== expected.includes(el)) return;
					}
					return expected.length + ' of ' + items.length;
				};
				record.cardSet = new Set(items);
			}
		}
		record.onClick = event => {
			if (!trigger?.contains(event.target)) return;
			// A rotating banner elsewhere on the page is not evidence that
			// this button responded. Read only this control and its own panel.
			const states = ['aria-expanded', 'aria-pressed', 'aria-selected'];
			const before = states.map(key => trigger.getAttribute(key));
			const hiddenPanels = panels().filter(panel => !displayed(panel));
			// Some step selectors expand their description inside the button.
			// Tie the new text to this click, not a later rotation elsewhere.
			if (readOnlyPublic && trigger.matches('button') && !trigger.form && !trigger.closest('form,a,[contenteditable]')
				&& !trigger.matches('[form],[formaction],[data-action],[command]') && row?.id && displayed(trigger)) {
				const group = [...row.children];
				const slot = group.indexOf(trigger);
				const text = el => el?.innerText?.trim().replace(/\s+/g, ' ') ?? '';
				const original = text(trigger);
				if (slot >= 0 && original.length >= 4 && group.length >= 2 && group.length <= 20
					&& group.every(el => el.matches('button') && !el.form)
					&& group.filter(el => text(el) === original).length === 1) {
					const expanded = () => {
						const node = row.children[slot];
						if (!row.isConnected || row.children.length !== group.length || !node?.matches('button')
							|| node.form || !displayed(node) || node.closest('form,a,[contenteditable]')) return;
						const current = text(node);
						if (!current.startsWith(original + ' ') || current.slice(original.length).trim().split(/\s+/).length < 3) return;
						if ([...row.children].filter(el => text(el).startsWith(original + ' ')).length !== 1) return;
						return current;
					};
					// Sample during this click's bubble phase. A timer-driven
					// rotation, even one frame later, cannot grant credit.
					const progress = button => button.getAnimations({ subtree: true }).find(animation => {
						const bar = animation.effect?.target;
						const timing = animation.effect?.getTiming();
						return bar && bar !== button && bar.offsetHeight > 0 && bar.offsetHeight <= 12 && animation.animationName
							&& animation.playState === 'running' && timing.iterations === 1 && timing.duration > 1500
							&& animation.effect.getKeyframes().some(frame => frame.transform);
					});
					const previous = progress(trigger);
					const afterClick = dispatched => {
						if (dispatched !== event) return;
						const response = expanded();
						if (response) record.inlineExpanded = () => expanded() === response;
						// Reselecting a step can restart its progress indicator while
						// keeping the same description. Require the new animation to
						// start in this click and advance on the same visible button.
						const node = row.children[slot];
						if (!previous || trigger.isConnected || !node?.matches('button') || node.form
							|| row.children.length !== group.length || text(node) !== original || !displayed(node)) return;
						const next = progress(node);
						if (!next || next.animationName !== previous.animationName || next.currentTime > 100
							|| next.effect.getTiming().duration !== previous.effect.getTiming().duration) return;
						record.reselected = () => row.children[slot] === node && text(node) === original
							&& displayed(node) && progress(node) === next && next.currentTime > 100
							&& displayed(next.effect.target);
					};
					window.addEventListener('click', afterClick, { once: true });
					setTimeout(() => window.removeEventListener('click', afterClick), 0);
				}
			}
			record.localResponse = () => trigger.isConnected && (
				states.some((key, i) => /^(true|false)$/.test(before[i]) && trigger.getAttribute(key) === String(before[i] !== 'true'))
				|| hiddenPanels.some(panel => panel.isConnected && displayed(panel)));
			record.faqBefore = record.faqState?.();
			record.copyButton = standalone && /^copy$/i.test(trigger.innerText.trim()) && displayed(trigger);
			// Theme switches may leave the button unchanged. Require the theme
			// marker and both computed colors to change on the same page.
			if (readOnlyPublic && trigger.matches('button') && !trigger.form && !trigger.closest('form,a,[contenteditable]')
				&& !trigger.matches('[form],[formaction],[data-action],[command]')
				&& /^(?:toggle|switch) (?:colou?r )?theme$/i.test((trigger.getAttribute('aria-label') || trigger.innerText).trim())) {
				const themeState = () => {
					for (const node of [document.body, document.documentElement]) {
						if (/^(dark|light)$/.test(node.dataset.theme)) return node.dataset.theme;
						if (node.classList.contains('dark') !== node.classList.contains('light')) return node.classList.contains('dark') ? 'dark' : 'light';
					}
				};
				const from = themeState();
				const { color, backgroundColor } = getComputedStyle(document.body);
				record.theme = () => {
					const to = themeState();
					const painted = getComputedStyle(document.body);
					if (trigger.isConnected && to && to !== from && painted.color !== color && painted.backgroundColor !== backgroundColor)
						return (from ?? 'default') + ' to ' + to;
				};
			}
			record.wasActive = trigger.getAttribute('aria-pressed') === 'true';
			record.clickedAt = performance.now();
			record.waitingForPanel = panelIds.length > 0 && !panels().some(displayed);
		};
		document.addEventListener('click', record.onClick, true);
		record.observer = new MutationObserver(list => {
			record.mutations += list.length;
			if (record.cardSet && record.clickedAt != null && list.some(m => record.cardSet.has(m.target)
				&& ['class', 'hidden', 'style'].includes(m.attributeName))) record.cardsUpdated = true;
		});
		record.observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
		const describe = node => node?.nodeType === 1 ? `${node.tagName.toLowerCase()}${node.id ? '#' + node.id : ''}${node.classList?.length ? '.' + [...node.classList].slice(0, 2).join('.') : ''}` : '';
		const active = new Set();
		record.listener = event => {
			if (record.clickedAt == null || record.events.length > 200) return;
			const panelAnimation = panels().includes(event.target);
			if (!panelAnimation && !trigger?.contains(event.target) && !panels().some(panel => panel.contains(event.target))) return;
			const s = event.target?.nodeType === 1 ? getComputedStyle(event.target) : null;
			const key = describe(event.target) + ':' + (event.propertyName || event.animationName);
			if (event.type.endsWith('start') && s && (event.propertyName || s.animationIterationCount !== 'infinite')
				&& !/spin|spinner|loader|loading|progress|skeleton|shimmer|pulse/i.test(key)) active.add(key);
			if (document.hidden && active.size) record.interrupted = true;
			if (event.type.endsWith('end') || event.type.endsWith('cancel')) active.delete(key);
			record.events.push({ type: event.type, panelAnimation, property: event.propertyName, name: event.animationName, target: describe(event.target), t: Math.round(performance.now() - record.start),
				duration: s ? (event.type.startsWith('transition') ? s.transitionDuration : s.animationDuration) : undefined, iterations: s?.animationIterationCount });
		};
		record.types = ['transitionrun', 'transitionstart', 'transitionend', 'transitioncancel', 'animationstart', 'animationend', 'animationcancel'];
		for (const type of record.types) document.addEventListener(type, record.listener, true);
		let last = performance.now();
		let measuring = false;
		// Some engines suspend frame callbacks while a tab is hidden. A
		// before/after pair can span the pause even if both ticks were visible.
		record.visibilityChanged = () => {
			if (document.hidden && (measuring || active.size)) record.interrupted = true;
			measuring = false;
		};
		document.addEventListener('visibilitychange', record.visibilityChanged);
		const tick = now => {
			if (record.stopped) return;
			if (record.copyButton && !record.copied && !document.hidden && trigger.isConnected
				&& /^copied[!.]?$/i.test(trigger.innerText.trim()) && displayed(trigger)) record.copied = true;
			// Only intervals starting inside the control's own animation count.
			// Ignore pre-click scrolling, background tabs and post-animation work.
			if (document.hidden && active.size) record.interrupted = true;
			if (measuring && !document.hidden && record.frames.length < 400) record.frames.push(now - last);
			measuring = active.size > 0 && !document.hidden;
			if (record.waitingForPanel) {
				if (panels().some(displayed)) record.waitingForPanel = false;
				else record.hiddenMs = Math.max(0, Math.round(now - record.clickedAt));
			}
			last = now;
			requestAnimationFrame(tick);
		};
		requestAnimationFrame(tick);
		window.__qaseInteraction = record;
		return true;
	}, { id, readOnlyPublic, following }).catch(() => false);
}

/** Evaluates the post-interaction state. */
async function inspect(page, id, moreControls = false) {
	return page.evaluate(({ id, moreControls }) => {
		const record = window.__qaseInteraction;
		if (!record) return null;
		record.stopped = true;
		record.observer.disconnect();
		document.removeEventListener('visibilitychange', record.visibilityChanged);
		document.removeEventListener('click', record.onClick, true);
		for (const type of record.types) document.removeEventListener(type, record.listener, true);
		const trigger = document.querySelector(`[data-qase-trigger="${id}"]`);
		const vw = innerWidth, vh = innerHeight;
		const describe = node => node?.nodeType === 1 ? (node.id ? `#${node.id}` : `${node.tagName.toLowerCase()}${node.classList?.length ? '.' + [...node.classList].slice(0, 2).join('.') : ''}`) : '';
		const shown = [];
		for (const element of document.body.querySelectorAll('*')) {
			if (record.visibleNow.has(element)) continue;
			const r = element.getBoundingClientRect();
			const s = getComputedStyle(element);
			if (r.width < 8 || r.height < 8 || s.visibility === 'hidden' || s.display === 'none') continue;
			if (shown.some(item => item.contains(element))) continue;
			for (let i = shown.length - 1; i >= 0; i--) if (element.contains(shown[i])) shown.splice(i, 1);
			shown.push(element);
		}
		const regions = shown.filter(element => (element.innerText || '').trim() || element.querySelector('a,button,input,img'));
		let region = null;
		if (regions.length) {
			const rects = regions.map(element => element.getBoundingClientRect());
			region = { left: Math.min(...rects.map(r => r.left)), top: Math.min(...rects.map(r => r.top)), right: Math.max(...rects.map(r => r.right)), bottom: Math.max(...rects.map(r => r.bottom)) };
			region.width = region.right - region.left; region.height = region.bottom - region.top;
		}
		const main = regions.sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
		const result = {
			url: location.href, navigated: location.href !== record.url, mutations: record.mutations, clicked: record.clickedAt != null,
			localResponse: record.localResponse?.() === true, inlineExpanded: record.inlineExpanded?.() === true,
			reselected: record.reselected?.() === true,
			disclosureKey: record.disclosureOpen?.() ? record.disclosureKey : undefined,
			copied: record.copied === true,
			theme: record.theme?.(),
			filterKey: record.filterKey,
			filter: record.filter ? ((!record.wasActive || record.cardsUpdated) && record.filter()) || false : undefined,
			expandedAfter: trigger?.getAttribute('aria-expanded'), triggerPresent: Boolean(trigger),
			region: region ? { x: Math.round(region.left + scrollX), y: Math.round(region.top + scrollY), width: Math.round(region.width), height: Math.round(region.height), left: region.left, right: region.right, top: region.top, bottom: region.bottom } : null,
			regionSelector: describe(main), regionText: (main?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 80),
			events: record.events, frames: record.frames, interrupted: record.interrupted, hiddenMs: record.hiddenMs ?? 0
		};
		if (main) {
			// A generic selector like "button" would exclude every other
			// button from the after snapshot and falsely report them missing.
			document.querySelectorAll('[data-qase-open-panel]').forEach(el => el.removeAttribute('data-qase-open-panel'));
			main.setAttribute('data-qase-open-panel', id);
			result.panelMatch = '[data-qase-open-panel="' + id + '"]';
			const s = getComputedStyle(main);
			result.position = s.position;
			result.opacity = Number(s.opacity);
			result.transform = s.transform;
			result.role = main.getAttribute('role') || (main.tagName === 'DIALOG' ? 'dialog' : '');
			result.modal = main.getAttribute('aria-modal') === 'true' || main.tagName === 'DIALOG';
			result.focusInside = main.contains(document.activeElement);
			// Ancestors with opacity still animating also count.
			let effective = Number(s.opacity);
			for (let node = main.parentElement; node && node !== document.body; node = node.parentElement) effective *= Number(getComputedStyle(node).opacity);
			result.effectiveOpacity = effective;
			// Occlusion: sample points inside the visible part of the region.
			const r = main.getBoundingClientRect();
			const points = [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]
				.map(([fx, fy]) => [r.left + r.width * fx, r.top + r.height * fy])
				.filter(([x, y]) => x >= 0 && y >= 0 && x < vw && y < vh);
			let covered = 0, coverer = '';
			for (const [x, y] of points) {
				const top = document.elementFromPoint(x, y);
				if (top && !main.contains(top) && !top.contains(main) && !trigger?.contains(top)) { covered++; coverer = describe(top); }
			}
			result.sampled = points.length; result.covered = covered; result.coverer = coverer;
			// Clipping by an overflow-hidden ancestor.
			for (let node = main.parentElement; node && node !== document.body; node = node.parentElement) {
				const ps = getComputedStyle(node);
				if (!['hidden', 'clip'].includes(ps.overflowX) && !['hidden', 'clip'].includes(ps.overflowY)) continue;
				const pr = node.getBoundingClientRect();
				if (r.right > pr.right + 4 || r.bottom > pr.bottom + 4 || r.left < pr.left - 4 || r.top < pr.top - 4) { result.clippedBy = describe(node); break; }
			}
		}
		// Horizontal shift of unrelated content (scrollbar removal when locking scroll).
		let horizontal = 0;
		for (const item of record.positions) {
			if (!item.element.isConnected || main?.contains(item.element)) continue;
			const r = item.element.getBoundingClientRect();
			if (Math.abs(r.top - item.top) < 2) horizontal = Math.max(horizontal, Math.abs(r.left - item.left));
		}
		result.horizontalShift = Math.round(horizontal);
		const faqAfter = record.faqState?.();
		if (record.faqBefore && faqAfter?.identity === record.faqBefore.identity && faqAfter.open !== record.faqBefore.open) {
			result.faqToggle = record.faqBefore;
			if (moreControls && record.siblings?.size) {
				window.__qaseFaqSequence = { siblings: record.siblings, canFollow: record.canFollow };
			}
		}
		result.clientWidthChange = document.documentElement.clientWidth - record.scrollWidth;
		delete window.__qaseInteraction;
		return result;
	}, { id, moreControls }).catch(() => null);
}

const seconds = value => {
	const parts = String(value ?? '').split(',').map(part => part.trim());
	return Math.max(0, ...parts.map(part => part.endsWith('ms') ? parseFloat(part) / 1000 : parseFloat(part) || 0));
};
const LAYOUT_PROPERTIES = /^(width|height|top|left|right|bottom|margin|padding|max-height|max-width|min-height)/;

export function frameTiming(frames) {
	const slow = frames.filter(ms => ms > 50).length;
	const worst = Math.max(0, ...frames);
	return { count: frames.length, slow, worst: Math.round(worst), suspect: slow >= 4 || worst > 150 };
}

function animationStarts(events) {
	return events.filter(event => (event.type === 'transitionrun' || event.type === 'animationstart')
		&& event.iterations !== 'infinite' && !SPINNER.test(`${event.target} ${event.name ?? ''}`));
}

function animationSignature(starts) {
	return JSON.stringify(starts.map(event => [event.target, event.type, event.property, event.name]).sort());
}

// A local state change can still be measured when only third-party
// telemetry was refused. A single other refusal invalidates the sample.
function canMeasureToggle(before, after, localChange) {
	if (after.offsite_navigation !== before.offsite_navigation || after.policy !== before.policy) return false;
	if (after.write_blocked === before.write_blocked) return true;
	const pixels = (after.blockedPixelPosts ?? 0) - (before.blockedPixelPosts ?? 0);
	const analytics = (after.blockedAnalyticsPosts ?? 0) - (before.blockedAnalyticsPosts ?? 0);
	return Boolean(localChange) && pixels + analytics > 0 && after.write_blocked - before.write_blocked === pixels + analytics;
}

// Repeat only a known disclosure or verified filter from its original state. A public FAQ
// must already have demonstrated a real change in its paired answer.
async function remeasure(page, { trigger, faqToggle, disclosureKey, filterKey, filter, signature }, browser, reload, url, limit, deadline, adjacentFaq) {
	const closedDisclosure = trigger.expanded === 'false' && trigger.selector.startsWith('#');
	const expired = { gap: 'had insufficient time for a safe animation recheck.' };
	if (trigger.tag !== 'button' || !(closedDisclosure || faqToggle || filterKey)) return { gap: 'was not a repeatable disclosure.' };
	if (Date.now() + 5000 >= deadline) return expired;
	// Replay an adjacent FAQ pair in its original order only when the first
	// repeat succeeded and the second answer is still the same closed sibling.
	const following = adjacentFaq && faqToggle && !faqToggle.open && page.url() === url
		&& (await findTriggers(page, limit, trigger)).length === 1
		&& await page.evaluate(id => window.__qaseFaqSequence?.canFollow?.(
			document.querySelector('[data-qase-trigger="' + id + '"]')), trigger.id).catch(() => false);
	if (!following) await reload();
	if (page.url() !== url) return { gap: 'could not be rechecked because the page redirected on reload.' };
	if (Date.now() + 3000 >= deadline) return expired;
	// A public widget may mount after the document becomes ready. Wait for
	// the exact original control, never retry a click or extend the deadline.
	const until = Math.min(deadline - 2500, Date.now() + 5200);
	let matches = await findTriggers(page, limit, trigger);
	// The opener may mount before its panel. Check identity again in arm()
	// and immediately before dispatch, even after a successful wait.
	while ((disclosureKey || !matches.length) && page.url() === url && Date.now() < until) {
		if (matches.length && await page.evaluate(id => Boolean(document.getElementById(id)), trigger.controls)) break;
		await page.waitForTimeout(Math.max(0, Math.min(120, until - Date.now())));
		matches = await findTriggers(page, limit, trigger);
	}
	if (matches.length !== 1 || page.url() !== url) return { gap: 'could not be matched uniquely on the original page for a timing recheck.' };
	if (Date.now() + 2000 >= deadline) return expired;
	const id = trigger.id;
	const control = page.locator('[data-qase-trigger="' + id + '"]');
	// Recheck the original state after any scroll-driven render.
	await control.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }), undefined, { timeout: 1500 });
	await page.waitForTimeout(300);
	if (Date.now() + 2000 >= deadline) return expired;
	if (page.url() !== url || !(await findTriggers(page, limit, trigger)).length) return { gap: 'changed while scrolling before the timing recheck.' };
	if (closedDisclosure && !await control.evaluate(el => !el.form && !el.closest('form,a,[contenteditable=true]') && !el.hasAttribute('formaction')
		&& el.getAttribute('aria-expanded') === 'false' && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1)) return { gap: 'was no longer a unique, closed disclosure outside a form.' };
	const before = browser.blocked?.(page) ?? {};
	const result = await browser.interact(async () => {
		if (page.url() !== url || Date.now() + 1500 >= deadline || !await arm(page, id, Boolean(faqToggle || disclosureKey || filterKey), Boolean(following))) return;
		if (!(await findTriggers(page, limit, trigger, true)).length || page.url() !== url || Date.now() + 1500 >= deadline) return inspect(page, id);
		if (disclosureKey && !await sameClosedDisclosure(control, disclosureKey)) return inspect(page, id);
		if (filterKey && !await control.evaluate((el, key) => {
			const record = window.__qaseInteraction;
			return record?.trigger === el && record.filterKey === key && !el.form && !el.closest('form,a,[contenteditable]')
				&& !el.matches('[form],[formaction],[data-action],[command],[onclick],[aria-controls],[aria-haspopup],[popovertarget]');
		}, filterKey, { timeout: 1500 })) return inspect(page, id);
		if (faqToggle && !await control.evaluate((el, { expected, following }) => {
			const record = window.__qaseInteraction;
			const current = record?.faqState?.();
			return record?.trigger === el && (!following || record.canFollow?.(el))
				&& current?.identity === expected.identity && current.open === expected.open;
		}, { expected: faqToggle, following }, { timeout: 1000 })) return inspect(page, id);
		if (browser.activate) await browser.activate(control, { timeout: browser.engine === 'firefox' ? Math.max(1, Math.min(6000, deadline - Date.now() - 1500)) : 2000 }, page);
		else await control.click({ timeout: 2000 });
		await page.waitForTimeout(1500);
		return inspect(page, id, Boolean(faqToggle));
	}, { measureAnimation: true });
	const after = browser.blocked?.(page) ?? {};
	if (page.url() !== url || result?.navigated) return { gap: 'changed pages during the animation recheck.' };
	if (!result?.clicked) return { gap: 'had no confirmed repeat click in the original control state.' };
	if (result.interrupted) return { gap: 'lost page visibility during the animation recheck.' };
	if (!canMeasureToggle(before, after, faqToggle || disclosureKey || filterKey)) return { gap: 'could not be timed safely because a request was blocked during the recheck.' };
	if (disclosureKey && result.disclosureKey !== disclosureKey) return { gap: 'did not open the same panel on the animation recheck.' };
	if (!result.frames.length) return { gap: 'produced no measurable animation intervals on the recheck.' };
	if (animationSignature(animationStarts(result.events)) !== signature) return { gap: 'showed different animation events on the recheck.' };
	if (faqToggle) {
		if (result.faqToggle?.identity !== faqToggle.identity || result.faqToggle.open !== faqToggle.open) return;
	} else if (filterKey) {
		if (result.filterKey !== filterKey || result.filter !== filter) return { gap: 'did not reproduce the same filtered results.' };
	} else if (result.expandedAfter !== 'true') return;
	return frameTiming(result.frames);
}

function sameClosedDisclosure(control, key) {
	return control.evaluate((el, key) => {
		const record = window.__qaseInteraction;
		return record?.trigger === el && record.disclosureKey === key && record.closedKey?.() === key;
	}, key, { timeout: 1000 }).catch(() => false);
}

async function regionVisible(page, selector) {
	if (!selector) return false;
	return page.evaluate(selector => {
		try {
			const element = document.querySelector(selector);
			if (!element) return false;
			const r = element.getBoundingClientRect();
			const s = getComputedStyle(element);
			return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.1;
		} catch { return false; }
	}, selector).catch(() => false);
}

/**
 * Tests the toggles on one page. `reload()` restores the base state.
 * Returns { candidates, tested, frames: [{label, bytes}] }.
 */
export async function testInteractions(page, options) {
	const { url, viewport, seen, loaders = true, limit = 8, openPeer } = options;
	const skip = new Set(seen ?? []);
	const reserve = Boolean(options.reserveDialog && options.readOnlyPublic);
	const matchesDialog = (t, dialog) => dialog && t.selector === '#' + dialog.id && t.controls === dialog.controls
		&& t.expanded === 'false' && t.tag === 'button' && t.fullName === dialog.label;
	// Preserve every slot for untested controls first. A known disclosure may
	// fill a spare slot on another route only if the same panel is present.
	const inventory = async tab => {
		const all = await findTriggers(tab, limit + Number(reserve) + Math.min(skip.size, 12));
		const fresh = all.filter(t => !skip.has(triggerKey(t)));
		const shared = options.readOnlyPublic ? all.filter(t => skip.has(triggerKey(t)) && (
			(skip.has(disclosureMarker(t)) && !skip.has(disclosureMarker(t, url)))
			|| (themeButton(t) && !skip.has(themeMarker(t, url))))) : [];
		const ranked = [...fresh, ...shared];
		if (reserve && ranked.length > limit) {
			const dialog = await tab.evaluate(dialogOpener, { url }).catch(() => false);
			if (ranked.slice(0, limit + 1).some(t => matchesDialog(t, dialog))) return ranked.slice(0, limit + 1);
		}
		return ranked.slice(0, limit);
	};
	const initial = loaders ? await checkStuckLoaders(page, { url, viewport }).catch(() => []) : [];
	const blockers = await findClickBlockers(page);
	initial.push(...clickBlockerCandidates(blockers, { url, viewport }));
	const originalUrl = page.url();
	const scanStarted = Date.now();
	let triggers = await inventory(page);
	if (options.readOnlyPublic && triggers.length < limit + Number(reserve) && originalUrl === url) {
		const late = await waitForLateDialog(page, url, options.deadline ?? Infinity, scanStarted);
		if (reserve && late && triggers.length <= limit) {
			// Dialog discovery can finish before idle-rendered controls mount.
			// Finish the same bounded discovery window before taking inventory.
			const remaining = Math.min(scanStarted + 1500, (options.deadline ?? Infinity) - 3000) - Date.now();
			if (remaining > 0) await page.waitForTimeout(remaining);
		}
		if (page.url() === originalUrl && (late || options.browser.engine === 'chromium')) {
			const current = await inventory(page);
			const extra = current.find(t => matchesDialog(t, late));
			const added = extra && !triggers.some(t => t.selector === extra.selector);
			const original = added ? current.filter(t => t !== extra) : current;
			if (reserve && current.length > triggers.length && triggers.every((t, i) =>
				original[i] && JSON.stringify(t) === JSON.stringify({ ...original[i], id: t.id }))) {
				triggers = current;
			} else if (added) {
				triggers = [extra, ...triggers].map((t, i) => ({ ...t, id: 't' + i }));
			} else if (!late && current.length > triggers.length && triggers.every((t, i) =>
				JSON.stringify(t) === JSON.stringify(current[i]))) {
				// Idle callbacks can populate a step list after the initial scan.
				// Preserve the entire original prefix, including its priority order.
				triggers = current;
			}
		}
	}
	const run = async (tab, reload, list, baseline, assigned) => {
		options.browser?.setMeasuring?.(tab, true);
		try {
			return await exerciseControls(tab, { ...options, reload, originalUrl }, list, baseline, assigned);
		} finally { options.browser?.setMeasuring?.(tab, false); }
	};
	// Only partition an identical inventory on another fresh public document.
	// Never retry an action in the other tab if its outcome is unknown.
	let peer;
	try {
		if (openPeer && triggers.length >= 6 && originalUrl === url && page.url() === url && new Set(triggers.map(triggerKey)).size === triggers.length) {
			peer = await openPeer().catch(() => undefined);
			if (peer && peer.page.url() === url) {
				let other = await inventory(peer.page);
				// Loading the second tab can give a deferred widget time to
				// mount. Finalize the capped inventory before the first action.
				// Never drop back to a shorter list or merge mismatched tabs.
				if (options.readOnlyPublic && page.url() === url) {
					const current = await inventory(page);
					if (current.length >= triggers.length && current.some(t => t.expanded === 'false' && t.controls
						&& !triggers.some(old => triggerKey(old) === triggerKey(t)))) {
						triggers = current;
						other = await inventory(peer.page);
					}
				}
				if (page.url() === url && peer.page.url() === url && new Set(triggers.map(triggerKey)).size === triggers.length
					&& JSON.stringify(other) === JSON.stringify(triggers)) {
					const peerBlockers = await findClickBlockers(peer.page);
					const batches = await Promise.allSettled([
						run(page, options.reload, triggers, blockers, 0),
						run(peer.page, peer.reload, other, peerBlockers, 1)
					]);
					const failed = batches.find(b => b.status === 'rejected');
					if (failed) throw failed.reason;
					const [a, b] = batches.map(batch => batch.value);
					return { candidates: [...initial, ...a.candidates, ...b.candidates], tested: a.tested + b.tested, partitioned: true,
						filmstrips: [...a.filmstrips, ...b.filmstrips], timings: [...a.timings, ...b.timings],
						timingGap: a.timingGap ?? b.timingGap ?? (a.tested + b.tested < triggers.length
							? 'Some planned controls changed or could not be activated in their original state.' : undefined) };
				}
			}
		}
	} finally { if (peer) await peer.page.close().catch(() => {}); }
	const result = await run(page, options.reload, triggers, blockers);
	result.candidates.unshift(...initial);
	return result;
}

const triggerKey = trigger => `${trigger.label}|${trigger.selector}`;
const disclosureMarker = (trigger, url) => JSON.stringify(['dialog', trigger.selector, trigger.fullName, trigger.controls, url]);
const themeButton = t => t.tag === 'button' && /^(?:toggle|switch) (?:colou?r )?theme$/i.test(t.fullName);
const themeMarker = (trigger, url) => JSON.stringify(['theme', trigger.selector, trigger.fullName, url]);

async function exerciseControls(page, { url, originalUrl, viewport, browser, reload, save, limit = 8, deadline = Infinity, seen, readOnlyPublic = false, touch = /mobile|tablet|phone|ipad|iphone|android/i.test(String(viewport)) }, planned, blockersAtLoad, assigned) {
	const out = [];
	const filmstrips = [];
	const timings = [], suspects = [];
	let tested = 0;
	let leakChecks = 0;
	const testedKeys = [];
	const stride = assigned === undefined ? 1 : 2;
	let restored = false;
	let nextSibling = false;
	async function restoreForNextControl() {
		await reload();
		restored = true;
	}
	const matches = async (target, verifyOnly = false) => page.url() === originalUrl
		&& (await findTriggers(page, limit, target, verifyOnly)).length === 1 && page.url() === originalUrl;
	let timingGap;
	const gap = (target, reason) => {
		const message = `${viewport} · “${target.label}” ${reason}`;
		timings.push(message);
		timingGap ??= message;
	};
	for (let index = assigned ?? 0; index < planned.length; index += stride) {
		const trigger = planned[index];
		if (Date.now() >= deadline) {
			gap(trigger, 'was not clicked before the interaction budget ended.');
			continue;
		}
		// Public and partitioned tabs are discarded after the last control.
		// A suspect animation still gets its own clean load in remeasure().
		const discardAfterControl = (readOnlyPublic || assigned !== undefined) && index + stride >= planned.length;
		const freshLoad = restored;
		restored = false;
		let following = nextSibling;
		nextSibling = false;
		if (!await matches(trigger) || (following && !await page.evaluate(id =>
			window.__qaseFaqSequence?.canFollow?.(document.querySelector('[data-qase-trigger="' + id + '"]')), trigger.id).catch(() => false))) {
			// Do not restart a delayed render on a page just restored by the
			// previous control. Wait for the original, unique match on that load.
			if (!freshLoad) await reload();
			following = false;
			// A rotating or lazy-mounted widget can take a full cycle to
			// reproduce the original state. Never widen the locator or retry a press.
			const until = Math.min(deadline - 1600, Date.now() + (readOnlyPublic ? 5200 : 1200));
			let found = await matches(trigger);
			while (!found && page.url() === originalUrl && Date.now() < until) {
				await page.waitForTimeout(Math.max(0, Math.min(150, until - Date.now())));
				found = await matches(trigger);
			}
			if (!found || Date.now() >= deadline) {
				gap(trigger, 'could not be matched in its original state before clicking.');
				continue;
			}
		}
		// Scrolling a lazy or sticky page can replace a control. Finish the
		// scroll before arming the listener, then recheck the full identity
		// both here and at dispatch. Never replay an unconfirmed click.
		if (readOnlyPublic && ['firefox', 'chromium'].includes(browser.engine)) {
			const aligned = await page.evaluate(id => {
				const el = document.querySelector('[data-qase-trigger="' + id + '"]');
				if (!el) return false;
				const r = el.getBoundingClientRect();
				if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) {
					el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
					return 'moved';
				}
				return true;
			}, trigger.id).catch(() => false);
			if (aligned === 'moved') await page.waitForTimeout(150);
			if (!aligned || !await matches(trigger)) {
				gap(trigger, 'changed while scrolling before clicking.');
				continue;
			}
		}
		const triggerSelector = `[data-qase-trigger="${trigger.id}"]`;
		let healthBefore, domBefore, armed = false;
		const frames = [];
		let dispatched = false;
		let clicked = false;
		const blockedBefore = browser.blocked?.(page) ?? {};
		const capture = async () => {
			try {
				// A timing recheck can hold the capture queue while a carousel
				// re-renders. Bind the exact original control after that wait.
				if (Date.now() >= deadline || !await matches(trigger)) return;
				healthBefore = await domHealth(page);
				armed = await arm(page, trigger.id, readOnlyPublic, following);
				if (!armed) return;
				domBefore = await snapshotPage(page, { exclude: [triggerSelector] });
				const control = page.locator(triggerSelector);
				await browser.pointAt?.(page, control, `Click "${String(trigger.label ?? '').slice(0, 30)}"`);
				await browser.hideCursor?.(page); // filmstrip frames must show the app, not the cursor
				// The device's own press (a tap on a touch screen), aligned with the layout viewport.
				// Scrolling and hover can replace the armed node or turn it into a submit button.
				if (!await matches(trigger, true) || Date.now() >= deadline) return;
				if (readOnlyPublic && seen?.has(triggerKey(trigger))) {
					if (themeButton(trigger) && !seen.has(themeMarker(trigger, url))) {
						// A standalone button outside a form cannot submit a form even
						// when its type or initial theme marker is omitted. The click
						// still needs a verified theme change to earn coverage.
						if (!await control.evaluate(el => el.matches('button') && !el.form
							&& !el.closest('form,a,[contenteditable]') && !el.matches('[form],[formaction],[data-action],[command]'))) return;
					} else {
						const key = await control.evaluate(el => window.__qaseInteraction?.disclosureKey);
						if (!key || !seen.has(key) || !await sameClosedDisclosure(control, key)) return;
					}
				}
				if (following && !await control.evaluate(el => window.__qaseInteraction?.canFollow?.(el), undefined, { timeout: 1000 })) return;
				dispatched = true;
				if (browser.activate) await browser.activate(control, { timeout: 8000 });
				else await control.click({ timeout: 8000 });
				clicked = true;
			} catch { return; }
			// Schedule from the click, so screenshot encoding time is not
			// added to every interval or the final 1.5 s observation.
			const start = performance.now();
			for (const offset of [90, 220, 450]) {
				await page.waitForTimeout(Math.max(0, start + offset - performance.now()));
				try { frames.push(await page.screenshot({ type: 'jpeg', quality: 50, timeout: 1500, animations: 'allow' })); } catch { /* ignore */ }
			}
			return start + 1500;
		};
		await browser.interact(async () => {
			// Release the capture queue after the last frame, while retaining
			// the read-only interaction window for the full observation.
			const until = await (browser.captureFilmstrip ? browser.captureFilmstrip(page, capture) : capture());
			if (until) await page.waitForTimeout(Math.max(0, until - performance.now()));
		});
		const result = armed && await inspect(page, trigger.id, !discardAfterControl);
		if (!dispatched) {
			gap(trigger, 'could not be uniquely verified before clicking.');
			if (following && !discardAfterControl) await restoreForNextControl();
			continue;
		}
		if (!clicked || !result?.clicked) {
			gap(trigger, 'had no confirmed click outcome. The action was not repeated.');
			await restoreForNextControl();
			continue;
		}
		tested++;
		testedKeys.push(triggerKey(trigger));
		// A blocked timing measurement on one route says nothing about
		// whether this route's theme control works. Never retry on the same URL.
		if (readOnlyPublic && themeButton(trigger)) testedKeys.push(themeMarker(trigger, url));
		// A control that tried to leave the site or submit data is a link or a submit button:
		// what follows (spinners, "Failed to fetch") is caused by QASE's block, so it is not graded.
		const blockedAfter = browser.blocked?.(page) ?? {};
		const blockedAction = blockedAfter.write_blocked !== blockedBefore.write_blocked;
		const samePage = readOnlyPublic && !result.navigated && page.url() === originalUrl;
		if (readOnlyPublic && themeButton(trigger) && (!samePage || !result.theme)) gap(trigger, 'did not show a verified theme change.');
		const localFaq = samePage && result.faqToggle;
		const localChange = samePage && (localFaq || result.localResponse || result.inlineExpanded || result.reselected || result.copied || result.filter || result.theme);
		if (!canMeasureToggle(blockedBefore, blockedAfter, samePage && (localChange || result.region))) {
			gap(trigger, 'could not be timed safely because a request was blocked.');
			if (discardAfterControl) break;
			await restoreForNextControl();
			continue;
		}
		const disclosureKey = samePage && result.disclosureKey;
		const filterKey = samePage && result.filter && result.filterKey;
		if (disclosureKey) testedKeys.push(disclosureKey, disclosureMarker(trigger), disclosureMarker(trigger, url));
		if (result.filter === false) gap(trigger, 'could not verify the selected filter and its visible results.');
		const base = { url, viewport, selector: trigger.selector, steps: [`Open ${url} at the ${viewport} viewport`, `Click "${trigger.label}" (${trigger.selector})`] };
		const changed = result.navigated || result.mutations > 0 || result.region || result.theme;
		const add = (kind, fields) => out.push(candidate({ detector: `motion.${kind}`, category: fields.category ?? 'animation', fix: MOTION_FIX[kind], ...base, ...fields, data: { key: `${kind}:${trigger.selector}:${trigger.label}`, ...(fields.data ?? {}) } }));
		let artifactId;
		const evidenceShot = async label => {
			if (artifactId || !frames.length) return artifactId;
			artifactId = await save(frames.at(-1), `${viewport}: ${label}`);
			return artifactId;
		};

		if (result.navigated) {
			timings.push(`${viewport} · “${trigger.label}” clicked and navigated away.`);
			if (discardAfterControl) break;
			await restoreForNextControl();
			continue;
		}
		const starts = animationStarts(result.events);
		const followSibling = localFaq && !result.modal && result.position !== 'fixed';
		if (starts.length && result.interrupted) {
			gap(trigger, 'had a visibility interruption during animation. Timing could not be verified.');
		} else if (changed && starts.length && result.frames.length) {
			const timing = frameTiming(result.frames);
			const name = viewport + ' · ' + trigger.label;
			timings.push(name + ': ' + timing.count + ' animation intervals, ' + timing.slow + ' over 50 ms, worst ' + timing.worst + ' ms.');
			if (timing.suspect && blockedAction && !localFaq && !disclosureKey && !filterKey && localChange) {
				gap(trigger, 'had a delay but could not be safely repeated after a blocked request.');
			} else if (timing.suspect && (!blockedAction || localFaq || disclosureKey || filterKey)) suspects.push({ trigger, timing, name, add, disclosureKey, filterKey, filter: result.filter, signature: animationSignature(starts),
				faqToggle: localFaq || undefined, predecessor: following ? planned[index - stride] : undefined });
		} else timings.push(`${viewport} · “${trigger.label}” clicked. No animation intervals measured.`);
		if (result.inlineExpanded) timings[timings.length - 1] += ' The selected step expanded its visible description.';
		if (result.reselected) timings[timings.length - 1] += ' The same step stayed selected and its progress animation restarted.';
		if (result.copied) timings[timings.length - 1] += ' Button displayed “Copied”. Clipboard contents unverified.';
		if (result.theme) timings[timings.length - 1] += ' Theme switched from ' + result.theme + ' with new text and background colors.';
		if (result.filter) timings[timings.length - 1] += ' Filter matched ' + result.filter + ' category-tagged links.';
		if (blockedAction) {
			// Only a proven FAQ, filter or disclosure may be remeasured after telemetry.
			if (!localChange) gap(trigger, 'showed a page change that could not be linked to this control while tracking was blocked.');
			else timings[timings.length - 1] += ' Third-party tracking blocked. Only the local change was observed.';
			if (frames.length) filmstrips.push({ label: `${viewport} · ${trigger.label}`, url, frames });
			if (index + stride >= planned.length) break;
			if (followSibling) { nextSibling = true; continue; }
			await restoreForNextControl();
			continue;
		}
		if (!changed) {
			add('dead_control', { category: 'functional', severity: trigger.expanded !== null || trigger.priority >= 8 ? 'medium' : 'low', confidence: trigger.expanded !== null ? 0.8 : 0.55,
				title: `"${trigger.label}" does nothing when clicked`,
				actual: `Clicking ${trigger.selector} produced no visible change, no DOM update, no navigation and no request${trigger.expanded !== null ? `; aria-expanded stayed "${trigger.expanded}"` : ''}.`,
				expected: 'Clicking a control performs its action or visibly responds.', artifactId: await evidenceShot('no response') });
			continue;
		}
		let scrollbarShift = false;
		if (trigger.expanded !== null && result.expandedAfter === trigger.expanded && result.region) {
			add('aria_expanded_stale', { category: 'accessibility', severity: 'low', confidence: 0.8, title: `"${trigger.label}" does not update aria-expanded`,
				actual: `A panel ("${result.regionText}") opened, but aria-expanded stayed "${trigger.expanded}", so screen readers report the wrong state.`,
				expected: 'aria-expanded reflects whether the controlled panel is open.' });
		}
		if (trigger.expanded === 'false' && result.expandedAfter === 'true' && !result.region) {
			add('expanded_without_content', { category: 'functional', severity: 'medium', confidence: 0.75, title: `"${trigger.label}" claims to open but shows nothing`,
				actual: 'aria-expanded changed to "true", but no new content became visible.', expected: 'The menu or panel controlled by the toggle becomes visible.', artifactId: await evidenceShot('nothing shown') });
		}
		if (result.region) {
			const vw = page.viewportSize().width;
			const vh = page.viewportSize().height;
			if (result.region.right > vw + 2 || result.region.left < -2) {
				add('opens_offscreen', { category: 'layout', severity: 'medium', confidence: 0.85, title: `"${trigger.label}" opens a panel that is cut off by the screen edge`,
					actual: `The opened panel ${result.regionSelector} spans x=${Math.round(result.region.left)}…${Math.round(result.region.right)}px in a ${vw}px-wide viewport, so part of it is off-screen.`,
					expected: 'Opened menus and panels fit inside the viewport.', artifactId: await evidenceShot('off-screen panel') });
			}
			if (['fixed'].includes(result.position) && result.region.bottom > vh + 2 && result.region.height > vh * 0.5) {
				add('opens_offscreen', { category: 'layout', severity: 'medium', confidence: 0.6, title: `"${trigger.label}" opens a fixed panel taller than the screen`,
					actual: `The fixed panel ${result.regionSelector} is ${Math.round(result.region.height)}px tall in a ${vh}px viewport; its lower part cannot be scrolled into view.`,
					expected: 'Fixed panels fit the viewport or scroll internally (max-height: 100vh; overflow: auto).', artifactId: await evidenceShot('panel taller than screen') });
			}
			if (result.sampled >= 2 && result.covered >= Math.ceil(result.sampled * 0.6)) {
				add('opens_behind', { category: 'layout', severity: 'high', confidence: 0.85, title: `"${trigger.label}" opens behind other page content`,
					actual: `The opened panel ${result.regionSelector} is covered by ${result.coverer} at ${result.covered} of ${result.sampled} sampled points, so its items cannot be seen or clicked.`,
					expected: 'Opened menus and dropdowns appear above the page content.', artifactId: await evidenceShot('panel behind content') });
			}
			if (result.clippedBy) {
				add('clipped_by_container', { category: 'layout', severity: 'medium', confidence: 0.75, title: `"${trigger.label}" panel is clipped by its container`,
					actual: `The opened panel ${result.regionSelector} extends beyond ${result.clippedBy}, which has overflow hidden, so part of the panel is cut off.`,
					expected: 'Dropdowns and popovers are fully visible.', artifactId: await evidenceShot('clipped panel') });
			}
			if (result.effectiveOpacity > 0.05 && result.effectiveOpacity < 0.9) {
				// Confirm persistent opacity on the very same panel. A delayed
				// transition that completes is still recorded in the timeline.
				const later = await page.evaluate(async selector => {
					const panel = document.querySelector(selector);
					if (!panel) return;
					await new Promise(resolve => setTimeout(resolve, 350));
					if (!panel.isConnected || document.querySelector(selector) !== panel || !panel.getClientRects().length) return;
					let alpha = 1;
					for (let node = panel; node && node !== document.body; node = node.parentElement) {
						const style = getComputedStyle(node);
						if (style.visibility === 'hidden') return;
						alpha *= Number(style.opacity);
					}
					return alpha;
				}, result.panelMatch).catch(() => undefined);
				if (later == null || later <= 0.05) gap(trigger, 'could not confirm the same visible panel after the opacity measurement.');
				else if (later >= 0.9) timings.push(viewport + ' · ' + trigger.label + ': panel finished fading after the 1.5 s observation.');
				else add('animation_unfinished', { severity: 'medium', confidence: 0.7, title: `"${trigger.label}" panel stays semi-transparent`,
					actual: `The panel ${result.regionSelector} was at ${Math.round(result.effectiveOpacity * 100)}% opacity after 1.5 s and ${Math.round(later * 100)}% on recheck.`,
					expected: 'Open animations end with the panel fully visible.', artifactId: await evidenceShot('unfinished animation') });
			}
			// Phones and tablets draw overlay scrollbars that take no width, so a removed scrollbar
			// cannot shift anything there: an emulated mobile viewport would only report the desktop scrollbar.
			scrollbarShift = !touch && result.position === 'fixed' && (result.horizontalShift >= 8 || result.clientWidthChange >= 8);
			if (scrollbarShift) {
				add('scrollbar_shift', { category: 'layout', severity: 'low', confidence: 0.65, title: `Page content jumps sideways when "${trigger.label}" opens`,
					actual: `Opening the overlay shifted page content ${Math.max(result.horizontalShift, result.clientWidthChange)}px horizontally (usually the scrollbar disappearing).`,
					expected: 'The page behind an overlay does not move.' });
			}
			if (result.modal && !result.focusInside) {
				add('focus_not_moved', { category: 'accessibility', severity: 'medium', confidence: 0.7, title: `Focus stays behind the "${trigger.label}" dialog`,
					actual: 'A modal dialog opened but keyboard focus remained on the page behind it.', expected: 'Focus moves into the dialog when it opens.' });
			}
		}
		// Animation quality.
		// Loading spinners and other infinite animations are not open/close transitions.
		if (result.hiddenMs >= 1000 && result.events.some(event => event.panelAnimation)) {
			add('slow_animation', { severity: result.hiddenMs >= 1500 ? 'medium' : 'low', confidence: 0.75, title: `"${trigger.label}" is slow to show its panel`,
				actual: `The controlled panel was still out of view ${result.hiddenMs} ms after the click and an animation was observed on that panel.`,
				expected: 'Menus and panels respond within about 300 ms.' });
		}
		const layoutAnimated = [...new Set(starts.filter(event => event.property && LAYOUT_PROPERTIES.test(event.property) && seconds(event.duration) >= 0.15).map(event => `${event.target} (${event.property})`))];
		if (layoutAnimated.length) {
			add('layout_animation', { category: 'performance', severity: 'low', confidence: 0.7, title: `"${trigger.label}" animates layout properties`,
				actual: `Animated layout properties: ${layoutAnimated.slice(0, 4).join(', ')}. These force layout every frame and stutter on slower devices.`,
				expected: 'Animations use transform and opacity.' });
		}
		if (frames.length) filmstrips.push({ label: `${viewport} · ${trigger.label}`, url, frames });

		// Close behaviour.
		// Escape is expected to close overlays (dialogs, menus, popovers), not in-flow accordions.
		const overlay = ['absolute', 'fixed'].includes(result.position);
		// Unexpected DOM changes while it is open: the page under an overlay moving, unrelated content vanishing.
		if (result.region && domBefore) {
			const domOpen = await snapshotPage(page, { exclude: [triggerSelector, result.panelMatch] });
			const opened = diffSnapshots(domBefore, domOpen);
			// The scrollbar check above already reports a sideways jump; touch screens have no scrollbar to remove.
			out.push(...openChangeCandidates(opened, { overlay: overlay && !touch && !scrollbarShift, modal: Boolean(result.modal), trigger: trigger.label, base }));
		}
		if (result.region && (result.modal || result.role === 'menu' || result.role === 'listbox' || overlay && trigger.expanded !== null)) {
			await page.keyboard.press('Escape').catch(() => {});
			await page.waitForTimeout(600);
			const closed = !await regionVisible(page, result.panelMatch);
			// Closed, but did it leave an invisible layer that swallows clicks, or a changed page?
			if (closed) {
				out.push(...clickBlockerCandidates(await findClickBlockers(page), { url, viewport, after: trigger.label, baseline: blockersAtLoad }));
				if (domBefore) out.push(...closeChangeCandidates(diffSnapshots(domBefore, await snapshotPage(page, { exclude: [triggerSelector] })), { trigger: trigger.label, base: { ...base, steps: [...base.steps, 'Press Escape to close it'] } }));
			}
			if (!closed) {
				add('escape_does_not_close', { category: 'accessibility', severity: result.modal ? 'medium' : 'low', confidence: 0.7, title: `Escape does not close "${trigger.label}"`,
					actual: `After pressing Escape the ${result.modal ? 'dialog' : 'menu'} ${result.regionSelector} is still open.`, expected: 'Escape closes menus and dialogs.' });
			}
		}
		// DOM integrity while open: opening must not create duplicate ids or references to nothing.
		const healthOpen = result.region ? await domHealth(page) : undefined;
		if (healthBefore && healthOpen) {
			const newDuplicates = healthOpen.duplicateIds.filter(id => !healthBefore.duplicateIds.includes(id));
			const newBroken = healthOpen.brokenRefs.filter(ref => !healthBefore.brokenRefs.includes(ref));
			if (newDuplicates.length || newBroken.length) add('dom_invalid_after_open', { category: 'dom', severity: newBroken.length ? 'medium' : 'low', confidence: 0.8,
				title: `Opening "${trigger.label}" leaves the DOM invalid`,
				actual: `After the panel opened: ${[newDuplicates.length ? `duplicate ids ${newDuplicates.slice(0, 5).join(', ')}` : '', newBroken.length ? `references to missing elements ${newBroken.slice(0, 5).join(', ')}` : ''].filter(Boolean).join('; ')}.`,
				expected: 'Opened content has unique ids and its ARIA references resolve.', fix: DOM_FIX.dom_invalid_after_open });
		}
		// Restore the base state only when the control left something changed.
		const stillOpen = result.region && await regionVisible(page, result.panelMatch);
		// DOM leak: open and close the same control a few more times; a correct
		// component returns to the same element count every time it closes.
		if (result.region && !stillOpen && leakChecks < 2 && Date.now() < deadline - 8000) {
			leakChecks++;
			const locator = page.locator(`[data-qase-trigger="${trigger.id}"]`).first();
			const counts = [(await domHealth(page))?.nodes];
			for (let cycle = 0; cycle < 3; cycle++) {
				const opened = await browser.interact(async () => { await revealInLayout(locator); await locator.click({ timeout: 3000 }); await page.waitForTimeout(450); }).then(() => true, () => false);
				if (!opened) break;
				await page.keyboard.press('Escape').catch(() => {});
				await page.waitForTimeout(450);
				if (await regionVisible(page, result.panelMatch)) await browser.interact(() => locator.click({ timeout: 3000 })).catch(() => {});
				await page.waitForTimeout(300);
				counts.push((await domHealth(page))?.nodes);
			}
			const valid = counts.every(Number.isFinite) && counts.length === 4;
			const steps = valid ? counts.slice(1).map((count, index) => count - counts[index]) : [];
			if (valid && steps.every(step => step >= 10) && counts[3] - counts[0] >= 45) {
				add('dom_leak', { category: 'dom', severity: counts[3] - counts[0] >= 300 ? 'medium' : 'low', confidence: 0.75,
					title: `"${trigger.label}" adds elements every time it is opened and closed (DOM leak)`,
					actual: `Element count after each close: ${counts.join(' → ')} (+${steps.join(', +')}). Closing does not remove what opening created, so the page grows and slows the longer it is used.`,
					expected: 'Opening and closing a control returns the page to the same number of elements.', fix: DOM_FIX.dom_leak,
					steps: [...base.steps, 'Close it (Escape)', 'Repeat open and close 3 times', 'Compare document.getElementsByTagName("*").length after each close'] });
			}
			// The repeated opening changed the page: start the next control from a clean load.
			if (discardAfterControl) break;
			await restoreForNextControl();
			continue;
		}
		if (discardAfterControl) break;
		if (followSibling) { nextSibling = true; continue; }
		if (stillOpen || result.mutations > 20 || result.position === 'fixed') {
			await restoreForNextControl();
		} else {
			await page.keyboard.press('Escape').catch(() => {});
		}
	}
	for (const key of testedKeys) seen?.add(key);
	let previousFaq;
	for (const suspect of suspects) {
		const { trigger, timing, name, add, faqToggle } = suspect;
		const adjacentFaq = Boolean(previousFaq && previousFaq === suspect.predecessor);
		const repeat = await remeasure(page, suspect, browser, reload, url, limit, deadline, adjacentFaq).catch(() => undefined);
		previousFaq = repeat && !repeat.gap && faqToggle ? trigger : undefined;
		if (!repeat || repeat.gap) {
			gap(trigger, repeat?.gap ?? 'had an animation delay that could not be safely rechecked without screenshots.');
			continue;
		}
		const action = suspect.filterKey ? 'filtering' : faqToggle?.open ? 'closing' : 'opening';
		timings.push(name + ': ' + action + ' repeat without screenshots, worst ' + repeat.worst + ' ms. ' + (repeat.suspect ? 'Delay reproduced.' : 'Delay did not reproduce.')
			+ ' ' + repeat.slow + ' of ' + repeat.count + ' intervals over 50 ms.');
		if (repeat.suspect) add('janky_animation', { severity: 'medium', confidence: 0.85, title: '“' + trigger.label + '” animation stutters',
			actual: 'Slow animation frames reproduced on two ' + action + 's. Worst interval ' + timing.worst + ' ms with captures and ' + repeat.worst + ' ms without captures.'
				+ ' Intervals over 50 ms: ' + timing.slow + '/' + timing.count + ' with captures, ' + repeat.slow + '/' + repeat.count + ' without captures.',
			expected: 'The control animates smoothly without repeated frame stalls.' });
	}
	return { candidates: out, tested, filmstrips, timings, timingGap };
}

/** Desktop-only: hover navigation items that own a submenu. */
export async function testHoverMenus(page, { url, viewport, save, limit = 4 }) {
	const out = [];
	const items = await page.evaluate(limit => {
		const result = [];
		for (const item of document.querySelectorAll('nav li, header li, [role=menubar] > *')) {
			if (result.length >= limit) break;
			const submenu = item.querySelector(':scope > ul, :scope > div, :scope > [role=menu]');
			const link = item.querySelector(':scope > a, :scope > button, :scope > span');
			if (!submenu || !link) continue;
			const s = getComputedStyle(submenu);
			const hidden = s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) < 0.1 || submenu.getBoundingClientRect().height < 2;
			if (!hidden) continue;
			const id = `h${result.length}`;
			link.setAttribute('data-qase-hover', id);
			submenu.setAttribute('data-qase-submenu', id);
			result.push({ id, label: (link.innerText || '').trim().slice(0, 50) });
		}
		return result;
	}, limit).catch(() => []);
	for (const item of items) {
		try {
			const link = page.locator(`[data-qase-hover="${item.id}"]`).first();
			const box = await link.boundingBox();
			if (!box) continue;
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.waitForTimeout(450);
			const submenu = page.locator(`[data-qase-submenu="${item.id}"]`).first();
			const subBox = await submenu.boundingBox().catch(() => null);
			const shown = subBox && subBox.height > 4 && await regionVisible(page, `[data-qase-submenu="${item.id}"]`);
			if (!shown) continue; // click-to-open menus are covered by the toggle tests
			// Travel to the first submenu entry in small steps, as a person would.
			const target = { x: subBox.x + Math.min(40, subBox.width / 2), y: subBox.y + Math.min(14, subBox.height / 2) };
			await page.mouse.move(target.x, target.y, { steps: 12 });
			await page.waitForTimeout(250);
			if (!await regionVisible(page, `[data-qase-submenu="${item.id}"]`)) {
				const bytes = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
				out.push(candidate({ detector: 'motion.submenu_hover_gap', category: 'navigation', severity: 'medium', confidence: 0.75, url, viewport,
					title: `"${item.label}" submenu closes before the pointer can reach it`,
					actual: `Hovering "${item.label}" opens its submenu, but moving the pointer down to the first submenu entry closes it, so its links cannot be clicked.`,
					expected: 'The submenu stays open while the pointer moves into it.',
					steps: [`Open ${url} on desktop`, `Hover "${item.label}"`, 'Move the pointer down into the submenu'],
					fix: MOTION_FIX.submenu_hover_gap, artifactId: bytes ? await save(bytes, `${viewport}: submenu closes`) : undefined, data: { key: `hover:${item.label}` } }));
			}
		} catch { /* one menu failing does not stop the others */ }
		await page.mouse.move(2, 2).catch(() => {});
		await page.waitForTimeout(200);
	}
	return out;
}

/** Runs in a reducedMotion:'reduce' context: motion should be minimal. */
export async function testReducedMotion(page, { url, viewport }) {
	const result = await page.evaluate(() => {
		const moving = [];
		for (const animation of document.getAnimations()) {
			const effect = animation.effect;
			const timing = effect?.getComputedTiming?.() ?? {};
			const target = effect?.target;
			if (!target || timing.duration < 300) continue;
			const keyframes = effect.getKeyframes?.() ?? [];
			const properties = new Set(keyframes.flatMap(frame => Object.keys(frame)).filter(key => !['offset', 'easing', 'composite', 'computedOffset'].includes(key)));
			const motion = [...properties].some(property => /transform|translate|rotate|scale|left|top|right|bottom|margin/.test(property));
			if (!motion) continue;
			const r = target.getBoundingClientRect();
			if (r.width < 24 || r.height < 24) continue;
			moving.push({ target: target.id ? `#${target.id}` : `${target.tagName.toLowerCase()}${target.classList.length ? '.' + [...target.classList].slice(0, 2).join('.') : ''}`,
				duration: Math.round(timing.duration), infinite: timing.iterations === Infinity, properties: [...properties].slice(0, 4) });
		}
		return moving.slice(0, 6);
	}).catch(() => []);
	if (!result.length) return [];
	return [candidate({ detector: 'motion.reduced_motion_ignored', category: 'accessibility', severity: result.some(item => item.infinite) ? 'medium' : 'low', confidence: 0.75, url, viewport,
		title: 'Animations keep running when the user asks for reduced motion',
		actual: `With prefers-reduced-motion: reduce, these elements still animate: ${result.map(item => `${item.target} (${item.properties.join('/')}, ${item.duration} ms${item.infinite ? ', infinite' : ''})`).join('; ')}.`,
		expected: 'Non-essential motion is removed or reduced under prefers-reduced-motion (WCAG 2.3.3).',
		steps: ['Enable "Reduce motion" in the operating system', `Open ${url}`], fix: MOTION_FIX.reduced_motion_ignored, data: { key: 'reduced_motion', siteWide: true } })];
}
