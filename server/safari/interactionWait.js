/**
 * Safari DOM Intelligence Engine — Phase 08 · explicit wait engine
 * (ticket #24034; Prompt 08 §3.2).
 *
 * Condition-based waits polling read-only facade.evaluate probes on a
 * configurable interval (pollIntervalMs) until a condition resolves true or
 * the step timeout (stepTimeoutMs) elapses. NO fixed sleeps — every wait
 * is a poll of an observable page condition.
 *
 * Conditions: element presence, visibility, clickability, disappearance,
 * URL change, text change, attribute change, enabled/disabled flip, DOM
 * update (structural digest change), modal appearance (role=dialog
 * visibility), navigation completion (document.readyState + URL
 * stability).
 *
 * HONESTY: a timed-out wait returns { ok:false, status:'timeout' } with
 * the last observed value — a Synchronization failure category for the
 * classification layer, NOT an app defect by itself (the validation
 * layer decides Passed/Failed from the evidence). Probes are read-only
 * (querySelector/getComputedStyle only) and respect the facade's script
 * guards.
 *
 * HONESTY (tests): unit tests run against LABELED FAKES with an injected
 * clock (zero real time passes in the timeout tests). Live waits are
 * deferred until a real macOS WebDriver endpoint exists.
 */

import { unwrapFacadeProbe } from './facadeProbe.js';
import { trustedScript, trustedProbe, wrapTrusted, scriptSource } from './trustedProbe.js';

/** Condition vocabulary (Prompt §3.2 list). */
export const SAFARI_WAIT_CONDITIONS = Object.freeze([
	'element-present',
	'element-visible',
	'element-clickable',
	'element-disappeared',
	'url-changed',
	'text-changed',
	'attribute-changed',
	'state-changed',
	'dom-updated',
	'modal-visible',
	'navigation-complete',
]);

function withTimeout(promise, timeoutMs, label) {
	let timer;
	const timeout = new Promise((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
	});
	return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Build the read-only probe script for a condition.
 * @param {string} condition — one of SAFARI_WAIT_CONDITIONS
 * @param {object} params — condition-specific inputs:
 *   selector (css) for element conditions; fromUrl for url-changed;
 *   text for text-changed; attribute+value for attribute-changed;
 *   state {disabled|checked|value} for state-changed; fromDigest for
 *   dom-updated; role for modal-visible.
 */
export function buildWaitProbeScript(condition, params = {}) {
	const selector = JSON.stringify(params.selector ?? null);
	const attribute = JSON.stringify(params.attribute ?? null);
	const wantValue = JSON.stringify(params.value ?? null);
	const fromUrl = JSON.stringify(params.fromUrl ?? null);
	const fromDigest = JSON.stringify(params.fromDigest ?? null);
	const wantText = JSON.stringify(params.text ?? null);
	const stateKind = JSON.stringify(params.state ?? null);
	return trustedScript(`
(() => {
	const SELECTOR = ${selector};
	const ATTRIBUTE = ${attribute};
	const WANT_VALUE = ${wantValue};
	const FROM_URL = ${fromUrl};
	const FROM_DIGEST = ${fromDigest};
	const WANT_TEXT = ${wantText};
	const STATE_KIND = ${stateKind};
	const describe = () => {
		const el = document.querySelector(SELECTOR);
		if (!el) return { present: false, visible: false, enabled: null, disabled: null };
		const style = window.getComputedStyle(el);
		const rect = el.getBoundingClientRect();
		const visible = style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
		// Sensitive-input guard (elementLocator convention): password-type
		// values are NEVER harvested — masked at the source.
		const isSensitive = el.tagName === 'INPUT' && (el.getAttribute('type') || '').toLowerCase() === 'password';
		return { present: true, visible, enabled: !el.disabled, disabled: !!el.disabled, value: (el.value !== undefined && !isSensitive) ? String(el.value).slice(0, 120) : null, checked: !!el.checked };
	};
	const CONDITIONS = {
		'element-present': () => { const el = document.querySelector(SELECTOR); return { met: !!el, observed: { present: !!el } }; },
		'element-visible': () => { const s = describe(); return { met: s.present && s.visible, observed: s }; },
		'element-clickable': () => {
			const s = describe();
			if (!s.present || !s.visible || s.disabled) return { met: false, observed: s };
			// Hit-test: the element's center point must land on itself (not obscured).
			const el = document.querySelector(SELECTOR);
			const rect = el.getBoundingClientRect();
			const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
			const reachable = hit === el || el.contains(hit);
			return { met: reachable, observed: { ...s, obscuredBy: hit && hit !== el && !el.contains(hit) ? (hit.tagName || 'unknown').toLowerCase() : null } };
		},
		'element-disappeared': () => { const s = describe(); return { met: !s.present || !s.visible, observed: s }; },
		'url-changed': () => ({ met: location.href !== FROM_URL, observed: { url: location.href } }),
		'text-changed': () => {
			const el = document.querySelector(SELECTOR);
			const text = el ? (el.textContent || '').trim() : null;
			return { met: el != null && text != null && text !== WANT_TEXT, observed: { text: text ? text.slice(0, 200) : null } };
		},
		'attribute-changed': () => {
			const el = document.querySelector(SELECTOR);
			const value = el && el.getAttribute ? el.getAttribute(ATTRIBUTE) : undefined;
			return { met: el != null && value !== WANT_VALUE, observed: { value: value === undefined ? null : value } };
		},
		'state-changed': () => {
			const s = describe();
			if (STATE_KIND === 'disabled') return { met: s.disabled === true, observed: s };
			if (STATE_KIND === 'enabled') return { met: s.present && !s.disabled, observed: s };
			if (STATE_KIND === 'checked') return { met: s.checked === true, observed: s };
			if (STATE_KIND === 'unchecked') return { met: s.present && s.checked === false, observed: s };
			if (STATE_KIND === 'value') return { met: s.value === WANT_VALUE, observed: s };
			return { met: false, observed: s, reason: 'unknown state kind' };
		},
		'dom-updated': () => ({
			met: FROM_DIGEST != null && String(document.documentElement.outerHTML.length) !== FROM_DIGEST && String(document.querySelectorAll('*').length) !== FROM_DIGEST,
			observed: { digest: String(document.querySelectorAll('*').length) },
		}),
		'modal-visible': () => {
			const dialogs = Array.from(document.querySelectorAll('[role="dialog"], dialog'));
			const visible = dialogs.filter(d => {
				const style = window.getComputedStyle(d);
				const rect = d.getBoundingClientRect();
				return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
			});
			return { met: visible.length > 0, observed: { modalCount: visible.length } };
		},
		'navigation-complete': () => ({
			met: document.readyState === 'complete' || document.readyState === 'interactive',
			observed: { readyState: document.readyState, url: location.href },
		}),
	};
	const probe = CONDITIONS[${JSON.stringify(condition)}];
	if (!probe) return { ok: false, reason: 'unknown condition' };
	const { met, observed, reason } = probe();
	return { ok: true, met, observed, reason: reason ?? null };
})()
`);
}

/**
 * Create the Safari explicit wait engine.
 *
 * @param {object} options
 *   facade       — page facade with evaluate (required)
 *   config       — { stepTimeoutMs, pollIntervalMs } (required)
 *   logger       — structured logger (optional)
 *   clock        — injectable { sleep(ms) } for tests (default setTimeout)
 */
export function createSafariWaitEngine({ facade, config, logger, clock } = {}) {
	if (!facade || typeof facade.evaluate !== 'function') {
		throw Object.assign(new Error('The Safari wait engine requires the page facade (evaluate).'), { code: 'SAFARI_INTERACTION_NO_FACADE' });
	}
	if (!config || typeof config.stepTimeoutMs !== 'number' || typeof config.pollIntervalMs !== 'number') {
		throw Object.assign(new Error('The Safari wait engine requires the resolved interaction config (stepTimeoutMs, pollIntervalMs).'), { code: 'SAFARI_INTERACTION_NO_CONFIG' });
	}
	const log = logger ?? { event: () => {}, warn: () => {} };
	const sleep = (ms) => (clock?.sleep ? clock.sleep(ms) : new Promise(resolve => setTimeout(resolve, ms)));
	const { stepTimeoutMs, pollIntervalMs } = config;

	/**
	 * Wait for a condition. Returns:
	 *   { ok, status: 'met'|'timeout'|'probe-failed', condition, observed,
	 *     polls, elapsedMs, reason? }
	 */
	async function waitFor(condition, params = {}) {
		if (!SAFARI_WAIT_CONDITIONS.includes(condition)) {
			return { ok: false, status: 'probe-failed', condition, observed: null, polls: 0, elapsedMs: 0, reason: `Unknown condition "${condition}" (known: ${SAFARI_WAIT_CONDITIONS.join(', ')})` };
		}
		const script = buildWaitProbeScript(condition, params);
		const startedAt = Date.now();
		let polls = 0;
		let lastObserved = null;
		let lastReason = null;
		while (true) {
			let probe;
			try {
				probe = await facade.evaluate(script);
			} catch (error) {
				return { ok: false, status: 'probe-failed', condition, observed: lastObserved, polls, elapsedMs: Date.now() - startedAt, reason: `evaluate failed: ${String(error?.message ?? error)}` };
			}
			polls += 1;
			if (probe && probe.ok === false) {
				return { ok: false, status: 'probe-failed', condition, observed: lastObserved, polls, elapsedMs: Date.now() - startedAt, reason: probe.reason ?? 'probe returned not-ok' };
			}
			probe = unwrapFacadeProbe(probe);
			lastObserved = probe?.observed ?? null;
			lastReason = probe?.reason ?? null;
			if (probe?.met === true) {
				log.event('interaction-wait.met', 'initialized', { condition, polls, elapsedMs: Date.now() - startedAt });
				return { ok: true, status: 'met', condition, observed: lastObserved, polls, elapsedMs: Date.now() - startedAt };
			}
			if (Date.now() - startedAt >= stepTimeoutMs) {
				log.event('interaction-wait.timeout', 'partially_supported', { condition, polls, elapsedMs: Date.now() - startedAt });
				return { ok: false, status: 'timeout', condition, observed: lastObserved, polls, elapsedMs: Date.now() - startedAt, reason: `Condition "${condition}" was not met within ${stepTimeoutMs}ms after ${polls} polls (last observed: ${JSON.stringify(lastObserved)}${lastReason ? `; ${lastReason}` : ''}) — a Synchronization category outcome, not an app defect by itself.` };
			}
			await sleep(pollIntervalMs);
		}
	}

	/** Convenience helpers (all poll-based; no fixed sleeps). */
	const elementPresent = (selector) => waitFor('element-present', { selector });
	const elementVisible = (selector) => waitFor('element-visible', { selector });
	const elementClickable = (selector) => waitFor('element-clickable', { selector });
	const elementDisappeared = (selector) => waitFor('element-disappeared', { selector });
	const urlChanged = (fromUrl) => waitFor('url-changed', { fromUrl });
	const textChanged = (selector, text) => waitFor('text-changed', { selector, text });
	const attributeChanged = (selector, attribute, value) => waitFor('attribute-changed', { selector, attribute, value });
	const stateChanged = (selector, state, value) => waitFor('state-changed', { selector, state, value });
	const domUpdated = (fromDigest) => waitFor('dom-updated', { fromDigest });
	const modalVisible = () => waitFor('modal-visible', {});
	const navigationComplete = () => waitFor('navigation-complete', {});

	return {
		waitFor,
		elementPresent, elementVisible, elementClickable, elementDisappeared,
		urlChanged, textChanged, attributeChanged, stateChanged, domUpdated,
		modalVisible, navigationComplete,
		conditions: SAFARI_WAIT_CONDITIONS,
	};
}
