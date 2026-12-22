/**
 * Specialised test suites (server/qa/executors.js) scheduled during discovery
 * and when the full page list is known: keyboard, history, persistence, offline, slow network,
 * performance, memory, storage, SEO, PWA, languages, media, permissions,
 * WebSockets, authorization, roles, search and dark mode.
 *
 * Each suite is aimed at the pages where it means something, chosen from what
 * the engine saw on every page (no model call). The suites are read-only.
 */
import { EXECUTORS } from '../executors.js';
import { auditPage } from '../detectors/page.js';

const pathOf = url => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return url; } };

export const SUITE_LABEL = {
	keyboard: 'Keyboard use: Tab order, visible focus, keyboard traps, headings, landmarks, skip link',
	history: 'Back and forward buttons return to the right page and state',
	persistence: 'State survives a reload; the signed-in session is kept',
	offline: 'Going offline shows a helpful message, not a crash',
	slow_network: 'Usable on a slow 3G connection; no endless loading',
	performance: 'Speed: server response, render-blocking files, caching, compression, oversized images',
	memory: 'Memory does not keep growing while the page is used',
	storage: 'Browser storage: no secrets or tokens in localStorage, no storage errors',
	seo: 'Search basics: unique titles, descriptions, pages not hidden from search by mistake',
	pwa: 'Installable web app manifest is valid and complete',
	i18n: 'Languages: page language declared, text fits when translated (long-text check)',
	media: 'Audio and video: load, no sound on autoplay, captions',
	permissions: 'No camera, location or notification prompts on page load',
	websocket: 'Live connections (WebSockets) connect without errors',
	authz: 'Signed-in pages are not visible to signed-out visitors',
	roles: 'Pages refused to this account explain why',
	search: 'Search: results, empty results message, search kept in the URL',
	dark_mode: 'Dark mode: text stays readable'
};

/**
 * The suites to run and their target pages. `pages` are the page records of the
 * run in test order (most important first): { url, status, auth, featuresRaw }.
 */
export function planSuites({ pages, signedIn, signedInUrl, start, manifest }) {
	const ok = pages.filter(page => (page.status ?? 200) < 400 && !page.replayedOnly && !page.login && !page.unopened && page.state !== 'blocked');
	const urls = ok.map(page => page.url);
	const key = urls.slice(0, 3);
	const first = signedInUrl && urls.includes(signedInUrl) ? signedInUrl : urls[0] ?? start;
	const withFeature = name => ok.filter(page => (page.featuresRaw?.[name] ?? 0) > 0).map(page => page.url);
	const plan = [
		['keyboard', key], ['history', key], ['persistence', [first]], ['performance', key],
		['offline', [urls[0] ?? start]], ['slow_network', [urls[0] ?? start]], ['memory', [first]], ['storage', [first]],
		['seo', ok.filter(page => page.auth !== 'signed-in').map(page => page.url).slice(0, 8)],
		['i18n', urls.slice(0, 4)], ['permissions', urls.slice(0, 2)], ['dark_mode', urls.slice(0, 2)],
		['search', withFeature('search').slice(0, 4)], ['media', withFeature('media').slice(0, 3)], ['websocket', withFeature('websocket').slice(0, 2)]
	];
	if (manifest) plan.push(['pwa', []]);
	if (signedIn) {
		const signedInPages = ok.filter(page => page.auth === 'signed-in' && page.url !== start).map(page => page.url).slice(0, 10);
		if (signedInPages.length) plan.push(['authz', signedInPages]);
		const refused = pages.filter(page => [401, 403].includes(page.status)).map(page => page.url).slice(0, 4);
		if (refused.length) plan.push(['roles', refused]);
	}
	return plan.filter(([id, targets]) => EXECUTORS[id] && (id === 'pwa' || targets.filter(Boolean).length)).map(([id, targets]) => ({ id, label: SUITE_LABEL[id] ?? id, targets: [...new Set(targets.filter(Boolean))] }));
}

/** The app-graph surface the executors read, built from the player's page records. */
export function graphAdapter({ pages, state }) {
	const byUrl = () => new Map(pages().map(page => [page.url, page]));
	return {
		page: url => { const page = byUrl().get(url); return page && { features: page.featuresRaw ?? {}, heading: page.heading, auth: page.auth, status: page.status }; },
		ranked: (start, signedInUrl) => [...new Set([signedInUrl, ...pages().filter(page => (page.status ?? 200) < 400).map(page => page.url)].filter(Boolean))],
		markProtected: (url, why) => { (state.protectedPages ??= {})[url] = why; },
		addRole: role => { if (!(state.roles ??= []).includes(role)) state.roles.push(role); }
	};
}

// These executors can run independently for each newly observed target.
// Keep the normal per-suite page caps and merge the evidence at finalization.
const featureIds = new Set(['media', 'websocket', 'search']);
export function featureChecks(plan, completed) {
	return plan.filter(suite => featureIds.has(suite.id)).flatMap(suite =>
		suite.targets.filter(url => !completed.has(suite.id + '/' + url)).map(url => ({ ...suite, targets: [url] })));
}

export function combineChecks(suite, parts) {
	return {
		...suite, tested: parts.reduce((n, part) => n + part.tested, 0),
		candidates: parts.flatMap(part => part.candidates), evidence: parts.flatMap(part => part.evidence),
		error: parts.find(part => part.error)?.error, skipped: parts.find(part => part.skipped)?.skipped,
		inconclusive: parts.find(part => part.inconclusive)?.inconclusive
	};
}

/** Runs the planned suites `parallel` at a time. Returns [{ id, label, targets, tested, evidence, candidates, error }]. */
export async function runSuites(plan, ctx, { parallel = 3, completed, onStart = () => {}, onDone = () => {} } = {}) {
	const results = [];
	const queue = [...plan];
	const worker = async () => {
		while (queue.length) {
			const suite = queue.shift();
			if (completed && featureIds.has(suite.id)) {
				onStart(suite);
				const parts = [];
				for (const url of suite.targets) {
					const prior = completed.get(suite.id + '/' + url);
					parts.push(prior ?? (await runSuites([{ ...suite, targets: [url] }], ctx, { parallel: 1 }))[0]);
				}
				const result = combineChecks(suite, parts);
				results.push(result);
				onDone(result);
				continue;
			}
			if (Date.now() >= ctx.deadline) {
				const skipped = { ...suite, tested: 0, evidence: [], candidates: [], skipped: 'The run time limit was reached first.' };
				results.push(skipped);
				onDone(skipped);
				continue;
			}
			onStart(suite);
			try {
				const result = await EXECUTORS[suite.id](ctx, { id: `suite:${suite.id}`, unit: suite.id, targets: suite.targets }, { auditPage });
				const done = { ...suite, tested: result.tested ?? 0, evidence: result.evidence ?? [], candidates: result.candidates ?? [], inconclusive: result.inconclusive };
				results.push(done);
				onDone(done);
			} catch (error) {
				const failed = { ...suite, tested: 0, evidence: [], candidates: [], error: String(error?.message ?? error).split('\n')[0].slice(0, 200) };
				results.push(failed);
				onDone(failed);
			}
		}
	};
	await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
	return results;
}

export const suiteTargetsText = suite => suite.targets.length ? suite.targets.slice(0, 4).map(pathOf).join(', ') + (suite.targets.length > 4 ? '…' : '') : 'the whole site';
