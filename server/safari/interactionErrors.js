/**
 * Safari DOM Intelligence Engine — Phase 08 · browser error monitoring
 * (ticket #24036; Prompt 08 §10 browser error monitoring).
 *
 * Seeds window.onerror + unhandledrejection trackers into the live page
 * via the page facade's addScriptTag seam, collects navigation errors
 * observed by the run layer, and classifies WebDriver exceptions with
 * the shared vocabulary (interactionActions.SAFARI_INTERACTION_AUTOMATION_ERRORS).
 *
 * HONESTY rules:
 *   - Safari WebDriver exposes NO console/JS-error CDP channel — the
 *     only error sources are in-page trackers and the WebDriver
 *     exceptions the action layer records. Anything Safari WebDriver
 *     does not expose is reported as an explicit honest restriction
 *     ("diagnostic unavailable"), never guessed.
 *   - The trackers are read-only observers: they never manipulate the
 *     DOM or suppress the app's own error handling.
 *   - Cross-origin frames are NEVER accessed (the script is injected
 *     into the main document only; errors inside cross-origin frames
 *     are honestly unobservable).
 */

/** Sources Safari WebDriver genuinely does and does not expose. */
export const SAFARI_ERROR_SOURCES = Object.freeze({
	pageScript: true,          // in-page window.onerror / unhandledrejection (injected tracker)
	unhandledRejection: true,  // in-page promise rejection tracker
	webdriverException: true,  // driver command failures (action layer records)
	navigationFailure: true,   // goto/executeScript navigation errors (facade records)
	consoleChannel: false,     // NOT exposed by Safari WebDriver (no CDP)
	crossOriginFrames: false,  // never accessed (browser security honored)
});

/** The in-page tracker script (idempotent: a second seed is a no-op). */
import { trustedScript } from './trustedProbe.js';

const _ERROR_TRACKER_SCRIPT = `
(() => {
	if (window.__qaseInteractionErrors) return 'already-seeded';
	const buffer = [];
	window.__qaseInteractionErrors = buffer;
	window.addEventListener('error', (event) => {
		buffer.push({ source: 'error', message: String(event?.message ?? 'error').slice(0, 300), filename: event?.filename ? String(event.filename).slice(0, 200) : null, lineno: event?.lineno ?? null, at: Date.now() });
		if (buffer.length > 100) buffer.shift();
	});
	window.addEventListener('unhandledrejection', (event) => {
		const reason = event?.reason;
		buffer.push({ source: 'unhandledrejection', message: String(reason?.message ?? reason ?? 'unhandled rejection').slice(0, 300), filename: null, lineno: null, at: Date.now() });
		if (buffer.length > 100) buffer.shift();
	});
	return 'seeded';
})()`;
export const SAFARI_ERROR_TRACKER_SCRIPT = trustedScript(_ERROR_TRACKER_SCRIPT);

/**
 * Create the browser error monitor.
 *
 * @param {object} options
 *   facade — page facade with addScriptTag + evaluate (optional)
 *   actions — W3C action dispatcher (classifyAutomationError) (optional)
 *   logger — structured logger (optional)
 */
export function createSafariBrowserErrorMonitor({ facade = null, actions = null, logger = null } = {}) {
	const log = logger ?? { event: () => {}, warn: () => {} };
	let seeded = false;

	/** Seed the in-page trackers (idempotent; honest failure record). */
	async function seed() {
		// The tracker is seeded via addScriptTag when exposed; evaluate is
		// the fallback seam. A facade exposing NEITHER cannot be seeded.
		const hasTag = typeof facade?.addScriptTag === 'function';
		const hasEval = typeof facade?.evaluate === 'function';
		if (!facade || (!hasTag && !hasEval)) {
			return { seeded: false, reason: 'No page facade wired — in-page error trackers cannot be seeded (browser error monitoring limited to WebDriver exceptions).' };
		}
		try {
			// addScriptTag is the durable seam; evaluate is the fallback for
			// facades that expose only evaluate (both are read-only observers).
			if (hasTag) {
				await facade.addScriptTag({ content: SAFARI_ERROR_TRACKER_SCRIPT });
			} else {
				await facade.evaluate(SAFARI_ERROR_TRACKER_SCRIPT);
			}
			seeded = true;
			return { seeded: true };
		} catch (error) {
			log.warn('interaction-errors.seed-failed', { error: String(error?.message ?? error).slice(0, 200) });
			return { seeded: false, reason: `Error tracker seeding failed: ${String(error?.message ?? error).slice(0, 200)} — monitoring limited to WebDriver exceptions.` };
		}
	}

	/** Drain collected in-page errors (and reset the buffer). */
	async function drain({ sinceMs = null } = {}) {
		if (!seeded || !facade || typeof facade.evaluate !== 'function') {
			return { available: false, errors: [], reason: seeded ? 'facade unavailable' : 'trackers not seeded — call seed() after navigation' };
		}
		try {
			const raw = await facade.evaluate(trustedScript(`(() => {
				const buffer = window.__qaseInteractionErrors ?? [];
				const drained = buffer.slice();
				buffer.length = 0;
				return { ok: true, errors: drained };
			})()`));
			const payload = raw?.value ?? raw?.data ?? raw;
			const errors = Array.isArray(payload?.errors) ? payload.errors : [];
			const filtered = sinceMs !== null ? errors.filter(e => (e?.at ?? 0) >= sinceMs) : errors;
			return { available: true, errors: filtered, collectedTotal: errors.length };
		} catch (error) {
			return { available: false, errors: [], reason: `Error buffer drain failed: ${String(error?.message ?? error).slice(0, 200)}` };
		}
	}

	/** Classify a WebDriver exception (shared vocabulary, honest unknown). */
	function classifyWebdriverException(error) {
		if (actions && typeof actions.classifyAutomationError === 'function') {
			return actions.classifyAutomationError(error);
		}
		return { kind: 'unknown', message: String(error?.message ?? error ?? 'unknown') };
	}

	/** Honest capability report — what this monitor can and cannot see. */
	function capabilities() {
		return {
			sources: { ...SAFARI_ERROR_SOURCES },
			notes: [
				'Safari WebDriver exposes no console/CDP channel — JS errors are observed via in-page trackers seeded through the page facade only.',
				'Cross-origin frames are never accessed: errors inside them are honestly unobservable.',
				'WebDriver exceptions (stale element, not interactable, disconnection) are recorded by the action layer and classified with the shared vocabulary.',
			],
		};
	}

	return { seed, drain, classifyWebdriverException, capabilities, isSeeded: () => seeded };
}
