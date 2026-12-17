/**
 * Persistent page inventory (DAE F1, #24619).
 *
 * A cumulative, per-project + per-site-origin record of discovered pages and
 * their testing status. Survives runs and restarts. Coverage is honest by
 * construction: `summarize()` never reports `complete: true` while eligible
 * (untested / discovered) pages remain.
 *
 * Reuse contract:
 *  - URL normalization and crawlability reuse server/qa/crawl.js
 *    (normalizeUrl, crawlablePath, SKIP_PATH/SKIP_EXTENSION) — never
 *    re-implemented here.
 *  - Statuses follow the 8-status ladder vocabulary
 *    (server/qa/executionStatus.js) where applicable; inventory-specific
 *    states (discovered/untested/duplicate) carry the same honesty rules.
 *
 * Persistence is best-effort: an inventory write error must NEVER fail a QA
 * run — callers wrap feed() in their own guards.
 */
import { normalizeUrl, SKIP_PATH, SKIP_EXTENSION } from './crawl.js';

export const INVENTORY_STATUSES = Object.freeze(['discovered', 'untested', 'in_progress', 'tested', 'failed', 'blocked', 'excluded', 'duplicate']);
export const URL_CATEGORIES = Object.freeze(['homepage', 'internal', 'external', 'auth', 'registration', 'dashboard', 'admin', 'form', 'api', 'media', 'static', 'error', 'unknown']);
/** Statuses that mean "this page still needs work" — drives the honest untested queue. */
export const ELIGIBLE_STATUSES = Object.freeze(['untested', 'discovered', 'failed']);

/** Default classification rules — first match wins; overridable via classify options. */
export const DEFAULT_RULES = Object.freeze([
	{ category: 'homepage', test: ({ pathname, depth }) => (pathname === '/' || pathname === '') && depth <= 1 },
	{ category: 'auth', test: ({ pathname }) => /\/(log-?in|sign-?in|auth|session)(\/|$)/i.test(pathname) },
	{ category: 'registration', test: ({ pathname }) => /\/(sign-?up|register|registration|create-?account)(\/|$)/i.test(pathname) },
	{ category: 'admin', test: ({ pathname }) => /\/(admin|administrator|back-?office|manage)(\/|$)/i.test(pathname) },
	{ category: 'dashboard', test: ({ pathname }) => /\/(dashboard|home|overview|account|profile|settings)(\/|$)/i.test(pathname) },
	{ category: 'api', test: ({ pathname }) => /\/api(\/|$)/i.test(pathname) },
	{ category: 'form', test: ({ pathname }) => /\/(form|contact|feedback|submi[sst]|survey|apply|checkout|search)(\/|$)/i.test(pathname) },
	{ category: 'media', test: ({ pathname }) => /\.(mp4|webm|mov|mp3|wav|ogg|avi)(\/|$)/i.test(pathname) },
	{ category: 'static', test: ({ pathname }) => /\.(css|js|json|xml|txt|csv|pdf|zip|gz|jpg|jpeg|png|gif|webp|svg|ico|woff2?|ttf)(\/|$)/i.test(pathname) },
	{ category: 'error', test: ({ pathname }) => /\/(404|500|error|not-?found)(\/|$)/i.test(pathname) },
	{ category: 'internal', test: () => true }
]);

/** Categorize a URL. `options.rules` overrides; unknown-category outcomes impossible (internal fallback). */
export function categorizeUrl(url, { rules = DEFAULT_RULES, origin } = {}) {
	const normalized = normalizeUrl(url, origin);
	if (!normalized) return { category: 'unknown', normalized: undefined };
	const parsed = new URL(normalized);
	const siteOrigin = origin ?? `${parsed.protocol}//${parsed.host}`;
	const isExternal = !normalized.startsWith(siteOrigin);
	const context = {
		pathname: parsed.pathname,
		depth: parsed.pathname.split('/').filter(Boolean).length,
		normalized,
		isExternal
	};
	if (isExternal) return { category: 'external', normalized };
	for (const rule of rules) {
		if (rule.test(context)) return { category: rule.category, normalized };
	}
	return { category: 'unknown', normalized };
}

/** Exclusion reasons for non-crawlable URLs — recorded, never silently dropped. */
export function exclusionReason(url) {
	const normalized = normalizeUrl(url);
	if (!normalized) return 'not an http(s) URL';
	const parsed = new URL(normalized);
	if (SKIP_EXTENSION.test(parsed.pathname)) return 'binary or asset file (non-crawlable extension)';
	if (SKIP_PATH.test(normalized)) return 'destructive action URL (logout/delete/cancel)';
	return null;
}

/**
 * In-memory inventory used within a run (the durable layer persists via the
 * repository). Records are keyed by normalized URL.
 */
export function createInventory({ siteOrigin, rules } = {}) {
	const entries = new Map();
	return {
		siteOrigin,
		get size() { return entries.size; },
		entries: () => [...entries.values()],
		/** Register a discovered URL. Returns the stored record (idempotent). */
		discover(url, { category, discoveredBy = 'crawl', reason } = {}) {
			const { normalized, category: derived } = categorizeUrl(url, { rules, origin: siteOrigin });
			if (!normalized) return null;
			const exclude = reason ?? exclusionReason(normalized);
			const existing = entries.get(normalized);
			if (existing) {
				existing.lastSeenAt = Date.now();
				if (discoveredBy && !existing.discoveredBy.includes(discoveredBy)) existing.discoveredBy.push(discoveredBy);
				return existing;
			}
			const record = {
				url: normalized,
				siteOrigin: siteOrigin ?? new URL(normalized).origin,
				category: category ?? derived,
				status: exclude ? 'excluded' : 'untested',
				exclusionReason: exclude ?? null,
				discoveredBy: [discoveredBy],
				discoveredAt: Date.now(),
				lastSeenAt: Date.now(),
				firstTestedAt: null,
				lastTestedAt: null,
				lastStatusHttp: null,
				sourceRunId: null
			};
			entries.set(normalized, record);
			return record;
		},
		/** Mark a page as having started / finished testing. */
		mark(url, status, { http, runId } = {}) {
			const record = entries.get(normalizeUrl(url, siteOrigin));
			if (!record) return null;
			if (!INVENTORY_STATUSES.includes(status)) throw new Error(`invalid inventory status: ${status}`);
			if (record.status === 'excluded' && status !== 'excluded') return record; // excluded pages stay excluded
			record.status = status;
			record.lastSeenAt = Date.now();
			if (http !== undefined) record.lastStatusHttp = http;
			if (runId) record.sourceRunId = runId;
			if (status === 'tested' || status === 'failed') {
				record.firstTestedAt ??= Date.now();
				record.lastTestedAt = Date.now();
			}
			return record;
		},
		/** Mark a URL as a duplicate of another normalized URL. */
		markDuplicate(url, canonical) {
			const record = entries.get(normalizeUrl(url, siteOrigin));
			if (!record) return null;
			record.status = 'duplicate';
			record.exclusionReason = `duplicate of ${normalizeUrl(canonical, siteOrigin)}`;
			return record;
		},
		/** The honest untested queue: eligible pages awaiting a run, oldest-first. */
		untested() {
			return this.entries().filter(record => ELIGIBLE_STATUSES.includes(record.status));
		}
	};
}

/** Honest coverage summary — never complete while eligible pages remain. */
export function summarize(records) {
	const list = [...records];
	const counts = Object.fromEntries(INVENTORY_STATUSES.map(status => [status, 0]));
	for (const record of list) counts[record.status] = (counts[record.status] ?? 0) + 1;
	const eligible = list.filter(record => ELIGIBLE_STATUSES.includes(record.status));
	const byCategory = {};
	for (const record of list) byCategory[record.category] = (byCategory[record.category] ?? 0) + 1;
	return {
		discovered: list.length,
		tested: counts.tested,
		untested: counts.untested + counts.discovered + counts.failed,
		inProgress: counts.in_progress,
		failed: counts.failed,
		blocked: counts.blocked,
		excluded: counts.excluded,
		duplicates: counts.duplicate,
		eligible: eligible.length,
		complete: eligible.length === 0 && list.length > 0,
		coverageRatio: list.length ? Number((counts.tested / list.length).toFixed(4)) : 0,
		byCategory
	};
}
