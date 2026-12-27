/**
 * Page discovery and link checking.
 */
import { candidate } from './findings.js';
import { readLink } from './linkRequests.js';

const SKIP_PATH = /\/(log-?out|sign-?out|delete|remove|unsubscribe|destroy|cancel)(\/|$|\?)/i;
const SKIP_EXTENSION = /\.(pdf|zip|gz|tar|rar|7z|dmg|exe|msi|apk|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mov|mp3|wav|woff2?|ttf|css|js|json|xml|txt|csv|xlsx?|docx?|pptx?)$/i;

/**
 * Exported for the page inventory (#24619): the SKIP patterns are the single
 * source of truth — the inventory derives its exclusion reasons from THESE
 * regexes so the frontier and the inventory can never diverge.
 */
export { SKIP_PATH, SKIP_EXTENSION };

export const crawlablePath = (pathname, url = pathname) => !SKIP_PATH.test(url) && !SKIP_EXTENSION.test(pathname);

export function normalizeUrl(href, base) {
	try {
		const url = new URL(href, base);
		if (!['http:', 'https:'].includes(url.protocol)) return undefined;
		url.hash = '';
		return url.href;
	} catch { return undefined; }
}

const pattern = url => {
	const parsed = new URL(url);
	return parsed.pathname.replace(/\/[0-9a-f-]{6,}(?=\/|$)/gi, '/:id').replace(/\/\d+(?=\/|$)/g, '/:n');
};

/** A bounded crawl frontier: same scope, no destructive or binary URLs, ≤2 per URL pattern. */
export function createFrontier({ start, inScope, maxPages }) {
	const queued = new Set();
	const patterns = new Map();
	const queue = [];
	const add = (href, from) => {
		const url = normalizeUrl(href, from ?? start);
		if (!url || queued.has(url) || !inScope(url) || !crawlablePath(new URL(url).pathname, url)) return false;
		const key = pattern(url);
		if ((patterns.get(key) ?? 0) >= 2) return false;
		patterns.set(key, (patterns.get(key) ?? 0) + 1);
		queued.add(url);
		queue.push(url);
		return true;
	};
	add(start);
	return {
		add,
		next: () => queue.shift(),
		get size() { return queued.size; },
		/** Found but not opened yet. */
		get pending() { return queue.length; },
		restore(visited) { for (const url of visited) { queued.add(url); patterns.set(pattern(url), (patterns.get(pattern(url)) ?? 0) + 1); } },
		maxPages
	};
}

/** HEAD/GET every distinct link once. Internal 404/5xx are defects; external ones are low severity. */
export async function checkLinks({ links, origin, fetchImpl = fetch, deadline = Infinity, signal, retryTimeouts = false, reuseResponse, maxInternal = 80, maxExternal = 25, onResponse }) {
	const out = [];
	let checked = 0;
	const internal = [...links.entries()].filter(([url]) => url.startsWith(origin)).slice(0, maxInternal);
	const external = [...links.entries()].filter(([url]) => !url.startsWith(origin)).slice(0, maxExternal);
	const check = async url => {
		const reused = reuseResponse?.(url);
		if (reused) return reused;
		let methodUsed;
		const request = (method, timeoutMs) => readLink({ deadline, signal, timeoutMs, retry: retryTimeouts, run: async requestSignal => {
			// A timed-out HEAD can be a server's method-specific behavior. Use
			// the existing retry slot for a GET and cancel its body immediately.
			methodUsed = retryTimeouts && methodUsed === 'HEAD' ? 'GET' : method;
			const response = await fetchImpl(url, { method: methodUsed, redirect: 'follow', signal: requestSignal, headers: { 'User-Agent': 'QASE-QA/2 (+authorized testing)' } });
			// Phase XB3 (Gap 5): the structured link destination triple — the
			// ACTUAL final URL after every redirect hop, recorded so findings
			// distinguish source → href → destination. response.url is the
			// post-redirect location (equals href when no redirect happened).
			const finalUrl = String(response.url || url);
			await response.body?.cancel?.();
			return { status: response.status, finalUrl };
		} });
		let response = await request('HEAD', 8000);
		let retried = response.attempts > 1;
		if (methodUsed === 'HEAD' && [405, 403, 501].includes(response.status)) {
			response = await request('GET', 10000);
			retried ||= response.attempts > 1;
		}
		return { status: response.status ?? `error: ${response.error}`, finalUrl: response.finalUrl ?? url, retried };
	};
	const run = async (entries, isInternal) => {
		let next = 0;
		const statuses = [];
		async function worker() {
			while (next < entries.length && Date.now() < deadline && !signal?.aborted) {
				const index = next++;
				statuses[index] = await check(entries[index][0]);
			}
		}
		// A slow response should occupy only its own request slot. Keep the
		// existing concurrency cap and process results in inventory order.
		await Promise.all(Array.from({ length: Math.min(6, entries.length) }, worker));
		checked += next;
		entries.slice(0, next).forEach(([url, info], position) => {
			const { status, finalUrl, reused, retried } = statuses[position];
			onResponse?.({ status, url, finalUrl, ...(reused ? { reused: true } : {}), ...(retried ? { retried: true } : {}) });
			const broken = typeof status === 'number' ? status === 404 || status === 410 || status >= 500 : isInternal;
			if (!broken) return;
			// Phase XB3 (Gap 5): the destination triple rides the finding
			// data — source page, requested href, actual final URL after
			// redirects — so the broken-link evidence says exactly where
			// the click came from and where it actually landed.
			const destination = finalUrl && finalUrl !== url ? finalUrl : null;
			out.push(candidate({ detector: 'links.broken', category: 'navigation', severity: isInternal ? (typeof status === 'number' && status >= 500 ? 'high' : 'medium') : 'low', confidence: typeof status === 'number' ? 0.9 : 0.6,
				title: `Broken link "${info.text || url.slice(0, 60)}" → ${status}`, url: info.pages[0],
				actual: `${url} returns ${typeof status === 'number' ? `HTTP ${status}` : status}. Linked from ${info.pages.slice(0, 3).join(', ')}${info.pages.length > 3 ? ` and ${info.pages.length - 3} more pages` : ''}.${destination ? ` Resolved to ${destination} after redirect.` : ''}`,
				expected: 'Every link leads to a working page.', steps: [`Open ${info.pages[0]}`, `Click "${info.text || url}"`],
				fix: isInternal ? 'Fix the link target or restore the missing page (add a redirect if the URL moved).' : 'Update or remove the outdated external link.',
				data: { key: url, siteWide: true,
					link: { source: info.pages[0] ?? null, href: url, destination, status: typeof status === 'number' ? status : status } } }));
		});
	};
	await run(internal, true);
	await run(external, false);
	return { candidates: out, checked, remaining: internal.length + external.length - checked };
}
