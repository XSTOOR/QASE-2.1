/**
 * DAE F5 (#24624): continuous crawl-and-test loop orchestration.
 *
 * NOT a new engine — this is orchestration of the EXISTING per-page audit
 * machinery. The QA engine's crawlPass already dequeues from the frontier and
 * runs auditInto (DOM inspection, security checks, forms, login detection,
 * link discovery, screenshots). This module adds, without changing that:
 *
 *  1. PRIORITY ORDERING (prompt Part 21): instead of FIFO dequeuing, the
 *     loop scores queued pages — critical journeys first (auth,
 *     registration, forms, checkout), then homepage/primary nav, then
 *     business pages (dashboard, admin), then API health, then the rest.
 *  2. INVENTORY FEEDING (F1, #24619): every audited page and every
 *     discovered link feeds the persistent page inventory (best-effort —
 *     an inventory write error NEVER fails the run).
 *  3. BOUNDED RETRY: an audit that failed with a retryable error
 *     (page.unreachable / network hiccup, NOT deterministic defects) is
 *     re-queued once; a second failure records 'failed' honestly.
 *  4. HONEST STOP: the loop stops on (a) empty eligible queue, (b) maxPages,
 *     (c) the deadline, (d) cancellation — and emits an explicit limitation
 *     whenever coverage was cut by a budget rather than finishing.
 *
 * The engine integrates this inside its existing discover stage: crawlPass
 * swaps its `frontier.next()` FIFO for `loop.next()` here when the loop is
 * active (QASE_QA_CRAWL_PRIORITY default on — an off switch exists for A/B).
 */
import { normalizeUrl } from './crawl.js';

/** Part 21 priority order — earlier bucket = dequeued first. */
export const PRIORITY_BUCKETS = Object.freeze([
	{ bucket: 'auth', weight: 100, test: pathname => /\/(log-?in|sign-?in|auth|session|register|sign-?up|create-?account)(\/|$|\?)/i.test(pathname) },
	{ bucket: 'forms', weight: 90, test: pathname => /\/(form|contact|feedback|submi[sst]|survey|apply|checkout|search|order|book|pay)(\/|$|\?)/i.test(pathname) },
	{ bucket: 'homepage', weight: 80, test: pathname => pathname === '/' || pathname === '' },
	{ bucket: 'business', weight: 70, test: pathname => /\/(dashboard|admin|account|profile|settings|manage|overview|home)(\/|$|\?)/i.test(pathname) },
	{ bucket: 'api-health', weight: 60, test: pathname => /\/(api|health|status|ping)(\/|$|\?)/i.test(pathname) },
	{ bucket: 'remaining', weight: 10, test: () => true }
]);

export function pagePriority(pathname) {
	for (const rule of PRIORITY_BUCKETS) if (rule.test(pathname)) return { bucket: rule.bucket, weight: rule.weight };
	return { bucket: 'remaining', weight: 10 };
}

const RETRYABLE = outcome => outcome === 'error';

/**
 * Create the priority-ordered crawl loop state.
 *
 * `queue` is a live accessor for the pending URLs (the engine's frontier
 * exposes .size and .next(); this wrapper drains into a scored pool).
 * `hooks`:
 *   - audit(url) — the EXISTING auditInto call; returns 'ok' | 'skip' | 'error'.
 *   - onDiscovery(url) — feeds a newly discovered link to the inventory (F1).
 *   - onAudited(url, outcome, attempts) — records page-level status.
 *   - stopped() — cancellation check.
 *   - maxPages, deadline — the SAME stop conditions crawlPass enforces.
 */
export function createCrawlLoop({ maxPages, deadline, audit, onDiscovery, onAudited, stopped = () => false, maxRetries = 1, auditedCount = () => 0 }) {
	const pending = []; // scored queue { url, weight, bucket, attempts }
	const seen = new Set();
	let budgetStopped = false;
	let stopReason = null;
	let cancelled = false;

	const enqueue = (url, { discovered = false } = {}) => {
		if (!url || seen.has(url)) return false;
		const priority = pagePriority(safePathname(url));
		seen.add(url);
		pending.push({ url, ...priority, attempts: 0 });
		pending.sort((a, b) => b.weight - a.weight); // highest weight first
		if (discovered && onDiscovery) safeCall(onDiscovery, url);
		return true;
	};

	const drainInto = urls => { for (const url of urls) enqueue(url); };

	const done = () => pending.length === 0 || auditedCount() >= maxPages || Date.now() >= deadline || cancelled;

	const next = () => pending.shift()?.url;

	async function run() {
		const results = { audited: 0, failed: 0, retried: 0, skipped: 0 };
		while (!done()) {
			if (stopped()) { cancelled = true; break; }
			const entry = pending.shift();
			if (!entry) break;
			// The pre-audit deadline check: honest attribution.
			if (Date.now() >= deadline) { budgetStopped = true; stopReason = 'deadline'; break; }
			let outcome;
			try {
				outcome = await audit(entry.url);
			} catch (error) {
				outcome = 'error';
			}
			// Bounded retry: a retryable error requeues once.
			if (RETRYABLE(outcome) && entry.attempts < maxRetries) {
				entry.attempts += 1;
				results.retried += 1;
				pending.push(entry);
				pending.sort((a, b) => b.weight - a.weight);
				if (onAudited) safeCall(onAudited, entry.url, 'retry', entry.attempts);
				continue;
			}
			if (outcome === 'ok') results.audited += 1;
			else if (outcome === 'skip') results.skipped += 1;
			else results.failed += 1;
			if (onAudited) safeCall(onAudited, entry.url, outcome, entry.attempts);
			if (Date.now() >= deadline) { budgetStopped = true; stopReason = 'deadline'; break; }
			if (auditedCount() >= maxPages) { budgetStopped = true; stopReason = 'maxPages'; break; }
		}
		const stoppedBy = cancelled ? 'cancelled'
			: budgetStopped ? stopReason
			: (Date.now() >= deadline) ? 'deadline'
			: 'exhausted';
		return { ...results, stoppedBy, remaining: pending.length };
	}

	return { enqueue, drainInto, next, run, seenUrls: () => [...seen], get pendingCount() { return pending.length; }, get cancelled() { return cancelled; } };
}

function safeCall(fn, ...args) {
	try { return fn(...args); } catch { /* best-effort hook: never fail the loop */ }
}

function safePathname(url) {
	try { return new URL(url).pathname; } catch { return url; }
}

/**
 * Inventory feeder (F1 bridge): returns an onDiscovery/onAudited pair bound
 * to a repository-like object with upsertDiscovered/markStatus. Best-effort:
 * every failure is swallowed with an honest reason string collected for the
 * engine's limitation log.
 */
export function createInventoryFeeder(repository, { siteOriginOf, runId, onWarning = () => {} }) {
	if (!repository || typeof repository.upsertDiscovered !== 'function' || typeof repository.markStatus !== 'function') {
		return { onDiscovery: null, onAudited: null, warnings: [] };
	}
	const warnings = [];
	const origin = typeof siteOriginOf === 'function' ? siteOriginOf : (url => { try { return new URL(url).origin; } catch { return null; } });
	return {
		warnings,
		onDiscovery: url => {
			try {
				void repository.upsertDiscovered({ siteOrigin: origin(url), url, discoveredBy: 'crawl', sourceRunId: runId }).catch(error => warn(`inventory write failed: ${String(error?.message ?? error).slice(0, 120)}`));
			} catch (error) { warn(`inventory write failed: ${String(error?.message ?? error).slice(0, 120)}`); }
		},
		onAudited: (url, outcome) => {
			const status = outcome === 'ok' ? 'tested' : outcome === 'retry' ? 'untested' : outcome === 'skip' ? 'untested' : 'failed';
			try {
				void repository.markStatus({ siteOrigin: origin(url), url, status, runId }).catch(error => warn(`inventory write failed: ${String(error?.message ?? error).slice(0, 120)}`));
			} catch (error) { warn(`inventory write failed: ${String(error?.message ?? error).slice(0, 120)}`); }
		}
	};
	function warn(message) {
		if (warnings.length < 5 && !warnings.includes(message)) { warnings.push(message); onWarning(message); }
	}
}
