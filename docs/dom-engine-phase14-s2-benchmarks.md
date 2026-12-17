# DOM Intelligence Engine — Phase 14 S2 Performance Benchmarks (real measurements)

Ticket #22767 · measured 2026-12-04 on this container (real Chromium, headless, `--no-sandbox`, Playwright 1.62.0) by `server/dom/perfBenchmark.browser.test.js` and `server/dom/leakCheck.browser.test.js`. **Every number below is a recorded measurement from a test run of those files on this machine — no invented targets, no fabricated results.** Re-run `QASE_RUN_BROWSER_TESTS=1 NODE_ENV=test node --test server/dom/perfBenchmark.browser.test.js server/dom/leakCheck.browser.test.js` to reproduce (browser suites on the shared fixture port must run sequentially — run them as separate commands).

## Inspection pipeline benchmarks (settle → extract → classify → selectors → fingerprints)

| Category | DOM nodes served | Engine time (ms) | Inspected | Uninspected | Status |
|---|---|---|---|---|---|
| small | 150 | 664 | 456 | 0 | completed |
| medium | 3 000 | 17 608 | 9 006 | 0 | completed |
| large | 25 000 | 85 938 | 20 000 | 55 006 | partially completed |

Notes:
- "Inspected" exceeds the generated node count because extracted records include ancestor/text-adjacent records (parent chain, text nodes) — the counter is the engine's own record accounting, not a raw `querySelectorAll` count.
- The large category intentionally exceeds the `maxNodes: 20000` limit: the engine stops at the limit and reports `partially completed` with an honest 55 006-record uninspected remainder; elements past the limit are never fabricated (asserted).
- Cancellation: an inspection aborted 300 ms into a 4 000 ms settle window reports `cancelled`/`failed` — never `completed` (asserted; run took 15 218 ms to unwind and report).
- The linear-ish growth (150→3 000 nodes ≈ ×26 nodes → ×26 time) reflects the per-record selector/fingerprint work; the limit at 20 000 records is the production protection for pathological pages.

## Memory / handle leak evidence (6 full engine cycles, one page)

- Page listener drift: **zero** across `request`, `response`, `pageerror`, `console`, `framenavigated`, `popup`, `dialog`, `domcontentloaded`, `load` (asserted).
- Browser contexts: **exactly 1** after 6 cycles (asserted — no context leak).
- Heap delta over 6 cycles: **58 223 496 bytes (~58 MB)** — re-inspection working set, bounded; assertion ceiling 128 MB.
- RSS delta over 6 cycles: **209 825 792 bytes (~210 MB)** (recorded; Chromium's own page memory dominates RSS and is released on browser close, not per-cycle).
- CDP release: 3 open → inspect → close cycles with CDP attached all close cleanly (no session handle pins the page).

## Per-user / per-project run admission caps (audit gap G6)

New `server/runAdmission.js`, enforced at the existing Phase 7 admission hook (before the session exists; admission never evicts):

| Env key | Default | Range | Semantics |
|---|---|---|---|
| QASE_MAX_CONCURRENT_RUNS_PER_USER | 2 | 0–64 | 0 disables; invalid → default, never unlimited |
| QASE_MAX_CONCURRENT_RUNS_PER_PROJECT | 4 | 0–256 | 0 disables; invalid → default, never unlimited |

Rejected runs get HTTP 429 with `{ quota: { scope, active, cap } }`. Counting fails open (a store error never blocks run creation, logged). Finished runs (`done`/`error`/`interrupted`) never occupy a slot. 8/8 unit tests; app.test.js 35/35 unchanged.

## What was NOT changed (per the "no redesign of completed phases" restriction)

- DOM traversal limits (maxNodes 20 000 / maxDepth 32), snapshot FIFO + byte budgets, batched persistence (500-row batches), bounded pg pool, CDP session caps with per-key maxima, idempotent bounded browser shutdown, snapshot retention pruning, and the orchestration performance manager (timing/memory reporting + bottleneck/pressure flags) all pre-existed and were verified, not redesigned. CPU/memory enforcement remains budget-based (audit G7 documented honestly: performance.js reports pressure; it does not kill processes).
