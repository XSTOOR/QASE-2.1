/**
 * SPA navigation detection (Phase 8.3).
 *
 * In-page watch (self-contained, __qase-prefixed) wraps
 * history.pushState/replaceState and listens popstate + hashchange. The
 * Node-side monitor polls the watch and correlates with document-key changes
 * to distinguish SPA route changes from full navigations.
 */

export const SPA_SCRIPT = String.raw`
(() => {
  if (window.__qaseSpaWatch) return { installed: false, already: true };

  const STATE = {
    entries: [],
    cap: 200,
    installedAt: Date.now(),
    documentKey: null,
    lastUrl: null,
  };

  const documentStamp = () => {
    try { return String(location.href) + '|' + document.documentElement.outerHTML.length; }
    catch { return 'unknown'; }
  };

  STATE.documentKey = documentStamp();
  STATE.lastUrl = String(location.href);

  function push(entry) {
    if (STATE.entries.length >= STATE.cap) STATE.entries.splice(0, STATE.entries.length - STATE.cap);
    STATE.entries.push({ ...entry, timestamp: entry.timestamp ?? Date.now(), documentKeyAtSignal: STATE.documentKey, urlBeforeSignal: STATE.lastUrl });
    STATE.lastUrl = String(location.href);
  }

  function wrap(method, signal) {
    try {
      const original = history[method];
      if (typeof original !== 'function') return;
      history[method] = function (...args) {
        const from = String(location.href);
        const result = original.apply(this, args);
        push({ signal, from, to: String(location.href) });
        return result;
      };
    } catch {}
  }

  wrap('pushState', 'pushState');
  wrap('replaceState', 'replaceState');

  window.addEventListener('popstate', () => {
    push({ signal: 'popstate', from: STATE.lastUrl, to: String(location.href) });
  });
  window.addEventListener('hashchange', (event) => {
    push({ signal: 'hashchange', from: String(event.oldURL || STATE.lastUrl), to: String(event.newURL || location.href) });
  });

  // Phase 09 C (#22746, R2): navigation INTENT tracking — a passive capture
  // listener on anchor clicks records the intended target BEFORE the app's
  // own handler runs (capture phase, so preventDefault/throw in the app
  // handler cannot hide it). Purely observational; never calls preventDefault
  // or stopPropagation itself.
  document.addEventListener('click', (event) => {
    try {
      const target = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!target) return;
      let to = null;
      try { to = new URL(target.getAttribute('href'), location.href).href; } catch { to = String(target.getAttribute('href') || ''); }
      push({ signal: 'click-intent', from: String(location.href), to });
    } catch {}
  }, true);

  window.__qaseSpaWatch = {
    read: () => {
      const out = { entries: STATE.entries.splice(0), documentKey: STATE.documentKey, currentUrl: String(location.href), installedAt: STATE.installedAt };
      STATE.lastUrl = String(location.href);
      return out;
    },
    state: () => ({ entryCount: STATE.entries.length, documentKey: STATE.documentKey, currentUrl: String(location.href), installedAt: STATE.installedAt }),
  };

  return { installed: true, already: false };
})();
`;

/** Node-side install helper. */
export async function installSpaWatch(page) {
	return page.evaluate(SPA_SCRIPT);
}

/** Node-side drain helper. */
export async function readSpaWatch(page) {
	return page.evaluate(() => window.__qaseSpaWatch ? window.__qaseSpaWatch.read() : null);
}

/** Node-side state helper (non-draining). */
export async function spaWatchState(page) {
	return page.evaluate(() => window.__qaseSpaWatch ? window.__qaseSpaWatch.state() : null);
}

/**
 * Creates the SPA monitor. `onNavigation` receives every classified
 * navigation record:
 *   { kind: 'spa-navigation'|'document-navigation'|'hashchange'|'url-update'|'soft-navigation',
 *     signal, from, to, timestamp, documentKeyBefore, documentKeyAfter, runId, testStepId }
 * The monitor never throws into the caller.
 */
export function createSpaMonitor({ page, session = null, onNavigation = null } = {}) {
	let lastDocumentKey = null;
	let lastUrl = null;
	let disposed = false;
	const seen = new Set();

	const classify = (entry, { documentKeyNow }) => {
		const sameDocument = entry.documentKeyAtSignal && documentKeyNow && entry.documentKeyAtSignal.split('|')[0] === documentKeyNow.split('|')[0];
		if (entry.signal === 'pushState' || entry.signal === 'popstate') {
			return sameDocument === false ? 'document-navigation' : 'spa-navigation';
		}
		if (entry.signal === 'replaceState') return 'url-update';
		if (entry.signal === 'hashchange') return 'hashchange';
		// Phase 09 C (#22746): navigation intent — an anchor click whose target
		// may or may not land. Carried as its own kind so the engine can
		// correlate intent-never-landed with page errors (broken navigation).
		if (entry.signal === 'click-intent') return 'click-intent';
		return 'spa-navigation';
	};

	const drain = async () => {
		if (disposed) return { status: 'skipped', reason: 'monitor disposed', navigations: [] };
		let read;
		try {
			read = await readSpaWatch(page);
		} catch (error) {
			return { status: 'failed', reason: `SPA watch read failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, navigations: [] };
		}
		if (!read) return { status: 'skipped', reason: 'No SPA watch installed on this document.', navigations: [] };
		const documentKeyNow = read.documentKey;
		const navigations = [];
		for (const entry of read.entries) {
			const kind = classify(entry, { documentKeyNow });
			// Idempotency: same document + same from/to/signal within 50ms collapses.
			const id = `${entry.documentKeyAtSignal}|${entry.signal}|${entry.from}|${entry.to}|${Math.floor(entry.timestamp / 50)}`;
			if (seen.has(id)) continue;
			seen.add(id);
			const record = {
				kind,
				signal: entry.signal,
				from: entry.from,
				to: entry.to,
				timestamp: entry.timestamp,
				documentKeyBefore: entry.documentKeyAtSignal,
				documentKeyAfter: documentKeyNow,
				urlBeforeSignal: entry.urlBeforeSignal,
				runId: session?.runId ?? session?.id ?? null,
				testStepId: session?.currentStepId ?? null,
			};
			navigations.push(record);
			if (onNavigation) { try { onNavigation(record); } catch { /* callback failures never break the monitor */ } }
		}
		lastDocumentKey = documentKeyNow;
		lastUrl = read.currentUrl;
		return { status: 'completed', navigations, documentKey: documentKeyNow, currentUrl: read.currentUrl };
	};

	return Object.freeze({
		drain,
		get documentKey() { return lastDocumentKey; },
		get currentUrl() { return lastUrl; },
		dispose() { disposed = true; },
	});
}
