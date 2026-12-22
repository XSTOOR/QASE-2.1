import { observe, observedElements } from '../explorer.js';
import { actionQuestions, actionState, buildActionOptions } from '../jevDriver.js';
import { HARNESS_NOTE } from '../triage.js';
import { detectAuth } from '../signin.js';
import { clearBlockers } from './blockers.js';

// Stop waiting on a stuck tab even if its renderer cannot service evaluate().
export async function boundedStep(work, ms, signal) {
	signal?.throwIfAborted();
	let timer, abort;
	try {
		const limit = new Promise((_, reject) => {
			timer = setTimeout(() => reject(new DOMException('Step timed out', 'TimeoutError')), ms);
			abort = () => reject(signal.reason);
			signal?.addEventListener('abort', abort, { once: true });
		});
		return await Promise.race([work(), limit]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
	}
}

const unsafe = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|purchase|buy now|checkout|place order|transfer|close account|password|passcode|otp|sign ?in|log ?in|agree|subscribe)\b/i;
const label = element => (element.name || element.placeholder || '').trim().replace(/\s+/g, ' ').toLowerCase();
const role = element => element.role || (element.tag === 'a' ? 'link' : element.tag);

function safe(element) {
	return !element.disabled && !element.covered && !unsafe.test(label(element)) && !unsafe.test((element.href || '').replace(/[-_]/g, ' ')) &&
		!element.sensitive && !(element.editable && element.value) &&
		!['password', 'file', 'reset'].includes(element.type) && /^e\d+$/.test(element.ref);
}

// Refs are local to a tab. Only ordinary links to the same destination are interchangeable.
export function matchingControl(source, observation, base) {
	if (!safe(source) || !label(source)) return;
	const matches = observation.elements.filter(item => {
		if (!safe(item) || role(item) !== role(source) || label(item) !== label(source) || item.type !== source.type) return false;
		if (!source.href && !item.href) return true;
		try { return Boolean(item.href && source.href) && new URL(item.href, observation.url).href === new URL(source.href, base).href; }
		catch { return false; }
	});
	if (matches.length === 1) return matches[0];
	if (!source.plainLink || !source.href || !matches.every(item => item.plainLink)) return;
	const destination = new URL(source.href, base);
	if (destination.origin !== new URL(base).origin || destination.href === new URL(base).href || destination.username || destination.password) return;
	return matches.find(item => item.inView) ?? matches[0];
}

async function perform(view, option, target, navigationFrom) {
	const { browser, page } = view;
	const locator = target && page.locator(`[data-qase-ref="${target.ref}"]`);
	const timeout = 4500;
	await browser.interact(async () => {
		switch (option.tool) {
			// For links we wait for the document ourselves. A slow navigation
			// must not consume the shorter timeout for locating the control.
			case 'click':
				if (!navigationFrom) return browser.activate(locator, { timeout });
				await browser.activate(locator, { timeout, noWaitAfter: true });
				// Keep the interaction guard active until the main document commits.
				return page.waitForURL(url => url.href !== navigationFrom, { waitUntil: 'commit', timeout: 15000 });
			case 'type':
				await locator.fill(option.args.text, { timeout });
				if (option.args.submit) await locator.press('Enter', { timeout });
				return;
			case 'select': return locator.selectOption({ label: option.args.option }, { timeout });
			case 'scroll': return page.evaluate(() => window.scrollBy(0, innerHeight * 0.8));
			case 'press': return page.keyboard.press('Escape');
			case 'back': return page.goBack({ timeout, waitUntil: 'domcontentloaded' });
			default: throw new Error('Unsupported action');
		}
	});
	// A tap may resolve before the new document commits. Wait for content,
	// without letting unrelated assets delay the observation until full load.
	if (navigationFrom) {
		await page.waitForLoadState('domcontentloaded', { timeout: 3500 }).catch(error => {
			if (error.name !== 'TimeoutError') throw error;
		});
		await page.waitForFunction(() => document.body?.innerText.trim().length > 0, undefined, { timeout: 5000 });
		return;
	}
	await browser.settle(page, { quietMs: 400 });
}

async function refresh(view) {
	const auth = await detectAuth(view.page);
	if (auth.password || auth.identifierStep || auth.challenge) {
		view.gate = view.page.url();
		throw new Error('Sign-in required');
	}
	const text = await observe(view.page, view.log);
	view.observation = observedElements(view.page);
	view.popup = /^Open pop-up\(s\):/m.test(text);
	if (!view.browser.inScope(view.observation.url) || view.observation.text === '(page could not be read)') throw new Error('Unreadable page');
}

async function act(view, option, source, base, id, blockedWritesIn, blockedNavigationIn, signal) {
	const event = { id, view: view.label, engine: view.engine, viewport: view.profile.viewport ?? view.key, tool: option.tool, startedAt: Date.now() };
	try {
		// Controls can rerender while a decision is in flight. Match against live refs.
		if (source) await boundedStep(() => refresh(view), 4500, signal);
		const target = source && matchingControl(source, view.observation, base);
		if (option.ref && !target) return { ...event, status: 'missing or ambiguous control' };
		const before = view.observation;
		const expected = target?.plainLink && option.tool === 'click' ? new URL(target.href, before.url) : undefined;
		const navigationFrom = expected && expected.href !== before.url ? before.url : undefined;
		const context = view.page.context();
		const writes = blockedWritesIn(context);
		const blocked = blockedNavigationIn(context);
		const previousDocument = view.documentResponse;
		try {
			await boundedStep(async () => {
				await perform(view, option, target, navigationFrom);
				await refresh(view);
			}, navigationFrom ? 30_000 : 12_000, signal);
		} catch (error) {
			if (blockedNavigationIn(context) > blocked) return { ...event, status: 'navigation blocked' };
			throw error;
		}
		if (blockedNavigationIn(context) > blocked) return { ...event, status: 'navigation blocked' };
		if (view.status >= 400) return { ...event, status: 'HTTP ' + view.status };
		const after = view.observation;
		const refused = blockedWritesIn(context) - writes;
		if (refused > 0) {
			// A beacon can be refused as the old page unloads or the next one
			// loads. Only a fresh, successful main-document GET to the exact
			// clicked destination can disambiguate it. Still verify the goal.
			const response = view.documentResponse;
			const arrived = navigationFrom && expected.origin === new URL(before.url).origin &&
				after.url === expected.href && after.text.trim() && response && response !== previousDocument &&
				response.method === 'GET' && response.status >= 200 && response.status < 300 &&
				response.url.split('#')[0] === expected.href.split('#')[0];
			if (!arrived) return { ...event, status: 'write blocked' };
			event.backgroundWrites = refused;
		}
		if (navigationFrom && after.url === before.url && before.text === after.text) {
			return { ...event, status: 'link did not navigate' };
		}
		const changed = before.url !== after.url || before.text !== after.text || before.scroll !== after.scroll ||
			before.elements.length !== after.elements.length || before.elements.some((item, index) => {
				const current = after.elements[index];
				return item.expanded !== current.expanded || item.value !== current.value || item.disabled !== current.disabled;
			});
		const change = changed ? 'page changed' : 'no visible change';
		const result = `${change}, ${new URL(after.url).pathname} — ${after.title} ${after.text.slice(0, 180)}`;
		view.trail.push(`${id}. ${option.label} → ${result}`);
		return { ...event, status: 'executed', change, result };
	} catch (error) {
		return { ...event, status: view.gate ? 'sign-in required' : error.name === 'TimeoutError' ? 'timed out' : 'action failed' };
	}
}

// One JEV decision per step. A view that misses a step cannot safely continue the chain.
export async function runViewJourney({ views, startUrl, goal, models, maxSteps, deadline, signal, blockedWritesIn, blockedNavigationIn = () => 0, onStep, onVisit, onGate = () => {} }) {
	const trace = [];
	const history = [];
	const tried = new Map();
	const plan = { goal };
	const lanes = views.map(view => ({ ...view, trail: [] }));
	const summary = { steps: 0, jevDecisions: 0, driver: 'jev', trail: [], visited: [], trace };
	if (!models.jevActionsAvailable()) return { summary: { ...summary, skipped: 'JEV unavailable' } };
	try {
		await Promise.all(lanes.map(async view => {
			try {
				await boundedStep(async () => {
					const opened = await view.browser.openPage(view.profile, { isolated: true });
					if (view.gap || signal?.aborted) return opened.page.close();
					Object.assign(view, opened);
					view.page.on('response', response => {
						const request = response.request();
						if (request.isNavigationRequest() && response.frame() === view.page.mainFrame()) {
							view.status = response.status();
							view.documentResponse = { method: request.method(), status: view.status, url: response.url() };
						}
					});
					const response = await view.browser.goto(view.page, startUrl, view.log);
					if (response?.status?.() >= 400) { view.gap = 'page refused'; return; }
					if ((await clearBlockers(view.page)).blocked) {
						const auth = await detectAuth(view.page);
						if (auth.password || auth.identifierStep) view.gate = view.page.url();
						view.gap = view.gate ? 'sign-in required' : 'blocked by dialog';
						return;
					}
					await refresh(view);
				}, 30_000, signal);
			} catch (error) { view.gap = view.gate ? 'sign-in required' : error.name === 'TimeoutError' ? 'timed out' : 'could not open'; }
		}));
		let lead = lanes.find(view => !view.gap);
		if (!lead) return { summary: { ...summary, views: lanes.map(({ label, gap }) => ({ label, gap })), error: 'No view could start the journey.' } };
		lead.browser.setActivePage(lead.page);
		summary.trail = lead.trail;
		while (!lead.gap && summary.steps < maxSteps && Date.now() < deadline) {
			signal?.throwIfAborted();
			if (!models.jevActionsAvailable()) { summary.error = 'JEV action budget exhausted or unavailable'; break; }
			const observation = lead.observation;
			if (!tried.has(observation.url)) tried.set(observation.url, new Set());
			const used = tried.get(observation.url);
			// Put controls named by the goal ahead of the action-menu size limit.
			const elements = observation.elements.filter(safe);
			plan.focus = elements.filter(item => label(item).length >= 3 && goal.toLowerCase().includes(label(item))).map(item => item.ref);
			const options = buildActionOptions({ ...observation, elements },
				{ origin: new URL(startUrl).origin, tried: used, plan, popupOpen: lead.popup, canGoBack: history.length > 0 });
			if (!options.length) break;
			const answers = await boundedStep(() => models.decide(actionState({ site: startUrl, journeyGoal: goal, plan, observation, history, harness: HARNESS_NOTE }),
				actionQuestions({ options, journeyGoal: goal, plan, previous: history.at(-1) }), { signal, purpose: 'action' }), 30_000, signal);
			summary.jevDecisions++;
			const choice = answers?.next?.choice;
			if (choice === 'finish' || choice === 'review') { summary.finished = true; break; }
			const option = /^a\d+$/.test(choice) && options[Number(choice.slice(1))];
			if (!option) { summary.error = 'JEV returned no usable action'; break; }
			used.add(option.key);
			const source = observation.elements.find(item => item.ref === option.ref);
			const id = ++summary.steps;
			const events = await Promise.all(lanes.filter(view => !view.gap).map(async view => {
				const event = await act(view, option, source, observation.url, id, blockedWritesIn, blockedNavigationIn, signal);
				event.endedAt = Date.now();
				if (event.status !== 'executed') view.gap = event.status;
				else {
					onVisit(view.observation.url);
					if (!summary.visited.includes(view.observation.url)) summary.visited.push(view.observation.url);
				}
				return event;
			}));
			for (const { result, ...event } of events) trace.push(event);
			const leading = events.find(event => event.status === 'executed') ?? events[0];
			history.push({ label: option.label, result: leading.result ?? leading.status });
			if (lead.gap) {
				lead = lanes.find(view => !view.gap) ?? lead;
				lead.browser.setActivePage(lead.page);
				summary.trail = lead.trail;
			}
			onStep({ line: `${id}. ${option.label}`, events });
		}
		if (!summary.finished && (summary.steps >= maxSteps || Date.now() >= deadline)) summary.error = 'Journey step or time limit reached';
		summary.views = lanes.map(view => ({ label: view.label, gap: view.gap, trail: view.trail, url: view.observation?.url }));
		return { summary };
	} catch (error) {
		summary.error = signal?.aborted ? 'Journey interrupted' : error.name === 'TimeoutError' ? 'Journey decision timed out' : 'Journey interrupted by a browser or model error';
		summary.views = lanes.map(view => ({ label: view.label, gap: view.gap, trail: view.trail, url: view.observation?.url }));
		return { summary };
	} finally {
		for (const view of lanes) if (view.gate && view.browser.inScope(view.gate)) onGate(view.gate);
		await Promise.allSettled(lanes.map(view => boundedStep(() => view.page?.close(), 3000)));
	}
}
