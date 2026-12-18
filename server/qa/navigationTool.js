import { allowedTool, navigationSections } from './pageTools.js';
import { candidate } from './findings.js';

// An optional exact destination supplied through "What should work?".
// A label alone is never proof that a different URL is defective.
export function navigationRequest(session, goal) {
	if (session.mode !== 'qa' || !Array.isArray(session.selectedTests) || !session.selectedTests.includes('navigation')) return;
	const onlyNavigation = /^(?:only (?:test |check )?navigation|(?:test |check )?navigation only)[.!]?$/i.test(goal);
	const scope = session.scopeSelection?.filter(id => id !== 'browser-compatibility');
	if (!onlyNavigation && session.selectedTests.length !== 1 && !(scope?.length === 1 && scope[0] === 'navigation')) return;
	if (!goal || onlyNavigation || /^(?:test |check )?navigation[.!]?$/i.test(goal)) return {};
	const match = /^(.{1,160}?)\s*(?:->|→)\s*(\/(?!\/)[^?#\s\\]*)$/.exec(goal);
	if (!match) return; // Preserve the existing free-form workflow executor.
	return { label: match[1].trim(), expected: new URL(match[2], session.targetUrl).pathname };
}

export function navigationScenarios(pages, request) {
	return pages.map((page, index) => {
		const path = new URL(page).pathname;
		return {
			id: 'navigation:' + path, unit: 'navigation', phase: 'page', page, pageRank: index, priority: 1,
			title: 'Navigation — ' + path + (request.label ? ' · ' + request.label : ' · internal links'),
			targets: [page], capabilities: ['navigation'], sideEffects: false,
			expected: [request.expected || 'Each eligible internal link reaches the intended page.'],
			evidenceRequired: ['Link label, expected path, final path and visible heading']
		};
	});
}

// Use independent destination evidence, never just a 200 or the declared href.
function corroborates(label, heading, title, path) {
	const words = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
	const name = words(label), headline = words(heading);
	if (!name || !headline) return false;
	if (name === headline) return true;
	// A news card can include a category, date and excerpt around the headline.
	if (headline.split(' ').length >= 4 && (' ' + name + ' ').includes(' ' + headline + ' ')) return true;
	const leaf = words(path.split('/').filter(Boolean).at(-1) ?? '');
	const subject = words(title.split(/\s+[|–—]\s+|:/)[0]);
	if (path === '/') return Boolean(subject && name === subject + ' home');
	// A marketing headline need not name the section. Require the full label
	// in the title AND in the last URL component, not a partial word match.
	const phrase = ' ' + name + ' ';
	return (' ' + subject + ' ').includes(phrase) && (' ' + leaf + ' ').includes(phrase);
}

export function navigationSnapshot({ runId, checkId, controls, eligible, truncated, expected, discovered = [] }) {
	const failed = controls.find(item => item.verdict === 'failed');
	const uncertain = controls.find(item => item.verdict === 'inconclusive');
	const representative = failed ?? uncertain ?? controls[0];
	const remaining = eligible - controls.length;
	const reason = remaining ? 'Navigation time limit reached. ' + remaining + ' of ' + eligible + ' links remain unchecked.'
		: truncated ? 'The link inventory was truncated.' : uncertain?.reason;
	return {
		...representative, runId, checkId, expected: expected ?? representative?.declared,
		verdict: failed ? 'failed' : remaining || truncated || uncertain ? 'inconclusive' : 'passed',
		reason, controls: controls.slice(), eligible, remaining, truncated, discoveredUrls: [...discovered]
	};
}

// Public link checks need a stable document identity. If it is missing
// or still changing, fall back to the full page readiness checks.
async function stableDestination(page, href) {
	const sample = () => page.evaluate(() => {
		const heading = document.querySelector('h1,[role=heading]');
		if (document.readyState === 'loading' || !document.title.trim() || !heading?.getClientRects().length
			|| !heading.innerText.trim() || document.querySelector('meta[http-equiv="refresh" i]')) return;
		return { identity: JSON.stringify([location.href, performance.timeOrigin, document.title, heading.innerText]),
			heading: getComputedStyle(heading).visibility === 'visible' && heading.checkVisibility?.({ opacityProperty: true })
				? heading.innerText : undefined };
	});
	try {
		if (page.url() !== href) return false;
		await page.waitForLoadState('domcontentloaded', { timeout: 1200 });
		const before = await sample();
		if (!before) return false;
		await page.waitForTimeout(550);
		const after = page.url() === href && await sample();
		return after?.identity === before.identity && { heading: before.heading && after.heading, identity: before.identity };
	} catch { return false; }
}

// A Playwright click can time out while waiting for a navigation to commit.
// Only observe the GET that was already in flight. Never issue a second
// click, a fresh request or a direct visit to the declared destination.
async function waitForArrival(page, pending, href, { deadline, signal, current }) {
	const remaining = Math.min(3000, deadline - Date.now());
	if (remaining <= 0 || signal.aborted || !current() || page.isClosed()) return false;
	return new Promise(resolve => {
		const finish = arrived => {
			clearTimeout(timer);
			page.off('response', inspect);
			page.off('framenavigated', inspect);
			page.off('request', inspect);
			page.off('requestfailed', failed);
			page.off('close', stop);
			signal.removeEventListener('abort', stop);
			resolve(arrived);
		};
		const stop = () => finish(false);
		const failed = request => { if (request === pending.request) stop(); };
		const inspect = () => {
			if (pending.ambiguous || pending.request.failure() || !current() || Date.now() >= deadline) return stop();
			if (pending.responded && page.url() === href) finish(true);
		};
		const timer = setTimeout(stop, remaining);
		page.on('response', inspect);
		page.on('framenavigated', inspect);
		page.on('request', inspect);
		page.on('requestfailed', failed);
		page.on('close', stop);
		signal.addEventListener('abort', stop, { once: true });
		inspect();
	});
}

// A scoped browser adapter. JEV sees section counts, never the user's goal or page content.
// Browser messages can contain cookies, query parameters or private page
// text. Keep only a bounded category and the last stage actually reached.
function navigationError(error) {
	const message = String(error?.message ?? '');
	if (error?.name === 'TimeoutError' || /timed?\s*out|timeout/i.test(message)) return 'timeout';
	if (/target .*closed|page closed|context .*closed/i.test(message)) return 'tab closed';
	if (/element .*detached|not attached/i.test(message)) return 'control detached';
	if (/execution context was destroyed|navigation interrupted/i.test(message)) return 'document changed';
	if (/NS_ERROR_NET_EMPTY_RESPONSE|ERR_EMPTY_RESPONSE/.test(message)) return 'empty response';
	if (/NS_ERROR|net::ERR_|connection reset/i.test(message)) return 'network error';
	return 'browser error';
}

export function navigationAdapter({ browser, save, request, isSignInPage, dialogProof, visitedLinks, deferNavigation, parallelLinks, replayTarget }) {
	async function follow(first, selection, { page, deadline, signal, current = () => true, inventory, phase }) {
		const { sourceUrl, runId, checkId } = selection;
		const unresolved = reason => ({ runId, checkId, verdict: 'inconclusive', reason });
		if (!first || page.url() !== sourceUrl || !browser.inScope(first.href)) return unresolved('The selected link changed before the click.');
		// Composite cards can include visible text hidden from the accessibility
		// tree. Match the same DOM text used by inventory, never a prefix.
		const role = page.getByRole('link');
		const link = page.locator('a[href]').nth(first.currentIndex ?? first.index).and(role);
		const source = await link.evaluate((el, expected) => {
			const matches = !el.hasAttribute('download') && !el.closest('[inert],[aria-disabled=true],[contenteditable=true]')
			&& (!el.target || el.target === '_self') && el.href === expected.href
			&& (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\s+/g, ' ') === expected.text;
			if (!matches) return;
			const visible = node => node.getClientRects().length && !node.closest('[hidden],[aria-hidden=true]')
				&& getComputedStyle(node).visibility === 'visible' && (!node.checkVisibility || node.checkVisibility({ opacityProperty: true }));
			const text = node => node && visible(node) && [...node.querySelectorAll('*')].every(visible)
				? node.innerText.trim().replace(/\s+/g, ' ') : '';
			// Listing cards can render the same headline as a heading or as
			// styled text beside a reading time. Keep the teaser local to this click.
			let heading = el.querySelector('h1,h2,h3,h4,[role=heading]');
			if (!heading && /\b\d+\s*min(?:ute)?s?\s+read\b/i.test(expected.text)) {
				heading = [...el.querySelectorAll('span')].slice(0, 40).find(node => !node.childElementCount
					&& text(node).split(/\s+/).length >= 5 && text(node.nextElementSibling).split(/\s+/).length >= 8);
			}
			const card = text(heading);
			if (!card || card.length > 140 || !expected.text.includes(card)) return {};
			const teaser = text(heading.nextElementSibling);
			return { card, teaser: teaser.length <= 400 && expected.text.includes(teaser) ? teaser : undefined };
		},
			{ href: first.href, text: first.fullLabel ?? first.label },
			{ timeout: Math.max(1, Math.min(browser.engine === 'firefox' ? 3500 : 1500, deadline - Date.now())) }).catch(() => false);
		if (!source) {
			// A late widget can insert anchors *after* the restore scan. Rebind
			// once, before dispatch only, and require unique identities on both sides.
			const active = () => current() && !signal.aborted && Date.now() < deadline && page.url() === sourceUrl;
			if (inventory && active() && !await isSignInPage(page) && !await dialogProof?.(page, checkId)) {
				const fresh = await page.evaluate(navigationSections, { inventory: true });
				const rebound = restoredAnchor(first, inventory, fresh, true);
				if (rebound && active()) {
					const result = await follow(rebound, selection, { page, deadline, signal, current, phase });
					return { ...result, currentIndex: rebound.currentIndex };
				}
			}
			return unresolved('The link changed before the click.');
		}
		const declared = new URL(first.href).pathname;
		const expected = request.expected ?? declared;
		const responses = new Map();
		const pending = {};
		const track = req => {
			if (!req.isNavigationRequest()) return;
			try {
				if (req.frame() !== page.mainFrame()) return;
				if (pending.request || req.method() !== 'GET' || req.url() !== first.href || req.redirectedFrom()) pending.ambiguous = true;
				else pending.request = req;
			} catch { pending.ambiguous = true; }
		};
		const observe = response => {
			if (!response.request().isNavigationRequest() || response.frame() !== page.mainFrame()) return;
			responses.set(response.url(), response.status());
			if (response.request() === pending.request) pending.responded = true;
			else pending.ambiguous = true;
		};
		let recovered = false, stable;
		page.on('request', track);
		page.on('response', observe);
		try {
			signal.throwIfAborted();
			if (!current() || Date.now() >= deadline || page.url() !== sourceUrl) return unresolved('The selection changed before activation.');
			try {
				phase?.('activation');
				const clickBudget = browser.engine === 'firefox' && deferNavigation ? 10000 : 5000;
				await browser.interact(() => browser.activate(link, { timeout: Math.max(1, Math.min(clickBudget, deadline - Date.now())) }));
			} catch (error) {
				if (error?.name !== 'TimeoutError' || !pending.request || pending.ambiguous
					|| !await waitForArrival(page, pending, first.href, { deadline, signal, current })) throw error;
				recovered = true;
			}
			phase?.('destination load');
			// Firefox may return from the press while its main request is
			// still pending. Observe only that request; never issue a new one.
			if (!recovered && browser.engine === 'firefox' && pending.request && !pending.ambiguous
				&& (page.url() === sourceUrl || (page.url() === first.href && !pending.responded)))
				recovered = await waitForArrival(page, pending, first.href, { deadline, signal, current });
			if (deferNavigation && responses.has(first.href)) stable = await stableDestination(page, first.href);
			if (!stable) await browser.settle(page, { quietMs: 600 });
		} finally {
			page.off('request', track);
			page.off('response', observe);
		}
		signal.throwIfAborted();
		if (!current() || (recovered && (pending.ambiguous || responses.size !== 1 || !responses.has(first.href)
			|| page.url() !== first.href || Date.now() >= deadline))) return unresolved('The late destination could not be confirmed.');
		const destination = new URL(page.url());
		if (destination.origin !== new URL(sourceUrl).origin || !browser.inScope(destination.href)
			|| destination.username || destination.password || await isSignInPage(page)) return unresolved('A sign-in or scope boundary prevented verification.');
		phase?.('destination verification');
		const actual = destination.pathname;
		if (actual === new URL(sourceUrl).pathname)
			return unresolved('The browser stayed on the source path. No new destination was confirmed. The click was not repeated.');
		const status = responses.get(destination.href.split('#')[0]);
		// A busy Firefox tab can spend more than a second resolving even a
		// visible heading. Reuse the two matching samples on the exact same
		// destination, otherwise wait for the heading without replaying the click.
		const firefox = browser.engine === 'firefox' && deferNavigation;
		const measured = firefox && destination.href === first.href && stable?.heading;
		const timeout = Math.max(1, Math.min(firefox ? 4000 : 1000, deadline - Date.now()));
		const [heading, rawTitle] = await Promise.all([
			measured || page.locator('h1:visible, [role=heading]:visible').first().innerText({ timeout }).catch(() => ''),
			page.title()
		]);
		const title = rawTitle.trim().slice(0, 200);
		if (page.url() !== destination.href) return unresolved('The destination changed during verification.');
		const observed = { runId, checkId, label: first.label, expected, actual, status, heading: heading.trim().slice(0, 160), title };
		signal.throwIfAborted();
		phase?.('evidence capture');
		const capture = () => page.screenshot({ type: 'jpeg', quality: 70,
			timeout: Math.max(1, Math.floor(Math.min(3000, deadline - Date.now()))) }).catch(() => undefined);
		let shot = await capture();
		if (!shot && firefox && !signal.aborted && current() && deadline - Date.now() > 1000 && page.url() === destination.href
			&& await page.title().catch(() => undefined) === rawTitle) shot = await capture();
		signal.throwIfAborted();
		if (!current() || page.url() !== destination.href) return unresolved('The destination changed during capture.');
		const artifactId = await save(shot, 'Navigation · ' + first.label, { checkId, controlIndex: first.index });
		const reached = status >= 200 && status < 300 && heading.trim();
		const matchesLabel = corroborates(first.fullLabel ?? first.label, heading, title, actual);
		let verdict = 'inconclusive';
		let reason;
		if (!reached) reason = 'Could not confirm a new document with a visible heading.';
		else if (parallelLinks && !artifactId) reason = 'The destination opened, but its screenshot could not be saved.';
		else if (request.expected) verdict = actual === expected ? 'passed' : 'failed';
		else if (actual !== expected || destination.search || destination.hash || responses.size > 1) reason = 'The link redirected. An explicit expected path is needed to verify this destination.';
		else if (!matchesLabel) {
			reason = 'The page heading differs from the link label. Review the destination.';
			observed.reviewable = true;
			// A visible collection of child links can corroborate a section link
			// even when the page uses an editorial headline instead of its name.
			observed.card = source.card;
			Object.assign(observed, await page.evaluate(({ label, card, teaser, observedHeading }) => {
				const prefix = location.pathname.replace(/\/?$/, '/');
				const children = new Set();
				const posts = new Set();
				for (const link of Array.from(document.links).slice(0, 400)) {
					if (link.origin !== location.origin || !link.pathname.startsWith(prefix) || link.pathname === prefix
						|| link.closest('nav,header,footer,[hidden],[inert],[aria-hidden=true],[role=navigation]')
						|| !link.getClientRects().length || getComputedStyle(link).visibility !== 'visible') continue;
					children.add(link.pathname);
					const text = link.innerText.trim();
					if (/\b\d+\s*min(?:ute)?s?\s+read\b/i.test(text) && text.split(/\s+/).length >= 7
						&& (!link.checkVisibility || link.checkVisibility({ opacityProperty: true, visibilityProperty: true }))) {
						posts.add(link.pathname);
					}
				}
				// Ignore repeated navigation chrome. Return only matching topic
				// text and a price witness, never an arbitrary block of page text.
				const visible = el => !el.closest('a,nav,footer,[role=navigation],[hidden],[inert],[aria-hidden=true]')
					&& el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
					&& (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
				const headline = [...document.querySelectorAll('h1,[role=heading]')].find(visible);
				const hero = headline?.closest('section,article,header,main') ?? headline?.parentElement;
				const normal = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
				const facts = { childLinks: children.size, articleLinks: posts.size };
				// Compare only a visible paragraph in the article containing the
				// observed headline. Never export body text or the entire teaser.
				const article = headline?.closest('article');
				if (article && card && headline.innerText.trim() === observedHeading
					&& [...headline.querySelectorAll('*')].every(visible)) facts.articleHeading = true;
				if (facts.articleHeading && teaser && normal(teaser).split(' ').length >= 8) {
					const terms = normal(card).split(' ');
					const title = ' ' + normal(headline.innerText) + ' ';
					const pairs = terms.slice(1).map((word, i) => terms[i] + ' ' + word)
						.filter(pair => pair.length >= 10 && title.includes(' ' + pair + ' '));
					const detail = [...new Set(normal(teaser).split(' '))].filter(word => word.length >= 7
						&& word.length <= 32 && !terms.includes(word) && !title.includes(' ' + word + ' '));
					for (const p of Array.from(article.querySelectorAll('p')).slice(0, 12)) {
						if (!pairs.length || detail.length < 2) break;
						if (!visible(p) || p.closest('article') !== article || p.closest('aside,[role=complementary]')
							|| p.querySelector('a,button') || ![...p.querySelectorAll('*')].every(visible)) continue;
						const body = ' ' + normal(p.innerText.slice(0, 1500)) + ' ';
						const subject = pairs.find(pair => body.includes(' ' + pair + ' '));
						const matches = detail.filter(word => body.includes(' ' + word + ' '));
						if (subject && matches.length >= 2) {
							facts.articleMatch = { subject, terms: matches.slice(0, 3) };
							break;
						}
					}
				}
				for (const el of Array.from(hero?.querySelectorAll('p,span,div,small,h2') ?? []).slice(0, 100)) {
					if (!visible(el) || [...el.children].some(child => child.textContent.trim()
						|| child.matches('a,button,[role=link],input,select,textarea'))) continue;
					const text = el.innerText.trim().replace(/\s+/g, ' ');
					if (text.length >= 4 && text.length <= 70 && normal(text).split(' ').length >= 2
						&& (' ' + normal(label) + ' ').startsWith(' ' + normal(text) + ' ')) {
						facts.topic = text;
						break;
					}
				}
				if (/\b(?:priced|pricing|prices?|costs?)\b/i.test(label)) {
					for (const el of Array.from(document.querySelectorAll('main *,section *,article *')).slice(0, 1200)) {
						if (el.childElementCount > 3 || !/\p{Sc}\s*\d/u.test(el.textContent) || !visible(el)) continue;
						const amount = el.innerText.match(/\p{Sc}\s*\d[\d,.]*/u)?.[0];
						if (amount) { facts.price = amount.slice(0, 24); break; }
					}
				}
				return facts;
			}, { label: first.label, card: source.card, teaser: source.teaser, observedHeading: observed.heading }));
			if (page.url() !== destination.href) return unresolved('The destination changed during review.');
		} else verdict = 'passed';
		return {
			...observed, verdict, artifactId, reason,
			// Ephemeral, never copied into the saved controls. Only a witnessed
			// GET with no redirect may serve as the next worker's fresh source.
			sourceIdentity: firefox && measured && artifactId && status === 200 && pending.responded
				&& !pending.ambiguous && responses.size === 1 && !destination.search && !destination.hash
				? stable.identity : undefined,
			discoveredUrls: reached && !destination.search ? [destination.href] : []
		};
	}

	// JEV prioritizes a section. One decision covers the remaining eligible
	// sections too. Page scheduling is separate from control verification.
	return async (selection, options) => {
		const { page, deadline, signal } = options;
		const { section, sourceUrl, runId, checkId } = selection;
		const inventory = await page.evaluate(navigationSections, { inventory: true, label: request.label });
		const { truncated } = inventory;
		const links = replayTarget ? inventory.links.filter(link => link.section === section) : inventory.links;
		const unresolved = reason => ({ runId, checkId, verdict: 'inconclusive', reason });
		if (replayTarget && (truncated || links.length !== 1 || links[0].href !== replayTarget))
			return unresolved('The recorded target changed before replay.');
		if (!links.some(link => link.section === section)) return unresolved('The selected links changed before the click.');
		if (request.label && new Set(links.map(link => link.href)).size > 1) return unresolved('Several links have this label and different destinations.');
		// Keep JEV's first choice, but spend a short slice on new destinations
		// before rechecking a shared header. Never credit another page's click.
		const key = link => JSON.stringify([link.section, link.fullLabel ?? link.label, link.href]);
		const rank = link => (visitedLinks?.has(key(link)) ? 2 : 0) + (link.section === section ? 0 : 1);
		links.sort((a, b) => rank(a) - rank(b));
		const first = links.findIndex(link => link.section === section);
		if (first > 0) links.unshift(...links.splice(first, 1));
		const controls = [];
		const discovered = new Set();
		const snapshot = () => navigationSnapshot({ runId, checkId, controls, eligible: links.length, truncated, expected: request.expected, discovered });
		const record = (link, result) => {
			if (result.actual) visitedLinks?.add(key(link));
			for (const url of result.discoveredUrls ?? []) discovered.add(url);
			controls.push({
				index: link.index, section: link.section, label: link.label, declared: new URL(link.href).pathname,
				...(result.currentIndex !== undefined ? { currentIndex: result.currentIndex } : {}),
				actual: result.actual, heading: result.heading, title: result.title, status: result.status, verdict: result.verdict,
				reviewable: result.reviewable, childLinks: result.childLinks, articleLinks: result.articleLinks,
				card: result.card, articleMatch: result.articleMatch, articleHeading: result.articleHeading, topic: result.topic, price: result.price,
				reason: result.reason, artifactId: result.artifactId
			});
		};
		options.onProgress?.(snapshot());
		const queue = pending => deferNavigation({ selection, pending, inventory: truncated ? undefined : links,
			snapshot, record, follow, isSignInPage, dialogProof });
		// A short page slice can expire inside the very first click. Hand
		// the unstarted inventory to the run's navigation workers instead.
		// Each worker still reloads, rebinds and verifies its own control.
		const parallel = parallelLinks && deferNavigation && !request.label && links.length > 4;
		if (parallel && deadline - Date.now() < 15000) {
			signal.throwIfAborted();
			if (page.url() === sourceUrl && Date.now() < deadline) queue(links.slice());
			return snapshot();
		}
		for (const link of links) {
			signal.throwIfAborted();
			if (Date.now() >= deadline || (controls.length && deadline - Date.now() < 1000)) break;
			let result, attempted = false, interrupted = false;
			try {
				if (controls.length && page.url() !== sourceUrl) {
					await browser.goto(page, sourceUrl, undefined, { quietMs: 300, timeoutMs: Math.min(8000, deadline - Date.now()) });
				}
				signal.throwIfAborted();
				const dialog = await dialogProof?.(page);
				if (dialog) return { ...snapshot(), outcome: dialog };
				if (parallel) queue(links.slice(1));
				attempted = true;
				result = await follow(link, selection, { ...options, inventory: truncated ? undefined : links });
			} catch (error) {
				signal.throwIfAborted();
				if (Date.now() >= deadline || (error?.name === 'TimeoutError' && deadline - Date.now() < 100)) break;
				interrupted = attempted;
				result = unresolved((attempted ? 'The link outcome could not be verified. The action was not repeated.'
					: 'The source could not be restored before the click.') + ' Cause: ' + navigationError(error) + '.');
			}
			record(link, result);
			options.onProgress?.(snapshot());
			if (parallel) break;
			// In a mixed run leave room for the other tools. Only the unclicked
			// inventory from this JEV decision can use spare execution time.
			// A failed first link must not consume the whole page budget.
			// The untouched tail still requires a fresh source and all scope checks.
			if (deferNavigation && !request.label && links.length > 4 && controls.length === 1
				&& (result.actual || interrupted || browser.engine === 'firefox')) {
				queue(links.slice(1));
				break;
			}
		}
		return snapshot();
	};
}

// A late widget may shift the anchor index. A moved link needs a unique
// full identity in both complete inventories. Duplicate labels, a changed
// href or a different page section are never a substitute for the original.
export function restoredAnchor(link, inventory, current, requireUnique = false) {
	const same = item => item.section === link.section && item.href === link.href
		&& item.label === link.label && item.fullLabel === link.fullLabel;
	const matches = current.links.filter(same);
	if (!requireUnique && matches.some(item => item.index === link.index)) return link;
	if (!inventory || current.truncated || matches.length !== 1 || inventory.filter(same).length !== 1) return;
	return { ...link, currentIndex: matches[0].index };
}

// This queue lives only for the current run. Enforce scope again after
// restoring each source, including the exact safe anchor.
export async function finishNavigation({ jobs, session, browser, signal, parallel, capacity, deadline, update, takeMore = () => true }) {
	const pending = [];
	for (let i = 0; jobs.some(job => job.pending.length > i); i++) {
		for (const job of jobs) if (job.pending[i]) pending.push([job, job.pending[i]]);
	}
	if (!pending.length || deadline <= Date.now()) return;
	const timer = AbortSignal.timeout(Math.ceil(deadline - Date.now()));
	const stop = signal ? AbortSignal.any([signal, timer]) : timer;
	// If several tabs cannot restore their sources, let a single worker
	// recover before starting more page loads. Never repeat an activation.
	let slowUntil = 0, pressureUntil = 0;
	// Only public batches offer elastic capacity. Keep ordinary drains at
	// three tabs, and leave the document-load semaphore in the browser intact.
	const workers = Math.min(capacity ? 5 : 3, parallel, pending.length);
	// Reuse a worker tab only for public, same-profile Firefox links. Each
	// control still requires a fresh source response and a fresh DOM match.
	// Drop the tab on failure, page-local state or a change in origin.
	const reuseTabs = browser.engine === 'firefox' && capacity && !browser.plan?.remote
		&& !session.qaAuth?.authorized && !session.allowTestWrites && !session.hybrid?.signedIn;
	async function worker(slot) {
		const tab = {};
		try {
			await processLinks(slot, tab);
		} finally {
			await tab.idle?.page.close().catch(() => {});
		}
	}
	async function processLinks(slot, workerTab) {
		while (pending.length && !stop.aborted && deadline - Date.now() > 1000 && takeMore()) {
			const now = Date.now();
			if ((slot && now < slowUntil) || (slot >= 2 && now < pressureUntil)
				|| (capacity && slot >= capacity())) {
				await new Promise(resolve => setTimeout(resolve, 200));
				continue;
			}
			// A previous click may already have loaded the next source. Only
			// reuse the document once, in this worker, for another authorized
			// job with the same profile. Its links still require a fresh match.
			const idle = workerTab.idle;
			const next = idle?.identity ? pending.findIndex(([job]) =>
				job.profile === idle.profile && job.selection.sourceUrl === idle.page.url()) : -1;
			const [job, link] = pending.splice(Math.max(0, next), 1)[0];
			const retrying = job.restoreRetries?.has(link);
			const { selection, check, profile } = job;
			const { sourceUrl, runId, checkId } = selection;
			const current = () => !stop.aborted && session.id === runId && check.id === checkId
				&& check.page === sourceUrl && check.unit === 'navigation' && check.state === 'inconclusive'
				&& check.navigation?.runId === runId && check.navigation.checkId === checkId
				&& allowedTool(session, check) && browser.inScope(sourceUrl) && browser.inScope(link.href);
			if (!current()) continue;
			// Claim before opening a tab. A later drain can pick up work that has
			// not started but must never replay a click whose outcome is unknown.
			const pendingIndex = job.pending.indexOf(link);
			if (pendingIndex < 0) continue;
			job.pending.splice(pendingIndex, 1);
			let page, result, dispatched = false, stage = 'source restore';
			const started = Date.now();
			const close = () => page?.close().catch(() => {});
			try {
				const tab = workerTab.idle;
				workerTab.idle = undefined;
				if (tab && tab.profile === profile && tab.origin === new URL(sourceUrl).origin && !tab.page.isClosed()) {
					page = tab.page;
				} else {
					await tab?.page.close().catch(() => {});
					({ page } = await browser.openPage(profile, reuseTabs ? { background: true } : undefined));
				}
				stop.addEventListener('abort', close, { once: true });
				if (!current()) continue;
				const restore = () => browser.goto(page, sourceUrl, undefined, { restoringLinks: true,
					restoreDeadline: capacity ? deadline : undefined,
					timeoutMs: Math.max(1, Math.min(reuseTabs ? 15000 : 10000, deadline - Date.now())) });
				let response, fresh;
				try {
					fresh = next >= 0 && page === idle.page && page.url() === sourceUrl
						&& await page.evaluate(identity => {
							const h = document.querySelector('h1,[role=heading]');
							return !window.name && !sessionStorage.length && !window.opener && h?.getClientRects().length
								&& JSON.stringify([location.href, performance.timeOrigin, document.title, h.innerText]) === identity;
						}, idle.identity).catch(() => false);
					if (!fresh) response = await restore();
				} catch (error) {
					if (retrying || !current() || !/timeout|timed out|navigation deadline|net::ERR_(?:CONNECTION_RESET|NETWORK_CHANGED|CONNECTION_CLOSED)/i.test(error.name + ' ' + error.message)
						|| deadline - Date.now() < 4000) throw error;
					slowUntil = Date.now() + 5000;
					// No control was touched. Give other links a turn and move
					// this one to the tail, even if a later drain owns the retry.
					(job.restoreRetries ??= new WeakSet()).add(link);
					job.pending.push(link);
					pending.push([job, link]);
					continue;
				}
				if (Date.now() - started > 4000) pressureUntil = Date.now() + 2500;
				if ((!fresh && !response?.ok()) || page.url() !== sourceUrl || await job.isSignInPage(page) || await job.dialogProof?.(page, checkId)) {
					result = { verdict: 'inconclusive', reason: 'The original page was unavailable, redirected or blocked.' };
				} else {
					const restoreAnchor = async () => restoredAnchor(link, job.inventory, await page.evaluate(navigationSections, { inventory: true }));
					let anchor = await restoreAnchor();
					if ((!anchor || anchor.currentIndex !== undefined) && current()) {
						await browser.settle(page, { quietMs: 300 });
						anchor = page.url() === sourceUrl && !await job.isSignInPage(page) && !await job.dialogProof?.(page, checkId) && await restoreAnchor();
					}
					dispatched = Boolean(anchor && current());
					stage = 'link validation';
					result = dispatched ? await job.follow(anchor, selection, { page, deadline, signal: stop, current, inventory: job.inventory,
						phase: value => { stage = value; } })
						: { verdict: 'inconclusive', reason: 'The original link changed before activation.' };
					if (dispatched && anchor.currentIndex !== undefined) result = { currentIndex: anchor.currentIndex, ...result };
				}
			} catch (error) {
				const cause = navigationError(error);
				if (reuseTabs && dispatched && cause === 'timeout') pressureUntil = Date.now() + 5000;
				result = { verdict: 'inconclusive', reason: (dispatched
					? 'The destination could not be verified. The click was not repeated.'
					: 'The source page could not be restored and checked before activation.')
					+ ' Stopped during ' + stage + ' (' + cause + ').' };
			} finally {
				stop.removeEventListener('abort', close);
				if (reuseTabs && result?.actual && current() && pending.length && takeMore()
					&& await page.evaluate(() => !window.name && !sessionStorage.length && !window.opener).catch(() => false)) {
					workerTab.idle = { page, profile, origin: new URL(sourceUrl).origin, identity: result.sourceIdentity };
				} else await close();
			}
			if (!current()) continue;
			job.record(link, result);
			await update(job, job.snapshot(), result);
		}
	}
	const results = await Promise.allSettled(Array.from({ length: workers }, (_, slot) => worker(slot)));
	const failed = results.find(result => result.status === 'rejected');
	if (failed) throw failed.reason;
}

export function navigationOutcome(dispatch, scenario, viewport, addCandidates) {
	if (dispatch.status !== 'dispatched') return { tested: 0, inconclusive: dispatch.reason };
	const { selection, result } = dispatch;
	const { label, actual, expected, status, heading, artifactId, verdict } = result;
	const evidence = ['JEV selected ' + selection.section + ' navigation.'];
	if (label || result.controls) {
		scenario.artifactId = artifactId;
		const { controls, eligible, remaining, truncated } = result;
		scenario.navigation = { runId: selection.runId, checkId: selection.checkId, section: selection.section, label, expected, actual, status, heading, verdict, artifactId, controls, eligible, remaining, truncated };
		if (controls) {
			const reviewed = controls.filter(item => item.verdict !== 'inconclusive').length;
			const assisted = controls.filter(item => item.intent).length;
			if (assisted) evidence.push('Reasoning model and browser evidence supported ' + assisted + ' link outcome(s).');
			if (controls.length === 1 && assisted) evidence.push(controls[0].intent.proof + ' Page title: ' + controls[0].title);
			evidence.push(controls.filter(item => item.actual).length + ' of ' + eligible + (truncated ? '+' : '') + ' links opened with a recorded destination.');
			evidence.push(reviewed + ' of ' + eligible + (truncated ? '+' : '') + ' link outcomes verified.');
		}
		const observation = 'Opened ' + actual + (status ? ' (HTTP ' + status + ')' : '') + (heading ? ' · ' + heading : '');
		if (actual) evidence.push('Clicked “' + label + '”. ' + (verdict === 'failed' ? 'Expected ' : 'Declared destination ') + expected + '.', observation);
		if (verdict === 'failed') addCandidates([candidate({
			detector: 'navigation.wrong_destination', category: 'functional', severity: 'high', confidence: 0.99,
			title: '“' + label + '” opened ' + actual + ' instead of ' + expected, url: selection.sourceUrl, viewport,
			steps: ['Open ' + new URL(selection.sourceUrl).pathname, 'Click “' + label + '” in the ' + selection.section],
			expected: 'Open ' + expected, actual: observation, evidence: evidence.join(' '), artifactId,
			data: { key: expected + '|' + actual }
		})]);
	}
	if (!label || !['passed', 'failed'].includes(verdict)) {
		const mismatch = label && heading && !result.remaining ? 'Review “' + label + '” → “' + heading + '” (' + actual + '). ' : '';
		return { tested: 0, evidence, inconclusive: mismatch + (result.reason || 'No verified destination.') };
	}
	return { tested: 1, evidence };
}
