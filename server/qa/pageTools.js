// The controller owns the choice and the crawl queue. A registered tool owns
// its browser actions and observations. A selection alone is never a test pass.
const sections = ['header', 'navigation', 'main', 'footer'];

// Evaluate in the current page. Only counts and fixed section names go to JEV.
export function navigationSections({ label, section: requested, inventory = false } = {}) {
	const counts = {};
	const links = [];
	const anchors = document.querySelectorAll('a[href]');
	for (let index = 0; index < Math.min(anchors.length, 400); index++) {
		const link = anchors[index];
		if (!link.getClientRects().length || getComputedStyle(link).visibility !== 'visible'
			|| link.closest('[hidden], [inert], [aria-disabled="true"], [contenteditable=true]') || link.hasAttribute('download')) continue;
		if (link.origin !== location.origin || !/^https?:$/.test(link.protocol) || link.username || link.password) continue;
		const target = link.target || document.querySelector('base[target]')?.target;
		if ((target && target !== '_self') || link.search || link.hash || link.pathname === location.pathname) continue;
		// Keep the full label for scope checks and revalidation. A card's action
		// (including unsafe wording) may occur after the report's 160 characters.
		const text = (link.getAttribute('aria-label') || link.innerText || '').trim().replace(/\s+/g, ' ');
		if (!text || (label && text.toLowerCase() !== label.toLowerCase())) continue;
		let path;
		try { path = decodeURIComponent(link.pathname); } catch { continue; }
		if (/(?:^|[\s/_.-])(?:log[ -]?out|sign[ -]?out|delete|remove|unsubscribe|destroy|cancel|checkout|purchase|pay|send|submit|reset)(?:$|[\s/_.-])/i.test(path + ' ' + text)
			|| /\.[a-z0-9]{2,5}$/i.test(path) && !/\.html?$/i.test(path)) continue;
		const section = link.closest('header,[role=banner]') ? 'header'
			: link.closest('footer,[role=contentinfo]') ? 'footer'
			: link.closest('nav,[role=navigation]') ? 'navigation' : 'main';
		counts[section] = (counts[section] ?? 0) + 1;
		if (inventory || section === requested) links.push({ index, section, label: text.slice(0, 160), href: link.href,
			...(text.length > 160 ? { fullLabel: text } : {}) });
	}
	if (inventory) return { links, truncated: anchors.length > 400 };
	return requested ? links : counts;
}

// Choose among pending checks in one viewport. A tool can never supply its own
// check ID or add actions to the plan. Only our fixed vocabulary reaches JEV.
const descriptions = {
	navigation: 'Choose the first section for checking all eligible internal links',
	forms: 'Check form validation without saving data',
	scroll: 'Check vertical scrolling and restoration',
	layout: 'Check whether the document fits the viewport width'
};

export function allowedTool(session, check) {
	const tests = session.selectedTests;
	const scope = session.scopeSelection;
	if (session.mode !== 'qa' || !Array.isArray(tests) || (scope != null && !Array.isArray(scope))) return false;
	const tool = check.unit;
	if (tool === 'navigation' || tool === 'forms') return tests.includes(tool) && (scope == null || scope.includes(tool));
	if (tool !== 'scroll' && tool !== 'layout') return false;
	return tests.includes('responsive') && (scope == null || scope.includes(check.layoutScope));
}

export async function choosePageTool({
	session, pending, page, models, frontier, inScope, adapters, signal, deadline, onSelection, filter, priorities
}) {
	const blocked = reason => ({ status: 'blocked', reason });
	const sourceUrl = page.url();
	const runId = session.id;
	const allowed = check => allowedTool(session, check) && check.id && check.state === 'pending'
		&& check.page === sourceUrl && typeof adapters[check.unit]?.execute === 'function';
	if (!runId || !inScope(sourceUrl) || !pending.some(allowed)) return blocked('No registered check matches the current page and saved scope.');
	if (!Number.isFinite(deadline) || deadline <= Date.now()) return blocked('No time remains for this check.');
	const stop = AbortSignal.timeout(Math.max(0, Math.ceil(deadline - Date.now())));
	const cancellation = signal ? AbortSignal.any([signal, stop]) : stop;
	cancellation.throwIfAborted();
	const choices = new Map();
	for (const check of pending.filter(allowed)) {
		cancellation.throwIfAborted();
		const { id: checkId, unit: tool, layoutScope, profile } = check;
		const counts = await adapters[check.unit].inspect(page, filter);
		for (const section of [...sections, 'document']) {
			if (!(counts[section] > 0)) continue;
			const id = tool + '_' + section;
			if (!choices.has(id)) choices.set(id, { check, checkId, tool, layoutScope, profile, section, count: counts[section],
				description: descriptions[tool] + ' in ' + section + ' (' + counts[section] + ' available).' });
		}
	}
	cancellation.throwIfAborted();
	if (!choices.size) return { status: 'not_applicable', reason: 'No eligible visible target matched this check.' };
	const unavailable = reason => ({ ...blocked(reason), modelGap: true });
	const failureReason = () => {
		const status = /^JEV HTTP \d{3}$/.test(models.state?.jev?.lastError) ? models.state.jev.lastError : 'JEV did not respond';
		return status + '. No browser action was dispatched for this check.';
	};
	if (models.driver !== 'jev' || models.state?.jev?.enabled === false) return unavailable('JEV action selection is disabled.');
	if (!models.jevActionsAvailable()) {
		if (models.temporarilyDown?.('jev')) return unavailable(failureReason());
		return unavailable('The JEV action budget is exhausted.');
	}
	// A single explicit JEV choice can schedule these two read-only checks.
	// They retain independent identities, budgets, evidence and checkpoints.
	const layout = choices.get('layout_document');
	const scroll = choices.get('scroll_document');
	if (layout && scroll && layout.profile === scroll.profile && layout.layoutScope === scroll.layoutScope
		&& layout.checkId !== scroll.checkId && !layout.check.sideEffects && !scroll.check.sideEffects) {
		choices.delete('layout_document');
		choices.delete('scroll_document');
		choices.set('layout_scroll_document', { ...layout, next: scroll,
			description: 'Measure document width, then check scrolling and return to the original position in the same viewport.' });
	}
	const criteria = Object.fromEntries([...choices].map(([id, entry]) => [id, entry.description]));
	criteria.skip = 'No listed check can be performed.';
	const available = [...choices].map(([id, { count }]) => ({ id, targets: count }));
	const preferred = priorities?.map(unit => available.find(({ id }) => choices.get(id).tool === unit || choices.get(id).next?.tool === unit)?.id).find(Boolean)
		?? (choices.has('navigation_header') ? 'navigation_header' : undefined);
	const failures = models.state?.jev?.failures;
	const answers = await models.decide({
		task: 'Schedule one listed QA tool or pair on the current page. The browser has already inspected the page.',
		available, preferred
	}, {
		tool: { type: 'choice', criteria, instructions: 'Select one available ID with a positive target count. Prefer the preferred ID when present. The browser will execute the check. Skip only when no target is available.' }
	}, { purpose: 'action', signal: cancellation });
	cancellation.throwIfAborted();
	if (!answers && models.state?.jev?.failures > failures) return unavailable(failureReason());
	const choice = answers?.tool;
	const entry = choice?.type === 'choice' && choices.get(choice.choice);
	if (!entry) return blocked(choice?.choice === 'skip' ? 'JEV declined the available sections.' : 'JEV did not return a valid tool selection.');
	const bind = entry => {
		const { check, checkId, tool, layoutScope, profile, section } = entry;
		const stale = () => session.id !== runId || check.id !== checkId || check.unit !== tool || check.page !== sourceUrl
			|| check.profile !== profile || check.layoutScope !== layoutScope || !allowedTool(session, check)
			|| page.url() !== sourceUrl || !inScope(sourceUrl);
		if (check.state !== 'pending' || stale()) return blocked('Page or scope changed during tool selection.');
		const selection = Object.freeze({ runId, checkId, sourceUrl, tool, section });
		let consumed = false;
		return { check, selection, async execute() {
			if (consumed) return blocked('This decision was already dispatched.');
			consumed = true;
			await onSelection?.(selection);
			cancellation.throwIfAborted();
			if (!['pending', 'running'].includes(check.state) || stale()) return blocked('Page or scope changed before dispatch.');
			// An internal deadline can interrupt link N+1 while N already has
			// evidence. Accept only a matching snapshot made before expiry.
			// An owner cancellation always wins, including during timeout recovery.
			let progress, result;
			const onProgress = tool === 'navigation' ? snapshot => {
				if (!cancellation.aborted && snapshot.runId === runId && snapshot.checkId === checkId) progress = snapshot;
			} : undefined;
			try {
				result = await adapters[selection.tool].execute(selection, { page, signal: cancellation, deadline, filter, onProgress });
				cancellation.throwIfAborted();
			} catch (error) {
				signal?.throwIfAborted();
				if (!stop.aborted || !progress) throw error;
				result = progress;
			}
			if (!result || result.runId !== runId || result.checkId !== selection.checkId) return blocked('Tool returned no matching run and check evidence.');
			const queued = [];
			const origin = new URL(sourceUrl).origin;
			for (const href of Array.isArray(result.discoveredUrls) ? result.discoveredUrls.slice(0, 400) : []) {
				if (typeof href !== 'string' || !URL.canParse(href, sourceUrl)) continue;
				const url = new URL(href, sourceUrl);
				url.hash = '';
				if (url.origin !== origin || url.username || url.password || !inScope(url.href)) continue;
				if (frontier.add(url.href, sourceUrl)) queued.push(url.href);
			}
			return { status: 'dispatched', selection, result, queued };
		} };
	};
	const decision = bind(entry);
	if (entry.next && decision.execute) decision.next = bind(entry.next);
	return decision;
}

export const inspectNavigation = (page, filter) => page.evaluate(navigationSections, filter);

export async function dispatchNavigationSection({ checkId, navigate, ...args }) {
	const pending = [{ id: checkId, unit: 'navigation', state: 'pending', page: args.page.url() }];
	const decision = await choosePageTool({ ...args, pending, adapters: { navigation: { inspect: inspectNavigation, execute: navigate } } });
	return decision.execute ? decision.execute() : decision;
}
