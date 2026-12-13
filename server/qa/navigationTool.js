import { navigationSections } from './pageTools.js';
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

// A scoped browser adapter. JEV sees section counts, never the user's goal or page content.
export function navigationAdapter({ browser, save, request, isSignInPage, dialogProof }) {
	async function follow(first, selection, { page, deadline, signal }) {
		const { sourceUrl, runId, checkId } = selection;
		const unresolved = reason => ({ runId, checkId, verdict: 'inconclusive', reason });
		if (!first || page.url() !== sourceUrl || !browser.inScope(first.href)) return unresolved('The selected link changed before the click.');
		const link = page.locator('a[href]').nth(first.index).and(page.getByRole('link', { name: first.label, exact: true }));
		if (await link.evaluate(el => el.href, undefined, { timeout: 1500 }).catch(() => null) !== first.href) return unresolved('The link changed before the click.');
		const declared = new URL(first.href).pathname;
		const expected = request.expected ?? declared;
		const responses = new Map();
		const observe = response => {
			if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) responses.set(response.url(), response.status());
		};
		page.on('response', observe);
		try {
			signal.throwIfAborted();
			await browser.interact(() => browser.activate(link, { timeout: Math.max(1, Math.min(5000, deadline - Date.now())) }));
			await browser.settle(page, { quietMs: 600 });
		} finally { page.off('response', observe); }
		signal.throwIfAborted();
		const destination = new URL(page.url());
		if (destination.origin !== new URL(sourceUrl).origin || !browser.inScope(destination.href)
			|| destination.username || destination.password || await isSignInPage(page)) return unresolved('A sign-in or scope boundary prevented verification.');
		const actual = destination.pathname;
		const status = responses.get(destination.href.split('#')[0]);
		const heading = await page.locator('h1:visible, [role=heading]:visible').first().innerText({ timeout: 1000 }).catch(() => '');
		const observed = { runId, checkId, label: first.label, expected, actual, status, heading: heading.trim().slice(0, 160) };
		const artifactId = await save(await page.screenshot({ type: 'jpeg', quality: 70, timeout: 3000 }).catch(() => undefined),
			'Navigation · ' + first.label, { checkId, controlIndex: first.index });
		const reached = actual !== new URL(sourceUrl).pathname && status >= 200 && status < 300 && heading.trim();
		// Without an owner expectation, a link whose href is itself wrong can
		// still return 200. Require the visible heading to corroborate the label.
		const matchesLabel = heading.trim().replace(/\s+/g, ' ').toLowerCase() === first.label.toLowerCase();
		let verdict = 'inconclusive';
		let reason;
		if (!reached) reason = 'Could not confirm a new document with a visible heading.';
		else if (request.expected) verdict = actual === expected ? 'passed' : 'failed';
		else if (actual !== expected) reason = 'The link redirected. An explicit expected path is needed to verify this destination.';
		else if (!matchesLabel) reason = 'The page heading differs from the link label. Review the destination.';
		else verdict = 'passed';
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
		links.sort((a, b) => Number(b.section === section) - Number(a.section === section));
		const controls = [];
		const discovered = new Set();
		for (const link of links) {
			signal.throwIfAborted();
			if (Date.now() >= deadline) break;
			let result;
			try {
				if (controls.length && page.url() !== sourceUrl) {
					await browser.goto(page, sourceUrl, undefined, { quietMs: 300, timeoutMs: Math.min(8000, deadline - Date.now()) });
				}
				const dialog = await dialogProof?.(page);
				if (dialog) return { runId, checkId, outcome: dialog };
				result = await follow(link, selection, options);
			} catch {
				signal.throwIfAborted();
				result = unresolved('Could not restore the source or activate this link.');
			}
			for (const url of result.discoveredUrls ?? []) discovered.add(url);
			controls.push({
				index: link.index, section: link.section, label: link.label, declared: new URL(link.href).pathname,
				actual: result.actual, heading: result.heading, status: result.status, verdict: result.verdict,
				reason: result.reason, artifactId: result.artifactId
			});
		}
		const failed = controls.find(item => item.verdict === 'failed');
		const uncertain = controls.find(item => item.verdict === 'inconclusive');
		const representative = failed ?? uncertain ?? controls[0];
		const incomplete = truncated || controls.length !== links.length;
		return {
			...representative, runId, checkId, expected: request.expected ?? representative?.declared,
			verdict: failed ? 'failed' : incomplete || uncertain ? 'inconclusive' : 'passed',
			reason: incomplete ? 'The link inventory or execution limit was reached.' : uncertain?.reason,
			controls, eligible: links.length, truncated, discoveredUrls: [...discovered]
		};
	};
}

export function navigationOutcome(dispatch, scenario, viewport, addCandidates) {
	if (dispatch.status !== 'dispatched') return { tested: 0, inconclusive: dispatch.reason };
	const { selection, result } = dispatch;
	const { label, actual, expected, status, heading, artifactId, verdict } = result;
	const evidence = ['JEV selected ' + selection.section + ' navigation.'];
	if (label) {
		scenario.artifactId = artifactId;
		const { controls, eligible, truncated } = result;
		scenario.navigation = { runId: selection.runId, checkId: selection.checkId, section: selection.section, label, expected, actual, status, heading, verdict, artifactId, controls, eligible, truncated };
		if (controls) {
			const reviewed = controls.filter(item => item.verdict !== 'inconclusive').length;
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
		const mismatch = label && heading ? 'Review “' + label + '” → “' + heading + '” (' + actual + '). ' : '';
		return { tested: 0, evidence, inconclusive: mismatch + (result.reason || 'No verified destination.') };
	}
	return { tested: 1, evidence };
}
