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
export const DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|purchase|buy now|checkout|place order|transfer|close account|publish|post|submit|sign ?up|register|create account|update|upgrade|downgrade|follow|add to cart|buy|withdraw|deactivate|reset|purge|drop|truncate)\b/i;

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

	/** Locator for an inventory descriptor, by the strongest selector available. */
	function locatorFor(element) {
		const inFrame = element.frameId && element.frameId !== 'main' ? null : page;
		const target = inFrame ?? page;
		if (element.shadowHostSelector) {
			const inner = element.cssSelector?.split(' >>> ').pop() ?? element.elementId;
			return target.locator(`${element.shadowHostSelector} >>> ${inner}`);
		}
		if (element.cssSelector) return target.locator(element.cssSelector);
		if (element.xpathSelector) return target.locator(`xpath=${element.xpathSelector}`);
		throw Object.assign(new Error(`Element ${element.elementId} has no usable selector.`), { code: 'FUNCTIONAL_NO_SELECTOR' });
	}

	function labelOf(element) {
		return String(element.accessibleName ?? element.text ?? element.attributes?.id ?? element.elementId ?? '').slice(0, 80);
	}

	async function run(verb, element, work, { noRetry = false } = {}) {
		const evidence = { ...emptyEvidence(), verb, elementId: element.elementId, label: labelOf(element) };
		if (isDestructive(evidence.label) || isDestructive(String(element.attributes?.id ?? ''))) {
			evidence.refused = `Refused before dispatch: "${evidence.label}" matches the destructive-label set; explicit authorization is required.`;
			return evidence;
		}
		evidence.detail = { noRetry };
		evidence.before = await pageSnapshot(page);
		try {
			// Offscreen elements scroll into view first (the QA explorer's
			// pattern); never a force-click fallback.
			const locator = locatorForSafe(element);
			if (locator && verb !== 'keyboard' && verb !== 'blur') {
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
		return evidence;
	}

	return {
		locatorFor,
		labelOf,
		settle: () => browser.settle(page, { quietMs: timeout.settle }),

		/** Click (single). Submit-type controls are marked noRetry by the caller. */
		async click(element, options = {}) {
			const locator = locatorFor(element);
			return run('click', element, () => (browser.activate ? browser.activate(locator, { timeout: timeout.click }) : locator.click({ timeout: timeout.click })), { noRetry: options.submit === true });
		},

		async doubleClick(element) {
			const locator = locatorFor(element);
			return run('double-click', element, () => locator.dblclick({ timeout: timeout.click }));
		},

		/** Fill with synthetic data (cap; password values never recorded). */
		async fill(element, value, { verb = 'fill' } = {}) {
			const locator = locatorFor(element);
			const safe = String(value ?? '').slice(0, FILL_CAP);
			const evidence = await run(verb, element, () => locator.fill(safe, { timeout: timeout.fill }));
			if (evidence.dispatched) {
				evidence.elementState = await locator.evaluate((el, expected) => ({
					accepted: el.value === expected && (!el.validity || el.validity.valid),
					typeMismatch: el.value === expected && el.willValidate ? el.validity.typeMismatch : undefined,
				}), safe, { timeout: timeout.fill }).catch(() => undefined);
			}
			if (element.inputType === 'password') evidence.detail = { valueLength: safe.length, valueRecorded: false };
			return evidence;
		},

		/** Type (per-key) with optional trailing key. */
		async type(element, text, { then } = {}) {
			const locator = locatorFor(element);
			const safe = String(text ?? '').slice(0, FILL_CAP);
			return run('type', element, async () => {
				await locator.pressSequentially(safe, { timeout: timeout.fill, delay: 10 });
				if (then) await locator.press(then, { timeout: timeout.keyboard });
			});
		},

		async select(element, value) {
			const locator = locatorFor(element);
			return run('select', element, () => locator.selectOption(String(value), { timeout: timeout.select }));
		},

		/** Check/uncheck toggles via locator assertions on state. */
		async setChecked(element, checked) {
			const locator = locatorFor(element);
			return run(checked ? 'check' : 'uncheck', element, async () => {
				const current = await locator.isChecked({ timeout: timeout.click }).catch(() => null);
				if (current === checked) return;
				await (browser.activate ? browser.activate(locator, { timeout: timeout.click }) : locator.click({ timeout: timeout.click }));
			});
		},

		async check(element) { return this.setChecked(element, true); },
		async uncheck(element) { return this.setChecked(element, false); },

		async hover(element) {
			const locator = locatorFor(element);
			return run('hover', element, () => locator.hover({ timeout: timeout.hover }));
		},

		async focus(element) {
			const locator = locatorFor(element);
			const evidence = await run('focus', element, () => locator.focus({ timeout: timeout.hover }));
			if (evidence.dispatched) {
				const focusable = await locator.evaluate(el => el.getRootNode().activeElement === el, undefined, { timeout: timeout.hover }).catch(() => undefined);
				evidence.elementState = { focusable };
			}
			return evidence;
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
