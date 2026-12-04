/**
 * Wait/synchronization manager (Phase 7.2).
 *
 * Bounded retries for TRANSIENT failures only, element revalidated BEFORE
 * any retry, no fixed sleeps, no network-idle waits. Sync failures are
 * recorded in their own category — never folded into functional results.
 * Possibly-duplicating/irreversible actions are never retried.
 */
import { isTransient } from './actions.js';

const DEFAULTS = Object.freeze({ maxRetries: 1, revalidateTimeout: 3000 });

/**
 * withSync(verb, { revalidate, noRetry }) — runs a verb, retries once on a
 * transient failure after `revalidate` confirms the element is still real.
 * `revalidate` re-runs the Phase 3-style selector re-query (revalidation.js).
 */
export async function withSync(runVerb, { revalidate, noRetry = false, maxRetries = DEFAULTS.maxRetries } = {}) {
	let evidence = await runVerb();
	if (evidence.dispatched || evidence.refused) return evidence;
	if (!evidence.syncFailure) return evidence;
	if (noRetry || evidence.detail?.noRetry) {
		evidence.detail = { ...evidence.detail, noRetry: true, retries: 0, reason: 'not retried: possibly duplicating or irreversible action' };
		return evidence;
	}
	if (!isTransient(evidence.syncFailure)) {
		evidence.detail = { ...evidence.detail, retries: 0, reason: `hard sync failure (${evidence.syncFailure})` };
		return evidence;
	}
	if (maxRetries < 1) {
		evidence.detail = { ...evidence.detail, retries: 0, reason: 'retry budget is zero' };
		return evidence;
	}
	const recheck = await revalidate?.(evidence);
	if (!recheck || recheck.found !== true) {
		evidence.detail = { ...evidence.detail, retries: 0, reason: 'revalidation failed: element not re-located before retry' };
		evidence.syncFailure = 'stale-element';
		return evidence;
	}
	const retryEvidence = await runVerb();
	retryEvidence.detail = { ...retryEvidence.detail, retries: 1, revalidated: true };
	return retryEvidence;
}

/** A settled wait that uses MutationObserver quiet, never fixed sleeps. */
export async function waitForDomQuiet(page, { quietMs = 400, capMs = 3000 } = {}) {
	if (!page || page.isClosed?.()) return false;
	try {
		await page.evaluate(ms => new Promise(resolve => {
			if (window.__qaseFuncQuietTimer) { clearTimeout(window.__qaseFuncQuietTimer); }
			window.__qaseFuncQuiet = new Promise(r => { window.__qaseFuncQuietTimer = setTimeout(r, ms); });
			new MutationObserver((_, observer) => {
				clearTimeout(window.__qaseFuncQuietTimer);
				window.__qaseFuncQuietTimer = setTimeout(() => { observer.disconnect(); resolve(undefined); }, ms);
			}).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
		}), quietMs);
		return true;
	} catch {
		return false;
	}
}

/** Waits until a predicate over the page resolves truthy, bounded. */
export async function waitFor(page, predicate, { timeoutMs = 5000, pollMs = 100 } = {}) {
	if (typeof predicate !== 'function') throw Object.assign(new Error('waitFor needs a predicate function.'), { code: 'FUNCTIONAL_INVALID_WAIT' });
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (page.isClosed?.()) return false;
		let value;
		try { value = await page.evaluate(predicate); } catch { value = false; }
		if (value) return true;
		await new Promise(resolve => setTimeout(resolve, pollMs));
	}
	return false;
}

export const SYNC_FAILURES = Object.freeze(['stale-element', 'timeout', 'not-visible', 'covered', 'disconnected', 'unknown']);
