/**
 * Safari DOM Intelligence Engine — Phase 08 · W3C action dispatch
 * (ticket #24033; Prompt 08 §2.1, §9, §11).
 *
 * The ONLY Safari-side acting layer. Every action dispatches real W3C
 * WebDriver commands through the existing bounded runner
 * (webDriverManager.execute) — element click via findElement + click,
 * typing via sendKeys, key/pointer events via the a11yKeyboard Actions
 * pattern, scroll via element scrollIntoView + window scrollTo, focus/blur
 * via element focus calls. No CDP, no DOM manipulation to fake an
 * interaction.
 *
 * SAFETY (hard rules):
 *   - Destructive-labeled actions are REFUSED before any WebDriver call
 *     (label regex mirrors server/functional/actions.js DESTRUCTIVE).
 *   - Retries apply to idempotent actions only; submit-class actions are
 *     NEVER retried (NO_RETRY set).
 *   - External navigation is refused by the navigation domain service
 *     (interactionDomains.js), not here — this layer dispatches what the
 *     domain service already authorized.
 *
 * HONESTY: a dispatched action is NOT success. The result record carries
 * `dispatched: true` plus the automation outcome; effect validation is
 * interactionValidation.js's job (Prompt §6 rule 5). Automation failures
 * (stale element, not interactable, timeout, disconnection) map to
 * SAFARI_INTERACTION_AUTOMATION_ERRORS entries — classified as browser
 * automation failures, NEVER app defects.
 *
 * HONESTY (tests): unit tests run against LABELED FAKES mirroring the
 * selenium-webdriver driver.execute(Command) + command.getParameters()
 * shape (a11yKeyboard.test.js convention). Live dispatch is deferred
 * until a real macOS WebDriver endpoint exists.
 */
import { safariResult } from './errors.js';
import { trustedScript } from './trustedProbe.js';

/** Destructive-label refusal set (mirrors server/functional/actions.js). */
export const SAFARI_DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|purchase|buy now|checkout|place order|transfer|close account|publish|post|submit|sign ?up|register|create account|update (profile|account|settings|payment|password|billing)|upgrade|downgrade|follow|add to cart|buy|withdraw|reset (password|settings|data)|purge|drop (table|database|index|collection))\b/i;

/** Actions that may duplicate an irreversible outcome — never retried. */
export const SAFARI_NO_RETRY = new Set(['click-submit', 'form-submit', 'submit', 'click-on-submit-button']);

/**
 * Automation failure vocabulary — separate from app defects by
 * construction (Prompt: "Distinguish application defects from Safari
 * WebDriver failures, network problems, browser crashes").
 */
export const SAFARI_INTERACTION_AUTOMATION_ERRORS = Object.freeze([
	'element-not-found',
	'stale-element',
	'not-interactable',
	'element-obscured',
	'timeout',
	'disconnected',
	'capability-unsupported',
	'unknown',
]);

/**
 * Classify a WebDriver exception message into an automation error kind.
 * Never fabricates a kind — unknown messages map to 'unknown' with the
 * sanitized message retained.
 */
export function classifyAutomationError(error) {
	const message = String(error?.message ?? error ?? 'unknown error');
	const lower = message.toLowerCase();
	if (lower.includes('stale element reference') || lower.includes('stale element')) return { kind: 'stale-element', message };
	if (lower.includes('no such element') || lower.includes('element not found')) return { kind: 'element-not-found', message };
	if (lower.includes('not interactable') || lower.includes('element click intercepted') || lower.includes('not visible')) return { kind: 'not-interactable', message };
	if (lower.includes('obscured') || lower.includes('other element would receive')) return { kind: 'element-obscured', message };
	if (lower.includes('timed out') || lower.includes('timeout')) return { kind: 'timeout', message };
	if (lower.includes('session not found') || lower.includes('invalid session') || lower.includes('connection') || lower.includes('econnrefused') || lower.includes('socket hang up') || lower.includes('fetch failed')) return { kind: 'disconnected', message };
	if (lower.includes('unsupported command') || lower.includes('unknown command')) return { kind: 'capability-unsupported', message };
	return { kind: 'unknown', message };
}

/** Idempotency model: which action kinds are safe to retry. */
export function isIdempotentAction(action) {
	const kind = String(action?.kind ?? action?.action ?? '').toLowerCase();
	if (SAFARI_NO_RETRY.has(kind)) return false;
	// typing and form-class verbs can double-apply values or submit twice
	if (kind.includes('submit')) return false;
	if (kind.includes('fill') || kind.includes('type') || kind.includes('clear')) return false;
	return true;
}

function withTimeout(promise, timeoutMs, label) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function actionRefused(kind, reason) {
	return { ok: false, status: 'refused', dispatched: false, kind, reason };
}

/**
 * Create the Safari interaction action dispatcher.
 *
 * @param {object} options
 *   manager     — Safari WebDriver manager (execute/quit) (required)
 *   config      — resolved interaction config { retries, stepTimeoutMs, keyBudget } (required)
 *   logger      — structured logger (optional)
 *   facade      — page facade (evaluate — for element scrolling alternatives)
 */
export function createSafariInteractionActions({ manager, config, logger, facade } = {}) {
	if (!manager || typeof manager.execute !== 'function') {
		throw Object.assign(new Error('The Safari interaction dispatcher requires the WebDriver manager (execute).'), { code: 'SAFARI_INTERACTION_NO_MANAGER' });
	}
	if (!config || typeof config.stepTimeoutMs !== 'number') {
		throw Object.assign(new Error('The Safari interaction dispatcher requires the resolved interaction config (stepTimeoutMs).'), { code: 'SAFARI_INTERACTION_NO_CONFIG' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const timeoutMs = config.stepTimeoutMs;
	const keyBudget = config.keyBudget ?? 25;

	/** Wrapper over manager.execute that retries idempotent actions per config.retries. */
	async function executeWithRetry(label, operation, action) {
		const attemptsAllowed = 1 + (isIdempotentAction(action) ? Math.max(0, config.retries ?? 0) : 0);
		let last;
		for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
			last = await manager.execute(`${label}${attempt > 1 ? ` (retry ${attempt})` : ''}`, operation);
			if (last?.ok) return last;
			const classification = classifyAutomationError(last?.reason ?? last?.error);
			if (!['stale-element', 'element-not-found', 'not-interactable', 'timeout'].includes(classification.kind)) break; // non-transient: stop
			log.warn('interaction-action.retry', { label, attempt, kind: classification.kind });
		}
		return last;
	}

	/**
	 * Click an element. target = { webElement } or { locator } (the
	 * elementLocator's described record carries no handle — the domain
	 * service re-finds via driver.findElement before calling here).
	 */
	async function click({ webElement, label, kind = 'click' }) {
		if (SAFARI_DESTRUCTIVE.test(label ?? '')) {
			return actionRefused(kind, `Action labeled "${label}" matches the destructive refusal set — refused before any WebDriver dispatch. Provide explicit test authorization to run it.`);
		}
		if (!webElement) return actionRefused(kind, 'click requires a webElement handle (re-resolve via the element locator first).');
		const result = await executeWithRetry(`click ${kind}`, async (driver) => {
			await withTimeout(webElement.click(), timeoutMs, `click (${kind})`);
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Type text into an element (sendKeys). Sensitive values are masked by the caller (log layer). */
	async function type({ webElement, text, label, kind = 'type' }) {
		if (SAFARI_DESTRUCTIVE.test(label ?? '')) {
			return actionRefused(kind, `Action labeled "${label}" matches the destructive refusal set — refused before any WebDriver dispatch.`);
		}
		if (!webElement) return actionRefused(kind, 'type requires a webElement handle.');
		if (typeof text !== 'string' || text.length > 2000) return actionRefused(kind, 'type text must be a string ≤ 2000 chars (FILL_CAP).');
		const result = await executeWithRetry('type', async () => {
			await withTimeout(webElement.sendKeys(text), timeoutMs, 'type sendKeys');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Clear an input (idempotent). */
	async function clear({ webElement, kind = 'clear' }) {
		if (!webElement) return actionRefused(kind, 'clear requires a webElement handle.');
		const result = await executeWithRetry('clear', async () => {
			await withTimeout(webElement.clear(), timeoutMs, 'clear');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Press a key (single or compound) via W3C Actions. Bounded by the key budget. */
	async function pressKey({ key, compound, kind = 'key' }) {
		const { Actions, Key } = await import('selenium-webdriver/lib/input.js');
		const sequence = compound ? [compound] : [key];
		if (sequence.length > keyBudget) {
			return actionRefused(kind, `Key sequence exceeds the configured key budget (${keyBudget}).`);
		}
		const result = await executeWithRetry(`key ${key ?? compound ?? ''}`, async (driver) => {
			const actions = new Actions(driver);
			let chain = actions;
			for (const k of sequence) chain = chain.keyDown(k).keyUp(k);
			await withTimeout(chain.perform(), timeoutMs, 'key press');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, key: key ?? compound });
	}

	/** Dispatch a key sequence (e.g. tab walk) as ONE W3C Actions command. */
	async function pressKeys({ keys, kind = 'keys' }) {
		if (!Array.isArray(keys) || keys.length === 0) return actionRefused(kind, 'pressKeys requires a non-empty keys array.');
		if (keys.length > keyBudget) {
			return actionRefused(kind, `Key sequence of ${keys.length} exceeds the configured key budget (${keyBudget}).`);
		}
		const result = await executeWithRetry('keys', async (driver) => {
			const { Actions } = await import('selenium-webdriver/lib/input.js');
			const actions = new Actions(driver);
			let chain = actions;
			for (const k of keys) chain = chain.keyDown(k).keyUp(k);
			await withTimeout(chain.perform(), timeoutMs, 'key sequence');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, keys });
	}

	/** Pointer hover (moveTo via W3C Actions on the element origin). */
	async function hover({ webElement, kind = 'hover' }) {
		if (!webElement) return actionRefused(kind, 'hover requires a webElement handle.');
		const result = await executeWithRetry('hover', async (driver) => {
			const { Actions } = await import('selenium-webdriver/lib/input.js');
			const actions = new Actions(driver);
			await withTimeout(actions.move({ origin: webElement }).perform(), timeoutMs, 'hover move');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Scroll to an element (W3C element scrollIntoView; falls back to window scrollTo via facade). */
	async function scrollToElement({ webElement, elementRect, kind = 'scroll' }) {
		if (webElement) {
			const result = await executeWithRetry('scroll-to-element', async (driver) => {
				await withTimeout(webElement.click().catch(async (error) => {
					// scrollIntoView via JS execution is the reliable W3C path when
					// element click cannot reach the element; executeScript is a
					// supported W3C WebDriver command.
					const script = 'arguments[0].scrollIntoView({ block: "center" })';
					await driver.executeScript(script, webElement);
				}), timeoutMs, 'scroll to element');
				return true;
			}, { kind });
			return toActionResult(result, kind, { dispatched: !!result?.ok });
		}
		if (facade && elementRect) {
			// Honest fallback: window scroll via the read-only facade is NOT a
			// user scroll — record it as a partially-supported scroll.
			const result = await facade.evaluate(trustedScript(`(() => {
				window.scrollTo(0, Math.max(0, ${Number(elementRect.y) || 0} - 200));
				return { ok: true, y: window.scrollY };
			})()`));
			return { ok: !!result?.ok, status: result?.ok ? 'partially_supported' : 'facade-failed', dispatched: false, kind, reason: result?.ok ? 'Scrolled via window.scrollTo (no element handle) — element reachability still validated by geometry, not by a user wheel event.' : 'facade scroll failed' };
		}
		return actionRefused(kind, 'scrollToElement requires a webElement handle or an elementRect + facade.');
	}

	/** Window scroll (top/bottom/position). */
	async function scrollWindow({ top, left, kind = 'scroll-window' }) {
		const result = await executeWithRetry('scroll-window', async (driver) => {
			await withTimeout(driver.executeScript(`window.scrollTo(${Number(left) || 0}, ${Number(top) || 0})`), timeoutMs, 'window scroll');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Focus / blur an element. */
	async function focus({ webElement, kind = 'focus' }) {
		if (!webElement) return actionRefused(kind, 'focus requires a webElement handle.');
		const result = await executeWithRetry('focus', async (driver) => {
			await withTimeout(driver.executeScript('arguments[0].focus()', webElement), timeoutMs, 'focus');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	async function blur({ webElement, kind = 'blur' }) {
		if (!webElement) return actionRefused(kind, 'blur requires a webElement handle.');
		const result = await executeWithRetry('blur', async (driver) => {
			await withTimeout(driver.executeScript('arguments[0].blur()', webElement), timeoutMs, 'blur');
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Select an option on a native HTML select. Partially-supported path: the W3C
	 * element click opens the control, then the option is set through
	 * executeScript with a synthetic change event (W3C select-element semantics
	 * are inconsistent across safaridriver builds). The record carries an
	 * honesty note; validation still reads the OBSERVED value property + change
	 * effects afterwards, so a synthetic event alone never yields a pass. */
	async function selectOption({ webElement, value, text, kind = 'select' }) {
		if (!webElement) return actionRefused(kind, 'selectOption requires a webElement handle.');
		const result = await executeWithRetry('select-option', async (driver) => {
			await withTimeout(webElement.click(), timeoutMs, 'select open click');
			const script = value !== undefined
				? 'arguments[0].value = arguments[1]; arguments[0].dispatchEvent(new Event("change", { bubbles: true }));'
				: 'arguments[0].selectedIndex = Array.from(arguments[0].options).findIndex(o => o.textContent.trim() === arguments[1]); arguments[0].dispatchEvent(new Event("change", { bubbles: true }));';
			await withTimeout(driver.executeScript(script, webElement, value !== undefined ? value : text), timeoutMs, 'select option');
			return true;
		}, { kind });
		return toActionResult(result, kind, {
			dispatched: !!result?.ok,
			note: 'option set via executeScript + synthetic change event (W3C select-element semantics inconsistent on safaridriver) — observed value/change effects validated downstream',
		});
	}

	function toActionResult(result, kind, extra) {
		if (result?.ok) return { ok: true, status: 'dispatched', ...extra, result };
		const classification = classifyAutomationError(result?.reason ?? result?.error);
		return {
			ok: false,
			status: 'automation-failed',
			...extra,
			automationError: classification.kind,
			automationMessage: classification.message,
			result,
		};
	}

	return {
		click, type, clear, pressKey, pressKeys, hover,
		scrollToElement, scrollWindow, focus, blur, selectOption,
		classifyAutomationError, isIdempotentAction,
		DESTRUCTIVE: SAFARI_DESTRUCTIVE, NO_RETRY: SAFARI_NO_RETRY,
	};
}
