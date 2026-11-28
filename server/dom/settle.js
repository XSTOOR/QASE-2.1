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
