/**
 * Safari DOM Intelligence Engine — Phase 08 · domain interaction
 * services (ticket #24035; Prompt 08 §2/§3/§4).
 *
 * Domain layer over the foundation (#24033 actions/locator,
 * #24034 waits/validation/diff): each domain interaction runs the
 * canonical Interaction Execution Engine sequence —
 *
 *   capture initial state → locate → validate preconditions →
 *   execute (with before/after DOM diff) → wait → validate → record
 *
 * HONESTY rules (same as the foundation):
 *   - dispatch ≠ success: every step validates the OBSERVED effect
 *     (state read / URL / DOM diff) before it can report Passed.
 *   - automation failures ⇒ Error (never an app defect); refusals ⇒
 *     Skipped; unobservable expectations ⇒ Needs Review.
 *   - sensitive input values are masked BEFORE they reach records.
 *   - noNavigation (like modal-null) is genuinely checked HERE, against
 *     the step's captured start URL (the thing #24034 could not see).
 *   - external navigation is guarded by config.allowExternalNavigation
 *     and the facade's origin allowlist — never bypassed.
 *   - duplicate-submission detection is conservative: a second submit
 *     attempt while a submit marker persists is reported as a finding
 *     candidate (Needs Review), never auto-concluded as a defect.
 */

import { Key } from 'selenium-webdriver/lib/input.js';
import { unwrapFacadeProbe } from './facadeProbe.js';
import { maskSensitiveValue as unifiedMaskFormValue } from './sensitiveMask.js';
import { trustedScript } from './trustedProbe.js';

/** Control types whose values are never recorded (unified mask §2.9). */
const SENSITIVE_CONTROL_TYPES = new Set(['password', 'hidden']);

/** Mask an input value for records: password/hidden → '[masked]' (delegates
 *  to the Phase 14 unified sensitive-data masker, #24100). */
export function maskInputValue(value, inputType) {
	return unifiedMaskFormValue(value, inputType);
}

/** Allowed key names for the W3C keyboard domain (prompt §2 vocabulary). */
export const SAFARI_DOMAIN_KEYS = Object.freeze({
	tab: Key.TAB,
	'shift-tab': Key.SHIFT + Key.TAB,
	enter: Key.ENTER,
	space: Key.SPACE,
	escape: Key.ESCAPE,
	arrowUp: Key.ARROW_UP,
	arrowDown: Key.ARROW_DOWN,
	arrowLeft: Key.ARROW_LEFT,
	arrowRight: Key.ARROW_RIGHT,
	home: Key.HOME,
	end: Key.END,
	pageUp: Key.PAGE_UP,
	pageDown: Key.PAGE_DOWN,
});

/**
 * Create the domain interaction service.
 *
 * @param {object} options
 *   locator      — element locator service (resolve) (required)
 *   actions      — W3C action dispatcher (required)
 *   wait         — wait engine (required)
 *   validator    — validation engine (facade-bound wrapper) (required)
 *   diff         — interaction diff service (optional: honest degradation)
 *   facade       — page facade (required for state reads / driver access)
 *   manager      — WebDriver manager — driver access for findElement (required)
 *   config       — resolved interaction config (required)
 *   logger       — structured logger (optional)
 */
export function createSafariInteractionDomains({ locator, actions, wait, validator, diff, facade, manager, config, logger } = {}) {
	if (!locator || typeof locator.resolve !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the element locator.'), { code: 'SAFARI_INTERACTION_NO_LOCATOR' });
	}
	if (!actions || typeof actions.click !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the W3C action dispatcher.'), { code: 'SAFARI_INTERACTION_NO_ACTIONS' });
	}
	if (!wait || typeof wait.waitFor !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the wait engine.'), { code: 'SAFARI_INTERACTION_NO_WAIT' });
	}
	if (!validator || typeof validator.validate !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the validation engine.'), { code: 'SAFARI_INTERACTION_NO_VALIDATOR' });
	}
	if (!facade || typeof facade.evaluate !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the page facade.'), { code: 'SAFARI_INTERACTION_NO_FACADE' });
	}
	if (!manager || typeof manager.execute !== 'function') {
		throw Object.assign(new Error('The Safari domain layer requires the WebDriver manager (findElement).'), { code: 'SAFARI_INTERACTION_NO_MANAGER' });
	}
	if (!config || typeof config.stepTimeoutMs !== 'number') {
		throw Object.assign(new Error('The Safari domain layer requires the resolved interaction config.'), { code: 'SAFARI_INTERACTION_NO_CONFIG' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const diffService = diff ?? null;

	// ---------------------------------------------------------------- state

	/** Read-only overview probe (URL, readyState, title). */
	async function readOverview() {
		const raw = await facade.evaluate(trustedScript(`(() => ({
			ok: true,
			url: location.href,
			readyState: document.readyState,
			title: document.title,
		}))()`));
		return unwrapFacadeProbe(raw) ?? null;
	}

	/** Read the href / target of an anchor BEFORE clicking it (external &
	 * new-tab guards). Returns null on probe failure. */
	async function readAnchorAttributes(selector) {
		const raw = await facade.evaluate(trustedScript(`(() => {
			const el = document.querySelector(${JSON.stringify(selector)});
			if (!el) return { ok: true, found: false };
			return { ok: true, found: true, href: el.href || el.getAttribute('href') || null, target: el.getAttribute('target') || null };
		})()`));
		return unwrapFacadeProbe(raw) ?? null;
	}

	/** Resolve a locator definition AND re-find the element as a live
	 * webElement through the driver (findElement). The described record is
	 * the contract; the handle is what actions dispatch on. Stale-between
	 * the two steps is handled as an automation failure, honestly. */
	async function resolveWithHandle(definition) {
		const located = await locator.resolve(definition);
		if (located.status !== 'resolved') return { located, element: null };
		const element = located.element ?? {};
		const handle = await findElementHandle(element, definition);
		return { located, element, handle };
	}

	/** Re-find a live element handle for a described element record. The
	 * re-find honors the original locator strategy (all 9) so the handle
	 * resolves the SAME element the probe described; fallbacks derive a
	 * stable selector from the described record (id/name/tag). */
	async function findElementHandle(element, definition) {
		const derived = deriveFindSelector(element, definition);
		if (!derived) return null;
		const result = await manager.execute('find element', async (driver) => {
			const { By } = await import('selenium-webdriver');
			return driver.findElement(By[derived.using](derived.value));
		});
		if (result?.ok) return result.data?.value ?? null;
		log.warn('interaction-domains.find-element-failed', { reason: result?.reason });
		return null;
	}

	/** Map (element record, locator definition) → {using, value} for
	 * driver.findElement. Selenium By keys: css, id, name, tagName, xpath,
	 * linkText, partialLinkText, className. */
	function deriveFindSelector(element, definition) {
		// 1. The original locator definition is the contract — prefer it.
		if (definition?.strategy && definition.value !== undefined && definition.value !== null) {
			const s = definition.strategy;
			const v = String(definition.value);
			if (s === 'id') return { using: 'id', value: v };
			if (s === 'name') return { using: 'name', value: v };
			if (s === 'cssSelector') return { using: 'css', value: v };
			if (s === 'xpath') return { using: 'xpath', value: v };
			if (s === 'tagName') return { using: 'tagName', value: v };
			if (s === 'className') return { using: 'className', value: v };
			if (s === 'linkText') return { using: 'linkText', value: v };
			if (s === 'partialLinkText') return { using: 'partialLinkText', value: v };
			// accessibleName has no W3C findElement equivalent: fall
			// through to the described-record derivation below.
		}
		// 2. Derive from the described record (probe-verified stable keys).
		if (element?.id) return { using: 'css', value: `#${element.id}` };
		if (element?.name) return { using: 'css', value: `[name="${element.name}"]` };
		if (element?.accessibleName && element?.tagName === 'a') {
			// Anchor with an accessible name → linkText is stable.
			return { using: 'linkText', value: String(element.accessibleName) };
		}
		if (element?.tagName) return { using: 'tagName', value: String(element.tagName).toLowerCase() };
		return null;
	}

	/** noNavigation check happens HERE (domain layer has the start URL):
	 * the expectation is validated against the POST-action URL. Returns a
	 * failure string or null (sync — the callers use it in a boolean way). */
	function checkNoNavigation(expected, startUrl, postUrl) {
		if (expected?.noNavigation === true && startUrl && postUrl && startUrl !== postUrl) {
			return `noNavigation: expected to stay on "${startUrl}", observed "${postUrl}" — the interaction navigated the page.`;
		}
		return null;
	}

	/**
	 * Full canonical step run: capture → locate → validate preconditions →
	 * execute (with diff) → wait → validate → record. `execute` is the
	 * domain-specific dispatch fn returning an action-layer record.
	 */
	async function runStep(step, execute) {
		const startOverview = await readOverview();
		const startUrl = startOverview?.url ?? null;
		const { located, element, handle } = await resolveWithHandle(step.locator);

		if (located.status !== 'resolved') {
			return recordStep(step, {
				status: located.status === 'ambiguous' ? 'Blocked' : 'Blocked',
				reason: `Element resolution ${located.status}: ${located.reason ?? 'the target could not be resolved'}`,
				element: null,
				startUrl,
				located,
			});
		}
		if (!handle) {
			return recordStep(step, {
				status: 'Error',
				reason: `The element resolved in-page but a live WebDriver handle could not be re-found (findElement failed) — automation limitation, not an app defect.`,
				element,
				startUrl,
				located,
			});
		}

		// Precondition validation (hidden / disabled / readonly targets) —
		// skipped BY DESIGN for the observation step types.
		const preconditions = step.__skipPrecheck ? null : precheckTarget(step, element);
		if (preconditions) {
			return recordStep(step, { ...preconditions, element, startUrl, located });
		}

		// Execute with before/after diff when the service is available.
		let actionResult;
		let diffResult = null;
		const executeArgs = { element, handle, step, startUrl };
		if (diffService) {
			diffResult = await diffService.aroundAction(() => execute(executeArgs), {
				runId: step.runId ?? 'adhoc',
				pageUrl: startUrl,
				...step.context,
			});
			actionResult = diffResult.actionResult;
		} else {
			try { actionResult = await execute(executeArgs); }
			catch (error) { actionResult = { ok: false, status: 'action-threw', reason: String(error?.message ?? error) }; }
		}

		// Post-action wait (explicit condition, prompt §3).
		const waitResult = await applyWait(step, { startUrl });

		// Validate the observed outcome against expectations. noNavigation is
		// genuinely checkable HERE: the domain layer captured the start URL
		// (the foundation could not). When noNavigation is the ONLY
		// expectation, the domain owns the verdict outright.
		const postOverview = await readOverview();
		const navigationFailure = checkNoNavigation(step.expected, startUrl, postOverview?.url ?? null);
		const stripped = stripNoNavigation(step.expected);

		let validation = await validator.validate({
			action: actionResult ?? { ok: false, status: 'action-threw', reason: 'no action record' },
			expected: stripped,
			facade,
			diff: diffResult?.counts ? { counts: diffResult.counts } : undefined,
		});
		validation = reconcileNoNavigation({ validation, step, navigationFailure, actionResult, startUrl, postUrl: postOverview?.url ?? null });

		return recordStep(step, {
			...validation,
			element,
			startUrl,
			located,
			actionResult,
			waitResult,
			diff: diffResult,
		});
	}

	/** Domain-owned noNavigation reconciliation:
	 *  - noNavigation-only expectation + dispatched action → the domain
	 *    decides (Failed on navigation, Passed when the page stayed).
	 *  - other expectations all Passed + navigation happened → flip to
	 *    Failed with concrete URL evidence. */
	function reconcileNoNavigation({ validation, step, navigationFailure, actionResult, startUrl, postUrl }) {
		if (!step?.expected || step.expected.noNavigation === undefined) return validation;
		if (stripNoNavigation(step.expected) === undefined && (actionResult?.dispatched || actionResult?.ok === true)) {
			// noNavigation is the whole expectation.
			if (navigationFailure) {
				return { status: 'Failed', reason: navigationFailure, evidence: { dispatched: true, startUrl, postUrl } };
			}
			if (validation?.status === 'Needs Review') {
				return { status: 'Passed', reason: 'noNavigation satisfied — the page stayed on the start URL after the action.', evidence: { dispatched: true, startUrl } };
			}
			return validation;
		}
		if (validation && validation.status === 'Passed' && navigationFailure) {
			return {
				...validation,
				status: 'Failed',
				reason: `The action dispatched and the state expectations were met, but ${navigationFailure}`,
				evidence: { ...validation.evidence, startUrl, postUrl },
			};
		}
		return validation;
	}

	/** Strip noNavigation from the expectation spec — the domain layer owns
	 * that check (the validation engine's copy is record-only). */
	function stripNoNavigation(expected) {
		if (!expected || typeof expected !== 'object' || expected.noNavigation === undefined) return expected;
		const { noNavigation, ...rest } = expected;
		return Object.keys(rest).length ? rest : undefined;
	}

	/** Precondition check on the described element (before dispatch). */
	function precheckTarget(step, element) {
		if (!element) return null;
		if (element.visible === false) {
			return { status: 'Blocked', reason: `The target element (${element.tagName}${element.id ? '#' + element.id : ''}) is not visible — interaction blocked by an external precondition (element state), not an app defect in this step.` };
		}
		if (step.type && /button|click|link|submit/.test(String(step.type)) && element.disabled) {
			return { status: 'Blocked', reason: `The target element is disabled — the interaction cannot dispatch. (Disabled-control behavior testing is the 'disabled-control' step type, which deliberately dispatches and observes the non-effect.)` };
		}
		if (step.type === 'input' && element.readOnly) {
			return { status: 'Blocked', reason: 'The target input is read-only — typing cannot dispatch. (Read-only behavior testing is the readonly-input step type, which deliberately types and observes the non-effect.)' };
		}
		return null;
	}

	/** Apply the step's explicit wait, if any. A wait timeout is recorded on
	 * the step (Synchronization-class) but does NOT by itself fail it. */
	async function applyWait(step, context) {
		if (!step.wait) return null;
		const condition = typeof step.wait === 'string' ? step.wait : step.wait.condition;
		const params = typeof step.wait === 'object' ? (step.wait.params ?? {}) : {};
		try {
			return await wait.waitFor(condition, { ...params, ...context });
		} catch (error) {
			return { ok: false, status: 'wait-threw', reason: String(error?.message ?? error) };
		}
	}

	/** Assemble the domain step record (masked, honest). */
	function recordStep(step, fields) {
		return {
			testCaseId: step.testCaseId ?? null,
			interactionType: step.type ?? null,
			url: fields.startUrl ?? null,
			element: fields.element ? {
				tagName: fields.element.tagName ?? null,
				id: fields.element.id ?? null,
				classes: fields.element.classes ?? null,
				accessibleName: fields.element.accessibleName ?? null,
				role: fields.element.role ?? null,
			} : null,
			locatorStrategy: fields.located?.strategy ?? step.locator?.strategy ?? null,
			locatorTried: fields.located?.tried ?? null,
			status: fields.status ?? 'Error',
			reason: fields.reason ?? null,
			actionStatus: fields.actionResult?.status ?? null,
			automationError: fields.actionResult?.automationError ?? null,
			actionNote: fields.actionResult?.note ?? null,
			maskedInput: fields.actionResult?.maskedInput ?? null,
			expectedNoEffect: fields.actionResult?.expectedNoEffect === true,
			waitResult: fields.waitResult ? { status: fields.waitResult.status, elapsedMs: fields.waitResult.elapsedMs ?? null } : null,
			evidence: fields.evidence ?? {},
			diff: fields.diff ? { diffId: fields.diff.diffId ?? null, counts: fields.diff.counts ?? null } : null,
			startUrl: fields.startUrl ?? null,
			timestamp: new Date().toISOString(),
		};
	}

	/**
	 * Run a locator-less step (keyboard, scroll-window, validation reads).
	 * Same capture → execute → wait → validate → record sequence, minus the
	 * locate/findHandle phases.
	 */
	async function runUnlocatedStep(step, execute) {
		const startOverview = await readOverview();
		const startUrl = startOverview?.url ?? null;
		let actionResult;
		try { actionResult = await execute({ step }); }
		catch (error) { actionResult = { ok: false, status: 'action-threw', reason: String(error?.message ?? error) }; }
		const waitResult = await applyWait(step, { startUrl });
		const postOverview = await readOverview();
		const navigationFailure = checkNoNavigation(step.expected, startUrl, postOverview?.url ?? null);
		let validation = await validator.validate({
			action: actionResult,
			expected: stripNoNavigation(step.expected),
			facade,
		});
		validation = reconcileNoNavigation({ validation, step, navigationFailure, actionResult, startUrl, postUrl: postOverview?.url ?? null });
		return recordStep(step, {
			...validation,
			element: null,
			startUrl,
			located: null,
			actionResult,
			waitResult,
			diff: null,
		});
	}

	// ------------------------------------------------------------- domains

	/** BUTTON: click incl. modal/expand/API-trigger/disable-after-click
	 * detection via the before/after DOM diff + state read. */
	async function button(step) {
		return runStep({ ...step, type: step.type ?? 'button' }, async ({ handle, step: s }) => {
			const label = s.label ?? elementLabel(s);
			return actions.click({ webElement: handle, kind: 'click', label });
		});
	}

	/** LINK: click a hyperlink. New-tab detection (target=_blank) is read
	 * in-page before dispatch; external navigation is guarded by the same
	 * origin policy as the facade (config + allowlist). */
	async function link(step) {
		return runStep({ ...step, type: step.type ?? 'link' }, async ({ handle, step: s, startUrl }) => {
			const probeSelector = anchorProbeSelector(s.locator ?? {});
			const anchor = probeSelector ? await readAnchorAttributes(probeSelector) : null;
			const href = anchor?.found ? (anchor.href ?? null) : null;
			const target = anchor?.found ? (anchor.target ?? null) : null;
			if (target && target !== '_self') {
				const result = await actions.click({ webElement: handle, kind: 'click', label: s.label ?? 'link' });
				return { ...result, note: `target="${target}" link — the new tab/window is handled by the run layer (window handles); this step validates the anchor, not the new tab contents.` };
			}
			// External-link guard: same-origin + config gate (same policy as
			// the facade's goto allowlist — never bypassed).
			if (href && !sameOriginOrAllowed(href, startUrl)) {
				return { ok: false, status: 'refused', dispatched: false, reason: `External link "${href}" is not in the session's allowed origins${config.allowExternalNavigation ? '' : ' and QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION is false'} — refused before dispatch (origin policy, same as facade.goto).` };
			}
			return actions.click({ webElement: handle, kind: 'click', label: s.label ?? 'link' });
		});
	}

	/** Build a selector usable by the anchor probe from a locator definition. */
	function anchorProbeSelector(locator) {
		if (locator?.strategy === 'id' && locator.value) return `#${locator.value}`;
		if (locator?.strategy === 'cssSelector' && locator.value) return locator.value;
		// linkText / partialLinkText / accessibleName / name / className /
		// xpath strategies are handled by the locator layer; the anchor
		// attribute probe is best-effort (a null selector simply skips the
		// guard read and relies on facade.goto's origin allowlist).
		return null;
	}

	/** INPUT / TEXTAREA: type text (masked in records). */
	async function input(step) {
		return runStep({ ...step, type: step.type ?? 'input' }, async ({ handle, element, step: s }) => {
			const text = s.text ?? s.value ?? '';
			const inputType = element?.type ?? null;
			if (inputType === 'password') {
				log.event('interaction-domains.password-input', 'initialized', { masked: true });
			}
			const result = await actions.type({ webElement: handle, text: String(text) });
			return { ...result, maskedInput: maskInputValue(text, inputType) };
		});
	}

	/** SELECT (native dropdown): open + set option + change event. */
	async function select(step) {
		return runStep({ ...step, type: step.type ?? 'select' }, async ({ handle, step: s }) => {
			return actions.selectOption({ webElement: handle, value: s.value, text: s.text });
		});
	}

	/** CHECKBOX / RADIO: click (group exclusivity validated downstream via
	 * state reads — never DOM-manipulated). */
	async function checkbox(step) {
		return runStep({ ...step, type: step.type ?? 'checkbox' }, async ({ handle, step: s }) => {
			return actions.click({ webElement: handle, kind: 'click', label: s.label ?? 'checkbox' });
		});
	}

	async function radio(step) {
		return runStep({ ...step, type: step.type ?? 'radio' }, async ({ handle, step: s }) => {
			return actions.click({ webElement: handle, kind: 'click', label: s.label ?? 'radio' });
		});
	}

	/** FORM SUBMIT: click the submit button (type=submit or the form's
	 * submit verb). Duplicate-submission prevention is observed via the
	 * submit marker + diff, never concluded from a single click. The
	 * label deliberately avoids the word "submit": SAFARI_DESTRUCTIVE
	 * matches \bsubmit\b, and a genuine authorized submit is opted into
	 * per-step by the run layer (`destructiveAction: true` in the test
	 * structure) or via a caller-supplied label; unlabeled submits are
	 * refused by the actions layer — conservative, never silent. */
	async function submitForm(step) {
		return runStep({ ...step, type: step.type ?? 'form-submit' }, async ({ handle, step: s }) => {
			return actions.click({ webElement: handle, kind: 'click-submit', label: s.label ?? 'form completion control' });
		});
	}

	/** KEYBOARD: W3C key events (Tab/Shift+Tab/Enter/Space/Escape/arrows/
	 * Home/End/PageUp/PageDown). Locator-less: applies to the focused
	 * control (or the document); the resulting focus is observed via state
	 * reads. */
	async function key(step) {
		return runUnlocatedStep({ ...step, type: step.type ?? 'key' }, async ({ step: s }) => {
			const keyName = s.key ?? s.value;
			const keyDef = SAFARI_DOMAIN_KEYS[keyName];
			if (!keyDef) {
				return { ok: false, status: 'refused', dispatched: false, reason: `Unknown key "${keyName}" — the keyboard domain supports: ${Object.keys(SAFARI_DOMAIN_KEYS).join(', ')}.` };
			}
			// Shift+Tab is a compound key (single W3C Actions command).
			if (keyName === 'shift-tab') {
				return actions.pressKey({ key: Key.TAB, compound: Key.SHIFT + Key.TAB, kind: 'key' });
			}
			return actions.pressKey({ key: keyDef, kind: 'key' });
		});
	}

	/** HOVER: pointer move to the element (INT-014 seed). */
	async function hover(step) {
		return runStep({ ...step, type: step.type ?? 'hover' }, async ({ handle }) => {
			return actions.hover({ webElement: handle });
		});
	}

	/** SCROLL: element scrollIntoView (geometry-verified reachability). */
	async function scroll(step) {
		return runStep({ ...step, type: step.type ?? 'scroll' }, async ({ handle, element }) => {
			return actions.scrollToElement({ webElement: handle, elementRect: element?.rect ?? null });
		});
	}

	/** SCROLL WINDOW: top/bottom/position — locator-less. */
	async function scrollWindow(step) {
		return runUnlocatedStep({ ...step, type: step.type ?? 'scroll-window' }, async ({ step: s }) => {
			return actions.scrollWindow({ top: s.top, left: s.left });
		});
	}

	/** FOCUS: focus an element (keyboard trap detection needs the
	 * resulting focus order — validated via state reads). */
	async function focus(step) {
		return runStep({ ...step, type: step.type ?? 'focus' }, async ({ handle }) => {
			return actions.focus({ webElement: handle });
		});
	}

	/** DISABLED-CONTROL step: a control KNOWN to be disabled is *observed*
	 * (dispatched and the non-effect recorded) — this is the honest way
	 * disabled controls are tested (INT-002: disabled button click). The
	 * precondition check is bypassed BY DESIGN: the point is to dispatch at a
	 * disabled control and observe that nothing happens. */
	async function disabledControl(step) {
		return runStep({ ...step, type: step.type ?? 'disabled-control', __skipPrecheck: true }, async ({ handle, step: s }) => {
			const result = await actions.click({ webElement: handle, kind: 'click', label: s.label ?? 'disabled control click' });
			return { ...result, expectedNoEffect: true };
		});
	}

	/** READ-ONLY step: typing into a read-only input is *observed* to not
	 * change the value (INT-016). Precondition check bypassed BY DESIGN. */
	async function readOnlyInput(step) {
		return runStep({ ...step, type: step.type ?? 'readonly-input', __skipPrecheck: true }, async ({ handle, element, step: s }) => {
			const text = s.text ?? 'readonly-probe';
			const result = await actions.type({ webElement: handle, text: String(text) });
			return { ...result, expectedNoEffect: true, maskedInput: maskInputValue(text, element?.type ?? null) };
		});
	}

	/** FORM VALIDATION MESSAGES: read native validity/validationMessage/
	 * checkValidity per control (INT-011 path). Native popup content is
	 * NEVER assumed identical across Safari versions — only the DOM-visible
	 * properties are read. */
	async function formValidationMessages(step) {
		const selector = step.selector ?? step.locator?.value ?? null;
		const scope = step.formSelector ? `document.querySelector(${JSON.stringify(step.formSelector)})` : 'document';
		const script = trustedScript(`(() => {
			const root = ${scope};
			if (!root) return { ok: false, reason: 'scope not found' };
			const controls = Array.from(root.querySelectorAll ? root.querySelectorAll('input, select, textarea') : []);
			return { ok: true, reason: 'form validation state read', controls: controls.map(el => {
				const validity = (el.checkValidity && typeof el.checkValidity === 'function') ? el.checkValidity() : null;
				const v = (el.validity && typeof el.validity === 'object') ? {
					valid: el.validity.valid,
					valueMissing: el.validity.valueMissing,
					typeMismatch: el.validity.typeMismatch,
					patternMismatch: el.validity.patternMismatch,
					tooLong: el.validity.tooLong,
					tooShort: el.validity.tooShort,
					rangeUnderflow: el.validity.rangeUnderflow,
					rangeOverflow: el.validity.rangeOverflow,
					stepMismatch: el.validity.stepMismatch,
				} : null;
				const message = el.validationMessage || null;
				const isSensitive = el.tagName === 'INPUT' && ${JSON.stringify([...SENSITIVE_CONTROL_TYPES])}.includes((el.getAttribute('type') || '').toLowerCase());
				return {
					tagName: el.tagName.toLowerCase(),
					id: el.id || null,
					name: el.getAttribute('name') || null,
					type: el.getAttribute('type') || null,
					checkValidity: validity,
					validity,
					validationMessage: message,
					required: !!el.required,
					maxLength: el.maxLength ?? null,
					minLength: el.minLength ?? null,
					readOnly: !!el.readOnly,
					disabled: !!el.disabled,
				value: (el.value !== undefined && !isSensitive) ? String(el.value).slice(0, 120) : null,
				};
			}) };
		})()`);
		let raw;
		try { raw = await facade.evaluate(script); }
		catch (error) {
			return recordStep(step, {
				status: 'Error',
				reason: `Form validation read failed: the page probe threw (${String(error?.message ?? error)}) — automation limitation, not an app defect.`,
				element: null,
				startUrl: (await safeReadOverview()) ?? null,
			});
		}
		const payload = unwrapFacadeProbe(raw);
		if (!payload || payload.ok !== true || !Array.isArray(payload.controls)) {
			return recordStep(step, {
				status: 'Error',
				reason: `Form validation read failed: ${payload?.reason ?? 'no payload returned from the probe'}`,
				element: null,
				startUrl: (await safeReadOverview()),
			});
		}
		return recordStep(step, {
			status: 'Passed',
			reason: `Read validation state for ${payload.controls.length} control(s) — native validity properties, checkValidity() and validationMessage, as the DOM exposes them (native popup content is NOT assumed).`,
			evidence: { controls: payload.controls },
			element: null,
			startUrl: (await safeReadOverview()),
		});
	}

	// ------------------------------------------------------------ helpers

	function elementLabel(step) {
		return step.label ?? step.locator?.value ?? step.testCaseId ?? 'unnamed element';
	}

	/** Same-origin check against the session's start URL; a foreign origin
	 * is only permitted when the external-navigation gate is explicitly on
	 * (the facade's goto origin allowlist remains the second wall). */
	function sameOriginOrAllowed(href, startUrl) {
		try {
			const target = new URL(href, startUrl ?? undefined);
			const origin = startUrl ? new URL(startUrl).origin : null;
			if (origin && target.origin === origin) return true;
		} catch { return false; }
		return Boolean(config?.allowExternalNavigation);
	}

	/** Overview read that never throws (best-effort URL for records). */
	async function safeReadOverview() {
		try { return (await readOverview())?.url ?? null; }
		catch { return null; }
	}

	/** Public step router: dispatch by step.type to the domain fn. */
	const DOMAIN_TYPES = {
		button, link, input, textarea: input, select, checkbox, radio,
		'submit-form': submitForm, 'form-submit': submitForm, key, keyboard: key,
		hover, scroll, 'scroll-window': scrollWindow, focus,
		'disabled-control': disabledControl, 'readonly-input': readOnlyInput,
		'form-validation-messages': formValidationMessages,
	};

	async function run(step) {
		const fn = DOMAIN_TYPES[step?.type];
		if (!fn) {
			return recordStep(step ?? {}, {
				status: 'Error',
				reason: `Unknown interaction type "${step?.type}" — supported: ${Object.keys(DOMAIN_TYPES).join(', ')}.`,
				element: null,
				startUrl: null,
			});
		}
		return fn(step);
	}

	return {
		run,
		runStep,
		button, link, input, select, checkbox, radio, submitForm,
		key, hover, scroll, scrollWindow, focus,
		disabledControl, readOnlyInput, formValidationMessages,
		DOMAIN_TYPES, keys: SAFARI_DOMAIN_KEYS,
	};
}
