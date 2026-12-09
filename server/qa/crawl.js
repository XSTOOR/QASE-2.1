/**
 * Page discovery and link checking.
 */
import { candidate } from './findings.js';

const SKIP_PATH = /\/(log-?out|sign-?out|delete|remove|unsubscribe|destroy|cancel)(\/|$|\?)/i;
const SKIP_EXTENSION = /\.(pdf|zip|gz|tar|rar|7z|dmg|exe|msi|apk|jpe?g|png|gif|webp|avif|svg|ico|mp4|webm|mov|mp3|wav|woff2?|ttf|css|js|json|xml|txt|csv|xlsx?|docx?|pptx?)$/i;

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
		restore(visited) { for (const url of visited) { queued.add(url); patterns.set(pattern(url), (patterns.get(pattern(url)) ?? 0) + 1); } },
		maxPages
	};
}

const evidenceUrl = value => {
	try {
		const url = new URL(value);
		if (['https:', 'http:'].includes(url.protocol)) return url.origin + url.pathname;
	} catch { /* No observed HTTP destination. */ }
	return null;
};

/** Check each selected link. Keep transport credentials and URL parameters out of the observation. */
export async function checkLinks({ links, origin, fetchImpl = fetch, signedInFetch, isLoginUrl, deadline = Infinity, maxInternal = 80, maxExternal = 25 }) {
	const candidates = [], observations = [];
	const internal = [], external = [];
	for (const entry of links) (new URL(entry[0]).origin === origin ? internal : external).push(entry);

	async function request(url, method, responses) {
		const signal = AbortSignal.timeout(method === 'HEAD' ? 8000 : 10000);
		let useSession = Boolean(signedInFetch && new URL(url).origin === origin);
		let previous;
		for (let hop = 0; hop <= 20; hop++) {
			if (useSession && SKIP_PATH.test(new URL(url).pathname)) {
				return {url:previous?.url, status:previous?.status, skipped:!previous, reason:'State-changing destination excluded from signed-in link checks.'};
			}
			const send = useSession ? signedInFetch : fetchImpl;
			const response = await send(url, {method, signal, redirect:'manual', headers:{'User-Agent':'QASE-QA/2 (+authorized testing)'}});
			responses.push({method, destination:evidenceUrl(response.url), status:response.status});
			await response.body?.cancel?.();
			const next = response.headers?.get('location');
			if (![301,302,303,307,308].includes(response.status) || !next) return response;
			previous = response;
			url = new URL(next, url).href;
			if (new URL(url).origin !== origin) useSession = false;
		}
		throw new Error('Redirect limit reached');
	}

	async function check([url, info], capabilityId) {
		const target = evidenceUrl(url);
		const expected = target + ' resolves to a working page (HTTP 2xx/3xx).';
		const responses = [];
		let method = 'HEAD', response;
		try {
			response = await request(url, method, responses);
			if ([405,403,501].includes(response.status)) {
				method = 'GET';
				response = await request(url, method, responses);
			}
		} catch { response = null; }
		const status = response?.status || null;
		const destination = evidenceUrl(response?.url);
		const loginRedirect = destination && isLoginUrl?.(destination) && !isLoginUrl(target);
		const broken = status === 404 || status === 410 || status >= 500;
		const passed = status >= 200 && status < 400 && destination && !loginRedirect && !response?.reason;
		const outcome = broken ? 'broken' : passed ? 'passed' : 'unverified';
		const last = responses.at(-1);
		const previous = !response && last ? ' · last response: ' + last.method + ' ' + (last.destination ?? target) + ' HTTP ' + last.status : '';
		const actual = method + ' ' + target + ' → ' + (destination || 'destination unverified') +
			(status ? ' · HTTP ' + status : ' · no response verified') + (loginRedirect ? ' · redirected to sign-in' : '') + (response?.reason ? ' · ' + response.reason : '') + previous;
		if (broken) {
			const source = evidenceUrl(info.pages[0]);
			const isInternal = capabilityId === 'internal_links';
			candidates.push(candidate({detector:'links.broken', category:'navigation', severity:isInternal ? (status >= 500 ? 'high' : 'medium') : 'low',
				confidence:0.9, title:'Broken link ' + target + ' → HTTP ' + status, url:source, actual, expected,
				steps:['Open ' + source, 'Follow ' + target], fix:'Update the link or restore its destination.', data:{key:target,siteWide:true}}));
		}
		return {capabilityId, target, expected, method, requested:!response?.skipped, status, destination, responses, outcome, actual};
	}

	async function run(entries, limit, capabilityId) {
		const selected = entries.slice(0, limit);
		for (let index = 0; index < selected.length && Date.now() < deadline; index += 6) {
			observations.push(...await Promise.all(selected.slice(index,index+6).map(entry => check(entry,capabilityId))));
		}
	}
	await run(internal,maxInternal,'internal_links');
	await run(external,maxExternal,'external_links');
	const checked = observations.filter(item => item.requested).length;
	const incomplete = checked < links.size || observations.some(item => item.outcome === 'unverified');
	const assertions = !incomplete && !candidates.length ? observations.map(({capabilityId,expected,actual,method}) => ({capabilityId,expected,actual,action:method+' link check'})) : [];
	return {candidates, observations, checked, assertions, inconclusive:incomplete ? 'One or more discovered links lack a verified response at their destination.' : undefined};
}
