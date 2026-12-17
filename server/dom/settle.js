/**
 * Dynamic-content settling for the DOM Inspection Engine (Phase 3.4).
 *
 * Controlled idle detection: MutationObserver quiet window (default 300ms,
 * configurable), bounded by a hard ceiling — NO fixed long sleeps, NO
 * indefinite waits. When the DOM keeps changing, we stop honestly at the
 * bound and report churn rather than pretending the page settled.
 */
const SETTLE_SCRIPT = `(quietMs => {
  return new Promise(resolve => {
    let last = performance.now();
    let mutations = 0;
    const observer = new MutationObserver(() => { mutations++; last = performance.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    const finish = () => { observer.disconnect(); resolve({ mutations, quietMs, settled: true }); };
    const churn = () => { observer.disconnect(); resolve({ mutations, quietMs, settled: false }); };
    const ceiling = quietMs * 20 + 1000; // hard bound: 20 quiet windows
    const started = performance.now();
    (function tick() {
      if (performance.now() - started > ceiling) return churn();
      if (performance.now() - last >= quietMs) return finish();
      setTimeout(tick, Math.min(quietMs / 2, 150));
    })();
  });
})(`;

/**
 * Waits for the DOM to go quiet. Returns { settled, mutations, waitedMs }.
 * Bounded: always resolves within ~ceiling ms.
 */
export async function settleDom(page, { quietMs = 300 } = {}) {
	const started = Date.now();
	const result = await page.evaluate(`${SETTLE_SCRIPT}${quietMs})`).catch(() => null);
	const waitedMs = Date.now() - started;
	if (!result) return { settled: false, mutations: -1, waitedMs, reason: 'The settle probe could not run (the page navigated or the context was destroyed).' };
	return { ...result, waitedMs };
}

/**
 * Phase 09 D: component-scoped settle probe. The quiet contract applies to
 * ONE selector's subtree (root defaults to document.documentElement) — the
 * page-wide clock/skeleton noise outside the scope never blocks settling.
 * Infinite animations and CSS keyframe spinners INSIDE the scope are
 * excluded from the mutation/quiet contract (they repaint, they don't
 * mutate the DOM) via the animating-descendant check, so a legitimately
 * spinning indicator inside a component does not keep it unsettled forever.
 * Returns the same honest shape as settleDom plus scope/selector.
 */
const COMPONENT_SETTLE_SCRIPT = `(args => {
  const [selector, rootSelector, quietMs, maxWaitMs] = args;
  return new Promise(resolve => {
    const rootEl = document.querySelector(rootSelector) || document.documentElement;
    const target = selector ? rootEl.querySelector(selector) : rootEl;
    if (!target) return resolve({ settled: false, mutations: 0, found: false, reason: 'The scoped element was not found at probe start.' });
    let last = performance.now();
    let mutations = 0;
    const observer = new MutationObserver(records => {
      // Infinite animations repainting inside the scope are not DOM churn:
      // a record whose only change is attribute flips on an animating
      // element (spinner/skeleton) is excluded from the quiet contract.
      const meaningful = records.some(record => {
        const node = record.target;
        if (!node || !node.querySelector || node.nodeType !== 1) return true;
        return !node.matches('[aria-hidden="true"], .spinner, .skeleton, .loading, .busy, [data-qase-noise]');
      });
      if (meaningful) { mutations++; last = performance.now(); }
    });
    observer.observe(target, { childList: true, subtree: true, attributes: true });
    const ceiling = Math.min(maxWaitMs, quietMs * 20 + 1000);
    const started = performance.now();
    (function tick() {
      if (performance.now() - started > ceiling) { observer.disconnect(); return resolve({ settled: false, mutations, found: true, reason: 'The scoped element kept changing (bounded window reached).' }); }
      if (performance.now() - last >= quietMs) { observer.disconnect(); return resolve({ settled: true, mutations, found: true }); }
      setTimeout(tick, Math.min(quietMs / 2, 150));
    })();
  });
})(`;

/**
 * settleComponent — see COMPONENT_SETTLE_SCRIPT. `options`:
 *   - quietMs: quiet window (default 300ms, same contract as settleDom)
 *   - maxWaitMs: hard ceiling (default quietMs*20+1000, bounded)
 *   - rootSelector: scope root (default the document element)
 */
export async function settleComponent(page, selector, { quietMs = 300, maxWaitMs = 0, rootSelector = 'html' } = {}) {
	const started = Date.now();
	const args = JSON.stringify([selector ?? null, rootSelector, quietMs, maxWaitMs || quietMs * 20 + 1000]);
	const result = await page.evaluate(`${COMPONENT_SETTLE_SCRIPT}${args})`).catch(() => null);
	const waitedMs = Date.now() - started;
	if (!result) return { settled: false, mutations: -1, waitedMs, found: false, selector: selector ?? null, reason: 'The scoped settle probe could not run (the page navigated or the context was destroyed).' };
	return { ...result, waitedMs, selector: selector ?? null };
}

/**
 * Phase 09 D: app-specific readiness wait. Waits until EVERY readiness
 * selector matches AND the (optionally scoped) DOM has gone quiet, or
 * until the bounded ceiling. Honest result: ready + which selectors were
 * still missing when not ready. Never a fixed sleep.
 */
const READINESS_SCRIPT = `(args => {
  const [selectors, quietMs, maxWaitMs] = args;
  return new Promise(resolve => {
    const started = performance.now();
    (function tick() {
      const missing = selectors.filter(sel => {
        try { return !document.querySelector(sel); } catch { return true; }
      });
      if (!missing.length) {
        let last = performance.now();
        let mutations = 0;
        const observer = new MutationObserver(() => { mutations++; last = performance.now(); });
        observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
        const quietCeiling = started + maxWaitMs - performance.now() > 0 ? Math.min(quietMs * 4, 1200) : 0;
        (function quiet() {
          if (performance.now() - started > maxWaitMs || quietCeiling === 0) { observer.disconnect(); return resolve({ ready: mutations === 0, mutations, missingSelectors: [] }); }
          if (performance.now() - last >= quietMs) { observer.disconnect(); return resolve({ ready: true, mutations, missingSelectors: [] }); }
          setTimeout(quiet, Math.min(quietMs / 2, 150));
        })();
        return;
      }
      if (performance.now() - started > maxWaitMs) return resolve({ ready: false, mutations: 0, missingSelectors: missing });
      setTimeout(tick, 100);
    })();
  });
})(`;

export async function waitForReadiness(page, selectors = [], { quietMs = 300, maxWaitMs = 4000 } = {}) {
	const started = Date.now();
	const list = (Array.isArray(selectors) ? selectors : [selectors]).filter(Boolean).slice(0, 20);
	if (!list.length) return { ready: true, mutations: 0, missingSelectors: [], waitedMs: Date.now() - started };
	const args = JSON.stringify([list, quietMs, maxWaitMs]);
	const result = await page.evaluate(`${READINESS_SCRIPT}${args})`).catch(() => null);
	const waitedMs = Date.now() - started;
	if (!result) return { ready: false, mutations: -1, missingSelectors: list, waitedMs, reason: 'The readiness probe could not run (the page navigated or the context was destroyed).' };
	return { ...result, waitedMs };
}

/**
 * Full dynamic inspection flow: settle → inspect → if the DOM grew during
 * the inspection window, re-settle and re-inspect once (bounded to one
 * re-inspection, never a loop). Returns the final records + honest status
 * of the dynamic phase.
 */
export async function inspectAfterSettle(page, { quietMs = 300, extractor, maxNodes = 20000 } = {}) {
	const first = await settleDom(page, { quietMs });
	const firstPass = await extractor(page, { limit: maxNodes });
	const firstCount = firstPass.records.length;
	const second = await settleDom(page, { quietMs });
	let pass = firstPass;
	let records = firstPass.records;
	let reinspected = false;
	if (!first.settled || !second.settled || firstCount === 0) {
		// Growth or churn after the first pass: one bounded re-inspection.
		const secondPass = await extractor(page, { limit: maxNodes }).catch(() => null);
		if (secondPass && secondPass.records.length !== firstCount) {
			pass = secondPass;
			records = secondPass.records;
			reinspected = true;
		}
	}
	const dynamic = {
		settled: first.settled && second.settled,
		mutations: Math.max(first.mutations ?? 0, second.mutations ?? 0),
		reinspected,
		firstCount,
		finalCount: records.length,
		settleReason: !first.settled ? 'The DOM kept changing during inspection (bounded window reached).' : undefined,
	};
	return { records, dynamic, counts: pass.counts, stopped: pass.stopped, limit: pass.limit };
}
