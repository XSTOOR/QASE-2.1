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
		return JSON.stringify([location.href, performance.timeOrigin, document.title, heading.innerText]);
	});
	try {
		if (page.url() !== href) return false;
		await page.waitForLoadState('domcontentloaded', { timeout: 1200 });
		const before = await sample();
		if (!before) return false;
		await page.waitForTimeout(550);
		return page.url() === href && await sample() === before;
	} catch { return false; }
}

// A scoped browser adapter. JEV sees section counts, never the user's goal or page content.
export function navigationAdapter({ browser, save, request, isSignInPage, dialogProof, visitedLinks, deferNavigation }) {
	async function follow(first, selection, { page, deadline, signal, current = () => true }) {
		const { sourceUrl, runId, checkId } = selection;
		const unresolved = reason => ({ runId, checkId, verdict: 'inconclusive', reason });
		if (!first || page.url() !== sourceUrl || !browser.inScope(first.href)) return unresolved('The selected link changed before the click.');
		// Composite cards can include visible text hidden from the accessibility
		// tree. Match the same DOM text used by inventory, never a prefix.
		const role = page.getByRole('link');
		const link = page.locator('a[href]').nth(first.index).and(role);
		const source = await link.evaluate((el, expected) => {
			const matches = !el.hasAttribute('download') && !el.closest('[inert],[aria-disabled=true],[contenteditable=true]')
			&& (!el.target || el.target === '_self') && el.href === expected.href
			&& (el.getAttribute('aria-label') || el.innerText || '').trim().replace(/\s+/g, ' ') === expected.text;
			if (!matches) return;
			const heading = el.querySelector('h1,h2,h3,h4,[role=heading]');
			const card = heading?.getClientRects().length && getComputedStyle(heading).visibility === 'visible'
				? heading.innerText.trim().replace(/\s+/g, ' ') : '';
			return { card: card && card.length <= 140 && expected.text.includes(card) ? card : undefined };
		},
			{ href: first.href, text: first.fullLabel ?? first.label }, { timeout: 1500 }).catch(() => false);
		if (!source) return unresolved('The link changed before the click.');
		const declared = new URL(first.href).pathname;
		const expected = request.expected ?? declared;
		const responses = new Map();
		const observe = response => {
			if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) responses.set(response.url(), response.status());
		};
		page.on('response', observe);
		try {
			signal.throwIfAborted();
			if (!current() || page.url() !== sourceUrl) return unresolved('The selection changed before activation.');
			await browser.interact(() => browser.activate(link, { timeout: Math.max(1, Math.min(5000, deadline - Date.now())) }));
			if (!deferNavigation || !responses.has(first.href) || !await stableDestination(page, first.href))
				await browser.settle(page, { quietMs: 600 });
		} finally { page.off('response', observe); }
		signal.throwIfAborted();
		const destination = new URL(page.url());
		if (destination.origin !== new URL(sourceUrl).origin || !browser.inScope(destination.href)
			|| destination.username || destination.password || await isSignInPage(page)) return unresolved('A sign-in or scope boundary prevented verification.');
		const actual = destination.pathname;
		const status = responses.get(destination.href.split('#')[0]);
		const heading = await page.locator('h1:visible, [role=heading]:visible').first().innerText({ timeout: 1000 }).catch(() => '');
		const title = (await page.title()).trim().slice(0, 200);
		if (page.url() !== destination.href) return unresolved('The destination changed during verification.');
		const observed = { runId, checkId, label: first.label, expected, actual, status, heading: heading.trim().slice(0, 160), title };
		signal.throwIfAborted();
		const shot = await page.screenshot({ type: 'jpeg', quality: 70, timeout: 3000 }).catch(() => undefined);
		signal.throwIfAborted();
		if (page.url() !== destination.href) return unresolved('The destination changed during capture.');
		const artifactId = await save(shot, 'Navigation · ' + first.label, { checkId, controlIndex: first.index });
		const reached = actual !== new URL(sourceUrl).pathname && status >= 200 && status < 300 && heading.trim();
		const matchesLabel = corroborates(first.fullLabel ?? first.label, heading, title, actual);
		let verdict = 'inconclusive';
		let reason;
		if (!reached) reason = 'Could not confirm a new document with a visible heading.';
		else if (request.expected) verdict = actual === expected ? 'passed' : 'failed';
		else if (actual !== expected || destination.search || destination.hash || responses.size > 1) reason = 'The link redirected. An explicit expected path is needed to verify this destination.';
		else if (!matchesLabel) {
			reason = 'The page heading differs from the link label. Review the destination.';
			observed.reviewable = true;
			// A visible collection of child links can corroborate a section link
			// even when the page uses an editorial headline instead of its name.
			observed.card = source.card;
			Object.assign(observed, await page.evaluate(label => {
				const prefix = location.pathname.replace(/\/?$/, '/');
				const children = new Set();
				for (const link of Array.from(document.links).slice(0, 400)) {
					if (link.origin === location.origin && link.pathname.startsWith(prefix) && link.pathname !== prefix
						&& !link.closest('nav,header,footer,[hidden],[inert]') && link.getClientRects().length
						&& getComputedStyle(link).visibility === 'visible') children.add(link.pathname);
				}
				// Ignore repeated navigation chrome. Return only matching topic
				// text and a price witness, never an arbitrary block of page text.
				const visible = el => !el.closest('a,nav,footer,[role=navigation],[hidden],[inert],[aria-hidden=true]')
					&& el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
					&& (!el.checkVisibility || el.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
				const headline = [...document.querySelectorAll('h1,[role=heading]')].find(visible);
				const hero = headline?.closest('section,article,header,main') ?? headline?.parentElement;
				const normal = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
				const facts = { childLinks: children.size };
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
			}, first.label));
			if (page.url() !== destination.href) return unresolved('The destination changed during review.');
		} else verdict = 'passed';
		return {
			...observed, verdict, artifactId, reason,
			discoveredUrls: reached && !destination.search ? [destination.href] : []
		};
	}

	// JEV prioritizes a section. One decision covers the remaining eligible
	// sections too. Page scheduling is separate from control verification.
	return async (selection, options) => {
		const { page, deadline, signal } = options;
		const { section, sourceUrl, runId, checkId } = selection;
		const { links, truncated } = await page.evaluate(navigationSections, { inventory: true, label: request.label });
		const unresolved = reason => ({ runId, checkId, verdict: 'inconclusive', reason });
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
				actual: result.actual, heading: result.heading, title: result.title, status: result.status, verdict: result.verdict,
				reviewable: result.reviewable, childLinks: result.childLinks,
				card: result.card, topic: result.topic, price: result.price,
				reason: result.reason, artifactId: result.artifactId
			});
		};
		options.onProgress?.(snapshot());
		for (const link of links) {
			signal.throwIfAborted();
			if (Date.now() >= deadline || (controls.length && deadline - Date.now() < 1000)) break;
			let result;
			try {
				if (controls.length && page.url() !== sourceUrl) {
					await browser.goto(page, sourceUrl, undefined, { quietMs: 300, timeoutMs: Math.min(8000, deadline - Date.now()) });
				}
				signal.throwIfAborted();
				const dialog = await dialogProof?.(page);
				if (dialog) return { ...snapshot(), outcome: dialog };
				result = await follow(link, selection, options);
			} catch (error) {
				signal.throwIfAborted();
				if (Date.now() >= deadline || (error?.name === 'TimeoutError' && deadline - Date.now() < 100)) break;
				result = unresolved('Could not restore the source or activate this link.');
			}
			record(link, result);
			options.onProgress?.(snapshot());
			// In a mixed run leave room for the other tools. Only the unclicked
			// inventory from this JEV decision can use spare execution time.
			if (deferNavigation && !request.label && links.length > 4 && controls.length === 1 && result.actual) {
				deferNavigation({ selection, pending: links.slice(1), snapshot, record, follow, isSignInPage, dialogProof });
				break;
			}
		}
		return snapshot();
	};
}

// This queue lives only for the current run. Enforce scope again after
// restoring each source, including the exact safe anchor at the original index.
export async function finishNavigation({ jobs, session, browser, signal, parallel, deadline, update }) {
	const pending = [];
	for (let i = 0; jobs.some(job => job.pending.length > i); i++) {
		for (const job of jobs) if (job.pending[i]) pending.push([job, job.pending[i]]);
	}
	if (!pending.length || deadline <= Date.now()) return;
	const timer = AbortSignal.timeout(Math.ceil(deadline - Date.now()));
	const stop = signal ? AbortSignal.any([signal, timer]) : timer;
	async function worker() {
		while (pending.length && !stop.aborted && deadline - Date.now() > 1000) {
			const [job, link] = pending.shift();
			const { selection, check, profile } = job;
			const { sourceUrl, runId, checkId } = selection;
			const current = () => !stop.aborted && session.id === runId && check.id === checkId
				&& check.page === sourceUrl && check.unit === 'navigation' && check.state === 'inconclusive'
				&& check.navigation?.runId === runId && check.navigation.checkId === checkId
				&& allowedTool(session, check) && browser.inScope(sourceUrl) && browser.inScope(link.href);
			if (!current()) continue;
			let page, result;
			const close = () => page?.close().catch(() => {});
			try {
				({ page } = await browser.openPage(profile));
				stop.addEventListener('abort', close, { once: true });
				if (!current()) continue;
				const response = await browser.goto(page, sourceUrl, undefined, { restoringLinks: true, timeoutMs: Math.min(10000, deadline - Date.now()) });
				if (!response?.ok() || page.url() !== sourceUrl || await job.isSignInPage(page) || await job.dialogProof?.(page, checkId)) {
					result = { verdict: 'inconclusive', reason: 'The original page was unavailable, redirected or blocked.' };
				} else {
					const matches = async () => (await page.evaluate(navigationSections, { section: link.section }))
						.some(item => item.index === link.index && item.href === link.href && item.label === link.label && item.fullLabel === link.fullLabel);
					let same = await matches();
					if (!same && current()) {
						await browser.settle(page, { quietMs: 300 });
						same = page.url() === sourceUrl && !await job.isSignInPage(page) && !await job.dialogProof?.(page, checkId) && await matches();
					}
					result = same ? await job.follow(link, selection, { page, deadline, signal: stop, current })
						: { verdict: 'inconclusive', reason: 'The original link changed before activation.' };
				}
			} catch {
				result = { verdict: 'inconclusive', reason: 'Could not restore the source or activate this link.' };
			} finally {
				stop.removeEventListener('abort', close);
				await close();
			}
			if (!current()) continue;
			job.record(link, result);
			await update(job, job.snapshot(), result);
		}
	}
	await Promise.all(Array.from({ length: Math.min(3, parallel, pending.length) }, worker));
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
