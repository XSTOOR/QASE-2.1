/**
 * Browser executors for capability categories beyond the original detectors.
 * Each executor is read-only (GET navigations, keyboard focus, emulation and
 * inspection), produces candidates with evidence, and reports what it tested:
 *
 *   async (ctx, scenario) → { candidates, tested, evidence: string[] }
 *
 * ctx: { browser, profile, open(url, opts) → { page, log }, fetchImpl, deadline,
 *        save, model (app graph), signedIn, isSignInPage(page), origin }
 */
import { candidate } from './findings.js';
import { checkExpectedContent } from './detectors/page.js';
import { reviewUrl } from './pageReview.js';
import { DOM_MODULE_STATUSES } from './dom/orchestrator.js';

const pathOf = url => { try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url; } };
const timeLeft = ctx => Date.now() < ctx.deadline;
const visibleText = page => page.evaluate(() => (document.body?.innerText ?? '').trim()).catch(() => '');
const heading = page => page.evaluate(() => (document.querySelector('h1')?.innerText ?? document.title ?? '').trim().slice(0, 160)).catch(() => '');

async function withPage(ctx, url, options, work) {
	const { page, log } = await ctx.open(url, options);
	try { return await work(page, log); }
	finally { await page.close().catch(() => {}); }
}

/** Keyboard: Tab order, visible focus, traps, headings, landmarks, skip link. */
async function keyboard(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	let tested = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async page => {
			const structure = await page.evaluate(() => {
				const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].map(h => Number(h.tagName[1]));
				let skip;
				for (let i = 1; i < levels.length; i++) if (levels[i] - levels[i - 1] > 1) { skip = `h${levels[i - 1]} → h${levels[i]}`; break; }
				const navLinks = document.querySelectorAll('nav a, header a').length;
				const focusables = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex="-1"])')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
				return { h1: levels.filter(level => level === 1).length, skip, main: Boolean(document.querySelector('main, [role=main]')), navLinks, focusables };
			});
			await page.mouse.click(1, 1).catch(() => {});
			const stops = [];
			for (let i = 0; i < Math.min(30, structure.focusables + 2); i++) {
				await page.keyboard.press('Tab');
				stops.push(await page.evaluate(() => {
					const el = document.activeElement;
					if (!el || el === document.body) return { tag: 'body' };
					const s = getComputedStyle(el);
					const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow && s.boxShadow !== 'none');
					const id = el.id ? `#${el.id}` : '';
					return { tag: el.tagName.toLowerCase(), key: `${el.tagName.toLowerCase()}${id}:${(el.innerText || el.getAttribute('aria-label') || el.name || '').trim().slice(0, 40)}`, href: el.getAttribute('href') ?? '', ring, text: (el.innerText || '').trim().slice(0, 40) };
				}).catch(() => ({ tag: 'body' })));
			}
			tested++;
			const reached = new Set(stops.filter(stop => stop.tag !== 'body').map(stop => stop.key));
			evidence.push(`${pathOf(url)}: ${reached.size} distinct Tab stops of ${structure.focusables} focusable elements; h1×${structure.h1}; main landmark ${structure.main ? 'present' : 'missing'}.`);
			const base = { url, viewport: ctx.profile.name, category: 'accessibility' };
			if (structure.focusables > 2 && !reached.size) candidates.push(candidate({ ...base, detector: 'keyboard.no_focus', severity: 'high', confidence: 0.8, title: 'Keyboard users cannot reach any control', actual: `Pressing Tab ${stops.length} times never focused an element, although ${structure.focusables} focusable elements are visible.`, expected: 'Tab moves focus through the page\'s controls.', steps: [`Open ${url}`, 'Press Tab repeatedly'], data: { key: url } }));
			const tail = stops.slice(-8).map(stop => stop.key);
			if (structure.focusables > 4 && tail.length === 8 && new Set(tail).size === 1 && tail[0]) {
				const stuck = await page.evaluateHandle(() => document.activeElement);
				try {
					await page.keyboard.press('Shift+Tab');
					await page.waitForTimeout(50);
					if (await stuck.evaluate(el => document.hasFocus() && document.activeElement === el)) {
						candidates.push(candidate({ ...base, detector: 'keyboard.trap', severity: 'high', confidence: 0.75, title: 'Keyboard focus gets trapped', actual: `Focus stayed on ${tail[0]} for the last 8 Tab presses and when reversing with Shift+Tab.`, expected: 'Keyboard users can move focus away from the control.', steps: [`Open ${url}`, 'Press Tab repeatedly, then Shift+Tab'], data: { key: url } }));
					}
				} finally { await stuck.dispose(); }
			}
			const focused = stops.filter(stop => stop.tag !== 'body');
			const invisible = focused.filter(stop => !stop.ring);
			if (focused.length >= 4 && invisible.length / focused.length > 0.6) candidates.push(candidate({ ...base, detector: 'keyboard.focus_invisible', severity: 'medium', confidence: 0.55, title: 'Keyboard focus is not visible on most controls', actual: `${invisible.length} of ${focused.length} focused controls showed no outline or focus ring (e.g. ${invisible.slice(0, 3).map(stop => stop.key).join(', ')}).`, expected: 'Every focused control shows a visible focus indicator (WCAG 2.4.7).', steps: [`Open ${url}`, 'Press Tab and watch the focused control'], data: { key: url } }));
			if (!structure.h1) candidates.push(candidate({ ...base, detector: 'keyboard.no_h1', severity: 'low', confidence: 0.7, title: 'Page has no main heading (h1)', actual: 'No h1 element on the page.', expected: 'One h1 names the page for screen-reader users.', steps: [`Open ${url}`], data: { key: url } }));
			if (structure.skip) candidates.push(candidate({ ...base, detector: 'keyboard.heading_skip', severity: 'low', confidence: 0.6, title: 'Heading levels are skipped', actual: `Heading order jumps ${structure.skip}.`, expected: 'Heading levels increase one step at a time.', steps: [`Open ${url}`], data: { key: `${url}|${structure.skip}` } }));
			if (!structure.main) candidates.push(candidate({ ...base, detector: 'keyboard.no_main', severity: 'low', confidence: 0.6, title: 'Page has no main landmark', actual: 'No <main> or role="main" element.', expected: 'A main landmark lets assistive technology jump to the content.', steps: [`Open ${url}`], data: { key: url } }));
			if (structure.navLinks > 8 && focused[0] && !String(focused[0].href).startsWith('#')) candidates.push(candidate({ ...base, detector: 'keyboard.no_skip_link', severity: 'low', confidence: 0.5, title: 'No skip link before a long navigation', actual: `The first Tab stop is "${focused[0].key}", followed by ${structure.navLinks} navigation links.`, expected: 'A "Skip to content" link is the first Tab stop.', steps: [`Open ${url}`, 'Press Tab once'], data: { key: url } }));
		});
	}
	return { candidates, tested, evidence };
}

/** Back/forward: walking three pages and back again lands on the right URLs. */
async function history(ctx, scenario) {
	const urls = scenario.targets.slice(0, 3);
	const evidence = [];
	const candidates = [];
	if (urls.length < 2) return { candidates, tested: 0, evidence: ['Only one page was available; back/forward needs two.'], notApplicable: 'Only one page is reachable.' };
	return withPage(ctx, urls[0], {}, async (page, log) => {
		const visited = [];
		const origin = new URL(urls[0]).origin;
		const gap = reason => ({ candidates, tested: 0, evidence, inconclusive: reason });
		const destination = () => {
			const url = reviewUrl(page.url());
			if (url && new URL(url).origin === origin && !ctx.isLoginUrl?.(url)) return url;
		};
		const route = url => url.slice(origin.length);
		for (const [i, target] of urls.entries()) {
			if (!timeLeft(ctx)) return gap('Time expired while recording the history path.');
			if (i) await ctx.browser.goto(page, target, log, { quietMs: 600 });
			const actual = destination();
			if (!actual) return gap('Navigation reached sign-in or left the test origin.');
			evidence.push(`Opened ${pathOf(target)} and landed on ${route(actual)}.`);
			if (actual === visited.at(-1)) return gap('Two consecutive targets resolved to the same route.');
			visited.push(actual);
		}
		const moves = visited.slice(0, -1).reverse().map(expected => ({ direction: 'Back', expected }));
		for (const expected of visited.slice(1)) moves.push({ direction: 'Forward', expected });
		const wrong = [];
		const assertions = [];
		for (const { direction, expected } of moves) {
			if (!timeLeft(ctx)) return gap('Time expired before the history walk finished.');
			await page[`go${direction}`]({ waitUntil: 'domcontentloaded', timeout: 15000 });
			await ctx.browser.settle(page, { quietMs: 400 });
			const actual = destination();
			if (!actual) return gap('History navigation reached sign-in or left the test origin.');
			const observation = `${direction}: expected ${route(expected)}, reached ${route(actual)}.`;
			evidence.push(observation);
			if (actual !== expected) wrong.push(observation);
			else assertions.push({ capabilityId: 'back_forward', expected: direction + ' restores ' + route(expected), actual: observation });
		}
		if (wrong.length) candidates.push(candidate({ detector: 'state.history_mismatch', category: 'navigation', severity: 'medium', confidence: 0.7, url: urls[0], viewport: ctx.profile.name, title: 'Back/forward lands on the wrong page', actual: wrong.join(' '), expected: 'The browser history restores each visited page.', steps: [...urls.map(url => `Open ${url}`), ...moves.map(move => `Press ${move.direction}`)], data: { key: urls.join('|') } }));
		if (log.pageErrors.length) evidence.push(`${log.pageErrors.length} JavaScript error(s) during history navigation (reported by the page audit).`);
		return { candidates, tested: 1, evidence, assertions: wrong.length ? [] : assertions };
	});
}

/** Reload and second-tab persistence, including the signed-in session. */
async function persistence(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	return withPage(ctx, url, {}, async page => {
		const expectedRoute = reviewUrl(url);
		const onTarget = tab => expectedRoute && reviewUrl(tab.url()) === expectedRoute;
		const atSignIn = async tab => ctx.signedIn && (ctx.isLoginUrl?.(tab.url()) || await ctx.isSignInPage(tab));
		const before = await heading(page);
		if (!before || !onTarget(page) || await atSignIn(page)) {
			return { candidates, evidence, tested: 0, inconclusive: 'The intended page and its initial heading could not be verified.' };
		}
		let pageError = false;
		const onPageError = () => { pageError = true; };
		page.on('pageerror', onPageError);
		const reload = await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
		await ctx.browser.settle(page, { quietMs: 600 });
		const afterReload = await heading(page);
		const reloadMatched = onTarget(page) && reload?.ok();
		let lostOnReload = await atSignIn(page);
		const second = await page.context().newPage();
		let inTab, tabMatched, lostInTab;
		second.on('pageerror', onPageError);
		try {
			const response = await second.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => null);
			await ctx.browser.settle(second, { quietMs: 600 });
			inTab = await heading(second);
			tabMatched = onTarget(second) && response?.ok();
			lostInTab = await atSignIn(second);
		} finally { await second.close().catch(() => {}); }
		const sessionLost = lostOnReload || lostInTab;
		// The session may simply have expired during the run: sign in again and repeat once
		// immediately; only a loss that repeats right after a fresh sign-in is reported.
		if ((lostOnReload || lostInTab) && ctx.reauthenticate && await ctx.reauthenticate(url)) {
			evidence.push('The first check saw the sign-in page; QASE signed in again and repeated it immediately.');
			const retry = await ctx.open(url, { noReauth: true });
			try {
				await retry.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
				await ctx.browser.settle(retry.page, { quietMs: 600 });
				lostOnReload = await atSignIn(retry.page);
				lostInTab = false;
			} finally { await retry.page.close().catch(() => {}); }
		}
		evidence.push(`${new URL(url).pathname}: "${before}" → after reload "${afterReload}" → in a new tab "${inTab}"${ctx.signedIn ? `; session kept: ${!sessionLost}` : ''}.`);
		if (lostOnReload || lostInTab) candidates.push(candidate({ detector: 'state.session_lost', category: 'functional', severity: 'high', confidence: 0.6, url, viewport: ctx.profile.name, title: `Signed-in session is lost on ${lostOnReload ? 'reload' : 'a new tab'}`, actual: `After ${lostOnReload ? 'reloading' : 'opening a new tab'}, the sign-in page was shown instead of "${before}".`, expected: 'A signed-in user stays signed in across reloads and tabs.', steps: [`Sign in`, `Open ${url}`, lostOnReload ? 'Reload the page' : 'Open the same URL in a new tab'], data: { key: url, harness: 'If the session also expired by time during testing, this may be expiry rather than a persistence bug.' } }));
		else if (before && afterReload && before !== afterReload) candidates.push(candidate({ detector: 'state.reload_changed', category: 'functional', severity: 'low', confidence: 0.45, url, viewport: ctx.profile.name, title: 'Reloading shows a different page', actual: `Heading "${before}" became "${afterReload}" after reload.`, expected: 'Reload shows the same page.', steps: [`Open ${url}`, 'Reload'], data: { key: url } }));
		const verified = !pageError && !sessionLost && reloadMatched && tabMatched && before === afterReload && before === inTab;
		const expected = ctx.signedIn ? 'The signed-in session and page survive reload and opening the same URL in a new tab.' : 'The same page is shown after reload and in a new tab.';
		const lastStep = {action:'Reloaded the page and opened it in a new tab', expected, actual:evidence.at(-1) + (pageError ? ' A page error was observed.' : '')};
		return {candidates, tested:1, evidence, lastStep,
			assertions:verified ? [{...lastStep, capabilityId:ctx.signedIn ? 'session_persistence' : 'reload_state'}] : [],
			inconclusive:!verified && !candidates.length ? 'Could not verify the same page and session across both navigations.' : undefined};
	});
}

/** Offline navigation and third-party failure, in a private context. */
async function offline(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	await withPage(ctx, url, { isolated: true }, async (page, log) => {
		const errorsBefore = log.pageErrors.length;
		const internal = await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => a.href).find(href => { try { const u = new URL(href); return u.origin === location.origin && u.pathname !== location.pathname && !/log-?out|sign-?out/i.test(u.pathname); } catch { return false; } })).catch(() => undefined);
		await page.context().setOffline(true);
		if (internal) await page.evaluate(href => { const a = [...document.querySelectorAll('a[href]')].find(item => item.href === href); a?.click(); }, internal).catch(() => {});
		await page.waitForTimeout(2500);
		const offlineErrors = log.pageErrors.slice(errorsBefore);
		await page.context().setOffline(false);
		evidence.push(`Went offline on ${pathOf(url)}${internal ? ` and followed ${pathOf(internal)}` : ''}: ${offlineErrors.length} uncaught JavaScript error(s).`);
		if (offlineErrors.length) candidates.push(candidate({ detector: 'network.offline_unhandled_error', category: 'functional', severity: 'low', confidence: 0.55, url, viewport: ctx.profile.name, title: 'Uncaught errors when the connection drops', actual: `Offline, the page threw: ${offlineErrors[0].message.slice(0, 200)}`, expected: 'Network loss is handled with a message, not an uncaught error.', steps: [`Open ${url}`, 'Go offline', internal ? `Click the link to ${pathOf(internal)}` : 'Wait'], data: { key: url } }));
	});
	// Third-party resilience: block every off-origin request once.
	const thirdParty = ctx.model.page(url)?.features?.third_party ?? 0;
	if (thirdParty && timeLeft(ctx)) {
		await withPage(ctx, 'about:blank', { isolated: true }, async (page, log) => {
			const origin = new URL(url).origin;
			await page.route('**/*', route => (new URL(route.request().url()).origin === origin ? route.fallback() : route.abort('blockedbyclient')));
			await ctx.browser.goto(page, url, log).catch(() => {});
			const text = await visibleText(page);
			evidence.push(`With ${thirdParty} third-party script(s) blocked, ${pathOf(url)} rendered ${text.length} characters and ${log.pageErrors.length} uncaught error(s).`);
			if (text.length < 30) candidates.push(candidate({ detector: 'network.third_party_breaks_page', category: 'functional', severity: 'high', confidence: 0.6, url, viewport: ctx.profile.name, title: 'The page goes blank when a third-party script fails', actual: `With third-party requests blocked the page rendered only ${text.length} characters.`, expected: 'Core content renders without third-party scripts.', steps: [`Block requests to other origins`, `Open ${url}`], data: { key: url } }));
		});
	}
	return { candidates, tested: 1, evidence };
}

/** Loading indicators that never resolve; usability on a slow connection. */
async function slowNetwork(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	const urls = [...new Set([url, ...ctx.model.ranked(ctx.start, ctx.signedInUrl).slice(0, 4)])].slice(0, 4);
	for (const target of urls) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, target, {}, async page => {
			await page.waitForTimeout(6000);
			const stuck = await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => {
				if (el.children.length > 2) return false;
				const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
				return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && /^\s*(loading|please wait|fetching)\b[^\n]{0,40}(…|\.\.\.)?\s*$/i.test(el.innerText || '');
			}).map(el => (el.innerText || '').trim().slice(0, 60)).slice(0, 3)).catch(() => []);
			if (stuck.length) {
				evidence.push(`${pathOf(target)}: "${stuck[0]}" still shown 6 s after load.`);
				candidates.push(candidate({ detector: 'network.stuck_loading', category: 'functional', severity: 'medium', confidence: 0.7, url: target, viewport: ctx.profile.name, title: `Loading indicator never resolves ("${stuck[0]}")`, actual: `"${stuck[0]}" was still displayed 6 seconds after the page finished loading.`, expected: 'Loading states resolve to content or to an error message.', steps: [`Open ${target}`, 'Wait 6 seconds'], data: { key: `${target}|${stuck[0]}` } }));
			}
		});
	}
	if (ctx.browser.engine === 'chromium' && timeLeft(ctx)) {
		await withPage(ctx, 'about:blank', { isolated: true }, async page => {
			// DOM Engine (Phase 2): throttling goes through the run's CDP manager —
			// structured errors, bounded timeouts, logged, and isolated per run.
			const cdp = ctx.browser.cdp;
			await cdp.createSession(page).catch(() => {});
			const throttled = await cdp.sendCommand(page, 'Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 64 * 1024, uploadThroughput: 32 * 1024 }, { timeoutMs: 4500 }).catch(() => undefined);
			if (!throttled || throttled.unsupported) { evidence.push('Network throttling was unavailable in this browser build.'); return; }
			const started = Date.now();
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
			const ms = Date.now() - started;
			evidence.push(`Slow 3G-like profile (400 ms RTT, 64 KB/s): ${pathOf(url)} became interactive (DOMContentLoaded) in ${(ms / 1000).toFixed(1)} s.`);
			if (ms >= 30000) candidates.push(candidate({ detector: 'network.slow_unusable', category: 'performance', severity: 'medium', confidence: 0.6, url, viewport: ctx.profile.name, title: 'Page is unusable on a slow connection', actual: `On a 400 ms / 64 KB/s connection the page needed ${(ms / 1000).toFixed(0)} s to become interactive.`, expected: 'Usable within about 15 s on a slow mobile connection.', steps: ['Throttle the network to slow 3G', `Open ${url}`], data: { key: url } }));
		});
	} else evidence.push('Network throttling needs Chromium; only stuck loading states were checked.');
	return { candidates, tested: urls.length, evidence };
}

/** TTFB, compression, caching, oversized images, render-blocking scripts. */
async function performance(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	let tested = 0;
	const statics = new Set();
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async page => {
			const data = await page.evaluate(() => {
				const nav = performance.getEntriesByType('navigation')[0];
				const resources = performance.getEntriesByType('resource').map(r => ({ name: r.name, type: r.initiatorType, encoded: r.encodedBodySize, decoded: r.decodedBodySize }));
				const images = [...document.images].filter(img => img.complete && img.naturalWidth && img.getBoundingClientRect().width > 0).map(img => ({ src: img.currentSrc || img.src, natural: img.naturalWidth, shown: Math.round(img.getBoundingClientRect().width * devicePixelRatio) }));
				const blocking = [...document.head.querySelectorAll('script[src]')].filter(s => !s.async && !s.defer && s.type !== 'module').length;
				return { ttfb: nav ? Math.round(nav.responseStart - nav.requestStart) : undefined, docEncoded: nav?.encodedBodySize, docDecoded: nav?.decodedBodySize, resources, images, blocking };
			}).catch(() => undefined);
			if (!data) return;
			tested++;
			const base = { url, viewport: ctx.profile.name, category: 'performance' };
			evidence.push(`${pathOf(url)}: TTFB ${data.ttfb ?? '?'} ms, ${data.resources.length} resources, ${data.blocking} render-blocking script(s).`);
			if (data.ttfb > 1500) candidates.push(candidate({ ...base, detector: 'perf.slow_ttfb', severity: 'medium', confidence: 0.6, title: `Slow server response (${data.ttfb} ms)`, actual: `Time to first byte was ${data.ttfb} ms.`, expected: 'TTFB under 800 ms.', steps: [`Open ${url}`], data: { key: url } }));
			const uncompressed = [{ name: url, encoded: data.docEncoded, decoded: data.docDecoded }, ...data.resources.filter(r => ['script', 'link', 'css'].includes(r.type))].filter(r => r.decoded > 60_000 && r.encoded >= r.decoded * 0.95);
			if (uncompressed.length) candidates.push(candidate({ ...base, detector: 'perf.uncompressed', severity: 'low', confidence: 0.6, title: 'Large text files are served uncompressed', actual: uncompressed.slice(0, 3).map(r => `${pathOf(r.name)} ${(r.decoded / 1024).toFixed(0)} KB`).join(', '), expected: 'gzip or brotli compression for text responses.', steps: [`Open ${url}`, 'Inspect response sizes'], data: { key: uncompressed[0].name } }));
			const oversized = data.images.filter(img => img.natural > 1000 && img.natural > img.shown * 2.5);
			if (oversized.length) candidates.push(candidate({ ...base, detector: 'perf.oversized_image', severity: 'low', confidence: 0.6, title: 'Images are much larger than displayed', actual: oversized.slice(0, 3).map(img => `${pathOf(img.src)} is ${img.natural}px wide, shown at ${img.shown}px`).join('; '), expected: 'Responsive images close to the display size.', steps: [`Open ${url}`], data: { key: oversized[0].src } }));
			if (data.blocking > 4) candidates.push(candidate({ ...base, detector: 'perf.render_blocking', severity: 'low', confidence: 0.5, title: `${data.blocking} render-blocking scripts in the page head`, actual: `${data.blocking} synchronous scripts in <head> delay the first render.`, expected: 'Scripts use defer/async or load after content.', steps: [`Open ${url}`], data: { key: url } }));
			for (const r of data.resources) { try { if (new URL(r.name).origin === ctx.origin && ['script', 'link', 'css', 'img'].includes(r.type)) statics.add(r.name); } catch { /* skip */ } }
		});
	}
	const noCache = [];
	for (const asset of [...statics].slice(0, 6)) {
		try {
			const response = await ctx.fetchImpl(asset, { method: 'HEAD', signal: AbortSignal.timeout(6000) });
			const headers = response.headers;
			if (!headers.get('cache-control') && !headers.get('etag') && !headers.get('last-modified') && !headers.get('expires')) noCache.push(asset);
		} catch { /* unreachable asset is reported by the page audit */ }
	}
	if (statics.size) evidence.push(`Checked caching headers on ${Math.min(6, statics.size)} static assets: ${noCache.length} without any caching header.`);
	if (noCache.length >= 2) candidates.push(candidate({ url: scenario.targets[0], viewport: ctx.profile.name, category: 'performance', detector: 'perf.no_cache_static', severity: 'low', confidence: 0.6, title: 'Static assets have no caching headers', actual: `${noCache.length} assets (e.g. ${noCache.slice(0, 2).map(pathOf).join(', ')}) have no Cache-Control, ETag, Last-Modified or Expires.`, expected: 'Static assets are cacheable.', steps: ['Request the assets and inspect response headers'], data: { key: ctx.origin } }));
	return { candidates, tested, evidence };
}

/** JS heap after repeated in-page navigation (Chromium only). */
async function memory(ctx, scenario) {
	const url = scenario.targets[0];
	if (ctx.browser.engine !== 'chromium') return { candidates: [], tested: 0, evidence: ['Heap sampling needs Chromium.'], inconclusive: 'Heap sampling needs Chromium.' };
	const candidates = [];
	const evidence = [];
	await withPage(ctx, url, {}, async (page, log) => {
		// DOM Engine (Phase 2): heap sampling through the run's CDP manager.
		const cdp = ctx.browser.cdp;
		await cdp.createSession(page).catch(() => {});
		const sample = async () => {
			await cdp.sendCommand(page, 'HeapProfiler.collectGarbage', {}, { timeoutMs: 4500 }).catch(() => {});
			return (await cdp.sendCommand(page, 'Runtime.getHeapUsage', {}, { timeoutMs: 4500 }).catch(() => ({ usedSize: 0 }))).usedSize;
		};
		const samples = [await sample()];
		const toggles = await page.locator('[aria-expanded], details > summary').count().catch(() => 0);
		for (let i = 0; i < 6 && timeLeft(ctx); i++) {
			if (toggles) for (let t = 0; t < Math.min(3, toggles); t++) await page.locator('[aria-expanded], details > summary').nth(t).click({ timeout: 1500 }).catch(() => {});
			else await ctx.browser.goto(page, url, log, { quietMs: 300 }).catch(() => {});
			samples.push(await sample());
		}
		// Release the CDP session when the executor's work ends.
		await cdp.cleanupSession(page, { reason: 'memory executor done' }).catch(() => {});
		const mb = samples.map(value => Math.round(value / 1048576 * 10) / 10);
		evidence.push(`${pathOf(url)} heap after GC across ${samples.length} cycles (${toggles ? 'toggling controls' : 'reloading'}): ${mb.join(' → ')} MB.`);
		const growth = mb.at(-1) - mb[0];
		const monotonic = mb.every((value, index) => index === 0 || value >= mb[index - 1] - 0.2);
		if (growth > 25 && monotonic) candidates.push(candidate({ detector: 'perf.memory_growth', category: 'performance', severity: 'medium', confidence: 0.55, url, viewport: ctx.profile.name, title: `JavaScript heap grows ${growth.toFixed(0)} MB with use`, actual: `Heap after garbage collection: ${mb.join(' → ')} MB.`, expected: 'Heap returns near its baseline.', steps: [`Open ${url}`, 'Repeat the interaction 6 times'], data: { key: url } }));
	});
	return { candidates, tested: 1, evidence };
}

/** Secrets in localStorage/sessionStorage (values are never recorded). */
async function storage(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	await withPage(ctx, url, {}, async page => {
		const result = await page.evaluate(() => {
			const out = { keys: 0, suspicious: [], error: undefined };
			try {
				for (const store of [localStorage, sessionStorage]) {
					for (let i = 0; i < store.length; i++) {
						const key = store.key(i); const value = String(store.getItem(key) ?? '');
						out.keys++;
						if (/password|passwd|secret|private.?key/i.test(key) || /^eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}$/.test(value) || /"(password|refresh_token)"\s*:/.test(value)) out.suspicious.push(key.slice(0, 60));
					}
				}
			} catch (error) { out.error = String(error.message).slice(0, 120); }
			return out;
		}).catch(error => ({ keys: 0, suspicious: [], error: String(error.message).slice(0, 120) }));
		evidence.push(`${pathOf(url)}: ${result.keys} storage key(s); ${result.suspicious.length} look like credentials or tokens${result.error ? `; access error: ${result.error}` : ''}.`);
		if (result.suspicious.length) candidates.push(candidate({ detector: 'storage.secret_in_storage', category: 'security', severity: 'medium', confidence: 0.55, url, viewport: ctx.profile.name, title: 'Credentials or tokens kept in browser storage', actual: `Storage keys holding credential-like values: ${result.suspicious.join(', ')} (values not recorded).`, expected: 'Session secrets live in HttpOnly cookies, not script-readable storage.', steps: [`Open ${url}`, 'Inspect localStorage/sessionStorage'], data: { key: url } }));
		if (result.error && !/denied|insecure/i.test(result.error)) candidates.push(candidate({ detector: 'storage.access_error', category: 'functional', severity: 'low', confidence: 0.4, url, viewport: ctx.profile.name, title: 'Browser storage throws on access', actual: result.error, expected: 'Storage access works or fails gracefully.', steps: [`Open ${url}`], data: { key: url } }));
	});
	return { candidates, tested: 1, evidence };
}

/** Titles, descriptions, noindex, robots.txt and sitemap — via read-only GETs. */
async function seo(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	const titles = new Map();
	let tested = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		try {
			const response = await ctx.fetchImpl(url, { signal: AbortSignal.timeout(8000), redirect: 'follow' });
			if (!response.ok || !(response.headers.get('content-type') ?? '').includes('html') || ctx.isLoginUrl?.(response.url) && !ctx.isLoginUrl?.(url)) { await response.body?.cancel?.(); continue; }
			const html = (await response.text()).slice(0, 300_000);
			tested++;
			const title = /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim() ?? '';
			const description = /<meta[^>]+name=["']description["'][^>]*>/i.test(html);
			const noindex = /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(html) || /noindex/i.test(response.headers.get('x-robots-tag') ?? '');
			if (title) titles.set(title, [...(titles.get(title) ?? []), url]);
			if (!description) candidates.push(candidate({ detector: 'seo.missing_description', category: 'content', severity: 'info', confidence: 0.8, url, viewport: ctx.profile.name, title: 'Page has no meta description', actual: 'No <meta name="description">.', expected: 'A short description for search results and link previews.', steps: [`View the source of ${url}`], data: { key: 'seo.description' } }));
			if (noindex && (ctx.model.page(url)?.auth !== 'protected')) candidates.push(candidate({ detector: 'seo.robots_noindex', category: 'content', severity: 'medium', confidence: 0.6, url, viewport: ctx.profile.name, title: 'Public page is marked noindex', actual: 'The page tells search engines not to index it.', expected: 'Public pages are indexable unless intentionally hidden.', steps: [`View the source of ${url}`], data: { key: url } }));
		} catch { /* unreachable pages are reported elsewhere */ }
	}
	for (const [title, urls] of titles) if (urls.length > 1) candidates.push(candidate({ detector: 'seo.duplicate_title', category: 'content', severity: 'low', confidence: 0.7, url: urls[0], viewport: ctx.profile.name, title: `${urls.length} pages share the title "${title.slice(0, 60)}"`, actual: `Same <title> on ${urls.map(pathOf).join(', ')}.`, expected: 'Each page has a unique, descriptive title.', steps: urls.slice(0, 3).map(url => `Open ${url}`), data: { key: title } }));
	for (const [path, detector] of [['/robots.txt', 'seo.robots_blocks_all'], ['/sitemap.xml', 'seo.sitemap_missing']]) {
		try {
			const response = await ctx.fetchImpl(`${ctx.origin}${path}`, { signal: AbortSignal.timeout(6000) });
			const text = response.ok ? (await response.text()).slice(0, 50_000) : (await response.body?.cancel?.(), '');
			evidence.push(`${path}: HTTP ${response.status}`);
			if (path === '/robots.txt' && /user-agent:\s*\*[\s\S]*?\n\s*disallow:\s*\/\s*(\n|$)/i.test(text)) candidates.push(candidate({ detector, category: 'content', severity: 'medium', confidence: 0.6, url: `${ctx.origin}${path}`, viewport: ctx.profile.name, title: 'robots.txt blocks the whole site', actual: '"Disallow: /" for all user agents.', expected: 'Only private areas are disallowed.', steps: [`Open ${ctx.origin}${path}`], data: { key: path } }));
			if (path === '/sitemap.xml' && response.status === 404) candidates.push(candidate({ detector, category: 'content', severity: 'info', confidence: 0.7, url: `${ctx.origin}${path}`, viewport: ctx.profile.name, title: 'No sitemap.xml', actual: '/sitemap.xml answers 404.', expected: 'A sitemap lists the public pages.', steps: [`Open ${ctx.origin}${path}`], data: { key: path } }));
		} catch { /* optional */ }
	}
	evidence.unshift(`Read metadata of ${tested} public page(s); ${[...titles.values()].filter(urls => urls.length > 1).length} duplicated title(s).`);
	return { candidates, tested, evidence };
}

/** Web app manifest completeness. */
async function pwa(ctx) {
	const candidates = [];
	const evidence = [];
	const url = ctx.start;
	await withPage(ctx, url, {}, async page => {
		const href = await page.evaluate(() => document.querySelector('link[rel=manifest]')?.href).catch(() => undefined);
		if (!href) { evidence.push('No manifest link on the start page.'); return; }
		let manifest;
		try { const response = await ctx.fetchImpl(href, { signal: AbortSignal.timeout(6000) }); manifest = await response.json(); }
		catch (error) { candidates.push(candidate({ detector: 'pwa.manifest_invalid', category: 'content', severity: 'low', confidence: 0.8, url: href, viewport: ctx.profile.name, title: 'Web app manifest cannot be read', actual: String(error.message).slice(0, 160), expected: 'A valid JSON manifest.', steps: [`Open ${href}`], data: { key: href } })); return; }
		const missing = ['name', 'icons', 'start_url', 'display'].filter(key => !(key === 'name' ? manifest.name || manifest.short_name : manifest[key]));
		evidence.push(`Manifest ${pathOf(href)}: missing ${missing.join(', ') || 'nothing'}.`);
		if (missing.length) candidates.push(candidate({ detector: 'pwa.manifest_incomplete', category: 'content', severity: 'low', confidence: 0.75, url: href, viewport: ctx.profile.name, title: 'Web app manifest is incomplete', actual: `Missing: ${missing.join(', ')}.`, expected: 'name, icons, start_url and display are set.', steps: [`Open ${href}`], data: { key: href } }));
	});
	return { candidates, tested: 1, evidence };
}

/** Translation keys leaking into the UI and invalid language codes. */
async function i18n(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	let tested = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async page => {
			const data = await page.evaluate(() => ({ lang: document.documentElement.getAttribute('lang') ?? '', text: (document.body?.innerText ?? '').slice(0, 30000) })).catch(() => ({ lang: '', text: '' }));
			tested++;
			const keys = [...new Set((data.text.match(/(?<![\w@/.-])[a-z][a-z_]{1,}(?:\.[a-z][a-z_]{1,}){2,}(?![\w/.-])/g) ?? []).filter(token => !/\.(com|org|net|io|dev|app|test|js|css|html|png|jpg)$/.test(token)))].slice(0, 5);
			const templates = [...new Set(data.text.match(/\{\{\s*[\w.]+\s*\}\}|__MSG_\w+__|\$t\(['"][\w.]+['"]\)/g) ?? [])].slice(0, 5);
			evidence.push(`${pathOf(url)}: lang="${data.lang}", ${keys.length + templates.length} untranslated key(s).`);
			if (keys.length || templates.length) candidates.push(candidate({ detector: 'i18n.translation_key', category: 'content', severity: 'medium', confidence: 0.6, url, viewport: ctx.profile.name, title: 'Untranslated keys are shown to users', actual: `Visible text contains ${[...templates, ...keys].join(', ')}.`, expected: 'Every key is replaced by translated text.', steps: [`Open ${url}`], data: { key: `${url}|${[...templates, ...keys][0]}` } }));
			if (data.lang && !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(data.lang)) candidates.push(candidate({ detector: 'i18n.invalid_lang', category: 'accessibility', severity: 'low', confidence: 0.8, url, viewport: ctx.profile.name, title: `Invalid language code "${data.lang}"`, actual: `<html lang="${data.lang}">`, expected: 'A BCP 47 language tag such as "en" or "en-GB".', steps: [`Open ${url}`], data: { key: data.lang } }));
		});
	}
	return { candidates, tested, evidence };
}

/** Media: captions, autoplay with sound, load errors. */
async function media(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async page => {
			await page.waitForTimeout(1500);
			const items = await page.evaluate(() => [...document.querySelectorAll('video, audio')].map(el => ({ tag: el.tagName.toLowerCase(), src: (el.currentSrc || el.src || '').slice(0, 200), captions: el.tagName === 'VIDEO' ? [...el.querySelectorAll('track')].some(t => ['captions', 'subtitles'].includes(t.kind)) : true, autoplaySound: !el.paused && !el.muted && el.volume > 0, error: el.error?.code }))).catch(() => []);
			evidence.push(`${pathOf(url)}: ${items.length} media element(s).`);
			for (const [index, item] of items.entries()) {
				const base = { url, viewport: ctx.profile.name, category: 'accessibility', selector: `${item.tag}:nth-of-type(${index + 1})` };
				if (!item.captions) candidates.push(candidate({ ...base, detector: 'media.no_captions', severity: 'medium', confidence: 0.75, title: 'Video has no captions', actual: `${item.src || 'A video'} has no captions or subtitles track.`, expected: 'Videos with speech have captions (WCAG 1.2.2).', steps: [`Open ${url}`], data: { key: item.src || `${url}|${index}` } }));
				if (item.autoplaySound) candidates.push(candidate({ ...base, detector: 'media.autoplay_sound', severity: 'medium', confidence: 0.75, title: 'Media autoplays with sound', actual: `${item.src || 'Media'} started playing with sound on load.`, expected: 'No sound plays without a user action (WCAG 1.4.2).', steps: [`Open ${url}`], data: { key: item.src || `${url}|${index}` } }));
				if (item.error) candidates.push(candidate({ ...base, category: 'functional', detector: 'media.load_error', severity: 'medium', confidence: 0.8, title: 'Media fails to load', actual: `${item.src} failed with MediaError code ${item.error}.`, expected: 'Media loads and plays.', steps: [`Open ${url}`], data: { key: item.src } }));
			}
		});
	}
	return { candidates, tested: scenario.targets.length, evidence };
}

const PERMISSION_PROBE = `(() => {
	window.__qasePermissionCalls = [];
	const note = name => window.__qasePermissionCalls.push({ name, activated: Boolean(navigator.userActivation?.hasBeenActive) });
	try { const geo = navigator.geolocation; if (geo) { const g = geo.getCurrentPosition.bind(geo); geo.getCurrentPosition = (...a) => { note('geolocation'); return g(...a); }; const w = geo.watchPosition.bind(geo); geo.watchPosition = (...a) => { note('geolocation'); return w(...a); }; } } catch {}
	try { if (window.Notification) { const r = Notification.requestPermission.bind(Notification); Notification.requestPermission = (...a) => { note('notifications'); return r(...a); }; } } catch {}
	try { const m = navigator.mediaDevices; if (m?.getUserMedia) { const u = m.getUserMedia.bind(m); m.getUserMedia = (...a) => { note('camera/microphone'); return u(...a); }; } } catch {}
})();`;

/** Permission requests made on load without a user gesture. */
async function permissions(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, 'about:blank', {}, async (page, log) => {
			await page.addInitScript(PERMISSION_PROBE);
			await ctx.browser.goto(page, url, log).catch(() => {});
			await page.waitForTimeout(2500);
			const calls = await page.evaluate(() => window.__qasePermissionCalls ?? []).catch(() => []);
			const unprompted = calls.filter(call => !call.activated);
			evidence.push(`${pathOf(url)}: ${calls.length} permission request(s) on load, ${unprompted.length} without a user action.`);
			if (unprompted.length) candidates.push(candidate({ detector: 'permissions.requested_on_load', category: 'functional', severity: 'low', confidence: 0.75, url, viewport: ctx.profile.name, title: `The page asks for ${[...new Set(unprompted.map(call => call.name))].join(' and ')} permission on load`, actual: 'Permission was requested before the visitor did anything.', expected: 'Ask for permissions only after the user starts a feature that needs them.', steps: [`Open ${url}`], data: { key: url } }));
		});
	}
	return { candidates, tested: scenario.targets.length, evidence };
}

/** WebSocket connections opened by the page stay healthy. */
async function websocket(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async (page, log) => {
			await page.waitForTimeout(5000);
			const sockets = log.websockets ?? [];
			const broken = sockets.filter(socket => socket.errors.length || (socket.closedAt && socket.closedAt - socket.openedAt < 2000 && !socket.frames));
			evidence.push(`${pathOf(url)}: ${sockets.length} WebSocket(s), ${broken.length} failing.`);
			if (broken.length) candidates.push(candidate({ detector: 'network.websocket_error', category: 'functional', severity: 'medium', confidence: 0.7, url, viewport: ctx.profile.name, title: 'WebSocket connection fails', actual: `${broken[0].url}: ${broken[0].errors[0] ?? 'closed within 2 s without exchanging data'}.`, expected: 'Real-time connections stay open.', steps: [`Open ${url}`, 'Wait 5 seconds'], data: { key: broken[0].url } }));
		});
	}
	return { candidates, tested: scenario.targets.length, evidence };
}

/** Pages found only while signed in must not be readable by a signed-out visitor. */
async function authz(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	let tested = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, { anonymous: true, noReauth: true }, async (page, log) => {
			tested++;
			const status = log.mainResponse?.status ?? 0;
			const finalUrl = page.url();
			const signInShown = await ctx.isSignInPage(page);
			const anonymousHeading = await heading(page);
			const signedInHeading = ctx.model.page(url)?.heading ?? '';
			if (signInShown || [401, 403].includes(status) || ctx.isLoginUrl?.(finalUrl)) {
				ctx.model.markProtected(url, signInShown ? 'redirects to sign-in' : `HTTP ${status}`);
				evidence.push(`${pathOf(url)}: signed out → ${signInShown ? `sign-in page (${pathOf(finalUrl)})` : `HTTP ${status}`} ✓`);
				return;
			}
			evidence.push(`${pathOf(url)}: signed out → HTTP ${status}, "${anonymousHeading}" ✗`);
			if (status < 400 && anonymousHeading && (!signedInHeading || anonymousHeading === signedInHeading)) {
				candidates.push(candidate({ detector: 'authz.protected_page_public', category: 'security', severity: 'high', confidence: 0.65, url, viewport: ctx.profile.name, title: `Signed-in page is readable without signing in: ${pathOf(url)}`, actual: `A signed-out browser opened ${pathOf(url)} and got HTTP ${status} with the same content ("${anonymousHeading}") the signed-in user sees. This page was only reachable from the signed-in area.`, expected: 'Signed-in pages redirect signed-out visitors to sign-in or answer 401/403.', steps: ['Sign out (or use a private window)', `Open ${url} directly`], fix: 'Apply the same session check to this route as to the other signed-in pages.', data: { key: url } }));
			}
		});
	}
	return { candidates, tested, evidence };
}

/** Pages that refuse the current role must do so cleanly. */
async function roles(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async (page, log) => {
			const status = log.mainResponse?.status ?? 0;
			const text = await visibleText(page);
			const explained = /admins? only|access denied|forbidden|not authori[sz]ed|permission|role/i.test(text);
			evidence.push(`${pathOf(url)}: HTTP ${status} for the signed-in role${explained ? ', with an explanation' : ''}.`);
			ctx.model.addRole(`restricted:${pathOf(url)}`);
			if (status >= 500) candidates.push(candidate({ detector: 'authz.role_error', category: 'functional', severity: 'high', confidence: 0.75, url, viewport: ctx.profile.name, title: 'Restricted page crashes for a role without access', actual: `HTTP ${status} instead of a clear refusal.`, expected: 'Users without the role get 403 with an explanation.', steps: ['Sign in with a non-admin account', `Open ${url}`], data: { key: url } }));
			else if (status === 200 && !explained && text.length < 40) candidates.push(candidate({ detector: 'authz.role_unclear', category: 'functional', severity: 'low', confidence: 0.4, url, viewport: ctx.profile.name, title: 'Restricted page refuses silently', actual: 'The page is empty for this role and gives no reason.', expected: 'An explanation of the missing permission.', steps: [`Open ${url}`], data: { key: url } }));
		});
	}
	return { candidates, tested: scenario.targets.length, evidence };
}

/** Runs inside the settled page. A blocked inspection cannot establish absence. */
function inspectSearchControls(selector) {
	const visible = node => node.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && node.getClientRects().length;
	if (document.readyState !== 'complete' || [...document.querySelectorAll('[aria-busy=true]')].some(visible)) return {blocker:'The intended page was still loading'};
	const inputs = [...document.querySelectorAll(selector)];
	const input = inputs.find(visible);
	const modal = [...document.querySelectorAll('dialog:modal,[aria-modal=true]')].find(visible);
	if (modal && !modal.contains(input)) return {blocker:'A modal blocked the search area: ' + (modal.getAttribute('aria-label') || modal.innerText.slice(0,100) || 'visible dialog')};
	if (!input && inputs.length) return {blocker:'The matching search control was hidden'};
	if (input && (!input.name || !input.form || input.disabled || input.readOnly)) return {blocker:'The matching search control could not be used for a form search'};
	const owner = input?.form ?? document.querySelector('form[role=search], form');
	const action = owner ? new URL(owner.getAttribute('action') || location.href, location.href).href : location.href;
	const method = (owner?.getAttribute('method') || 'get').toLowerCase();
	const selects = owner ? [...owner.querySelectorAll('select[name]')].map(s => ({name:s.name, values:[...s.options].map(o => o.value).filter(Boolean).slice(0,4)})) : [];
	const links = sel => [...document.querySelectorAll(sel)].map(a => a.href).filter((href,i,all) => all.indexOf(href) === i).slice(0,6);
	return {input:input?.name, action, method, selects, sorts:links('a[href*="sort="], th a[href]'), pages:links('[aria-label*=pagination i] a, .pagination a, .pager a, a[rel=next]')};
}

/** Exercise the search control and follow the page's GET filter and pagination URLs. */
async function search(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	const visits = [];
	const searchAssertions = [];
	let lastStep, searchGap;
	const selector = 'input[type=search], [role=search] input, input[name=q], input[name*=search i]';
	const base = { viewport: ctx.profile.name };
	const form = await withPage(ctx, url, {}, async (page, log) => {
		const status = log.mainResponse?.status;
		const path = new URL(page.url()).pathname;
		const blocked = await ctx.isSignInPage(page) ? 'Sign-in is required at ' + path
			: !status || status >= 400 ? 'The page request returned ' + (status ? 'HTTP ' + status : 'no HTTP response')
			: page.url() !== url ? 'The browser reached ' + path + ' instead of the intended page' : '';
		if (blocked) return {blocker:blocked};
		return page.evaluate(inspectSearchControls, selector);
	}).catch(error => ({blocker:'The browser could not inspect the page: ' + String(error.message).split('\n')[0].slice(0,140)}));
	const inspect = 'Inspected ' + pathOf(url) + ' for a search control';
	if (form.blocker) {
		const actual = form.blocker + '.';
		return { candidates, tested:0, evidence:[actual], blocked:actual, lastStep:{action:'Attempted to inspect ' + pathOf(url), actual} };
	}
	if (!form.input) lastStep = {action:inspect, actual:'The intended page was ready. No matching search control was visible.'};
	if (form.input && form.method !== 'get') lastStep = {action:inspect, actual:'The search form requires a POST. This read-only check did not submit it.'};
	const check = async (target, label, detector, expectedResult) => {
		if (!timeLeft(ctx)) return;
		await withPage(ctx, expectedResult ? url : target, {}, async (page, log) => {
			let status = log.mainResponse?.status ?? 0;
			let action, expected, before;
			if (expectedResult) {
				const query = new URL(target).searchParams.get(form.input);
				expected = 'Search for “' + query + '”' + (expectedResult === 'matches' ? ': visible matching results' : expectedResult === 'empty' ? ': visible empty state' : ': visible results or an empty state');
				const input = page.locator(selector).filter({visible:true}).first();
				if (!await input.count() || !await input.evaluate(el => el.form?.method === 'get' && new URL(el.form.action).origin === location.origin)) {
					searchGap = 'The search form could not be used on this visit.';
					lastStep = {action:inspect, expected, actual:searchGap};
					return;
				}
				before = await visibleText(page);
				await ctx.browser.interact(async () => {
					await input.fill(query, {timeout:2000});
					lastStep = {action:'Entered “' + query + '” on ' + pathOf(url), expected, actual:'The search field accepted the query.'};
					const response = page.waitForResponse(r => r.request().isNavigationRequest() && r.frame() === page.mainFrame(), {timeout:2200}).catch(() => undefined);
					await input.press('Enter', {timeout:2000});
					action = 'Entered “' + query + '” and pressed Enter on ' + pathOf(url);
					lastStep = {action, expected, actual:'The outcome has not been verified.'};
					status = (await response)?.status() ?? 0;
				});
				await ctx.browser.settle(page, {quietMs:350});
			}
			const text = await visibleText(page);
			visits.push(`${label} → HTTP ${status}`);
			// A loaded URL is only evidence of navigation. Require a visible
			// result for the submitted query, and a distinct no-match response.
			if (expectedResult) {
				const destination = new URL(page.url());
				const intended = new URL(target);
				const reached = destination.origin === intended.origin && destination.pathname === intended.pathname && destination.searchParams.get(form.input) === intended.searchParams.get(form.input);
				const resultText = await page.evaluate(() => {
					const region = document.querySelector('main, [role=main]') || document.body;
					return region?.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ? region.innerText : '';
				}).catch(() => '');
				const count = resultText.match(/^\s*[1-9]\d*\s+(?:search\s+)?results?\b/im);
				const empty = resultText.match(/^\s*(?:no (?:search )?(?:results|matches)(?: found)?|0 (?:results|matches)|nothing found)\b/im);
				const observed = expectedResult === 'matches' ? count : expectedResult === 'empty' ? empty : count || empty;
				const responseMatches = reached && status >= 200 && status < 300;
				const rule = scenario.searchExpectation;
				let verified = responseMatches && observed && !(count && empty) && !before.split('\n').some(line => line.trim().startsWith(observed[0].trim()));
				let observation = verified ? observed[0].trim() : resultText.trim().slice(0,160) || 'No visible result text';
				if (rule?.expectedText && expectedResult === 'matches') {
					expected = 'Search for “' + rule.query + '” and display “' + rule.expectedText + '” in ' + (rule.visible || 'main');
					verified = false;
					if (responseMatches && !before.includes(rule.expectedText)) {
						const content = await checkExpectedContent(page, {id:scenario.id, page:page.url(), origin:destination.origin,
							expectedText:rule.expectedText, visible:rule.visible || 'main'}, {viewport:ctx.profile.name});
						verified = Boolean(content.assertions?.length);
						observation = content.assertions?.[0]?.actual ?? content.evidence.join(' ');
					}
				}
				const actual = destination.pathname + ' · ' + (status ? 'HTTP ' + status : 'no navigation response observed') + ' · ' +
					observation;
				lastStep = {action, expected, actual};
				if (verified) searchAssertions.push({capabilityId:'search', ...lastStep});
				else searchGap = 'The search action ran, but its expected result could not be verified. ' + actual;
			}
			if (status >= 500) candidates.push(candidate({ ...base, url: target, detector, category: 'functional', severity: 'high', confidence: 0.9, title: `${label[0].toUpperCase()}${label.slice(1)} fails with HTTP ${status}`, actual: `${pathOf(target)} answered HTTP ${status}${/error|wrong/i.test(text) ? ` ("${text.slice(0, 80).replace(/\s+/g, ' ')}")` : ''}.`, expected: 'Every reachable results view loads.', steps: [`Open ${url}`, `Use ${label}`, `Observe ${pathOf(target)}`], fix: 'Fix the server error for this query and return an empty page of results when it is past the end.', data: { key: `${detector}|${new URL(target).pathname}` } }));
			if (label.startsWith('search for a term with no matches') && status >= 200 && status < 400 && page.url() === target && !await ctx.isSignInPage(page) && !/no (results|matches)|nothing (found|matches)|0 (results|found|items|matches)|not find|no \w+ match/i.test(text)) candidates.push(candidate({ ...base, url: target, detector: 'search.empty_state', category: 'functional', severity: 'low', confidence: 0.45, title: 'Searching with no matches gives no feedback', actual: 'A search that matches nothing showed no "no results" message.', expected: 'An empty state explains that nothing matched.', steps: [`Open ${url}`, 'Search for a nonsense term'], data: { key: url } }));
			return text;
		});
	};
	const withParam = (base, name, value) => { const u = new URL(base); u.searchParams.set(name, value); return u.href; };
	const queries = scenario.searchExpectation ? [[scenario.searchExpectation.query, 'search for the planned term', scenario.searchExpectation.outcome]] : [
		['a', 'search for a common letter', 'matches'],
		['zzqxqxnomatch', 'search for a term with no matches', 'empty'],
		['QASE tea & coffee', 'search with special characters', 'either']
	];
	if (form.input && form.method === 'get') {
		for (const [query,label,outcome] of queries) {
			if (typeof query !== 'string' || !query || !['matches','empty','either'].includes(outcome)) {
				searchGap = 'The saved search expectation does not specify a supported query and result.';
				lastStep = {action:inspect, actual:searchGap};
				break;
			}
			if (!timeLeft(ctx)) { searchGap = 'The search time limit expired before all planned queries ran.'; break; }
			try {
				await check(withParam(form.action, form.input, query), label, 'search.server_error', outcome);
			} catch (error) {
				searchGap = 'The browser could not finish the search: ' + String(error.message).split('\n')[0].slice(0,160);
				lastStep ??= {action:inspect, actual:'A search control was found.'};
				lastStep = {...lastStep, actual:lastStep.actual + ' ' + searchGap};
			}
			if (searchGap) break;
		}
	} else if (form.input) evidence.push('The search form posts its data; QASE only tests GET search without write authorization.');
	for (const select of form.selects) for (const value of select.values) await check(withParam(form.action, select.name, value), `filter ${select.name}=${value}`, 'search.filter_error');
	for (const href of form.sorts) await check(href, `sort link ${pathOf(href)}`, 'search.sort_error');
	for (const href of form.pages) await check(href, `pagination link ${pathOf(href)}`, 'search.pagination_error');
	// Filters must survive a reload when they are in the URL.
	if (form.selects[0]?.values[0] && timeLeft(ctx)) {
		const target = withParam(form.action, form.selects[0].name, form.selects[0].values[0]);
		await withPage(ctx, target, {}, async page => {
			await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
			const value = await page.evaluate(name => document.querySelector(`select[name="${name}"]`)?.value, form.selects[0].name).catch(() => undefined);
			visits.push(`reload with ${form.selects[0].name}=${form.selects[0].values[0]} → select shows "${value ?? ''}"`);
			if (value !== undefined && value !== form.selects[0].values[0]) candidates.push(candidate({ ...base, url: target, detector: 'search.state_lost', category: 'functional', severity: 'low', confidence: 0.5, title: 'Applied filter is lost after reload', actual: `After reload the filter shows "${value}" although the URL has ${form.selects[0].name}=${form.selects[0].values[0]}.`, expected: 'Controls reflect the state in the URL.', steps: [`Open ${target}`, 'Reload'], data: { key: target } }));
		});
	}
	evidence.push(`${pathOf(url)}: ${visits.length} result views — ${visits.slice(0, 12).join('; ')}${visits.length > 12 ? '…' : ''}.`);
	const assertions = searchAssertions.length === queries.length ? searchAssertions : [];
	return { candidates, tested: visits.length, evidence, assertions, lastStep,
		inconclusive: searchGap || (!assertions.length && lastStep ? lastStep.actual : undefined) };
}

/** Dark colour-scheme preference: readable text when the site adapts. */
async function darkMode(ctx, scenario, { auditPage }) {
	const candidates = [];
	const evidence = [];
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, { colorScheme: 'dark' }, async (page, log) => {
			const adapts = await page.evaluate(() => {
				const meta = document.querySelector('meta[name=color-scheme]')?.content ?? '';
				if (/dark/.test(meta) || /dark/.test(getComputedStyle(document.documentElement).colorScheme)) return true;
				for (const sheet of document.styleSheets) { try { for (const rule of sheet.cssRules) if (rule.media?.mediaText?.includes('prefers-color-scheme')) return true; } catch { /* cross-origin sheet */ } }
				return false;
			}).catch(() => false);
			if (!adapts) { evidence.push(`${pathOf(url)}: no dark colour scheme; the page renders as in light mode.`); return; }
			const result = await auditPage(page, { url, viewport: ctx.profile.name, touch: ctx.profile.hasTouch, log, save: ctx.save });
			const contrast = result.candidates.filter(item => item.detector === 'page.low_contrast');
			evidence.push(`${pathOf(url)}: dark scheme active; ${contrast.length} low-contrast text group(s).`);
			for (const item of contrast) candidates.push({ ...item, detector: 'scheme.dark_low_contrast', title: `In dark mode: ${item.title}`, fingerprint: `${item.fingerprint}|dark`, steps: ['Set the system to dark mode', ...(item.steps ?? [])] });
		});
	}
	return { candidates, tested: scenario.targets.length, evidence };
}

/** Accessibility (Phase 6): full a11y engine scan — AX tree + static checks + axe + keyboard/focus, deduped, classified, WCAG-mapped. */
async function accessibility(ctx, scenario) {
	const { createAccessibilityEngine } = await import('./accessibility/engine.js');
	const projectId = ctx.a11yProjectId ?? '';
	const runId = ctx.a11yRunId ?? '';
	// Persist each scan's audit record as a JSON artifact per project/run/
	// page/step (Ticket 7 / Req 11). The engine invokes persistScan only for
	// performed scans — skipped ones return before it, so the skip reason
	// lives in evidence, never as a fake audit artifact. When the shared
	// artifact cap is exhausted the record is dropped and we say so in
	// evidence (never silently).
	const persistScan = ctx.saveArtifact ? async scan => {
		const name = `a11y-${String(scan.stepId ?? 'step').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60)}-${scan.scanId}.json`;
		const artifactId = await ctx.saveArtifact(JSON.stringify(scan.report ?? scan, null, 2), name, `Accessibility audit ${scan.scanId} on ${pathOf(scan.url)}: ${scan.status}`);
		if (!artifactId) cappedArtifacts++;
	} : null;
	const engine = createAccessibilityEngine({
		cdp: ctx.browser.cdp ?? null,
		projectId,
		runId,
		env: process.env,
		persistScan
	});
	const candidates = [];
	const evidence = [];
	let tested = 0;
	let skipped = 0;
	let cappedArtifacts = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async page => {
			const scan = await engine.scan(page, { url, stepId: scenario.id });
			tested += scan.tested ?? 0;
			if (scan.status === 'skipped') {
				skipped++;
				evidence.push(`Accessibility scan skipped on ${pathOf(url)}: ${scan.reason ?? 'unknown reason'} — recorded, never silent.`);
				return;
			}
			// candidate() normalizes + computes the QA fingerprint (keyed on
			// data.key = the engine's a11y fingerprint, selector excluded via
			// data.ignoreSelector) — WITHOUT this wrap, mergeCandidates would
			// collapse every a11y finding into a single bug report.
			candidates.push(...scan.candidates.map(item => candidate(item)));
			const counts = scan.report?.violations ?? {};
			evidence.push(`a11y scan on ${pathOf(url)}: ${scan.status}, ${scan.findings?.length ?? 0} finding(s) (${counts.verifiedViolations ?? 0} verified, ${counts.potentialViolations ?? 0} potential), ${scan.durationMs}ms.`);
			if (scan.status !== 'completed') {
				evidence.push(`a11y scan on ${pathOf(url)} NOT completed: ${scan.reason ?? 'partial'} — not reported as successful.`);
			}
		});
	}
	if (cappedArtifacts > 0) {
		evidence.push(`${cappedArtifacts} accessibility audit record(s) could not be persisted — the run's artifact limit is full. Findings remain in this report.`);
	}
	return {
		candidates,
		tested,
		evidence,
		notApplicable: tested + skipped === 0 ? 'No pages could be scanned for accessibility.' : undefined
	};
}

/**
 * Phase 12 unified DOM Engine (T2): one orchestrator unit over the run's
 * core pages. Mirrors the accessibility executor's shape — dynamic import,
 * per-target withPage, candidates wrapped through candidate(), JSON audit
 * artifact via ctx.saveArtifact, honest non-completion evidence.
 *
 * DEFAULT OFF: the planner only creates a dom_engine scenario when the
 * session opted in (session.domEngine, T5: coverage selection), so this
 * executor is dead code for every run without the opt-in.
 *
 * Single browser: the orchestrator context receives ctx.browser — the SAME
 * browser, context and page the QA run already opened. No second instance,
 * existing authentication/cookies preserved.
 */
async function domEngine(ctx, scenario) {
	const { createDomEngineOrchestrator, createSharedResults } = await import('./dom/orchestrator.js');
	const { domModulesFor } = await import('./dom/modules.js');
	const { domAuditRecord, persistDomAudit, degradedStatus } = await import('./dom/artifacts.js');
	const { resolveDomFlags, applyModuleSubset } = await import('./dom/flags.js');
	// T7 settings: validated QASE_DOM_* knobs. Invalid values already fell
	// back to documented defaults with a warning — surfaced in evidence, so
	// a bad knob degrades the run's configuration, never silently.
	const { flags, warnings } = resolveDomFlags(ctx.env ?? {});
	// QASE_DOM_ENABLED=false is a hard kill switch for coverage-enabled runs
	// (it cannot force the engine ON — coverage honesty contract, T5).
	if (flags.enabled === false) {
		return { candidates: [], tested: 0, evidence: [...(ctx.domCoverageReasons ?? []).map(r => `DOM Engine coverage: ${r}`), ...warnings.map(w => `DOM Engine setting: ${w}`), 'DOM Engine disabled by QASE_DOM_ENABLED=false — no modules ran (skipped, not silent).'], notApplicable: true };
	}
	// T6 live progress: the orchestrator's activity sink (real transitions
	// only — initializing/running/terminal) forwards to the engine-provided
	// domModuleEvent (activityLog.note → runStore.addActivity → SSE). Bounded
	// by the validated flags cap so pathological module counts cannot flood
	// the feed.
	let domEvents = 0;
	let domEventUrl = '';
	const activity = (name, extra = {}) => {
		if (typeof ctx.domModuleEvent !== 'function' || domEvents >= flags.maxEvents) return;
		domEvents++;
		const match = /^dom:([^:]+):(.+)$/.exec(name ?? '');
		if (match) ctx.domModuleEvent(match[1], match[2], { reason: extra.reason, url: domEventUrl });
	};
	const orchestrator = createDomEngineOrchestrator({ activity });
	const candidates = [];
	const evidence = [];
	let tested = 0;
	// Validated-knob warnings (T7): invalid env values fell back to defaults
	// — surfaced here, so a bad knob degrades the run's configuration, never
	// silently.
	for (const warning of warnings) evidence.push(`DOM Engine setting: ${warning}`);
	// Coverage reasons (T5): why the DOM Engine is on and which modules the
	// selection justifies — surfaced once per scenario, never silent.
	if (Array.isArray(ctx.domCoverageReasons) && ctx.domCoverageReasons.length) {
		for (const reason of ctx.domCoverageReasons) evidence.push(`DOM Engine coverage: ${reason}`);
	}
	// T7: QASE_DOM_MODULE_IDS narrows the coverage-derived module set (can
	// only narrow, never widen). Warnings surfaced in evidence. A coverage
	// object without moduleIds = full registry; narrowing against the KNOWN
	// registry ids, not against a missing list.
	const coverageIds = Array.isArray(ctx.domCoverage?.moduleIds) ? ctx.domCoverage.moduleIds : ['snapshot', 'css_layout'];
	const subset = applyModuleSubset(coverageIds, flags);
	for (const warning of subset.warnings) evidence.push(`DOM Engine setting: ${warning}`);
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		domEventUrl = url;
		await withPage(ctx, url, {}, async page => {
			const context = {
				browser: ctx.browser,
				page,
				profile: ctx.profile,
				// T7 per-module soft timeout: Promise.race wrapper injected as
				// runModule — the orchestrator calls it instead of the raw
				// module.run. A module exceeding the timeout resolves as a
				// skipped module with a time-budget reason (never killed
				// mid-write; the losing promise is abandoned, not cancelled).
				runModule: undefined,
				// session identity for association: the QA run id (a11yRunId is
				// the engine's session id) and the honest project id (empty on
				// standalone runs, never invented).
				session: { id: ctx.a11yRunId ?? '', projectId: ctx.a11yProjectId ?? '' },
				url,
				deadline: ctx.deadline,
				signal: ctx.signal,
				shared: createSharedResults(),
				saveArtifact: ctx.saveArtifact ?? null,
				candidate: item => candidate(item),
				// DOM coverage selection (T5: moduleIds derived from
				// scopeSelection, narrowed by QASE_DOM_MODULE_IDS in T7; tests
				// inject a module list instead of mutating the registry).
				// `domCoverage: {}` (no moduleIds key) means the full registry
				// (domModulesFor contract) — the flag subset only narrows when
				// it actually restricts the registry set.
				coverage: flags.moduleIds && subset.moduleIds.length && subset.moduleIds.length < coverageIds.length
					? { moduleIds: subset.moduleIds }
					: (ctx.domCoverage ?? {})
			};
			// T7 per-module soft timeout (validated flags). Enforced with a
			// Promise.race wrapper the orchestrator calls instead of the raw
			// module.run. A module exceeding the budget resolves as skipped
			// with a time-budget reason — never killed mid-write; the losing
			// promise is abandoned, not cancelled.
			context.runModule = module => {
				const ms = flags.timeoutMs;
				return Promise.race([
					module.run(context),
					new Promise(resolve => { const timer = setTimeout(() => resolve({ status: 'skipped', reason: `module exceeded the ${ms}ms QASE_DOM_TIMEOUT_MS budget` }), ms); if (typeof timer.unref === 'function') timer.unref(); })
				]);
			};
			context.moduleTimeoutMs = flags.timeoutMs;
			const modules = domModulesFor(context.coverage);
			const result = await orchestrator.run(modules, context);
			tested++;
			// Persist the orchestrator's audit record (T6: durable association
			// + orphan prevention + honest degradation). domAuditRecord returns
			// null when the result has nothing to persist (invalid result, or
			// the empty/skipped run) — nothing is written, the evidence notes it.
			const record = domAuditRecord({ runId: ctx.a11yRunId ?? '', projectId: ctx.a11yProjectId ?? '', scenarioId: scenario.id, url, result });
			let reported = { status: result.status };
			if (ctx.saveArtifact && record) {
				const outcome = await persistDomAudit(ctx, record, scenario.id);
				reported = degradedStatus(result, outcome);
				// T9/T10: hand the PERSISTED record (+ artifact id) back to the
				// engine so publish builds the summary from what was stored.
				if (typeof ctx.onDomAudit === 'function' && outcome.artifactId) {
					try { ctx.onDomAudit(record, outcome.artifactId); } catch { /* reporting is best effort */ }
				}
				if (outcome.error) evidence.push(`DOM Engine audit record for ${pathOf(url)} could not be persisted — ${outcome.error}. Statuses remain in evidence; the page run is reported as ${reported.status}.`);
				if (outcome.artifactId && typeof ctx.domModuleEvent === 'function') ctx.domModuleEvent('audit', 'recorded', { reason: `artifact ${outcome.artifactId}` });
			}
			// candidate() wrap (same contract as accessibility): computes the QA
			// fingerprint so mergeCandidates keeps DISTINCT DOM defects apart.
			candidates.push(...result.candidates.map(item => candidate(item)));
			const statuses = Object.values(result.modules ?? {});
			const counts = Object.fromEntries(DOM_MODULE_STATUSES.map(s => [s, statuses.filter(v => v === s).length]));
			evidence.push(`DOM Engine on ${pathOf(url)}: ${reported.status}; modules — completed ${counts.completed ?? 0}, partially ${counts['partially-completed'] ?? 0}, failed ${counts.failed ?? 0}, skipped ${counts.skipped ?? 0}, cancelled ${counts.cancelled ?? 0}.`);
			for (const [id, status] of Object.entries(result.modules ?? {})) {
				if (status !== 'completed') evidence.push(`DOM module ${id} on ${pathOf(url)} NOT completed (${status}): ${result.reasons?.[id] ?? 'no reason recorded'} — not reported as successful.`);
			}
		});
	}
	return {
		candidates,
		tested,
		evidence,
		notApplicable: tested === 0 ? 'No pages could be processed by the DOM Engine.' : undefined
	};
}

export const EXECUTORS = { keyboard, history, persistence, offline, slow_network: slowNetwork, performance, memory, storage, seo, pwa, i18n, media, permissions, websocket, authz, roles, search, dark_mode: darkMode, accessibility, dom_engine: domEngine };
