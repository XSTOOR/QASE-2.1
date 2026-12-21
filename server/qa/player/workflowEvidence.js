const HEADING_EXPECTATION = /(?:^|\s)Visible heading: ["“]([^"”\r\n]{1,200})["”]\.?$/i;

const VERIFY_HEADING = /(?:[.!]\s+|\s*,?\s+and\s+)(?:verify|confirm|check)\s+(.+?)\s*[.!]?$/i;
const NAMED_HEADING = /^(?:that\s+)?(?:the\s+)?(.+?)\s+heading(?:\s+is\s+visible)?$/i;
const HEADING_EQUALS = /^(?:that\s+)?(?:the\s+)?(?:visible\s+)?heading\s+(?:is|reads|says)\s+(.+?)(?:\s+is\s+visible)?$/i;
const QUOTED_HEADING = /^(?:"([^"\r\n]{1,200})"|“([^”\r\n]{1,200})”|'([^'\r\n]{1,200})'|‘([^’\r\n]{1,200})’)$/;
const UNSPECIFIED_HEADING = /^(?:a|an|any|the|a .+|an .+|any .+|the .+|visible|correct|expected|page|main|appropriate|matching|new|same|first|next)(?:\s+(?:heading|text|title|one))?$/i;

function naturalHeading(text) {
	const equality = HEADING_EQUALS.exec(text);
	const named = (equality ?? NAMED_HEADING.exec(text))?.[1]?.trim();
	if (!named) return undefined;
	const quoted = QUOTED_HEADING.exec(named);
	if (quoted) return quoted.slice(1).find(value => value !== undefined)?.trim();
	// In “the About heading”, a name must be distinguishable from a description.
	if (!equality && !/^\p{Lu}/u.test(named)) return undefined;
	if (UNSPECIFIED_HEADING.test(named) || /\s+(?:or|and|contains|matches)\s+/i.test(named)) return undefined;
	return /^[\p{L}\p{N}][\p{L}\p{N} &'’–-]{0,199}$/u.test(named) ? named : undefined;
}

/** The same explicit heading expectation can come from a saved case or the launcher. */
export function playerJourneyRequest(goal, expected) {
	if (!goal || expected != null) return { goal, expected };
	const request = goal.trim();
	const explicit = HEADING_EXPECTATION.exec(request);
	if (explicit?.index > 0) return { goal: request.slice(0, explicit.index).trim(), expected: explicit[0].trim() };
	const verification = VERIFY_HEADING.exec(request);
	const heading = verification && naturalHeading(verification[1]);
	const action = verification && request.slice(0, verification.index).trim();
	if (!heading || !action) return { goal, expected };
	return { goal: action, expected: `Visible heading: “${heading}”` };
}

export function journeyHeading(expected) {
	const assertion = HEADING_EXPECTATION.exec(String(expected ?? '').trim());
	return assertion?.index === 0 ? assertion[1] : naturalHeading(String(expected ?? '').trim().replace(/[.!]$/, ''));
}

/** Only an explicit, machine-checkable expectation can verify a free-form journey. */
export async function observeJourneyOutcome({ expected, saving, finalUrl, steps, blockedWrites, allowWrites, browser, profile, save, signal, deadline = Infinity }) {
	const evidence = [];
	if (saving && !allowWrites && blockedWrites) return { evidence, outcome: 'blocked', reason: 'The browser blocked the save because test writes are disabled.' };
	const gap = reason => ({ evidence, outcome: 'inconclusive', reason });
	if (!steps) return gap('No journey action was recorded.');
	if (saving) return gap('The free-form journey has no configured receipt or persistence check.');
	const heading = journeyHeading(expected);
	if (!heading) return gap('QASE recorded the actions, but the journey did not specify an outcome it can verify.');
	const ended = () => signal?.aborted || Date.now() >= deadline;
	const timeout = limit => Math.max(1, Math.min(limit, deadline - Date.now()));
	if (!finalUrl || !browser.inScope(finalUrl) || ended()) return gap('The final page was unavailable for verification.');
	evidence.push(`Expected the heading “${heading}” after reopening ${new URL(finalUrl).pathname}.`);
	let page;
	let pending = 'reopen the final page';
	try {
		let log;
		({ page, log } = await browser.openPage(profile, { isolated: true }));
		const response = await browser.goto(page, finalUrl, log, { timeoutMs: timeout(20000), restoringLinks: true });
		if (!response?.ok() || page.url() !== finalUrl) return gap('The final page could not be reopened at the observed URL.');
		evidence.push(`Reopened ${new URL(finalUrl).pathname} and received HTTP ${response.status()}.`);
		pending = `verify the expected heading “${heading}”`;
		const match = page.getByRole('heading', { name: heading, exact: true }).filter({ visible: true }).first();
		await match.waitFor({ state: 'visible', timeout: timeout(8000) });
		if (ended()) return gap('The run ended before the matching heading could be saved.');
		pending = 'save the matching heading as browser evidence';
		await match.scrollIntoViewIfNeeded({ timeout: timeout(2000) });
		const image = await page.screenshot({ type: 'jpeg', quality: 60, timeout: timeout(2000) }).catch(() => undefined);
		const artifactId = image && await save(image, 'Journey outcome after reopening');
		if (!artifactId || ended() || page.url() !== finalUrl || !await match.isVisible()) return gap('The matching heading could not be saved with stable browser evidence.');
		evidence.push(`Expected visible heading “${heading}”. Observed the same heading in the fresh tab.`);
		return { evidence, outcome: 'passed', completed: true, artifactId };
	} catch (error) {
		return gap(`QASE could not ${pending}${error?.name === 'TimeoutError' ? ' within the time limit' : ''}.`);
	} finally {
		await page?.close().catch(() => {});
	}
}
