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

const pathOf = url => { try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url; } };
const timeLeft = ctx => Date.now() < ctx.deadline;
const visibleText = page => page.evaluate(() => (document.body?.innerText ?? '').trim()).catch(() => '');
const heading = page => page.evaluate(() => (document.querySelector('h1')?.innerText ?? document.title ?? '').trim().slice(0, 160)).catch(() => '');

async function withPage(ctx, url, options, work) {
	const { page, log } = await ctx.open(url, options);
	try { return await work(page, log); }
	finally {
		if (ctx.releaseKeyboardPage) await ctx.releaseKeyboardPage(page);
		else await page.close().catch(() => {});
	}
}

// Keyboard input and browser protocol reads can stay pending after the
// page budget expires. A stalled Firefox tab must not hold the entire
// public page queue open. It owns an isolated context and is never retried.
async function keyboard(ctx, scenario) {
	if (!ctx.publicBatch || ctx.browser.engine !== 'firefox') return walkKeyboard(ctx, scenario);
	const timeout = { candidates: [], tested: 0, evidence: [],
		inconclusive: 'Firefox did not finish the keyboard check before the page deadline. Incomplete focus observations were discarded.' };
	if (!timeLeft(ctx)) return timeout;
	let current, expired = false, timer;
	const releaseKeyboardPage = page => {
		if (current !== page) return;
		current = undefined;
		return page.close().catch(() => {});
	};
	const guarded = { ...ctx,
		async open(url, opts) {
			const opened = await ctx.open(url, { ...opts, isolated: true });
			current = opened.page;
			if (expired) { void releaseKeyboardPage(current); throw Error(timeout.inconclusive); }
			return opened;
		},
		releaseKeyboardPage, expired: () => expired
	};
	const limit = new Promise(resolve => {
		timer = setTimeout(() => {
			expired = true;
			if (current) void releaseKeyboardPage(current);
			resolve(timeout);
		}, Math.max(1, ctx.deadline - Date.now()));
	});
	try { return await Promise.race([walkKeyboard(guarded, scenario), limit]); }
	finally { clearTimeout(timer); }
}

/** Keyboard: Tab order, visible focus, traps, headings, landmarks, skip link. */
async function walkKeyboard(ctx, scenario) {
	const candidates = [];
	const evidence = [];
	let inconclusive;
	let tested = 0;
	for (const url of scenario.targets) {
		if (!timeLeft(ctx)) break;
		await withPage(ctx, url, {}, async (page, log) => {
			const main = page.getByRole('main');
			const before = await main.count();
			const structure = await page.evaluate(() => {
				const levels = [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].map(h => Number(h.tagName[1]));
				let skip;
				for (let i = 1; i < levels.length; i++) if (levels[i] - levels[i - 1] > 1) { skip = `h${levels[i - 1]} → h${levels[i]}`; break; }
				const focusables = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, textarea, [tabindex]:not([tabindex="-1"])')].filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }).length;
				return { h1: levels.filter(level => level === 1).length, skip, documentId: performance.timeOrigin, focusables };
			});
			if (ctx.expired?.()) return;
			await page.mouse.click(1, 1).catch(() => {});
			const stops = [];
			for (let i = 0; i < Math.min(30, structure.focusables + 2); i++) {
				if (ctx.expired?.()) return;
				await page.keyboard.press(tabKey(ctx.browser.engine));
				if (ctx.expired?.()) return;
				stops.push(await page.evaluate(() => {
					const el = document.activeElement;
					if (!el || el === document.body) return { tag: 'body' };
					const s = getComputedStyle(el);
					const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0) || (s.boxShadow && s.boxShadow !== 'none');
					const id = el.id ? `#${el.id}` : '';
					const inNav = Boolean(el.closest('nav, header, [role=navigation], [role=banner]'));
					const linkIndex = inNav && el.matches('a[href]') ? Array.prototype.indexOf.call(document.links, el) : -1;
					return { inNav, linkIndex, tag: el.tagName.toLowerCase(), key: `${el.tagName.toLowerCase()}${id}:${(el.innerText || el.getAttribute('aria-label') || el.name || '').trim().slice(0, 40)}`, href: el.getAttribute('href') ?? '', ring, text: (el.innerText || '').trim().slice(0, 40) };
				}).catch(() => ({ tag: 'body' })));
			}
			// A hidden <main> isn't a landmark for assistive technology. Allow
			// late hydration, then compare the same loaded document across Tab.
			if (!before && timeLeft(ctx)) await main.first().waitFor({ state: 'attached', timeout: Math.max(1, Math.min(700, ctx.deadline - Date.now())) }).catch(() => {});
			const after = await main.count();
			const ready = await page.evaluate(id => performance.timeOrigin === id && document.readyState === 'complete'
				&& document.body.innerText.trim().length > 0 && !document.querySelector('[aria-busy="true"], [aria-modal="true"]'), structure.documentId);
			const status = log?.mainResponse?.status;
			const verifiedMissing = !before && !after && ready && page.url() === url && status >= 200 && status < 300
				&& timeLeft(ctx) && !await ctx.isSignInPage?.(page);
			if (!after && !verifiedMissing) inconclusive = 'Could not confirm the main landmark on a stable, loaded page.';
			tested++;
			const reached = new Set(stops.filter(stop => stop.tag !== 'body').map(stop => stop.key));
			evidence.push(`${pathOf(url)}: ${reached.size} distinct Tab stops of ${structure.focusables} focusable elements; h1×${structure.h1}; main landmark ${after ? 'present' : verifiedMissing ? 'missing' : 'unverified'}.`);
			const base = { url, viewport: ctx.profile.name, category: 'accessibility' };
			if (structure.focusables > 2 && !reached.size) candidates.push(candidate({ ...base, detector: 'keyboard.no_focus', severity: 'high', confidence: 0.8, title: 'Keyboard users cannot reach any control', actual: `Pressing Tab ${stops.length} times never focused an element, although ${structure.focusables} focusable elements are visible.`, expected: 'Tab moves focus through the page\'s controls.', steps: [`Open ${url}`, 'Press Tab repeatedly'], data: { key: url } }));
			const tail = stops.slice(-8).map(stop => stop.key);
			if (structure.focusables > 4 && tail.length === 8 && new Set(tail).size === 1 && tail[0]) candidates.push(candidate({ ...base, detector: 'keyboard.trap', severity: 'high', confidence: 0.75, title: 'Keyboard focus gets trapped', actual: `Focus stayed on ${tail[0]} for the last 8 Tab presses.`, expected: 'Tab keeps moving through the page.', steps: [`Open ${url}`, 'Press Tab 20+ times'], data: { key: url } }));
			const focused = stops.filter(stop => stop.tag !== 'body');
			// Count the actual Tab path before content. Hidden mobile menus, repeated
			// focus cycles and non-link controls must not inflate this threshold.
			const navigation = new Set();
			for (const stop of stops) {
				if (!stop.inNav) break;
				if (stop.linkIndex >= 0) navigation.add(stop.linkIndex);
			}
			evidence.push(`Tab reached ${navigation.size} navigation links before content.`);
			const invisible = focused.filter(stop => !stop.ring);
			if (focused.length >= 4 && invisible.length / focused.length > 0.6) candidates.push(candidate({ ...base, detector: 'keyboard.focus_invisible', severity: 'medium', confidence: 0.55, title: 'Keyboard focus is not visible on most controls', actual: `${invisible.length} of ${focused.length} focused controls showed no outline or focus ring (e.g. ${invisible.slice(0, 3).map(stop => stop.key).join(', ')}).`, expected: 'Every focused control shows a visible focus indicator (WCAG 2.4.7).', steps: [`Open ${url}`, 'Press Tab and watch the focused control'], data: { key: url } }));
			if (!structure.h1) candidates.push(candidate({ ...base, detector: 'keyboard.no_h1', severity: 'low', confidence: 0.7, title: 'Page has no main heading (h1)', actual: 'No h1 element on the page.', expected: 'One h1 names the page for screen-reader users.', steps: [`Open ${url}`], data: { key: url } }));
			if (structure.skip) candidates.push(candidate({ ...base, detector: 'keyboard.heading_skip', severity: 'low', confidence: 0.6, title: 'Heading levels are skipped', actual: `Heading order jumps ${structure.skip}.`, expected: 'Heading levels increase one step at a time.', steps: [`Open ${url}`], data: { key: `${url}|${structure.skip}` } }));
			if (verifiedMissing) {
				const proof = `HTTP ${status}. Accessible main landmarks before Tab: ${before}. After ${stops.length} Tab presses: ${after}.`;
				evidence.push(proof);
				candidates.push(candidate({ ...base, detector: 'keyboard.no_main', severity: 'low', confidence: 1,
					title: 'Page has no main landmark', actual: 'The browser exposed no main landmark before or after keyboard navigation.',
					expected: 'A main landmark lets assistive technology jump to the content.', evidence: proof,
					steps: [`Open ${url}`, 'Inspect the main role before and after tabbing through the page.'],
					fix: 'Expose the primary content in a visible <main> element or a region with role="main".',
					data: { key: url, landmark: { before, after, status, stableDocument: true, tabs: stops.length } } }));
			}
			if (navigation.size > 8 && !String(focused[0].href).startsWith('#')) candidates.push(candidate({ ...base, detector: 'keyboard.no_skip_link', severity: 'low', confidence: 0.5, title: 'No skip link before a long navigation', actual: `Tab reached ${navigation.size} navigation links before content, starting at "${focused[0].key}".`, expected: 'A "Skip to content" link is the first Tab stop.', steps: [`Open ${url}`, 'Press Tab through the navigation'], data: { key: url } }));
		});
	}
	return { candidates, tested, evidence, inconclusive };
}

/** Back/forward: walking three pages and back again lands on the right URLs. */
async function history(ctx, scenario) {
	const urls = scenario.targets.slice(0, 3);
	const evidence = [];
	const candidates = [];
	if (urls.length < 2) return { candidates, tested: 0, evidence: ['Only one page was available; back/forward needs two.'], notApplicable: 'Only one page is reachable.' };
	await withPage(ctx, urls[0], {}, async (page, log) => {
		const verifyVisit = (url, status) => {
			if (page.url() !== url || !Number.isInteger(status) || status >= 400 || ctx.isLoginUrl?.(page.url())) {
				throw new Error('History setup could not verify ' + pathOf(url) + '.');
			}
		};
		if (scenario.pairHistory) verifyVisit(urls[0], log.mainResponse?.status);
		for (const url of urls.slice(1)) {
			const response = await ctx.browser.goto(page, url, log, { quietMs: 600 });
			if (scenario.pairHistory) verifyVisit(url, response?.status());
		}
		const expectBack = [...urls].reverse().slice(1);
		const seen = [];
		for (const expected of expectBack) {
			const back = await page.goBack({ waitUntil: 'domcontentloaded', timeout: 15000 });
			if (scenario.pairHistory && back?.status() >= 400) throw Error('Back returned an error response.');
			await ctx.browser.settle(page, { quietMs: 400 });
			seen.push({ expected, actual: page.url() });
		}
		const forward = await page.goForward({ waitUntil: 'domcontentloaded', timeout: 15000 });
		if (scenario.pairHistory && forward?.status() >= 400) throw Error('Forward returned an error response.');
		await ctx.browser.settle(page, { quietMs: 400 });
		seen.push({ expected: urls[1], actual: page.url() });
		if (scenario.pairHistory && seen.some(item => ctx.isLoginUrl?.(item.actual))) {
			throw Error('History navigation reached a sign-in page.');
		}
		const wrong = seen.filter(item => item.actual.split('#')[0] !== item.expected.split('#')[0] && !ctx.isLoginUrl?.(item.actual));
		evidence.push(`Visited ${urls.map(pathOf).join(' → ')}, then back ×${expectBack.length} and forward ×1: ${seen.map(item => pathOf(item.actual)).join(', ')}.`);
		if (wrong.length) candidates.push(candidate({ detector: 'state.history_mismatch', category: 'navigation', severity: 'medium', confidence: 0.7, url: urls[0], viewport: ctx.profile.name, title: 'Back/forward lands on the wrong page', actual: wrong.map(item => `expected ${pathOf(item.expected)}, got ${pathOf(item.actual)}`).join('; '), expected: 'The browser history restores each previous page.', steps: [...urls.map(url => `Open ${url}`), 'Press Back, then Forward'], data: { key: urls.join('|') } }));
		const errors = log.pageErrors.length;
		if (errors) evidence.push(`${errors} JavaScript error(s) during history navigation (reported by the page audit).`);
	});
	return { candidates, tested: 1, evidence };
}

/** Reload and second-tab persistence, including the signed-in session. */
async function persistence(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	await withPage(ctx, url, {}, async page => {
		const before = await heading(page);
		await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
		await ctx.browser.settle(page, { quietMs: 600 });
		const afterReload = await heading(page);
		let lostOnReload = ctx.signedIn && await ctx.isSignInPage(page);
		const second = await page.context().newPage();
		await second.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
		await ctx.browser.settle(second, { quietMs: 600 });
		const inTab = await heading(second);
		let lostInTab = ctx.signedIn && await ctx.isSignInPage(second);
		await second.close().catch(() => {});
		// The session may simply have expired during the run: sign in again and repeat once
		// immediately; only a loss that repeats right after a fresh sign-in is reported.
		let confirmed = false;
		if ((lostOnReload || lostInTab) && ctx.reauthenticate && await ctx.reauthenticate(url)) {
			confirmed = true;
			evidence.push('The first check saw the sign-in page; QASE signed in again and repeated it immediately.');
			const retry = await ctx.open(url, { noReauth: true });
			try {
				await retry.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
				await ctx.browser.settle(retry.page, { quietMs: 600 });
				lostOnReload = await ctx.isSignInPage(retry.page);
				lostInTab = false;
			} finally { await retry.page.close().catch(() => {}); }
		}
		evidence.push(`${pathOf(url)}: "${before}" → after reload "${afterReload}" → in a new tab "${inTab}"${ctx.signedIn ? `; session kept: ${!lostOnReload && !lostInTab}` : ''}.`);
		// A loss is only reported when it repeats right after a fresh sign-in; without one
		// (no account, or re-sign-in limit reached) it may be ordinary expiry.
		const unconfirmed = (lostOnReload || lostInTab) && !confirmed;
		if (unconfirmed) {
			evidence.push('The sign-in page appeared, but QASE could not sign in again to confirm it, so this may be ordinary session expiry; not reported.');
			lostOnReload = lostInTab = false;
			scenario.inconclusiveReason = 'Session loss could not be confirmed after a fresh sign-in.';
		}
		if (lostOnReload || lostInTab) candidates.push(candidate({ detector: 'state.session_lost', category: 'functional', severity: 'high', confidence: 0.6, url, viewport: ctx.profile.name, title: `Signed-in session is lost on ${lostOnReload ? 'reload' : 'a new tab'}`, actual: `After ${lostOnReload ? 'reloading' : 'opening a new tab'}, the sign-in page was shown instead of "${before}".`, expected: 'A signed-in user stays signed in across reloads and tabs.', steps: [`Sign in`, `Open ${url}`, lostOnReload ? 'Reload the page' : 'Open the same URL in a new tab'], data: { key: url, harness: 'If the session also expired by time during testing, this may be expiry rather than a persistence bug.' } }));
		else if (!unconfirmed && before && afterReload && before !== afterReload) candidates.push(candidate({ detector: 'state.reload_changed', category: 'functional', severity: 'low', confidence: 0.45, url, viewport: ctx.profile.name, title: 'Reloading shows a different page', actual: `Heading "${before}" became "${afterReload}" after reload.`, expected: 'Reload shows the same page.', steps: [`Open ${url}`, 'Reload'], data: { key: url } }));
	});
	return { candidates, tested: 1, evidence };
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
	if (timeLeft(ctx)) {
		await withPage(ctx, 'about:blank', { isolated: true }, async page => {
			// Chromium throttles at the network layer; Firefox and Safari (WebKit) get the same
			// 400 ms round trip by holding every request, so the check runs in every browser.
			const mode = await throttle(page, ctx.browser.engine);
			const started = Date.now();
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
			const ms = Date.now() - started;
			evidence.push(`${mode === 'network' ? 'Slow 3G-like profile (400 ms RTT, 64 KB/s)' : 'Slow connection (400 ms added to every request)'}: ${pathOf(url)} became interactive (DOMContentLoaded) in ${(ms / 1000).toFixed(1)} s.`);
			if (ms >= 30000) candidates.push(candidate({ detector: 'network.slow_unusable', category: 'performance', severity: 'medium', confidence: 0.6, url, viewport: ctx.profile.name, title: 'Page is unusable on a slow connection', actual: `On a 400 ms / 64 KB/s connection the page needed ${(ms / 1000).toFixed(0)} s to become interactive.`, expected: 'Usable within about 15 s on a slow mobile connection.', steps: ['Throttle the network to slow 3G', `Open ${url}`], data: { key: url } }));
		});
	}
	return { candidates, tested: urls.length, evidence };
}

/** Slow-3G-like conditions: CDP throttling in Chromium, a held round trip per request elsewhere. */
export async function throttle(page, engine, { latency = 400 } = {}) {
	if (engine === 'chromium') {
		const cdp = await page.context().newCDPSession(page);
		await cdp.send('Network.emulateNetworkConditions', { offline: false, latency, downloadThroughput: 64 * 1024, uploadThroughput: 32 * 1024 });
		return 'network';
	}
	await page.route('**/*', async route => {
		await new Promise(resolve => setTimeout(resolve, latency));
		await route.fallback().catch(() => {});
	});
	return 'route';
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

/**
 * The key that moves focus through every control. Safari on macOS skips links on a
 * plain Tab unless the user turned on "Press Tab to highlight each item"; its users
 * reach links with Option+Tab, and so does QASE — otherwise every link-only page
 * would wrongly read as unreachable by keyboard in Safari runs.
 */
export function tabKey(engine, platform = process.platform) {
	return engine === 'webkit' && platform === 'darwin' ? 'Alt+Tab' : 'Tab';
}

/** JS heap after repeated in-page navigation (Chromium only). */
async function memory(ctx, scenario) {
	const url = scenario.targets[0];
	// Firefox and Safari expose no heap API to automation: the check does not exist in this
	// browser, which is not a gap in the run (run the same test in a Chrome-family browser for it).
	if (ctx.browser.engine !== 'chromium') return { candidates: [], tested: 0, evidence: [`Memory growth needs heap sampling, which only Chrome-family browsers expose; this run used ${ctx.browser.engine}.`], notApplicable: `Heap sampling is available only in Chrome-family browsers (this run: ${ctx.browser.engine}).` };
	const candidates = [];
	const evidence = [];
	await withPage(ctx, url, {}, async (page, log) => {
		const cdp = await page.context().newCDPSession(page);
		const sample = async () => { await cdp.send('HeapProfiler.collectGarbage').catch(() => {}); return (await cdp.send('Runtime.getHeapUsage').catch(() => ({ usedSize: 0 }))).usedSize; };
		const samples = [await sample()];
		const toggles = await page.locator('[aria-expanded], details > summary').count().catch(() => 0);
		for (let i = 0; i < 6 && timeLeft(ctx); i++) {
			if (toggles) for (let t = 0; t < Math.min(3, toggles); t++) await page.locator('[aria-expanded], details > summary').nth(t).click({ timeout: 1500 }).catch(() => {});
			else await ctx.browser.goto(page, url, log, { quietMs: 300 }).catch(() => {});
			samples.push(await sample());
		}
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
	const entry = new URL(ctx.origin);
	const observed = URL.canParse(ctx.observedEntryUrl) ? new URL(ctx.observedEntryUrl) : undefined;
	const alias = observed?.protocol === 'https:' && !entry.port && !observed.port &&
		(entry.hostname === 'www.' + observed.hostname || observed.hostname === 'www.' + entry.hostname);
	const origin = alias && ctx.browser?.inScope(observed.href) ? observed.origin : entry.origin;
	const robots = new URL('/robots.txt', origin);
	const declared = new Set();
	try {
		const response = await ctx.fetchImpl(robots.href, { signal: AbortSignal.timeout(6000) });
		const text = response.ok ? (await response.text()).slice(0, 50_000) : (await response.body?.cancel?.(), '');
		evidence.push(`${robots.href}: HTTP ${response.status}`);
		if (/user-agent:\s*\*[\s\S]*?\n\s*disallow:\s*\/\s*(\n|$)/i.test(text)) candidates.push(candidate({ detector: 'seo.robots_blocks_all', category: 'content', severity: 'medium', confidence: 0.6, url: robots.href, viewport: ctx.profile.name, title: 'robots.txt blocks the whole site', actual: '"Disallow: /" for all user agents.', expected: 'Only private areas are disallowed.', steps: [`Open ${robots.href}`], data: { key: '/robots.txt' } }));
		for (const match of text.matchAll(/^\s*sitemap:\s*([^\s#]+)/gim)) {
			if (URL.canParse(match[1], robots)) declared.add(new URL(match[1], robots).href);
		}
	} catch { evidence.push(`Could not verify ${robots.href}.`); }
	for (const href of (declared.size ? [...declared].slice(0, 8) : [new URL('/sitemap.xml', origin).href])) {
		const map = new URL(href);
		if (map.origin !== origin || map.username || map.password) {
			evidence.push('An external or credentialed sitemap was declared and left unverified.');
			continue;
		}
		try {
			const response = await ctx.fetchImpl(href, { signal: AbortSignal.timeout(6000), redirect: 'manual' });
			await response.body?.cancel?.();
			evidence.push(`${map.origin}${map.pathname}: HTTP ${response.status}${response.status >= 300 && response.status < 400 ? ' (redirect destination unverified)' : ''}`);
			if (declared.has(href) && response.status === 404) candidates.push(candidate({ detector: 'seo.sitemap_missing', category: 'content', severity: 'low', confidence: 0.9, url: robots.href, viewport: ctx.profile.name, title: 'Declared sitemap returns HTTP 404', actual: `robots.txt declares ${map.pathname}, which returned HTTP 404.`, expected: 'Each declared sitemap is reachable.', steps: [`Open ${robots.href}`, 'Follow its sitemap declaration.'], data: { key: map.pathname } }));
		} catch { evidence.push(`Could not verify the sitemap at ${map.pathname}.`); }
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
			const items = await page.evaluate(() => [...document.querySelectorAll('video, audio')].map(el => ({ tag: el.tagName.toLowerCase(), src: (el.currentSrc || el.src || '').slice(0, 200), captions: el.tagName === 'VIDEO' ? [...el.querySelectorAll('track')].some(t => ['captions', 'subtitles'].includes(t.kind)) : true,
				// A muted autoplaying/looping video, or one with no audio track, is decorative: it has no speech to caption.
				decorative: el.tagName === 'VIDEO' && ((el.muted && (el.autoplay || el.loop)) || el.audioTracks?.length === 0 || el.mozHasAudio === false || (!el.paused && el.currentTime > 1 && el.webkitAudioDecodedByteCount === 0)), autoplaySound: !el.paused && !el.muted && el.volume > 0, error: el.error?.code }))).catch(() => []);
			evidence.push(`${pathOf(url)}: ${items.length} media element(s).`);
			for (const [index, item] of items.entries()) {
				const base = { url, viewport: ctx.profile.name, category: 'accessibility', selector: `${item.tag}:nth-of-type(${index + 1})` };
				if (!item.captions && !item.decorative) candidates.push(candidate({ ...base, detector: 'media.no_captions', severity: 'medium', confidence: 0.75, title: 'Video has no captions', actual: `${item.src || 'A video'} has no captions or subtitles track.`, expected: 'Videos with speech have captions (WCAG 1.2.2).', steps: [`Open ${url}`], data: { key: item.src || `${url}|${index}` } }));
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

/** Search, filters, sorting and pagination through their own GET URLs. */
async function search(ctx, scenario) {
	const url = scenario.targets[0];
	const candidates = [];
	const evidence = [];
	const visits = [];
	const base = { viewport: ctx.profile.name };
	const form = await withPage(ctx, url, {}, async page => page.evaluate(() => {
		const input = document.querySelector('input[type=search], [role=search] input, input[name=q], input[name*=search i]');
		const owner = input?.form ?? document.querySelector('form[role=search], form');
		const action = owner ? new URL(owner.getAttribute('action') || location.href, location.href).href : location.href;
		const method = (owner?.getAttribute('method') || 'get').toLowerCase();
		const selects = owner ? [...owner.querySelectorAll('select[name]')].map(s => ({ name: s.name, values: [...s.options].map(o => o.value).filter(Boolean).slice(0, 4) })) : [];
		const links = sel => [...document.querySelectorAll(sel)].map(a => a.href).filter((href, i, all) => all.indexOf(href) === i).slice(0, 6);
		return { input: input?.name, action, method, selects, sorts: links('a[href*="sort="], th a[href]'), pages: links('[aria-label*=pagination i] a, .pagination a, .pager a, a[rel=next]') };
	}).catch(() => undefined));
	if (!form) return { candidates, tested: 0, evidence: ['The page could not be read.'], inconclusive: 'The page could not be read.' };
	const check = async (target, label, detector) => {
		if (!timeLeft(ctx)) return;
		await withPage(ctx, target, {}, async (page, log) => {
			const status = log.mainResponse?.status ?? 0;
			const text = await visibleText(page);
			visits.push(`${label} → HTTP ${status}`);
			if (status >= 500) candidates.push(candidate({ ...base, url: target, detector, category: 'functional', severity: 'high', confidence: 0.9, title: `${label[0].toUpperCase()}${label.slice(1)} fails with HTTP ${status}`, actual: `${pathOf(target)} answered HTTP ${status}${/error|wrong/i.test(text) ? ` ("${text.slice(0, 80).replace(/\s+/g, ' ')}")` : ''}.`, expected: 'Every reachable results view loads.', steps: [`Open ${url}`, `Use ${label}`, `Observe ${pathOf(target)}`], fix: 'Fix the server error for this query and return an empty page of results when it is past the end.', data: { key: `${detector}|${new URL(target).pathname}` } }));
			if (label.startsWith('search for a term with no matches') && status < 400 && !/no (results|matches)|nothing (found|matches)|0 (results|found|items|matches)|not find|no \w+ match/i.test(text)) candidates.push(candidate({ ...base, url: target, detector: 'search.empty_state', category: 'functional', severity: 'low', confidence: 0.45, title: 'Searching with no matches gives no feedback', actual: 'A search that matches nothing showed no "no results" message.', expected: 'An empty state explains that nothing matched.', steps: [`Open ${url}`, 'Search for a nonsense term'], data: { key: url } }));
			return text;
		});
	};
	const withParam = (base, name, value) => { const u = new URL(base); u.searchParams.set(name, value); return u.href; };
	if (form.input && form.method === 'get') {
		await check(withParam(form.action, form.input, 'a'), 'search for a common letter', 'search.server_error');
		await check(withParam(form.action, form.input, 'zzqxqxnomatch'), 'search for a term with no matches', 'search.server_error');
		await check(withParam(form.action, form.input, '%" \' ; -- 😀'), 'search with special characters', 'search.server_error');
		// Harmless markup probe: an <i> element carrying a unique token must never be rendered as markup.
		const token = `qase${Math.random().toString(36).slice(2, 8)}`;
		const probe = withParam(form.action, form.input, `"><i class="${token}">${token}</i>`);
		if (timeLeft(ctx)) await withPage(ctx, probe, {}, async page => {
			const rendered = await page.evaluate(name => Boolean(document.querySelector(`i.${name}`)), token).catch(() => false);
			visits.push(`markup probe → ${rendered ? 'rendered as HTML ✗' : 'escaped ✓'}`);
			if (rendered) candidates.push(candidate({ ...base, url: probe, detector: 'security.reflected_xss', category: 'security', severity: 'high', confidence: 0.9, title: `Search reflects input as HTML (${pathOf(form.action).split('?')[0]})`, actual: `Searching for a harmless <i> tag rendered it as a real element: the search term is inserted into the page without escaping.`, expected: 'The search term is HTML-escaped wherever it is shown.', steps: [`Open ${url}`, `Search for "><i>test</i>`, 'The text appears in italics'], fix: 'HTML-escape the search term in the results heading (and everywhere it is echoed).', data: { key: `xss|${new URL(form.action).pathname}|${form.input}` } }));
		});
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
	return { candidates, tested: visits.length, evidence };
}

/** Dark colour-scheme preference: readable text when the site adapts. */
async function darkMode(ctx, scenario, { auditPage }) {
	const candidates = [];
	const evidence = [];
	let inconclusive;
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
			inconclusive ??= result.visualGap;
			const contrast = result.candidates.filter(item => item.detector === 'page.low_contrast');
			evidence.push(`${pathOf(url)}: dark scheme active; ${contrast.length} low-contrast text group(s).`);
			for (const item of contrast) candidates.push({ ...item, detector: 'scheme.dark_low_contrast', title: `In dark mode: ${item.title}`, fingerprint: `${item.fingerprint}|dark`, steps: ['Set the system to dark mode', ...(item.steps ?? [])] });
		});
	}
	return { candidates, tested: scenario.targets.length, evidence, inconclusive };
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
		return artifactId;
	} : null;
	// Phase 07.B (migration 053): postgres scan persistence. When the run
	// store exposes the tenant-scoped repository, each completed scan is
	// ALSO persisted as qa_accessibility_scans + qa_accessibility_findings
	// rows (dedupe fingerprint per finding, comparison summary on the scan).
	// Local mode keeps the artifact path only — comparison stays honest
	// (no postgres rows, no invented present/resolved data).
	const repository = ctx.a11yRepository ?? null;
	// Phase 07.D: per-finding screenshots — capped (default 5 per run,
	// QASE_A11Y_MAX_FINDING_SHOTS bounded 0–25). One screenshot per scan
	// showing the page state the findings were observed on; every finding's
	// data.screenshotArtifactId references the artifact of its scan. Capped
	// honestly: findings beyond the cap carry no screenshot and the report
	// says so (evidence line) — never a fabricated or reused image.
	const maxFindingShots = (() => {
		const raw = Number(process.env.QASE_A11Y_MAX_FINDING_SHOTS);
		if (!Number.isFinite(raw)) return 5;
		return Math.max(0, Math.min(25, Math.floor(raw)));
	})();
	let findingShotsUsed = 0;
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
			// Phase 07.D: per-finding screenshot — one page-state shot per
			// scan while the budget lasts. Every finding of THIS scan gets
			// data.screenshotArtifactId pointing at it; the shot shows the
			// page as scanned (annotating individual elements is not possible
			// without re-render, so the scan-level shot + element selectors
			// in the report are the evidence pair). Cap + honest reason.
			let scanShotArtifactId = null;
			const scanFindings = scan.findings ?? [];
			if (ctx.save && maxFindingShots > 0 && findingShotsUsed < maxFindingShots && scanFindings.length > 0) {
				const shotBytes = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
				if (shotBytes) {
					scanShotArtifactId = await ctx.save(shotBytes, `Accessibility scan ${scan.scanId} on ${pathOf(url)}: ${scanFindings.length} finding(s) page state`);
					if (scanShotArtifactId) {
						findingShotsUsed++;
						for (const finding of scanFindings) {
							if (finding?.data) finding.data.screenshotArtifactId = scanShotArtifactId;
						}
					}
				}
			}
			if (scanFindings.length > 0 && !scanShotArtifactId) {
				evidence.push(`${scanFindings.length} a11y finding(s) on ${pathOf(url)} without a per-finding screenshot (cap ${maxFindingShots} reached or capture failed) — element selectors and DOM evidence remain in the audit record.`);
			}
			// Phase 07.B: postgres persistence (migration 053) for every
			// performed scan. Failure degrades to evidence honesty — the
			// scan still counts, it is just not stored.
			if (repository?.persistAccessibilityScan) {
				try {
					const persistedScan = await repository.persistAccessibilityScan({
						runId,
						payload: {
							scanId: scan.scanId,
							url,
							stepId: scenario.id,
							scanStatus: scan.status,
							axeVersion: scan.checks?.axe?.axeVersion ?? scan.report?.axeVersion ?? null,
							ruleTags: scan.ruleTags ?? [],
							browserEngine: scan.browserEngine ?? null,
							counts: scan.report?.counts ?? {},
							comparison: scan.comparison ?? {},
							reasons: scan.report?.reasons ?? [],
							durationMs: scan.durationMs ?? 0,
							timestamp: scan.report?.timestamp ?? new Date().toISOString(),
							findings: scan.findings ?? [],
							report: scan.report ?? null,
						},
					});
					if (persistedScan?.inserted) {
						evidence.push(`a11y scan ${scan.scanId} persisted to postgres: ${persistedScan.findings ?? 0} finding row(s), comparison ${persistedScan.comparison?.firstSeen ?? 0} first seen / ${persistedScan.comparison?.duplicates ?? 0} repeated.`);
					} else if (persistedScan?.inserted === 0) {
						evidence.push(`a11y scan ${scan.scanId} was already persisted (duplicate scanId, no second row).`);
					}
				} catch (persistError) {
					evidence.push(`a11y scan ${scan.scanId} could not be persisted to postgres: ${String(persistError?.message ?? persistError).slice(0, 160)} — findings remain in this report.`);
				}
			}
			// Phase 4 (#25127): local-mode surface. The QA executor's scans
			// were only visible as JSON artifacts + postgres rows — the local
			// a11y-analysis API read session activities/keys that nothing
			// wrote. Hook present → the scan rides the session's activity
			// stream (accessibility-analysis), projected to the fields the
			// public scan shape reads. Best effort: a reporting failure never
			// fails the scan itself.
			if (typeof ctx.onA11yScan === 'function') {
				try {
					ctx.onA11yScan({
						scanId: scan.scanId,
						url,
						stepId: scenario.id,
						scanStatus: scan.status,
						axeVersion: scan.checks?.axe?.axeVersion ?? scan.report?.axeVersion ?? null,
						ruleTags: scan.ruleTags ?? [],
						browserEngine: scan.browserEngine ?? null,
						counts: scan.report?.counts ?? {},
						comparison: scan.comparison ?? {},
						reasons: scan.report?.reasons ?? [],
						durationMs: scan.durationMs ?? 0,
						timestamp: scan.report?.timestamp ?? new Date().toISOString(),
						findings: scan.findings ?? [],
						report: { violations: scan.report?.violations ?? null },
					});
				} catch { /* best effort — the scan result stands on its own */ }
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
	const { createDomEngineOrchestrator, createSharedResults, DOM_MODULE_STATUSES } = await import('./dom/orchestrator.js');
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
