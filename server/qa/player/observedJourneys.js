function uniqueDestination(link, source) {
	try {
		const url = new URL(link.url);
		return url.origin === new URL(source).origin && url.href !== source
			&& !url.search && !url.hash && !url.username && !url.password
			&& !/\b(?:log[ -]?out|sign[ -]?(?:in|out|up)|logout|delete|remove|unsubscribe|cancel|pay|buy|checkout|reset|credentials?)\b/i.test(`${url.pathname} ${link.label}`);
	} catch {
		return false;
	}
}

/** A small set of read-only journeys, grounded in the entry page and destinations already audited. */
export function observedJourneys({ source, links, pages, limit }) {
	const byUrl = new Map(pages.filter(page => page.status === 200 && page.heading && !page.login && !page.unopened)
		.map(page => [page.url, page]));
	const seen = new Set();
	const journeys = [];
	for (const link of links) {
		if (journeys.length >= limit) break;
		const destination = byUrl.get(link.url);
		if (!destination || seen.has(link.url) || !link.label || !uniqueDestination(link, source)) continue;
		seen.add(link.url);
		journeys.push({
			source, destination: link.url, label: link.label, region: link.region, heading: destination.heading,
			goal: `Follow “${link.label}” and see “${destination.heading}”`
		});
	}
	return journeys;
}

async function originalLink(page, { label, destination, region }) {
	const handles = await page.getByRole('link', { name: label, exact: true }).filter({ visible: true }).elementHandles();
	const matches = [];
	for (const handle of handles) {
		const match = await handle.evaluate((element, expected) => {
			const section = element.closest('header, [role=banner]') ? 'header'
				: element.closest('footer, [role=contentinfo]') ? 'footer'
					: element.closest('nav, [role=navigation]') ? 'nav' : 'body';
			return element.isConnected && element.tagName === 'A' && !element.hasAttribute('download')
				&& (!element.target || element.target === '_self') && element.href === expected.destination
				&& (!expected.region || section === expected.region);
		}, { destination, region });
		if (match) matches.push(handle);
	}
	return matches;
}

export async function followObservedJourney({ browser, profile, journey, deadline, stopped, save }) {
	const evidence = [];
	let steps = 0;
	const gap = reason => ({ steps, outcome: 'inconclusive', reason, evidence });
	const ended = () => stopped() || Date.now() >= deadline;
	if (!browser.inScope(journey.source) || !browser.inScope(journey.destination) || ended()) {
		return gap('The source or destination is unavailable for this run.');
	}
	const expectedPath = new URL(journey.destination).pathname;
	const description = journey.region ? `${journey.region} link` : 'link';
	evidence.push(`Expected the ${description} “${journey.label}” to open ${expectedPath} and show “${journey.heading}”.`);
	let page;
	let isolated;
	let pending = 'open the observed source page';
	try {
		let log;
		({ page, log } = await browser.openPage(profile, { isolated: true }));
		isolated = page.context();
		const timeout = (limit = 8000) => Math.max(1, Math.min(limit, deadline - Date.now()));
		const response = await browser.goto(page, journey.source, log, { timeoutMs: timeout(20000), restoringLinks: true });
		if (!response?.ok() || page.url() !== journey.source) {
			return gap(response ? `The source did not reopen at the expected address with a successful response (HTTP ${response.status()}).`
				: 'The observed source page returned no browser response.');
		}
		evidence.push(`Opened the source ${new URL(journey.source).pathname} (HTTP ${response.status()}).`);
		if (ended()) return gap('The run ended after opening the source and before clicking the link.');

		pending = 'identify the original link';
		const matches = await originalLink(page, journey);
		if (matches.length !== 1) return gap(`Could not identify a unique original ${description} for “${journey.label}” with destination ${expectedPath} (found ${matches.length}).`);
		if (ended() || page.url() !== journey.source) return gap('The run or source page changed before the link could be clicked.');
		evidence.push(`Identified the original ${description} “${journey.label}” pointing to ${expectedPath}.`);

		pending = 'activate the original link';
		// Observe only this click's main document. A refused beacon cannot prove
		// a visit, and a matching error page must never earn a pass.
		let document;
		page.on('response', response => {
			const request = response.request();
			if (request.isNavigationRequest() && response.frame() === page.mainFrame()) {
				document = { method: request.method(), status: response.status(), url: response.url() };
			}
		});
		const blockedBefore = browser.blockedNavigations(page);
		const writes = browser.blocked(page).write_blocked;
		await browser.interact(async () => {
			await browser.activate(matches[0], { timeout: timeout(), noWaitAfter: true }, page);
			steps = 1;
			evidence.push(`Activated “${journey.label}”.`);
			pending = 'confirm the expected destination';
			await page.waitForURL(url => url.href !== journey.source, { waitUntil: 'commit', timeout: timeout(15000) });
		});
		const blocked = () => browser.blockedNavigations(page) !== blockedBefore;
		const verifiedDocument = () => document?.method === 'GET' && document.status >= 200
			&& document.status < 300 && document.url === journey.destination;
		if (blocked() || page.url() !== journey.destination) return gap('Navigation was blocked or reached another destination.');
		if (document && !verifiedDocument()) return gap('The destination did not return a successful GET (HTTP ' + document.status + ').');
		await page.waitForLoadState('domcontentloaded', { timeout: timeout(3500) }).catch(error => {
			if (error.name !== 'TimeoutError') throw error;
		});
		evidence.push(`Arrived at ${expectedPath}.`);
		if (ended() || page.url() !== journey.destination) return gap('The run or page changed before the destination heading could be verified.');

		const visibleHeading = page.getByRole('heading', { name: journey.heading, exact: true }).filter({ visible: true }).first();
		const matched = await visibleHeading.waitFor({ state: 'visible', timeout: timeout() }).then(() => true, () => false);
		if (!matched) {
			if (page.url() === journey.destination) {
				const headings = await page.getByRole('heading').filter({ visible: true }).allTextContents().catch(() => []);
				const observed = headings.map(text => text.replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 3);
				evidence.push(observed.length ? `Observed visible headings: ${observed.map(text => `“${text}”`).join(', ')}.` : 'No visible heading was recorded.');
			}
			return gap('The expected heading could not be verified on the destination page.');
		}

		pending = 'save the destination evidence image';
		await visibleHeading.scrollIntoViewIfNeeded({ timeout: timeout(2000) });
		const screenshot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: Math.min(2000, timeout()) }).catch(() => undefined);
		const artifactId = screenshot && await save(screenshot, 'Observed journey destination');
		const refused = browser.blocked(page).write_blocked - writes;
		if (blocked() || ((document || refused) && !verifiedDocument())) return gap('A blocked request or changed document prevented verification.');
		if (refused) evidence.push('Blocked background writes: ' + refused + '. Verified a fresh destination GET.');
		if (!artifactId || ended() || page.url() !== journey.destination || !await visibleHeading.isVisible()) {
			return gap('The matching destination and heading could not be saved with a stable evidence image.');
		}
		evidence.push(`Followed “${journey.label}” and observed “${journey.heading}” at ${expectedPath}.`);
		return { steps, outcome: 'passed', evidence, artifactId };
	} catch (error) {
		if (page?.url() === 'about:blank') evidence.push('No source document opened in the browser.');
		else if (page && browser.inScope(page.url())) evidence.push(`Last observed address: ${new URL(page.url()).pathname}.`);
		return gap(ended() ? `The run ended before QASE could ${pending}.`
			: `QASE could not ${pending}${error?.name === 'TimeoutError' ? ' within the time limit' : ''}.`);
	} finally {
		await isolated?.close().catch(() => {});
	}
}
