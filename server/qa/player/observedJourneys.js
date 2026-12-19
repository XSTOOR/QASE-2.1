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
			source, destination: link.url, label: link.label, heading: destination.heading,
			goal: `Follow “${link.label}” and see “${destination.heading}”`
		});
	}
	return journeys;
}

export async function followObservedJourney({ browser, profile, journey, deadline, stopped, save }) {
	const gap = reason => ({ steps: 0, outcome: 'inconclusive', reason, evidence: [] });
	if (!browser.inScope(journey.source) || !browser.inScope(journey.destination) || stopped()) {
		return gap('The source or destination is unavailable for this run.');
	}
	let page;
	let steps = 0;
	try {
		let log;
		({ page, log } = await browser.openPage(profile, { isolated: true }));
		const timeout = () => Math.max(1, Math.min(8000, deadline - Date.now()));
		const response = await browser.goto(page, journey.source, log, { timeoutMs: timeout() });
		if (!response?.ok() || page.url() !== journey.source || stopped() || Date.now() >= deadline) {
			return gap('The observed source page could not be opened.');
		}
		const link = page.getByRole('link', { name: journey.label, exact: true });
		if (await link.count() !== 1 || await link.evaluate(el =>
			el.tagName !== 'A' || el.hasAttribute('download') || (el.target && el.target !== '_self') ? null : el.href) !== journey.destination) {
			return gap('The original link could not be identified on the source page.');
		}
		if (stopped() || Date.now() >= deadline) return gap('The run ended before the link could be clicked.');
		await browser.interact(() => browser.activate(link, { timeout: timeout() }, page));
		steps = 1;
		await page.waitForURL(journey.destination, { waitUntil: 'domcontentloaded', timeout: timeout() });
		await page.getByRole('heading', { name: journey.heading, exact: true }).first().waitFor({ state: 'visible', timeout: timeout() });
		if (page.url() !== journey.destination) return { ...gap('The page changed before arrival could be verified.'), steps };
		const screenshot = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 2000 }).catch(() => undefined);
		return { steps, outcome: 'passed', evidence: [`Followed “${journey.label}” and observed “${journey.heading}” at ${new URL(journey.destination).pathname}.`],
			artifactId: screenshot && await save(screenshot, 'Observed journey destination') };
	} catch {
		return { ...gap('The browser did not confirm the expected destination and heading.'), steps };
	} finally {
		await page?.close().catch(() => {});
	}
}
