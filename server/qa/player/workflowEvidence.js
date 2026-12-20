/** Only an explicit, machine-checkable expectation can verify a free-form journey. */
export async function observeJourneyOutcome({ expected, saving, finalUrl, steps, blockedWrites, allowWrites, browser, profile, save, signal }) {
	const evidence = [];
	if (saving && !allowWrites && blockedWrites) return { evidence, outcome: 'blocked', reason: 'The browser blocked the save because test writes are disabled.' };
	const gap = reason => ({ evidence, outcome: 'inconclusive', reason });
	if (!steps) return gap('No journey action was recorded.');
	if (saving) return gap('The free-form journey has no configured receipt or persistence check.');
	const heading = /^Visible heading: ["“]([^"”\r\n]{1,200})["”]$/i.exec(String(expected ?? '').trim())?.[1];
	if (!heading) return gap('No explicit, testable outcome was supplied for this journey.');
	if (!finalUrl || !browser.inScope(finalUrl) || signal?.aborted) return gap('The final page was unavailable for verification.');
	const { page, log } = await browser.openPage(profile, { isolated: true });
	try {
		const response = await browser.goto(page, finalUrl, log, { timeoutMs: 8000 });
		if (!response?.ok() || page.url() !== finalUrl) return gap('The final page could not be reopened at the observed URL.');
		evidence.push(`Reopened ${new URL(finalUrl).pathname} and received HTTP ${response.status()}.`);
		const match = page.getByRole('heading', { name: heading, exact: true }).first();
		if (!await match.isVisible() || signal?.aborted) return gap(`The expected heading “${heading}” was not verified after reopening the page.`);
		const image = await page.screenshot({ type: 'jpeg', quality: 60, timeout: 2000 }).catch(() => undefined);
		const artifactId = image && await save(image, 'Journey outcome after reopening');
		if (!artifactId || signal?.aborted || page.url() !== finalUrl) return gap('The matching heading could not be saved with stable browser evidence.');
		evidence.push(`Expected visible heading “${heading}”. Observed the same heading in the fresh tab.`);
		return { evidence, outcome: 'passed', completed: true, artifactId };
	} finally {
		await page.close().catch(() => {});
	}
}
