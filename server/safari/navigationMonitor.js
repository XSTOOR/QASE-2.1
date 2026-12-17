/**
 * Safari DOM Intelligence Engine — Phase 04 · Navigation monitoring
 * (ticket #23655).
 *
 * Tracks navigation changes during a Safari inspection session: initial URL,
 * URL changes (same-origin vs cross-origin classification), reloads,
 * back/forward, unexpected redirects (original target ≠ final URL), failed
 * navigation attempts, final URL, and a session navigation history.
 *
 * SAFARI/WebDriver honesty (documented in every report the monitor feeds):
 * standard WebDriver exposes NO navigation-event stream — monitoring is
 * URL-sampling based (facade.url() + document.readyState/state checks at
 * observation points). Blind spots:
 * - Intra-navigation URLs (a redirect chain's intermediate hops) can be
 *   missed between samples.
 * - Back/forward is inferred from URL-sequence shape + (where observable)
 *   history length, not from a browser event.
 * - The exact navigation start/completion timestamps are approximated by
 *   observation timestamps, not browser-issued lifecycle events.
 * These limits are carried in `limitations` on every summary — never hidden.
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

import { originClassificationOf } from '../dom/frames.js';

export const NAVIGATION_EVENT = Object.freeze({
	INITIAL: 'initial',
	URL_CHANGE: 'url-change',
	RELOAD: 'reload',
	SAME_ORIGIN_NAVIGATION: 'same-origin-navigation',
	CROSS_ORIGIN_NAVIGATION: 'cross-origin-navigation',
	BACK: 'back',
	FORWARD: 'forward',
	UNEXPECTED_REDIRECT: 'unexpected-redirect',
	FAILED_NAVIGATION: 'failed-navigation',
	TIMEOUT: 'navigation-timeout',
	FINAL: 'final',
});

const MAX_EVENTS = 500;

/**
 * @param {object} options
 * @param {() => Promise<string|null>} options.getUrl async URL sampler
 * @param {() => Promise<any>} [options.getDocumentState] optional document
 *   state sampler (readyState / performance navigation type where exposed)
 * @param {(reason: string) => {generation: number, invalidated: string[]}} [options.onNavigation]
 *   called on each detected navigation (context generation advance)
 * @param {number} [options.maxEvents] history bound
 */
export function createNavigationMonitor({
	getUrl,
	getDocumentState,
	onNavigation,
	maxEvents = MAX_EVENTS,
	now = () => new Date().toISOString()
} = {}) {
	if (typeof getUrl !== 'function') throw new TypeError('navigationMonitor requires a getUrl sampler');
	const history = [];
	let initialUrl = null;
	let finalUrl = null;
	let generation = 0;
	const limitations = [
		'standard WebDriver exposes no navigation events: monitoring is URL-sampling based',
		'intermediate redirect hops between samples can be missed',
		'back/forward detection is inferred from URL-sequence shape, not browser events',
		'navigation timestamps are observation timestamps, not browser lifecycle events'
	];

	function push(event) {
		if (history.length < maxEvents) history.push(event);
	}

	function classify(currentUrl, previousUrl) {
		if (!previousUrl || !currentUrl) return null;
		const classification = originClassificationOf(currentUrl, previousUrl);
		return classification === 'same-origin' ? NAVIGATION_EVENT.SAME_ORIGIN_NAVIGATION : NAVIGATION_EVENT.CROSS_ORIGIN_NAVIGATION;
	}

	function isBackForward(previousUrl, currentUrl) {
		// A URL reappearing that occurred earlier in history → back; then a
		// forward step returns to an URL seen after it. Shape-based inference.
		if (previousUrl === currentUrl) return { kind: null };
		const indices = {};
		history.forEach((event, index) => { if (event.url) indices[event.url] = index; });
		if (indices[currentUrl] !== undefined && indices[currentUrl] < history.length - 1) {
			return { kind: NAVIGATION_EVENT.BACK, targetIndex: indices[currentUrl] };
		}
		return { kind: null };
	}

	/**
	 * One observation point: samples the URL, records any navigation change.
	 * Returns the recorded event (or null when unchanged). Never throws —
	 * sampling failures are recorded as failed-navigation attempts.
	 */
	async function observe({ label = 'observation' } = {}) {
		const observedAt = now();
		let url = null;
		try {
			url = await getUrl();
		} catch (error) {
			push({ event: NAVIGATION_EVENT.FAILED_NAVIGATION, url: null, previousUrl: finalUrl, at: observedAt, reason: `URL sampling failed: ${String(error?.message ?? error).slice(0, 200)}` });
			return null;
		}
		if (url === null || url === undefined) return null;
		if (initialUrl === null) {
			initialUrl = url;
			finalUrl = url;
			push({ event: NAVIGATION_EVENT.INITIAL, url, at: observedAt, label });
			return history[history.length - 1];
		}
		if (url === finalUrl) {
			// Same URL — a reload only when document state says a new document.
			const state = typeof getDocumentState === 'function' ? await safeGetDocumentState() : null;
			if (state?.reloaded === true) {
				generation += 1;
				push({ event: NAVIGATION_EVENT.RELOAD, url, at: observedAt, label, generation });
				notifyGeneration('reload');
				return history[history.length - 1];
			}
			return null;
		}
		const backForward = isBackForward(finalUrl, url);
		const kind = classify(url, finalUrl);
		generation += 1;
		const event = {
			event: backForward.kind === NAVIGATION_EVENT.BACK ? NAVIGATION_EVENT.BACK : NAVIGATION_EVENT.URL_CHANGE,
			navigationKind: kind,
			url,
			previousUrl: finalUrl,
			at: observedAt,
			label,
			generation
		};
		push(event);
		finalUrl = url;
		notifyGeneration('navigation');
		return event;
	}

	/**
	 * Declares the intended navigation target before a goto — lets the monitor
	 * detect unexpected redirects (intended ≠ final) and timeouts.
	 */
	async function expectNavigation(intendedUrl, { timeoutMs = 30000, poll = observe } = {}) {
		const declaredAt = now();
		// Bounded wait: observe until the URL settles or the timeout passes.
		const deadline = Date.now() + timeoutMs;
		let lastEvent = null;
		while (Date.now() < deadline) {
			lastEvent = await poll();
			if (lastEvent && (lastEvent.event === NAVIGATION_EVENT.URL_CHANGE || lastEvent.event === NAVIGATION_EVENT.BACK)) {
				if (finalUrl === intendedUrl) {
					return { completed: true, event: lastEvent };
				}
			}
			if (lastEvent === null && finalUrl === intendedUrl) return { completed: true, event: null };
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		push({ event: NAVIGATION_EVENT.TIMEOUT, url: finalUrl, intendedUrl, at: now(), declaredAt, reason: `navigation did not complete within ${timeoutMs}ms` });
		return { completed: false, event: null, timeout: true };
	}

	/** Detects an unexpected redirect after the fact (intended ≠ final). */
	function detectUnexpectedRedirect(intendedUrl) {
		if (!intendedUrl || !finalUrl || intendedUrl === finalUrl) return null;
		const event = {
			event: NAVIGATION_EVENT.UNEXPECTED_REDIRECT,
			intendedUrl,
			finalUrl,
			at: now(),
			navigationKind: classify(finalUrl, intendedUrl) ?? null
		};
		push(event);
		return event;
	}

	function notifyGeneration(reason) {
		if (typeof onNavigation === 'function') {
			try {
				onNavigation(reason);
			} catch { /* callback failure never kills monitoring */ }
		}
	}

	async function safeGetDocumentState() {
		try { return await getDocumentState(); } catch { return null; }
	}

	function summary() {
		return {
			initialUrl,
			finalUrl,
			eventCount: history.length,
			generation,
			limitations: [...limitations],
			events: history.map(event => ({ ...event }))
		};
	}

	return { observe, expectNavigation, detectUnexpectedRedirect, summary, get generation() { return generation; } };
}
