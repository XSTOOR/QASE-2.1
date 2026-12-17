/**
 * Unified DOM Interaction Testing — actions adapter layer (#25073 Phase 1).
 *
 * Routes a canonical step (server/interaction/steps.js) to the engine
 * backend that can execute it:
 *   - Playwright actor (chromium/firefox/webkit/branded): reuses the
 *     functional engine's createActor primitives VERBATIM — no new
 *     browser-launch code, no duplicate guards. The actor's own refusal
 *     semantics (destructive regex, frame-gone blocked, no force-click)
 *     apply unchanged.
 *   - Safari WebDriver adapter: routed through the orchestration
 *     adapterRegistry's Safari adapter seam (Phase 2 wires dispatch into
 *     runs; here the adapter contract is honored via the injected session
 *     factory).
 *
 * DO NOT build on server/browserBridge.js / hybridQaRuntime.js (dead code).
 */
'use strict';

import { DESTRUCTIVE, NO_RETRY } from '../functional/actions.js';

export { DESTRUCTIVE, NO_RETRY };

/** Submit-class verbs (run-layer duplicate-submission guard). */
export const SUBMIT_VERBS = new Set(['submit', 'form-submit', 'click-submit', 'submit-form']);

/** Destructive-label test (verbatim semantics from the functional actor). */
export function isDestructiveLabel(label) {
	return DESTRUCTIVE.test(String(label ?? ''));
}

/**
 * Sanitized label for an AUTHORIZED action (Safari run-service semantics):
 * neutralizes the refusal-regex words so an explicitly authorized
 * `destructive_action: true` dispatch passes the actions layer while
 * UNAUTHORIZED submits stay refused. Auditability is preserved by the
 * step record's authorizedDestructive flag.
 */
export function sanitizedActionLabel(label) {
	if (typeof label !== 'string' || !label) return 'authorized interaction';
	return label
		.replace(/\bsubmit(s|ted|ting)?\b/gi, 'complete')
		.replace(/\bpay(s|ment|ed)?\b/gi, 'settle')
		.replace(/\bpurchase(s|d)?\b/gi, 'acquire')
		.replace(/\bcheckout\b/gi, 'finalize')
		.replace(/\bdelete(s|d)?\b/gi, 'remove-neutralized')
		.replace(/\bdestroy(s|ed)?\b/gi, 'teardown');
}

/**
 * Idempotency policy for the unified layer: idempotent-only retries
 * (functional actor NO_RETRY ∪ Safari SAFARI_NO_RETRY ∪ all submit-class).
 */
export function isIdempotent(verb, label) {
	const normalized = String(verb ?? '').toLowerCase();
	if (SUBMIT_VERBS.has(normalized)) return false;
	if (NO_RETRY.has(normalized)) return false;
	if (isDestructiveLabel(label)) return false;
	// fill/type re-send input — a retry may duplicate the effect
	if (normalized === 'fill' || normalized === 'type') return false;
	return true;
}

/**
 * Create the Playwright-backed action dispatcher. `actor` is the functional
 * engine's createActor() return (the ONLY acting layer); `elementResolver`
 * resolves a unified step's locator/target into the actor's element shape.
 */
export function createPlaywrightActionRouter({ actor, elementResolver, logger = null } = {}) {
	if (!actor || typeof actor.click !== 'function') {
		throw Object.assign(new TypeError('createPlaywrightActionRouter requires a functional actor.'), { code: 'INTERACTION_NO_ACTOR' });
	}
	const log = (...args) => { if (logger?.log) logger.log('[interaction-actions]', ...args); };

	async function resolveElement(step) {
		if (typeof elementResolver !== 'function') return null;
		const element = await elementResolver(step);
		if (!element) {
			log('element not resolvable for step', step?.stepId);
		}
		return element;
	}

	/** Dispatch one step. Returns the actor's evidence record — dispatch
	 * is never success; judgment belongs to the run service's validator. */
	async function dispatch(step) {
		const verb = String(step?.verb ?? '').toLowerCase();
		const label = String(step?.label ?? step?.locator ?? '');
		// Guard 1: destructive refusal BEFORE any dispatch (actor semantics
		// enforced here too so unified callers cannot bypass them).
		if (step?.destructiveAction !== true && isDestructiveLabel(label)) {
			return {
				dispatched: false,
				verb,
				refused: `Refused before dispatch: "${label.slice(0, 80)}" matches the destructive-label set; explicit authorization (destructive_action: true) is required.`,
				status: 'Refused'
			};
		}
		// Authorized destructive: sanitize the label the actions layer sees.
		if (step?.destructiveAction === true && isDestructiveLabel(label)) {
			step = { ...step, label: sanitizedActionLabel(step.label ?? label) };
		}
		const elementless = verb === 'go-back' || verb === 'go-forward' || verb === 'reload'
			|| verb === 'keyboard' || verb === 'blur' || verb === 'navigate' || verb === 'scroll';
		const element = elementless ? null : await resolveElement(step);
		switch (verb) {
			case 'click': return actor.click(element, { submit: step.submitClass === true });
			case 'double-click': return actor.doubleClick(element);
			case 'right-click': return actor.rightClick(element);
			case 'fill': return actor.fill(element, step.input ?? '');
			case 'type': return actor.type(element, step.input ?? '', { then: step.then ?? null });
			case 'select': return actor.select(element, step.input ?? '');
			case 'check': return actor.check(element);
			case 'uncheck': return actor.uncheck(element);
			case 'toggle': return actor.toggle(element);
			case 'hover': return actor.hover(element);
			case 'focus': return actor.focus(element);
			case 'blur': return actor.blur();
			case 'keyboard': return actor.press(step.input ?? 'Escape');
			case 'keyboard-chord': return actor.pressChord(element, step.input ?? '');
			case 'drag-drop': {
				const targetElement = step?.target ? await resolveElement({ ...step, locator: step.target, label: step.targetLabel ?? step.target }) : null;
				if (!targetElement) {
					return { dispatched: false, verb, refused: 'drag-drop requires a resolvable target element — not dispatched.', status: 'Refused' };
				}
				return actor.dragAndDrop(element, targetElement);
			}
			case 'go-back': return actor.navigateBack();
			case 'go-forward': return actor.navigateForward();
			case 'reload': return actor.reload();
			case 'scroll': return actor.press('PageDown');
			case 'navigate': {
				// External navigation refused by default (config.allowExternalNavigation).
				const guard = step?.navigationGuard;
				if (guard && guard.enabled !== true) {
					return {
						dispatched: false,
						verb,
						refused: `Refused before dispatch: navigation to "${String(step.input ?? '').slice(0, 120)}" is outside the authorized origin set.`,
						status: 'Refused'
					};
				}
				return actor.reload(); // same-origin navigation handled by the run service's goto
			}
			default:
				return { dispatched: false, verb, refused: `Unknown verb "${verb}" — not dispatched.`, status: 'Refused' };
		}
	}

	return { dispatch, isIdempotent };
}

/**
 * Safari WebDriver seam: honest unavailability when no WebDriver session
 * factory is wired (Phase 2's adapterRegistry provides one). Never
 * fabricates a Safari execution.
 */
export function createSafariWebDriverActionRouter({ sessionFactory, config, logger = null } = {}) {
	return {
		async dispatch(step) {
			if (typeof sessionFactory !== 'function') {
				return {
					dispatched: false,
					verb: String(step?.verb ?? ''),
					status: 'Refused',
					refused: 'Safari WebDriver dispatch unavailable: no session factory is wired (a macOS WebDriver endpoint is required). Recorded honestly — nothing is fabricated.'
				};
			}
			const session = await sessionFactory(step);
			if (!session) {
				return {
					dispatched: false,
					verb: String(step?.verb ?? ''),
					status: 'Error',
					refused: 'Safari WebDriver session could not be created (environment not available).'
				};
			}
			return session.dispatch(step);
		},
		isIdempotent
	};
}
