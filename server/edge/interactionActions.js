/**
 * Edge DOM Phase 08 · interaction action dispatch (ticket #24491).
 *
 * The ONLY Edge-side acting layer. Every action dispatches REAL
 * Playwright commands against the live Microsoft Edge page — clicks via
 * locator.click, typing via fill/pressSequentially, keys via
 * keyboard.press, hover via locator.hover, scroll via
 * locator.scrollIntoViewIfNeeded + mouse.wheel, focus/blur via
 * element .focus()/.blur() (locator.evaluate — the only JS-event path
 * that matches native focus semantics), select via selectOption, upload
 * via setInputFiles. No synthetic events to fake an interaction.
 *
 * SAFETY (hard rules, from the Phase 08 request):
 *   - Destructive-labeled actions are REFUSED before any dispatch
 *     (EDGE_DESTRUCTIVE regex, shared convention with the Chrome track).
 *     Sensitive flows (payments, registrations, deletions) run only with
 *     explicit per-run authorization (dry-run / confirmation safety,
 *     request §2.6) — `authorized: true` + `confirm: true` on the step.
 *   - Retries apply to idempotent actions only; submit-class actions are
 *     NEVER retried (EDGE_NO_RETRY).
 *   - Controlled test files only: file upload accepts a single
 *     allow-listed path inside /workspace/.qase/edge-uploads/ — never an
 *     arbitrary user path.
 *
 * HONESTY: a dispatched action is NOT success. The result record carries
 * `dispatched: true` plus the automation outcome; effect validation is
 * interactionValidation.js's job. Automation failures map to
 * EDGE_AUTOMATION_ERRORS entries — classified as browser automation
 * failures, NEVER app defects.
 */
import {
	EDGE_DESTRUCTIVE,
	EDGE_NO_RETRY,
	classifyAutomationError,
	isIdempotentAction,
} from './interactionVocabulary.js';

export const EDGE_INTERACTION_ACTIONS_VERSION = '1.0.0';

/** Bounded fill cap (shared convention with the Safari engine). */
const FILL_CAP = 2000;

/** Controlled upload directory (created on demand; never arbitrary paths). */
const UPLOAD_ROOT = '/workspace/.qase/edge-uploads';

function actionRefused(kind, reason) {
	return { ok: false, status: 'refused', dispatched: false, kind, reason };
}

function withTimeout(promise, timeoutMs, label) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Create the Edge interaction action dispatcher.
 *
 * @param {object} options
 *   page    — live Playwright page from the Edge session layer (required)
 *   config  — resolved interaction config { actionTimeoutMs, retries, keyBudget } (required)
 *   logger  — structured logger (optional)
 */
export function createEdgeInteractionActions({ page, config, logger } = {}) {
	if (!page || typeof page.locator !== 'function') {
		throw Object.assign(new Error('The Edge interaction dispatcher requires a live Playwright page.'), { code: 'EDGE_INTERACTION_NO_PAGE' });
	}
	if (!config || typeof config.actionTimeoutMs !== 'number') {
		throw Object.assign(new Error('The Edge interaction dispatcher requires the resolved interaction config (actionTimeoutMs).'), { code: 'EDGE_INTERACTION_NO_CONFIG' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const timeoutMs = config.actionTimeoutMs;
	const keyBudget = config.keyBudget ?? 25;

	/** Retry wrapper: idempotent actions only, transient failures only. */
	async function executeWithRetry(label, operation, action) {
		const attemptsAllowed = 1 + (isIdempotentAction(action) ? Math.max(0, config.retries ?? 0) : 0);
		let last;
		for (let attempt = 1; attempt <= attemptsAllowed; attempt += 1) {
			try {
				last = { ok: true, value: await operation() };
				return last;
			} catch (error) {
				last = { ok: false, error };
				const classification = classifyAutomationError(error);
				if (!['stale-element', 'element-not-found', 'not-interactable', 'timeout'].includes(classification.kind)) break; // non-transient: stop
				log.warn('edge-interaction.retry', { label, attempt, kind: classification.kind });
			}
		}
		return last;
	}

	function toActionResult(result, kind, extra) {
		if (result?.ok) return { ok: true, status: 'dispatched', ...extra, result };
		const classification = classifyAutomationError(result?.error);
		return {
			ok: false,
			status: 'automation-failed',
			...extra,
			automationError: classification.kind,
			automationMessage: classification.message,
			result,
		};
	}

	function requireAuthorization(step, kind) {
		// §2.6 dry-run/confirmation safety: a destructive-labeled step runs
		// only when the run explicitly authorizes it AND carries a confirm
		// flag — otherwise refused before any dispatch.
		if (EDGE_DESTRUCTIVE.test(step?.label ?? '') && !(step?.authorized === true && step?.confirm === true)) {
			return actionRefused(kind, `Action labeled "${step.label}" matches the destructive refusal set — refused before any dispatch. Sensitive actions require explicit test authorization (authorized + confirm) and never perform real payments/registrations.`);
		}
		return null;
	}

	/**
	 * Click an element. `target` = { strategy, value, context? } — a
	 * locator descriptor re-resolved through playwrightLocatorFor (same
	 * factory as the element locator service).
	 */
	async function click(step) {
		const kind = typeof step?.kind === 'string' && step.kind ? step.kind : 'click';
		const refused = requireAuthorization(step, kind);
		if (refused) return refused;
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'click requires a locator descriptor (target).');
		const result = await executeWithRetry(`click ${step?.label ?? ''}`, () => withTimeout(locator.click({ timeout: timeoutMs }), timeoutMs, 'click'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, label: step?.label ?? null });
	}

	/** Type text into an element. Sensitive values masked by the log layer. */
	async function type(step) {
		const kind = 'type';
		const refused = requireAuthorization(step, kind);
		if (refused) return refused;
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'type requires a locator descriptor (target).');
		if (typeof step?.text !== 'string' || step.text.length > FILL_CAP) {
			return actionRefused(kind, `type text must be a string ≤ ${FILL_CAP} chars (FILL_CAP).`);
		}
		const result = await executeWithRetry('type', () => withTimeout(locator.fill(step.text, { timeout: timeoutMs }), timeoutMs, 'type fill'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, label: step?.label ?? null });
	}

	/** Clear an input (idempotent). */
	async function clear(step) {
		const kind = 'clear';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'clear requires a locator descriptor (target).');
		const result = await executeWithRetry('clear', () => withTimeout(locator.fill('', { timeout: timeoutMs }), timeoutMs, 'clear'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Press a key (single or compound, e.g. 'Control+A'). */
	async function pressKey(step) {
		const kind = 'key';
		if (!step?.key) return actionRefused(kind, 'pressKey requires a key.');
		const result = await executeWithRetry(`key ${step.key}`, () => withTimeout(page.keyboard.press(step.key, { delay: 0 }), timeoutMs, 'key press'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, key: step.key });
	}

	/** Dispatch a key sequence (e.g. tab walk) — bounded by keyBudget. */
	async function pressKeys(step) {
		const kind = 'keys';
		if (!Array.isArray(step?.keys) || step.keys.length === 0) return actionRefused(kind, 'pressKeys requires a non-empty keys array.');
		if (step.keys.length > keyBudget) {
			return actionRefused(kind, `Key sequence of ${step.keys.length} exceeds the configured key budget (${keyBudget}).`);
		}
		const result = await executeWithRetry('keys', async () => {
			for (const key of step.keys) {
				await withTimeout(page.keyboard.press(key, { delay: 0 }), timeoutMs, 'key sequence');
			}
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, keys: step.keys });
	}

	/** Hover an element (real pointer move via Playwright). */
	async function hover(step) {
		const kind = 'hover';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'hover requires a locator descriptor (target).');
		const result = await executeWithRetry('hover', () => withTimeout(locator.hover({ timeout: timeoutMs }), timeoutMs, 'hover'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Focus an element (locator.evaluate .focus()). */
	async function focus(step) {
		const kind = 'focus';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'focus requires a locator descriptor (target).');
		const result = await executeWithRetry('focus', () => withTimeout(locator.evaluate(el => el.focus()), timeoutMs, 'focus'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Blur an element. */
	async function blur(step) {
		const kind = 'blur';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'blur requires a locator descriptor (target).');
		const result = await executeWithRetry('blur', () => withTimeout(locator.evaluate(el => el.blur()), timeoutMs, 'blur'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Scroll an element into view (real user scroll path). */
	async function scrollToElement(step) {
		const kind = 'scroll';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'scrollToElement requires a locator descriptor (target).');
		const result = await executeWithRetry('scroll-to-element', () => withTimeout(locator.scrollIntoViewIfNeeded({ timeout: timeoutMs }), timeoutMs, 'scroll to element'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Window scroll (top/bottom/position). */
	async function scrollWindow(step) {
		const kind = 'scroll-window';
		const result = await executeWithRetry('scroll-window', () => withTimeout(page.mouse.wheel(step?.left ?? 0, step?.top ?? 0), timeoutMs, 'window scroll'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/** Select an option on a native HTML select. */
	async function selectOption(step) {
		const kind = 'select';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'selectOption requires a locator descriptor (target).');
		if (step?.value === undefined && step?.text === undefined && !Array.isArray(step?.values)) {
			return actionRefused(kind, 'selectOption requires value, text or values.');
		}
		const value = step?.values ?? step?.value ?? step?.text;
		const result = await executeWithRetry('select-option', () => withTimeout(locator.selectOption(value, { timeout: timeoutMs }), timeoutMs, 'select option'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok });
	}

	/**
	 * Check / uncheck a checkbox or radio (Playwright native semantics —
	 * state setting with real input events, honest when not checkable).
	 */
	async function check(step) {
		const kind = 'check';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'check requires a locator descriptor (target).');
		const result = await executeWithRetry('check', async () => {
			if (step?.checked === false) {
				await withTimeout(locator.uncheck({ timeout: timeoutMs }), timeoutMs, 'uncheck');
			} else {
				await withTimeout(locator.check({ timeout: timeoutMs }), timeoutMs, 'check');
			}
			return true;
		}, { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, checked: step?.checked !== false });
	}

	/**
	 * File upload — controlled test files only. The path must be inside
	 * the allow-listed upload root; arbitrary paths are refused.
	 */
	async function uploadFile(step) {
		const kind = 'upload';
		const locator = locatorOf(step?.target ?? step?.locator);
		if (!locator) return actionRefused(kind, 'uploadFile requires a locator descriptor (target).');
		const path = String(step?.path ?? '');
		const normalized = path.startsWith('/') ? path : `${UPLOAD_ROOT}/${path}`;
		if (!normalized.startsWith(`${UPLOAD_ROOT}/`) || normalized.includes('..')) {
			return actionRefused(kind, `File upload path refused: only controlled test files inside ${UPLOAD_ROOT}/ are allowed.`);
		}
		const { access } = await import('node:fs/promises');
		try {
			await access(normalized);
		} catch {
			return actionRefused(kind, `Controlled test file not found: ${normalized}. Create it inside the upload root first.`);
		}
		const result = await executeWithRetry('upload', () => withTimeout(locator.setInputFiles(normalized, { timeout: timeoutMs }), timeoutMs, 'file upload'), { kind });
		return toActionResult(result, kind, { dispatched: !!result?.ok, path: normalized });
	}

	/** Create a bounded controlled test file (used by fixtures). */
	async function ensureControlledUploadFile({ name = 'qase-test.txt', content = 'QASE controlled upload test file.' } = {}) {
		const { mkdir, writeFile } = await import('node:fs/promises');
		await mkdir(UPLOAD_ROOT, { recursive: true });
		const path = `${UPLOAD_ROOT}/${name.replace(/[^\w.-]/g, '_')}`;
		await writeFile(path, content, 'utf8');
		return path;
	}

	/** Locator factory — the same mapping as the element locator service. */
	function locatorOf(target) {
		if (!target || typeof target !== 'object') return null;
		const strategy = target.strategy;
		const value = target.value ?? target;
		try {
			switch (strategy) {
				case 'role': {
					const spec = typeof value === 'object' && value !== null ? value : { role: value };
					return page.getByRole(spec.role, { name: spec.name, ...(spec.exact ? { exact: true } : {}) });
				}
				case 'label':
					return page.getByLabel(String(typeof value === 'object' ? value.value : value));
				case 'placeholder':
					return page.getByPlaceholder(String(typeof value === 'object' ? value.value : value));
				case 'test-id': {
					const spec = typeof value === 'object' && value !== null ? value : {};
					return page.locator(`[${spec.attribute ?? 'data-testid'}=${JSON.stringify(spec.value ?? '')}]`);
				}
				case 'id':
					return page.locator(`#${cssEscapeId(String(value))}`);
				case 'css':
					return page.locator(String(value));
				case 'text': {
					const spec = typeof value === 'object' && value !== null ? value : { value };
					return page.getByText(String(spec.value), { exact: Boolean(spec.exact) });
				}
				case 'xpath':
					return page.locator(`xpath=${value}`);
				case 'css-raw':
					return page.locator(String(value));
				default:
					return null;
			}
		} catch (error) {
			log.warn('edge-interaction.locator-build-failed', { strategy, error: String(error?.message ?? error) });
			return null;
		}
	}

	function cssEscapeId(value) {
		return String(value).replace(/([^\w-])/g, '\\$1');
	}

	return {
		click, type, clear, pressKey, pressKeys, hover, focus, blur,
		scrollToElement, scrollWindow, selectOption, check, uploadFile,
		ensureControlledUploadFile,
		classifyAutomationError, isIdempotentAction,
		DESTRUCTIVE: EDGE_DESTRUCTIVE, NO_RETRY: EDGE_NO_RETRY,
	};
}
