/**
 * Interaction execution layer (Phase 7.2).
 *
 * `createActor({ browser, page, session })` — the ONLY acting layer of the
 * functional engine. Reuses the existing QA browser primitives
 * (`interact`, `activate`, `goto`, `settle`); never launches its own
 * browser, never forced-clicks, and refuses destructive labels BEFORE any
 * dispatch. A verb that completes without throwing is NOT success — every
 * verb returns a record of dispatched vs observable evidence so the oracle
 * layer (7.3) can judge the outcome honestly.
 */

/**
 * The destructive-label refusal set. Same base terms as the QA explorer,
 * extended with the Phase 7 authorization list (persistent records,
 * publishing, payments, account changes).
 */
export const DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|purchase|buy now|checkout|place order|transfer|close account|publish|post|submit|sign ?up|register|create account|update (profile|account|settings|payment|password|billing)|upgrade|downgrade|follow|add to cart|buy|withdraw|reset (password|settings|data)|purge|drop (table|database|index|collection))\b/i;

/** Interactions that may duplicate an irreversible outcome — never retried. */
export const NO_RETRY = new Set(['click-submit', 'form-submit', 'radio-group']);

const FILL_CAP = 2000;
const DEFAULT_TIMEOUT = 5000;

/**
 * Evidence recorded per verb: dispatched (did the call run), observable DOM
 * facts before/after, console/network deltas, URL change. Functional result
 * judgment is deferred to the oracle.
 */
function emptyEvidence() {
	return {
		dispatched: false,
		verb: null,
		elementId: null,
		label: null,
		before: null,
		after: null,
		refused: null,
		error: null,
		syncFailure: null,
		detail: null,
	};
}

async function pageSnapshot(page) {
	if (!page || page.isClosed?.()) return null;
	try {
		return await page.evaluate(() => ({
			url: location.href,
			activeElement: document.activeElement ? (document.activeElement.tagName + (document.activeElement.id ? `#${document.activeElement.id}` : '')) : null,
			focusIn: null,
		}));
	} catch { return null; }
}

/**
 * Phase 08 A (#22634): element-level state snapshot for the target element
 * (value/checked/selected), so the oracles have a real before→after state
 * channel. Reads only non-sensitive controls: the CALLER gates sensitive
 * targets before this call (run()'s sensitiveTarget check) — password and
 * sensitive-named elements are never snapshotted, so no redaction path is
 * needed here.
 */
async function elementStateSnapshot(page, element) {
	const target = await (async () => {
		try {
			if (!element?.frameId || element.frameId === 'main') return page;
			const frames = typeof page.frames === 'function' ? page.frames() : [];
			const ordinalMatch = /^(.*)#(\d+)$/.exec(String(element.frameId));
			const bareUrl = ordinalMatch ? ordinalMatch[1] : String(element.frameId);
			const ordinal = ordinalMatch ? Number(ordinalMatch[2]) : 0;
			const byName = frames.find(f => (typeof f.name === 'function' ? f.name() : f.name) === element.frameId);
			if (byName) return byName;
			const byUrl = frames.filter(f => f.url?.() === bareUrl);
			if (ordinal >= byUrl.length) return null;
			return byUrl[ordinal] ?? null;
		} catch { return null; }
	})();
	if (!target) return null;
	const scope = element.shadowHostSelector
		? `${element.shadowHostSelector} >>> ${element.cssSelector?.split(' >>> ').pop() ?? ''}`
		: (element.cssSelector || element.xpathSelector);
	if (!scope) return null;
	const locator = target.locator(scope).first();
	return await locator.evaluate(node => {
		try {
			const tag = node?.tagName?.toLowerCase?.();
			if (!tag) return null;
			const state = { value: null, checked: null, selected: null, disabled: node.disabled === true };
			if (tag === 'input') {
				if (node.type === 'password') { state.value = null; }
				else if (typeof node.value === 'string') { state.value = node.value.slice(0, 120); }
				if (node.type === 'checkbox' || node.type === 'radio') state.checked = node.checked === true;
			} else if (tag === 'select') {
				state.value = node.multiple
					? Array.from(node.selectedOptions).map(o => String(o.value)).slice(0, 20)
					: (node.selectedIndex >= 0 ? String(node.options[node.selectedIndex]?.value ?? '') : null);
			} else if (tag === 'textarea' && typeof node.value === 'string') {
				state.value = node.value.slice(0, 120);
			}
			return state;
		} catch { return null; }
		}, { timeout: 3000 }).then(state => state || null).catch(() => null);
}

/**
 * Creates the actor. `browser` is a createQaBrowser() instance; `page` is
 * one of its open pages. `timeouts` overrides per-verb Playwright timeouts.
 * `isDestructive` can be narrowed by the caller; default is the shared set.
 */
export function createActor({ browser, page, session, timeouts = {}, isDestructive = label => DESTRUCTIVE.test(label) } = {}) {
	if (!browser || !page) {
		throw Object.assign(new Error('The functional actor needs the existing browser and page.'), { code: 'FUNCTIONAL_NO_ACTOR_TARGET' });
	}
	const timeout = { ...{ click: DEFAULT_TIMEOUT, fill: DEFAULT_TIMEOUT, select: DEFAULT_TIMEOUT, hover: 3000, keyboard: 2000, settle: 2500 }, ...timeouts };

	/** Locator for an inventory descriptor, by the strongest selector available. */
	function locatorForSafe(element) {
		try { return locatorFor(element); } catch { return null; }
	}

	/** Frame target for a descriptor, null when the frame is gone (safe form). */
	function frameTargetSafe(element) {
		try { return frameTargetFor(element?.frameId); } catch { return null; }
	}

	/** Locator for an inventory descriptor, by the strongest selector available. */
	function locatorFor(element) {
		// Phase 08 A (#22634) FIX: frame targeting. Previously `inFrame` was
		// null either way, so non-main-frame elements resolved on the MAIN
		// page and were silently mis-acted-on. Now an element carrying a
		// frameId (Phase 03/04 inspection, e.g. a frame name or `url:<url>`
		// stable id) resolves through the live Playwright frame that matches
		// that id; the match is verified by re-finding the frame by name,
		// frame.id()/_id, or URL (with the #ordinal suffix the enumerator
		// uses for same-URL frames). No match → the action is refused with a
		// FRAME_NOT_FOUND reason — we never fall back to the main page and
		// act on the wrong element.
		const target = frameTargetFor(element.frameId);
		if (element.shadowHostSelector) {
			const inner = element.cssSelector?.split(' >>> ').pop() ?? element.elementId;
			return target.locator(`${element.shadowHostSelector} >>> ${inner}`);
		}
		if (element.cssSelector) return target.locator(element.cssSelector).first();
		if (element.xpathSelector) return target.locator(`xpath=${element.xpathSelector}`).first();
		throw Object.assign(new Error(`Element ${element.elementId} has no usable selector.`), { code: 'FUNCTIONAL_NO_SELECTOR' });
	}

	/**
	 * Resolves the Playwright Frame (or the page) an element's frameId refers
	 * to. frameId 'main'/null → the page. Any other id → the live frame whose
	 * name / id / URL matches (the #ordinal suffix is stripped when matching
	 * by URL so same-URL frames still resolve). Refuses (throws) when the
	 * frame is gone — the caller records it as a blocked action, never a
	 * main-page mis-target.
	 */
	function frameTargetFor(frameId) {
		if (!frameId || frameId === 'main' || typeof page !== 'object' || page === null) return page;
		const frames = typeof page.frames === 'function' ? page.frames() : [];
		const ordinalMatch = /^(.*)#(\d+)$/.exec(String(frameId));
		const bareUrl = ordinalMatch ? ordinalMatch[1] : String(frameId);
		const ordinal = ordinalMatch ? Number(ordinalMatch[2]) : 0;
		const byName = frames.find(f => (typeof f.name === 'function' ? f.name() : f.name) === frameId);
		if (byName) return byName;
		const byFrameId = frames.find(f => {
			const raw = typeof f.id === 'function' ? f.id() : f.id;
			return typeof raw === 'string' && raw === frameId;
		});
		if (byFrameId) return byFrameId;
		const byUrl = frames.filter(f => f.url?.() === bareUrl);
		// Out-of-range ordinal → no frame (blocked), never a silent fall-back
		// to the first same-URL frame — that would target the wrong element.
		const picked = ordinal < byUrl.length ? byUrl[ordinal] : undefined;
		if (picked) return picked;
		throw Object.assign(new Error(`Element belongs to frame "${String(frameId).slice(0, 120)}" which is no longer attached to the page.`), { code: 'FUNCTIONAL_FRAME_NOT_FOUND' });
	}

	function labelOf(element) {
		return String(element.accessibleName ?? element.text ?? element.attributes?.id ?? element.elementId ?? '').slice(0, 80);
	}

	async function run(verb, element, work, { noRetry = false } = {}) {
		const evidence = { ...emptyEvidence(), verb, elementId: element.elementId, label: labelOf(element) };
		const sensitiveTarget = /password/i.test(String(element.inputType ?? '')) || /password|token|secret|credential/i.test(String(element.attributes?.name ?? ''));
		if (isDestructive(evidence.label) || isDestructive(String(element.attributes?.id ?? ''))) {
			evidence.refused = `Refused before dispatch: "${evidence.label}" matches the destructive-label set; explicit authorization is required.`;
			return evidence;
		}
		// Phase 08 A (#22634): a frame-resident element whose frame is gone is
		// BLOCKED, never re-targeted to the main page. The verifier sees the
		// frame-not-found reason; nothing is dispatched.
		if (element.frameId && element.frameId !== 'main' && !frameTargetSafe(element)) {
			evidence.blocked = `Target element belongs to frame "${String(element.frameId).slice(0, 120)}" which is not attached to the current page; the action was not dispatched to avoid acting on the wrong element.`;
			evidence.dispatched = false;
			return evidence;
		}
		evidence.before = await pageSnapshot(page);
		// Phase 08 A (#22634): element-level state channel for the oracles
		// (value/checked/selected). Password and sensitive-named controls are
		// never read — their state stays null.
		if (evidence.before && !sensitiveTarget) evidence.before.elementState = await elementStateSnapshot(page, element);
		try {
			// Offscreen elements scroll into view first (the QA explorer's
			// pattern); never a force-click fallback.
			const locator = locatorForSafe(element);
			if (locator && verb !== 'keyboard' && verb !== 'blur' && verb !== 'keyboard-chord') {
				// (pressChord owns its click — scrolling first would not double-focus)
			} else if (locator && verb !== 'keyboard' && verb !== 'blur') {
				await locator.scrollIntoViewIfNeeded({ timeout: Math.min(timeout.click, 2000) }).catch(() => {});
			}
			await browser.interact(async () => { await work(); });
			evidence.dispatched = true;
		} catch (error) {
			evidence.error = String(error?.message ?? error).split('\n')[0].slice(0, 200);
			evidence.syncFailure = classifySyncFailure(error);
			evidence.dispatched = false;
			return evidence;
		}
		await browser.settle(page, { quietMs: timeout.settle }).catch(() => {});
		evidence.after = await pageSnapshot(page);
		// Phase 08 A (#22634): after-state for the change-channel oracles.
		if (evidence.after && !sensitiveTarget) evidence.after.elementState = await elementStateSnapshot(page, element);
		evidence.detail = { noRetry };
		return evidence;
	}

	return {
		locatorFor,
		labelOf,

		/** Click (single). Submit-type controls are marked noRetry by the caller. */
		async click(element, options = {}) {
			const lazy = () => locatorFor(element);
			return run('click', element, () => (browser.activate ? browser.activate(lazy(), { timeout: timeout.click }) : lazy().click({ timeout: timeout.click })), { noRetry: options.submit === true });
		},

		async doubleClick(element) {
			const locator = locatorForSafe(element);
			return run('double-click', element, () => locator.dblclick({ timeout: timeout.click }));
		},

		/** Fill with synthetic data (cap; password values never recorded). */
		async fill(element, value, { verb = 'fill' } = {}) {
			const locator = locatorForSafe(element);
			const safe = String(value ?? '').slice(0, FILL_CAP);
			const evidence = await run(verb, element, () => locator.fill(safe, { timeout: timeout.fill }));
			if (element.inputType === 'password') evidence.detail = { valueLength: safe.length, valueRecorded: false };
			return evidence;
		},

		/** Type (per-key) with optional trailing key. */
		async type(element, text, { then } = {}) {
			const locator = locatorForSafe(element);
			const safe = String(text ?? '').slice(0, FILL_CAP);
			return run('type', element, async () => {
				await locator.pressSequentially(safe, { timeout: timeout.fill, delay: 10 });
				if (then) await locator.press(then, { timeout: timeout.keyboard });
			});
		},

		async select(element, value) {
			const locator = locatorForSafe(element);
			return run('select', element, () => locator.selectOption(String(value), { timeout: timeout.select }));
		},

		/** Check/uncheck toggles via locator assertions on state. */
		async setChecked(element, checked) {
			const locator = locatorForSafe(element);
			return run(checked ? 'check' : 'uncheck', element, async () => {
				const current = await locator.isChecked({ timeout: timeout.click }).catch(() => null);
				if (current === checked) return;
				await (browser.activate ? browser.activate(locator, { timeout: timeout.click }) : locator.click({ timeout: timeout.click }));
			});
		},

		/**
		 * Phase 08 A (#22634): toggle to the OPPOSITE state — a check verb on an
		 * already-checked box must actually change something (the change oracle
		 * needs a real signal), not no-op.
		 */
		async toggle(element) {
			const locator = locatorForSafe(element);
			return run('toggle', element, async () => {
				await (browser.activate ? browser.activate(locator, { timeout: timeout.click }) : locator.click({ timeout: timeout.click }));
			});
		},

		async check(element) { return this.setChecked(element, true); },
		async uncheck(element) { return this.setChecked(element, false); },

		async hover(element) {
			const locator = locatorForSafe(element);
			return run('hover', element, () => locator.hover({ timeout: timeout.hover }));
		},

		/**
		 * Phase 08 B (#22635): right-click (contextmenu). Dispatches only the
		 * input; whatever context menu opens is judged by the oracles.
		 */
		async rightClick(element) {
			const locator = locatorForSafe(element);
			return run('right-click', element, () => locator.click({ button: 'right', timeout: timeout.click }));
		},

		/**
		 * Phase 08 B (#22635): horizontal drag-and-drop between two elements
		 * using Playwright's native dragTo (HTML5 + mouse-event paths).
		 * No synthetic DOM events. Judgment is deferred to the oracles —
		 * dispatch is never success.
		 */
		async dragAndDrop(source, target) {
			const from = locatorForSafe(source);
			const to = locatorForSafe(target);
			return run('drag-drop', source, () => from.dragTo(to, { timeout: timeout.click }));
		},

		/** Page navigation verbs (Phase 08 B #22635). Back/forward/reload
		 * re-use the browser's own guards: the browser-wide policy applies
		 * before any navigation (allowedOrigins), so these can never leave
		 * the authorized origin set. */
		async navigateBack() {
			const evidence = { ...emptyEvidence(), verb: 'go-back', label: 'history back' };
			try {
				await browser.interact(async () => { await page.goBack({ waitUntil: 'domcontentloaded', timeout: timeout.click }).then(() => {}, () => {}); });
				evidence.dispatched = true;
				evidence.after = await pageSnapshot(page);
				evidence.before = { ...(evidence.after ?? {}), url: null };
			} catch (error) {
				evidence.error = String(error?.message ?? error).slice(0, 200);
			}
			return evidence;
		},
		async navigateForward() {
			const evidence = { ...emptyEvidence(), verb: 'go-forward', label: 'history forward' };
			try {
				await browser.interact(async () => { await page.goForward({ waitUntil: 'domcontentloaded', timeout: timeout.click }).then(() => {}, () => {}); });
				evidence.dispatched = true;
				evidence.after = await pageSnapshot(page);
				evidence.before = { ...(evidence.after ?? {}), url: null };
			} catch (error) {
				evidence.error = String(error?.message ?? error).slice(0, 200);
			}
			return evidence;
		},
		async reload() {
			const evidence = { ...emptyEvidence(), verb: 'reload', label: 'page reload' };
			try {
				await browser.interact(async () => { await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).then(() => {}, () => {}); });
				evidence.dispatched = true;
				evidence.after = await pageSnapshot(page);
				evidence.before = { ...(evidence.after ?? {}), url: null };
			} catch (error) {
				evidence.error = String(error?.message ?? error).slice(0, 200);
			}
			return evidence;
		},

		async focus(element) {
			const locator = locatorForSafe(element);
			return run('focus', element, () => locator.focus({ timeout: timeout.hover }));
		},

		/** Keyboard verb: Tab/Shift+Tab/Enter/Space/arrows/Escape on the page. */
		async press(key) {
			const evidence = { ...emptyEvidence(), verb: 'keyboard', label: key };
			try {
				await browser.interact(async () => { await page.keyboard.press(key, { timeout: timeout.keyboard }); });
				evidence.dispatched = true;
			} catch (error) {
				evidence.error = String(error?.message ?? error).slice(0, 200);
			}
			return evidence;
		},

		/**
		 * Phase 08 B (#22635): keyboard CHORD on a target element (combo keys
		 * such as Shift+Arrow, Ctrl+A, Shift+Tab). The element is CLICKED
		 * first — how a real user focuses it (locator.focus() alone leaves
		 * the caret at position 0, which makes Shift+Home/Shift+Arrow chords
		 * select nothing) — then the chord is pressed with Playwright's own
		 * combo semantics (modifier parts held down together). No synthetic
		 * DOM events. noRetry: a combo may have already acted once — a
		 * second attempt could duplicate its effect.
		 */
		async pressChord(element, combo) {
			const parts = String(combo ?? '').split('+').map(p => p.trim()).filter(Boolean);
			const locator = locatorForSafe(element);
			return run('keyboard-chord', element, async () => {
				await locator.click({ timeout: timeout.keyboard }).catch(() => {});
				await page.keyboard.press(parts.join('+'), { timeout: timeout.keyboard });
			}, { noRetry: true });
		},

		/** Escape key — closes dialogs/menus without confirming anything. */
		async escape() { return this.press('Escape'); },

		/** Blur via focus-body; focusout is observable, never instrumented. */
		async blur() {
			const evidence = { ...emptyEvidence(), verb: 'blur', label: 'blur' };
			try {
				await browser.interact(async () => { await page.evaluate(() => document.activeElement?.blur?.()); });
				evidence.dispatched = true;
			} catch (error) {
				evidence.error = String(error?.message ?? error).slice(0, 200);
			}
			return evidence;
		},

		timeouts: timeout,
	};
}

/** Transient (retryable) vs hard sync failure classification. */
export function classifySyncFailure(error) {
	const message = String(error?.message ?? error);
	if (/detached|stale|not attached|element handle was destroyed/i.test(message)) return 'stale-element';
	if (/timed? ?out|timeout/i.test(message)) return 'timeout';
	if (/not visible|outside of the viewport|hidden/i.test(message)) return 'not-visible';
	if (/intercepts pointer|covered|obscures/i.test(message)) return 'covered';
	if (/closed|crashed|Target closed|browser has been closed/i.test(message)) return 'disconnected';
	return 'unknown';
}

/** Whether a sync failure category is transient (bounded retry allowed). */
export function isTransient(syncFailure) {
	return syncFailure === 'timeout' || syncFailure === 'covered' || syncFailure === 'not-visible' || syncFailure === 'unknown';
}
