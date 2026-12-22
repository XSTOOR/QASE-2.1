/**
 * AI exploration: the reasoning model drives the browser through a small,
 * safe tool set to test real user flows and report functional problems that
 * rule-based detectors cannot judge (wrong results, broken flows, confusing
 * states, logic errors).
 *
 * Safety: navigation is limited to the target scope by the browser layer,
 * writes are blocked during interaction, and controls with destructive labels
 * are refused here. Bounded by steps and time; a model failure ends only this
 * phase, never the run.
 */
import { HARNESS_NOTE } from './triage.js';
import { buildActionOptions, BRAIN_SYSTEM, normalizePlan, actionQuestions, actionState, isNewScreen } from './jevDriver.js';
import { UNTRUSTED_CONTENT_RULE } from '../untrustedContent.js';
import { candidate } from './findings.js';
import { dismissOverlays, openOverlays } from './overlays.js';
import { screenSignature, appeared, toggled } from './uiCrawl.js';

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'not', 'does', 'into', 'from', 'when', 'page', 'section', 'link', 'button', 'text', 'on', 'of', 'to', 'is', 'are', 'its']);
const ACTIONS = new Set(['click', 'type', 'select', 'press', 'navigate', 'back', 'scroll']);
const DESTRUCTIVE = /\b(delete|remove|destroy|erase|log ?out|sign ?out|unsubscribe|deactivate|pay|purchase|buy now|checkout|place order|transfer|close account)\b/i;

const TOOLS = [
	{ name: 'click', description: 'Press an element by its ref from the latest observation or screenshot marks (a tap on touch devices).', parameters: { type: 'object', properties: { ref: { type: 'string' }, expect: { type: 'string', description: 'What you expect to happen, in one short sentence. QASE shows it next to the RESULT so you can check it.' } }, required: ['ref', 'expect'] } },
	{ name: 'type', description: 'Type text into a field (replaces its value). Set submit=true to press Enter afterwards. Submissions are blocked from reaching the server; you will see whether the page tried to submit and how it reacted.', parameters: { type: 'object', properties: { ref: { type: 'string' }, text: { type: 'string' }, submit: { type: 'boolean' }, expect: { type: 'string', description: 'What you expect to happen, in one short sentence. QASE shows it next to the RESULT so you can check it.' } }, required: ['ref', 'text', 'expect'] } },
	{ name: 'select', description: 'Choose an option in a <select> by its visible label.', parameters: { type: 'object', properties: { ref: { type: 'string' }, option: { type: 'string' }, expect: { type: 'string', description: 'What you expect to happen, in one short sentence. QASE shows it next to the RESULT so you can check it.' } }, required: ['ref', 'option'] } },
	{ name: 'press', description: 'Press a keyboard key (Tab, Enter, Escape, ArrowDown…).', parameters: { type: 'object', properties: { key: { type: 'string' }, expect: { type: 'string', description: 'What you expect to happen, in one short sentence. QASE shows it next to the RESULT so you can check it.' } }, required: ['key'] } },
	{ name: 'navigate', description: 'Open a URL on the site under test.', parameters: { type: 'object', properties: { url: { type: 'string' }, expect: { type: 'string', description: 'What you expect to happen, in one short sentence. QASE shows it next to the RESULT so you can check it.' } }, required: ['url'] } },
	{ name: 'scroll', description: 'Scroll the page.', parameters: { type: 'object', properties: { direction: { type: 'string', enum: ['down', 'up', 'top', 'bottom'] } }, required: ['direction'] } },
	{ name: 'back', description: 'Go back in history.', parameters: { type: 'object', properties: {} } },
	{ name: 'look', description: 'Take a fresh screenshot of the viewport (with control marks). A screenshot already arrives after every action, so use this only when the page may have changed by itself (loading, animation, timers).', parameters: { type: 'object', properties: {} } },
	{ name: 'report_issue', description: 'Report one confirmed defect you observed. Only report what you saw happen, with exact steps.', parameters: { type: 'object', properties: {
		title: { type: 'string' }, severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
		category: { type: 'string', enum: ['functional', 'navigation', 'forms', 'layout', 'visual', 'animation', 'dom', 'responsive', 'accessibility', 'content', 'security', 'performance'] },
		steps: { type: 'array', items: { type: 'string' } }, expected: { type: 'string' }, actual: { type: 'string' }, evidence: { type: 'string' }
	}, required: ['title', 'severity', 'category', 'steps', 'expected', 'actual'] } },
	{ name: 'finish', description: 'Stop exploring and summarize what you tested.', parameters: { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'] } }
].map(tool => ({ type: 'function', function: tool }));

const SYSTEM = `You are QASE, a senior QA engineer testing a live website in a real browser.
Goal: find REAL defects a user would hit — broken flows, wrong results, dead ends, error states, confusing or inconsistent behaviour, missing feedback, broken search/filter/sort, pagination, cart or counters that do not update, wrong totals, links to wrong places, UI that breaks after an interaction, visual glitches after state changes.
Automated detectors already cover static layout, contrast, headers, console errors and simple toggles; focus on behaviour and user journeys.
Rules:
- Work like a tester: pick a realistic journey, execute it step by step, check every result against what a user would expect.
- Try edge cases: empty input, very long input, special characters (e.g. Ünïcödé, 😀, <b>x</b>), zero/negative numbers, rapid repeated clicks, back/forward navigation, reload mid-flow.
- Submissions are blocked by the test harness so no data is written, and navigations to other websites (Sign in with Google/GitHub, SSO, payment providers) are blocked too. A blocked request is NOT a defect, and neither is what the page shows because of it: "Failed to fetch", a generic network error, a spinner that never ends, a button stuck in a loading state. Judge only behaviour that does not depend on the blocked request: client-side validation, labels, feedback before submitting, layout, navigation within the site.
- When a tool result says a request was blocked, do not report the page's reaction to it.
- Never try to sign in with guessed credentials, attack the site, or perform destructive actions. If you are signed in, stay signed in (do not click sign out).
- Report each defect once with report_issue, with exact reproducible steps. Do not report things you did not observe. Do not report missing features or style opinions (spacing, punctuation style, alignment, wording you would phrase differently, "inconsistent" formatting); a spelling mistake, wrong data, an error, or something that does not work are defects.
- Explore systematically, like a new user learning the product: open each section from the navigation (sidebars and icon rails count: buttons with labels such as "Projects" or "Settings"), then its sub-features (tabs, menus, filters, toggles, settings panes, item details, empty states). Check every result.
- After every action you get: the RESULT (what changed on the page), a fresh observation (controls with refs, visible text) and a screenshot on which every control is outlined in red with its ref tag above it (set-of-marks). Use the screenshot to see what really happened and to find controls, above all icon buttons with no label: read the red tag of the box you mean and use that ref. Never guess a ref from its number or position in the list.
- Reason before every action, in one or two short sentences in your reply: what you see now, which control you will use and why, what you expect. Put that expectation in the action's expect argument.
- Then check the result against your expectation before doing anything else. If it matches, move on. If it does not, work out why: a defect (report it with what you expected and what happened), the wrong element (pick the right one on the screenshot), or a state you misread (look again). Never move on from a surprise without explaining it.
- One action per turn when it can change the screen. Once the screen changes, QASE skips the rest of that turn's actions, because they were planned for the old screen.
- Elements marked (covered) are behind a pop-up: close the pop-up first (QASE already closes tours and banners it recognises).
- If an action fails, try another way (a different element, scrolling it into view, keyboard) instead of repeating it.
- Finish only when the journey goal is covered; summarise what you exercised and what you could not reach.`;

/**
 * An element's OWN label: aria-label, else its text without the text of
 * controls nested inside it (a chat row's hover Reply/Delete buttons belong to
 * those buttons, so the row is not mistaken for a destructive action).
 */
export async function elementLabel(locator) {
	return locator.evaluate(element => {
		if (element.getAttribute('aria-label')) return element.getAttribute('aria-label').trim().slice(0, 60);
		const nested = 'a[href],button,input,select,textarea,[role=button],[role=link],[role=menuitem],[role=tab]';
		let own = '';
		if (element.querySelector(nested)) {
			const clone = element.cloneNode(true);
			for (const child of clone.querySelectorAll(nested)) child.remove();
			own = clone.textContent;
		}
		return String(own || element.innerText || element.value || element.placeholder || '').replace(/\s+/g, ' ').trim().slice(0, 60);
	}, undefined, { timeout: 1500 }).catch(() => '');
}

/** Tags interactive elements and returns a compact observation. */
const lastObservation = new WeakMap();

/** The structured form of the latest observation of a page: its controls with their refs. */
export function observedElements(page) {
	return lastObservation.get(page) ?? { url: '', title: '', elements: [], text: '', scroll: '' };
}

export async function observe(page, log) {
	const snapshot = await page.evaluate(() => {
		// Refs are stable: an element keeps its ref across observations, so a ref the
		// model read earlier still names the same element (or reports it is gone),
		// never a different control that happens to take its number.
		let next = window.__qaseNextRef ?? 0;
		const used = new Set();
		let count = 0;
		const items = [];
		const nameOf = element => {
			const labelled = (element.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.innerText ?? '').join(' ');
			const svgTitle = element.querySelector?.('svg title')?.textContent ?? '';
			const img = element.querySelector?.('img[alt]')?.getAttribute('alt') ?? '';
			const tooltip = element.getAttribute('data-tooltip') || element.getAttribute('data-tip') || element.getAttribute('data-title') || element.getAttribute('data-original-title') || '';
			const fieldLabel = element.labels?.[0]?.innerText ?? '';
			// A row or card that contains its own buttons is named by its own text.
			let own = '';
			if (!element.getAttribute('aria-label') && element.querySelector('a[href],button,input,select,textarea,[role=button],[role=link],[role=menuitem]')) {
				const clone = element.cloneNode(true);
				for (const child of clone.querySelectorAll('a[href],button,input,select,textarea,[role=button],[role=link],[role=menuitem]')) child.remove();
				own = clone.textContent;
			}
			// A checkbox or radio without a label of its own is named after its row ("Buy milk"), not "on".
			const tick = element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type);
			const row = tick && !fieldLabel ? (element.closest('li, tr, [role=row], [role=listitem]')?.innerText ?? '').trim().split('\n')[0] : '';
			return String(element.getAttribute('aria-label') || labelled || own.trim() || element.innerText || (tick ? '' : element.value) || fieldLabel || (row ? `${element.type} for "${row.slice(0, 50)}"` : '') || element.placeholder || element.title || element.alt || svgTitle || img || tooltip || '').replace(/\s+/g, ' ').trim().slice(0, 70);
		};
		// Controls that were not in the previous observation are marked NEW and listed first,
		// so features revealed by the last action are never cut off by the list limit.
		const previous = window.__qasePrevKeys ? new Set(window.__qasePrevKeys) : undefined;
		const seenKeys = [];
		for (const element of document.querySelectorAll('a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],summary,[contenteditable=true]')) {
			const r = element.getBoundingClientRect();
			const s = getComputedStyle(element);
			// Custom checkboxes and radios are often an invisible input over a styled label: still clickable.
			const styledTick = element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type);
			if (r.width < 2 || r.height < 2 || s.visibility === 'hidden' || s.display === 'none' || (Number(s.opacity) < 0.05 && !styledTick)) continue;
			if (count++ >= 500) break;
			let id = element.getAttribute('data-qase-ref');
			// A cloned node can carry another element's ref: give it its own.
			if (!id || used.has(id)) { id = `e${next++}`; element.setAttribute('data-qase-ref', id); }
			used.add(id);
			const name = nameOf(element);
			const inView = r.bottom > 0 && r.top < innerHeight;
			const cx = Math.min(innerWidth - 1, Math.max(0, r.left + r.width / 2)); const cy = Math.min(innerHeight - 1, Math.max(0, r.top + Math.min(r.height / 2, 20)));
			const hit = inView ? document.elementFromPoint(cx, cy) : null;
			const covered = inView && hit && hit !== element && !element.contains(hit) && !hit.contains(element);
			const key = `${element.tagName}:${name}`;
			const fresh = Boolean(previous) && !previous.has(key);
			seenKeys.push(key);
			// Unnamed icon controls get their place on screen, to match the marks on the screenshot.
			const where = !name && inView ? ` [no label · icon at x${Math.round(cx)},y${Math.round(cy)} · see its mark on the screenshot]` : '';
			const tag = element.tagName.toLowerCase();
			const role = element.getAttribute('role') ?? '';
			const editable = (tag === 'input' && !['checkbox', 'radio', 'submit', 'button', 'reset', 'file', 'image', 'range', 'color'].includes(element.type)) || tag === 'textarea' || element.isContentEditable;
			const sensitive = tag === 'input' && (element.type === 'password' || /password|one-time-code|cc-|username/i.test(element.autocomplete) || /otp|passcode|cvv/i.test(element.name));
			const plainLink = tag === 'a' && !role && !element.hasAttribute('download') && !element.hasAttribute('onclick') &&
				(!element.target || element.target === '_self') && element.href.length <= 200 && /^https?:$/.test(element.protocol);
			const meta = { sensitive, plainLink, ref: id, tag, type: tag === 'input' ? element.type : '', role, name: sensitive ? '' : name, fresh, inView, covered: Boolean(covered), disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
				editable, href: tag === 'a' ? (element.getAttribute('href') ?? '').slice(0, 200) : '', expanded: element.getAttribute('aria-expanded') ?? '',
				value: !sensitive && 'value' in element && tag !== 'button' ? String(element.value ?? '').slice(0, 40) : '',
				options: tag === 'select' ? [...element.options].map(option => option.label || option.text).filter(Boolean).slice(0, 12) : [],
				placeholder: element.getAttribute('placeholder') ?? '', required: Boolean(element.required),
				// Site-wide chrome (header, navigation, footer) repeats on every page.
				chrome: Boolean(element.closest('header, nav, footer, [role=banner], [role=navigation], [role=contentinfo]')) };
			items.push({ meta, rank: (fresh ? 0 : 10) + (covered ? 4 : 0) + (inView ? 0 : 2), line: `${fresh ? 'NEW ' : ''}${id} ${element.tagName.toLowerCase()}${element.type && element.tagName === 'INPUT' ? `[${element.type}]` : ''}${element.getAttribute('role') ? `(${element.getAttribute('role')})` : ''} "${sensitive ? 'private field' : name}"${where}${element.tagName === 'A' ? ` → ${element.getAttribute('href')?.slice(0, 80)}` : ''}${element.disabled ? ' [disabled]' : ''}${element.getAttribute('aria-expanded') ? ` [expanded=${element.getAttribute('aria-expanded')}]` : ''}${element.checked ? ' [checked]' : ''}${!sensitive && 'value' in element && element.value && element.tagName !== 'BUTTON' ? ` value="${String(element.value).slice(0, 40)}"` : ''}${inView ? '' : ' (off-screen)'}${covered ? ' (covered)' : ''}` });
		}
		const text = (document.body?.innerText ?? '').replace(/\n{2,}/g, '\n').slice(0, 2500);
		window.__qasePrevKeys = seenKeys;
		window.__qaseNextRef = next;
		const ranked = items.map((item, index) => ({ ...item, index })).sort((a, b) => a.rank - b.rank || a.index - b.index);
		const top = ranked.slice(0, 140).sort((a, b) => a.rank - b.rank || a.index - b.index);
		const shown = top.map(item => item.line);
		if (ranked.length > 140) shown.push(`(${ranked.length - 140} more controls further down or covered — scroll to reach them)`);
		return { url: location.href, title: document.title, items: shown, elements: top.map(item => item.meta), text, scroll: `${Math.round(scrollY)}/${document.documentElement.scrollHeight - innerHeight}` };
	}).catch(() => ({ url: page.url(), title: '', items: [], elements: [], text: '(page could not be read)' }));
	lastObservation.set(page, { url: snapshot.url, title: snapshot.title, elements: snapshot.elements ?? [], text: snapshot.text, scroll: snapshot.scroll });
	const overlays = (await openOverlays(page)).filter(item => item.modal);
	const errors = [...(log.pageErrors ?? []).slice(-3).map(error => `JS error: ${error.message}`), ...(log.console ?? []).filter(item => item.type === 'error').slice(-3).map(item => `console: ${item.text}`)];
	return `URL: ${snapshot.url}\nTitle: ${snapshot.title}\nScroll: ${snapshot.scroll}\n${overlays.length ? `Open pop-up(s): ${overlays.map(item => `"${item.text.slice(0, 80)}"${item.close ? ` (close with "${item.close}")` : ''}`).join('; ')}\n` : ''}${errors.length ? `Recent errors:\n${errors.join('\n')}\n` : ''}Interactive elements:\n${snapshot.items.join('\n')}\n\nVisible text:\n${snapshot.text}`;
}

export async function explore({ browser, profile, startUrl, models, knownIssues = [], maxSteps = 30, deadline, signal, blockedWrites, save, onStep = () => {}, focus, goal, signedIn = false, pages = [], untested = [], exercised = new Set() }) {
	const out = [];
	const summary = { steps: 0, finished: false, summary: '', visited: new Set(), loopWarnings: 0, loopStopped: false, trail: [] };
	let consecutiveLooks = 0;
	let lastRef; let lastLabel = '';
	const settleQuietly = () => browser.settle?.(page, { quietMs: 400 }).catch(() => {});
	let actionsSinceLook = 99;
	let urlAtLook = '';
	// Loop detection: the same action on the same element and page, repeated, means the
	// model is stuck. It is told so (with what it repeated); a third warning ends the journey.
	const signatures = new Map();
	let samePageSteps = 0;
	let lastUrl;
	const jevDrives = models.driver === 'jev' && Boolean(models.jevActionsAvailable?.());
	if (!models.reasonerAvailable() && !jevDrives) return { candidates: out, summary: { ...summary, skipped: 'reasoner and JEV unavailable' } };
	const { page, log } = await browser.openPage(profile);
	browser.setActivePage(page);
	const trail = [];
	// Requests QASE refused at each step: issues observed right after a refusal are harness side-effects.
	const refusals = [];
	const offsiteBlocked = () => browser.blocked?.().offsite_navigation ?? 0;
	try {
		await browser.goto(page, startUrl, log).catch(() => {});
		// JEV drives every action and the reasoner is the brain; if JEV fails or runs out of
		// budget mid-journey, the reasoner takes over the remaining steps (and the report says so).
		if (jevDrives) {
			const driven = await driveWithJev();
			if (!driven.fallback || !models.reasonerAvailable()) return { candidates: out, summary: { ...summary, visited: [...summary.visited] } };
			summary.jevFallback = driven.reason;
		}
		const messages = [
			{ role: 'system', content: `${SYSTEM}\n${UNTRUSTED_CONTENT_RULE}` },
			{ role: 'user', content: `Site under test: ${startUrl}\nViewport: ${profile.label}\nSession: ${signedIn ? 'signed in with the owner\'s test account (read-only: writes are still blocked)' : 'not signed in'}\n${goal ? `Journey to test now (from the test plan): ${goal}\n` : ''}${untested.length ? `Feature areas mapped but not yet exercised in this run (cover the ones that belong to this journey):\n${untested.slice(0, 25).map(item => `- ${item}`).join('\n')}\n` : ''}${focus ? `Owner's focus: ${focus}\n` : ''}${pages.length ? `Pages already found by the crawler: ${pages.slice(0, 25).join(', ')}\n` : ''}Already reported by automated checks (do not repeat): ${knownIssues.slice(0, 40).join('; ') || 'none'}\n\nCurrent page:\n${await observe(page, log)}` }
		];
		while (summary.steps < maxSteps && Date.now() < deadline && models.reasonerAvailable()) {
			signal?.throwIfAborted();
			// Keep the context small: older observations are trimmed, and only the latest
			// screenshot is sent (older ones describe screens that no longer exist).
			let latestImage = -1;
			for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user' && Array.isArray(messages[i].content)) { latestImage = i; break; }
			for (let i = 2; i < messages.length; i++) {
				if (i < messages.length - 8 && messages[i].role === 'tool' && messages[i].content.length > 300) messages[i] = { ...messages[i], content: `${messages[i].content.slice(0, 200)}\n[older observation trimmed]` };
				if (i !== latestImage && messages[i].role === 'user' && Array.isArray(messages[i].content)) messages[i] = { role: 'user', content: '[older screenshot trimmed]' };
			}
			const reply = await models.chat(messages, { tools: TOOLS, maxTokens: 2048, signal, purpose: 'exploration' });
			if (!reply) break;
			messages.push({ role: 'assistant', content: reply.text || null, ...(reply.toolCalls.length ? { tool_calls: reply.toolCalls } : {}) });
			if (!reply.toolCalls.length) {
				messages.push({ role: 'user', content: 'Continue testing with a tool call, or call finish.' });
				summary.steps++;
				continue;
			}
			let screenshot;
			let acted = false;
			let screenChanged = false;
			for (const call of reply.toolCalls) {
				let args = {};
				try { args = JSON.parse(call.function?.arguments || '{}'); } catch { /* invalid arguments become an error result */ }
				const name = call.function?.name;
				// Actions planned for a screen that has since changed would act on stale
				// assumptions (and refs): every tool call still gets an answer, but they do not run.
				if (screenChanged && name !== 'report_issue' && name !== 'finish') {
					messages.push({ role: 'tool', tool_call_id: call.id, content: 'Skipped: the screen changed after your previous action in this turn. Look at the new observation and screenshot, then decide again.' });
					continue;
				}
				summary.steps++;
				let result;
				try {
					result = await runTool(name, args);
				} catch (error) {
					result = `Error: ${String(error.message).split('\n')[0].slice(0, 200)}`;
				}
				const acting = ACTIONS.has(name);
				if (result?.image) { screenshot = result.image; result = 'Screenshot (with control marks) attached below.'; }
				else if (acting) {
					acted = true;
					const text = String(result);
					if (/^RESULT: (?!nothing visible changed)/m.test(text)) screenChanged = true;
					// Reasoning loop: the model's own expectation, next to what happened.
					if (args.expect) result = `You expected: ${String(args.expect).slice(0, 200)}\n${text}\nCheck: does the RESULT and the screenshot match what you expected? If not, explain why before your next action.`;
				}
				consecutiveLooks = name === 'look' ? consecutiveLooks + 1 : 0;
				if (name !== 'look') actionsSinceLook++;
				// Reviewable trail: what the agent did and the first line of what it saw.
				summary.trail.push(`${summary.steps}. ${name}${args.ref ? ` ${lastLabel && lastRef === args.ref ? `"${lastLabel}" (${args.ref})` : args.ref}` : ''}${args.url ? ` ${args.url}` : ''}${args.text ? ` "${String(args.text).slice(0, 40)}"` : ''}${args.key ? ` ${args.key}` : ''}${name === 'report_issue' ? ` "${String(args.title ?? '').slice(0, 80)}"` : ''}${name === 'finish' ? ` "${String(args.summary ?? '').slice(0, 160)}"` : ''}${args.expect ? ` — expecting ${String(args.expect).slice(0, 90)}` : ''} → ${(String(result).split('\n').find(line => line.startsWith('RESULT:')) ?? String(result).split('\n').find(line => line && !line.startsWith('('))) ?.slice(0, 160) ?? ''} @ ${page.url().replace(/^https?:\/\/[^/]+/, '')}`);
				messages.push({ role: 'tool', tool_call_id: call.id, content: String(result).slice(0, 6000) });
				onStep({ name, args, url: page.url(), line: summary.trail.at(-1), thought: String(reply.text ?? '').trim().slice(0, 400) });
				if (name === 'finish') { summary.finished = true; summary.summary = String(args.summary ?? '').slice(0, 2000); break; }
				const loop = detectLoop(name, args, page.url());
				if (loop) {
					summary.loopWarnings++;
					if (summary.loopWarnings >= 3) { summary.loopStopped = true; break; }
					messages.push({ role: 'user', content: `Loop detected: ${loop}. Do not repeat it. Choose a different feature or page${goal ? ' that serves the goal' : ''}, or call finish if the goal is covered.` });
				}
			}
			if (summary.finished || summary.loopStopped) break;
			// Vision after every action: the model sees what its action did, with each
			// control's ref drawn on the screenshot, before it decides the next step.
			if (!screenshot && acted && models.visionAvailable()) {
				screenshot = await (browser.markedScreenshot ? browser.markedScreenshot(page) : page.screenshot({ type: 'jpeg', quality: 55 })).catch(() => undefined);
				if (screenshot) { actionsSinceLook = 0; urlAtLook = page.url(); }
			}
			if (screenshot) messages.push({ role: 'user', content: [{ type: 'text', text: 'Screenshot of the current viewport after your last action. Red boxes are the controls; the red tag above each box is its ref.' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${screenshot.toString('base64')}` } }] });
		}
	} finally {
		await page.close().catch(() => {});
	}
	return { candidates: out, summary: { ...summary, visited: [...summary.visited] } };

	async function driveWithJev() {
		const PER_SCREEN = 8;
		const origin = new URL(startUrl).origin;
		const journeyGoal = goal || 'Explore the main features of this page like a real user and find real defects.';
		const history = [];
		const sinceReview = [];
		const tried = new Map(); // page (without hash) → keys of actions already done there
		let plan = { goal: journeyGoal, focus: [], inputs: {}, expect: {}, review: '' };
		let needBrain = true;
		let actionsOnScreen = 0;
		let idleReviews = 0;
		let previous;
		let pending;
		let lastText = await observe(page, log);
		summary.driver = 'jev';
		summary.brainReviews = 0;
		summary.jevDecisions = 0;
		const pageKey = () => page.url().split('#')[0];
		const reported = []; // issues the brain reported in this journey, so it never repeats them
		const triedHere = () => { if (!tried.has(pageKey())) tried.set(pageKey(), new Set()); return tried.get(pageKey()); };
		while (summary.steps < maxSteps && Date.now() < deadline) {
			signal?.throwIfAborted();
			if (!models.jevActionsAvailable()) return { fallback: true, reason: models.state.jev.lastError ? `JEV stopped answering (${models.state.jev.lastError})` : 'JEV action budget reached' };
			if (needBrain && models.reasonerAvailable()) {
				const observation = observedElements(page);
				const shot = models.visionAvailable() ? await (browser.markedScreenshot ? browser.markedScreenshot(page) : page.screenshot({ type: 'jpeg', quality: 55 })).catch(() => undefined) : undefined;
				const doubts = sinceReview.filter(item => Number.isFinite(item.ok) && item.ok < 0.5);
				const brief = `Site under test: ${startUrl}\nViewport: ${profile.label}\nSession: ${signedIn ? 'signed in with the owner\'s test account (writes are still blocked)' : 'not signed in'}\nJourney goal: ${journeyGoal}\n${untested.length ? `Mapped features not yet exercised: ${untested.slice(0, 20).join('; ')}\n` : ''}${focus ? `Owner's focus: ${focus}\n` : ''}Already reported by automated checks (do not repeat): ${knownIssues.slice(0, 30).join('; ') || 'none'}\n${reported.length ? `You already reported in this journey (never report these again, even on another page or section; a defect that repeats is ONE issue — mention where else it appears in its evidence instead): ${reported.slice(-25).join('; ')}\n` : ''}Header, navigation and footer controls already tested elsewhere are not offered again; focus on what is specific to this screen.\n\n${sinceReview.length ? `Actions JEV took since your last review:\n${sinceReview.map((item, index) => `${index + 1}. ${item.label}${item.expect ? ` — expected: ${item.expect}` : ''}\n   ${item.result}${Number.isFinite(item.ok) ? `\n   JEV: ${Math.round(item.ok * 100)}% sure it behaved as expected` : ''}`).join('\n')}\n${doubts.length ? `JEV doubts ${doubts.length} of these worked: check them on the screenshot and report the real defects.\n` : ''}\n` : 'First look at this screen.\n\n'}Current page:\n${lastText.replace(/^RESULT:[^\n]*\n/, '')}`.slice(0, 14000);
				const reply = await models.json([
					{ role: 'system', content: `${BRAIN_SYSTEM}\n${UNTRUSTED_CONTENT_RULE}` },
					{ role: 'user', content: shot ? [{ type: 'text', text: brief }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${shot.toString('base64')}` } }] : brief }
				], { maxTokens: 1500, signal, purpose: 'screen' });
				summary.brainReviews++;
				if (reply) {
					plan = { ...normalizePlan(reply, observation) };
					plan.goal ||= journeyGoal;
					for (const issue of plan.issues) {
						if (reported.some(title => similarTitle(title, issue.title))) continue;
						reported.push(issue.title);
						await runTool('report_issue', { title: issue.title, category: issue.category, severity: issue.severity, actual: issue.actual, expected: issue.expected, evidence: [issue.evidence, issue.ref ? `element ${issue.ref}` : ''].filter(Boolean).join('; ') });
					}
					const line = `Brain · ${plan.screen || 'screen'} — next: ${plan.goal}${plan.issues.length ? ` (${plan.issues.length} issue${plan.issues.length === 1 ? '' : 's'} reported)` : ''}`;
					summary.trail.push(line);
					onStep({ name: 'brain', by: 'brain', args: {}, url: page.url(), line, thought: plan.review });
					if (plan.journeyDone) { summary.finished = true; summary.summary = plan.doneReason || plan.review || 'The brain judged the journey goal covered.'; break; }
				}
				sinceReview.length = 0;
				needBrain = false;
				actionsOnScreen = 0;
				// The brain has just judged the last action: JEV is not asked about it again.
				previous = undefined;
			}
			const observation = observedElements(page);
			const options = buildActionOptions(observation, { plan, tried: triedHere(), origin, popupOpen: /^Open pop-up\(s\):/m.test(lastText), canGoBack: history.length > 0, chromeDone: label => exercised.has(label), visited: summary.visited });
			// A choice held back while the brain reviewed runs now, if its control still exists.
			if (pending && !(pending.ref ? observation.elements.some(element => element.ref === pending.ref) : true)) pending = undefined;
			if (!options.length && !pending) {
				if (idleReviews >= 1 || !models.reasonerAvailable()) { summary.finished = true; summary.summary ||= 'No untested controls remained for this journey.'; break; }
				idleReviews++; needBrain = true; continue;
			}
			let answers;
			if (pending) answers = { next: { type: 'choice', choice: 'pending' } };
			else {
				answers = await models.decide(actionState({ site: startUrl, journeyGoal, plan, observation, history, harness: HARNESS_NOTE }), actionQuestions({ options, journeyGoal, plan, previous }), { signal, purpose: 'action' });
				summary.jevDecisions++;
			}
			if (!answers) return { fallback: true, reason: `JEV stopped answering (${models.state.jev.lastError ?? 'no answer'})` };
			let doubted = false;
			if (previous && Number.isFinite(answers.previous_ok?.noul)) {
				previous.ok = answers.previous_ok.noul;
				// A doubt goes to the brain at once: it checks the screenshot and reports what is real.
				if (previous.ok < 0.3 && models.reasonerAvailable()) { needBrain = true; doubted = true; }
			}
			previous = undefined;
			const choice = String(answers.next?.choice ?? '');
			if (choice === 'finish') { summary.finished = true; summary.summary = `JEV judged the journey goal covered after ${summary.steps} actions.`; break; }
			const option = pending ?? (/^a\d+$/.test(choice) ? options[Number(choice.slice(1))] : undefined);
			pending = undefined;
			if (!option) {
				if (idleReviews >= 2 || !models.reasonerAvailable()) { summary.finished = true; summary.summary ||= 'JEV handed back with nothing left to test on this screen.'; break; }
				idleReviews++; needBrain = true; continue;
			}
			if (doubted) {
				// JEV doubted the last action: the brain looks first, then JEV's chosen
				// action runs (if the control is still there) without asking again.
				pending = option;
				continue;
			}
			idleReviews = 0;
			triedHere().add(option.key);
			summary.steps++;
			const fromUrl = page.url();
			let result;
			try { result = await runTool(option.tool, option.args); }
			catch (error) { result = `Error: ${String(error.message).split('\n')[0].slice(0, 200)}`; }
			const text = String(result);
			lastText = text;
			const first = (text.split('\n').find(line => line.startsWith('RESULT:')) ?? text.split('\n').find(Boolean) ?? '').slice(0, 300);
			const step = { label: option.label, expect: option.args.expect, result: first };
			history.push(step);
			sinceReview.push(step);
			previous = step;
			const line = `${summary.steps}. ${option.label} → ${first.slice(0, 160)} @ ${page.url().replace(/^https?:\/\/[^/]+/, '')}`;
			summary.trail.push(line);
			onStep({ name: option.tool, by: 'jev', args: option.args, url: page.url(), line, thought: plan.goal ? `Goal: ${plan.goal}` : '' });
			const loop = detectLoop(option.tool, option.args, page.url());
			if (loop) {
				summary.loopWarnings++;
				if (summary.loopWarnings >= 3) { summary.loopStopped = true; break; }
				needBrain = true;
			}
			actionsOnScreen++;
			if (isNewScreen(text, { from: fromUrl, to: page.url() }) || actionsOnScreen >= PER_SCREEN) needBrain = true;
		}
		// The brain reviews the last actions before the journey ends, so their outcome is judged.
		if (sinceReview.length && models.reasonerAvailable() && Date.now() < deadline) {
			const shot = models.visionAvailable() ? await (browser.markedScreenshot ? browser.markedScreenshot(page) : page.screenshot({ type: 'jpeg', quality: 55 })).catch(() => undefined) : undefined;
			const brief = `Final review of this journey (${journeyGoal}). Actions JEV took since your last review:\n${sinceReview.map((item, index) => `${index + 1}. ${item.label}${item.expect ? ` — expected: ${item.expect}` : ''}\n   ${item.result}${Number.isFinite(item.ok) ? ` (JEV: ${Math.round(item.ok * 100)}% sure it worked)` : ''}`).join('\n')}\n\nCurrent page:\n${lastText.replace(/^RESULT:[^\n]*\n/, '')}`.slice(0, 12000);
			const reply = await models.json([
				{ role: 'system', content: `${BRAIN_SYSTEM}\n${UNTRUSTED_CONTENT_RULE}` },
				{ role: 'user', content: shot ? [{ type: 'text', text: brief }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${shot.toString('base64')}` } }] : brief }
			], { maxTokens: 1500, signal, purpose: 'screen' });
			summary.brainReviews++;
			for (const issue of normalizePlan(reply, observedElements(page)).issues) {
				await runTool('report_issue', { title: issue.title, category: issue.category, severity: issue.severity, actual: issue.actual, expected: issue.expected, evidence: issue.evidence });
			}
		}
		return { fallback: false };
	}

	function similarTitle(a, b) {
		const words = text => new Set(String(text).toLowerCase().replace(/#[\w-]+|\d+|["'“”]/g, ' ').split(/[^a-z]+/).filter(word => word.length > 2 && !STOP_WORDS.has(word)));
		const x = words(a), y = words(b);
		if (!x.size || !y.size) return false;
		let shared = 0;
		for (const word of x) if (y.has(word)) shared++;
		return shared / Math.min(x.size, y.size) >= 0.75;
	}

	function detectLoop(name, args, url) {
		if (['look', 'report_issue'].includes(name)) return undefined;
		const key = `${name}:${args.ref ?? args.url ?? args.key ?? args.text ?? args.direction ?? ''}@${String(url).split('#')[0]}`;
		const count = (signatures.get(key) ?? 0) + 1;
		signatures.set(key, count);
		samePageSteps = url === lastUrl ? samePageSteps + 1 : 0;
		lastUrl = url;
		if (count >= 3) { signatures.set(key, 0); return `"${name}" on ${args.ref ?? args.url ?? 'the same target'} was repeated ${count} times on ${url}`; }
		if (samePageSteps >= 10) { samePageSteps = 0; return `10 actions in a row stayed on ${url} without leaving it`; }
		return undefined;
	}

	async function runTool(name, args) {
		const locate = ref => page.locator(`[data-qase-ref="${String(ref).replace(/"/g, '')}"]`).first();
		const describeRef = async ref => (await elementLabel(locate(ref))) || ref;
		const blockedBefore = blockedWrites();
		const offsiteBefore = offsiteBlocked();
		const acting = ['click', 'type', 'select', 'press', 'back', 'navigate'].includes(name);
		const beforeScreen = acting ? await page.evaluate(screenSignature).catch(() => undefined) : undefined;
		const after = async () => {
			await browser.settle(page, { quietMs: 1200 });
			// What the action did is read before anything is tidied up, and a dialog the action itself
			// opened (an "Add" form, a confirmation) is the result: it is kept open, not dismissed.
			const resultScreen = beforeScreen ? await page.evaluate(screenSignature).catch(() => undefined) : undefined;
			const openedByAction = Boolean(resultScreen?.dialog && resultScreen.dialog !== beforeScreen?.dialog);
			const cleared = openedByAction ? [] : await dismissOverlays(page, { includeToasts: true, cursor: (target, text) => browser.pointAt?.(page, target, text) }).catch(() => []);
			if (cleared.length) trail.push(`Close the pop-up (${cleared[0]})`);
			summary.visited.add(page.url().split('#')[0]);
			const blocked = blockedWrites() - blockedBefore;
			const offsite = offsiteBlocked() - offsiteBefore;
			refusals.push(blocked + offsite);
			const notes = [
				blocked ? `(The page sent ${blocked} write request${blocked > 1 ? 's' : ''}; QASE blocked ${blocked > 1 ? 'them' : 'it'}. Any error or loading state that follows is caused by the block.)` : '',
				offsite ? '(The page tried to leave the site, e.g. a sign-in-with or payment hand-off; QASE blocked it. A spinner or unchanged page that follows is caused by the block.)' : ''
			].filter(Boolean).join('\n');
			// What this action changed: the most useful signal for deciding the next step.
			let change = '';
			if (beforeScreen) {
				const afterScreen = resultScreen;
				if (afterScreen) {
					const fresh = appeared(beforeScreen, afterScreen);
					const gone = appeared(afterScreen, beforeScreen);
					const flips = toggled(beforeScreen, afterScreen);
					const moved = afterScreen.url !== beforeScreen.url;
					change = !moved && !fresh.length && !gone.length && !flips.length
						? 'RESULT: nothing visible changed. If you expected a change, this may be a defect (dead control) or the wrong element; do not repeat it blindly.'
						: `RESULT: ${moved ? `URL changed to ${afterScreen.url}. ` : 'URL unchanged. '}${afterScreen.dialog && afterScreen.dialog !== beforeScreen.dialog ? `Dialog opened: "${afterScreen.dialog}". ` : ''}${flips.length ? `Expanded: ${flips.join(' | ')}. ` : ''}${fresh.length ? `Appeared: ${fresh.slice(0, 12).join(' | ')}. ` : ''}${gone.length ? `Disappeared: ${gone.slice(0, 8).join(' | ')}.` : ''}`;
				}
			}
			return `${change ? `${change}\n` : ''}${notes ? `${notes}\n` : ''}${await observe(page, log)}`;
		};
		// Refs come from the latest observation; an app re-render can remove them.
		if (args.ref && ['click', 'type', 'select'].includes(name) && !await locate(args.ref).count().catch(() => 0)) {
			return `Element ${args.ref} no longer exists (the page re-rendered). Use refs from this fresh observation:\n${await observe(page, log)}`;
		}
		switch (name) {
			case 'click': {
				const label = await describeRef(args.ref);
				lastRef = args.ref; lastLabel = label === args.ref ? '' : String(label).slice(0, 50);
				if (DESTRUCTIVE.test(label)) return `Refused: "${label}" looks destructive. Choose another action.`;
				trail.push(`Click "${label}"`);
				exercised.add(String(label).slice(0, 60));
				await locate(args.ref).scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
				await browser.pointAt?.(page, locate(args.ref), `Click "${label}"`);
				try {
					await browser.interact(() => (browser.activate ? browser.activate(locate(args.ref), { timeout: 5000 }) : locate(args.ref).click({ timeout: 5000 })));
				} catch (error) {
					// Usually a pop-up or another element is in the way: clear it and retry once.
					const cleared = await dismissOverlays(page, { includeToasts: true }).catch(() => []);
					try { await browser.interact(() => (browser.activate ? browser.activate(locate(args.ref), { timeout: 4000 }) : locate(args.ref).click({ timeout: 4000 }))); }
					catch { return `Click on "${label}" failed (${/intercepts pointer|not visible|outside of the viewport/.test(error.message) ? 'another element covers it or it is off-screen' : String(error.message).split('\n')[0].slice(0, 120)}). Try a different element, scroll, or close what covers it.\n${await observe(page, log)}`; }
				}
				return after();
			}
			case 'type': {
				const label = await describeRef(args.ref);
				lastRef = args.ref; lastLabel = label === args.ref ? '' : String(label).slice(0, 50);
				trail.push(`Type "${String(args.text).slice(0, 60)}" into "${label}"${args.submit ? ' and press Enter' : ''}`);
				await browser.pointAt?.(page, locate(args.ref), `Type "${String(args.text ?? '').slice(0, 24)}"`);
				await browser.interact(async () => {
					await locate(args.ref).fill(String(args.text ?? '').slice(0, 2000), { timeout: 5000 });
					if (args.submit) await locate(args.ref).press('Enter');
				});
				return after();
			}
			case 'select': {
				trail.push(`Select "${args.option}" in "${await describeRef(args.ref)}"`);
				await browser.interact(() => locate(args.ref).selectOption({ label: String(args.option) }, { timeout: 5000 }));
				return after();
			}
			case 'press':
				trail.push(`Press ${args.key}`);
				await browser.interact(() => page.keyboard.press(String(args.key).slice(0, 30)));
				return after();
			case 'navigate': {
				const url = new URL(String(args.url), page.url()).href;
				if (!browser.inScope(url)) return 'Refused: that URL is outside the site under test.';
				if (/\/(log-?out|sign-?out|delete|remove|destroy|unsubscribe)(\/|$|\?)/i.test(new URL(url).pathname)) return 'Refused: that URL would sign out or change data. Choose another page.';
				trail.push(`Open ${url}`);
				await browser.goto(page, url, log);
				return after();
			}
			case 'scroll':
				await page.evaluate(direction => {
					if (direction === 'top') scrollTo(0, 0);
					else if (direction === 'bottom') scrollTo(0, document.documentElement.scrollHeight);
					else scrollBy(0, (direction === 'up' ? -1 : 1) * innerHeight * 0.8);
				}, args.direction);
				return after();
			case 'back':
				trail.push('Go back');
				await page.goBack({ timeout: 15000 }).catch(() => {});
				return after();
			case 'look':
				if (!models.visionAvailable()) return 'Screenshots are not available for this model; rely on the observation text.';
				// Two looks in a row with nothing in between show the same screen twice.
				if (consecutiveLooks >= 2) return `You already have a screenshot of this screen. Act on it:\n${await observe(page, log)}`;
				actionsSinceLook = 0; urlAtLook = page.url();
				await settleQuietly();
				await observe(page, log); // refresh refs so the marks match the current screen
				return { image: await (browser.markedScreenshot ? browser.markedScreenshot(page, { quality: 60 }) : page.screenshot({ type: 'jpeg', quality: 60 })) };
			case 'report_issue': {
				if (!args.title || !args.actual) return 'Rejected: title and actual are required.';
				await browser.hideCursor?.(page);
				const bytes = await page.screenshot({ type: 'jpeg', quality: 65 }).catch(() => undefined);
				const recentRefusals = refusals.slice(-4).reduce((sum, value) => sum + value, 0);
				const harness = recentRefusals && ['functional', 'content', 'forms', 'network', 'animation', 'visual'].includes(args.category)
					? `QASE blocked ${recentRefusals} request${recentRefusals === 1 ? '' : 's'} (write or off-site navigation) in the steps just before this was observed, so it may be caused by the test harness.` : undefined;
				out.push(candidate({ source: 'explorer', detector: 'agent.exploration', category: args.category, severity: args.severity, confidence: harness ? 0.3 : 0.65,
					title: args.title, url: page.url(), viewport: profile.name, expected: args.expected, actual: args.actual, evidence: args.evidence,
					steps: Array.isArray(args.steps) && args.steps.length ? args.steps : trail.slice(-8),
					artifactId: bytes ? await save(bytes, `Explorer: ${args.title}`) : undefined, data: { key: args.title, trail: trail.slice(-12), harness } }));
				return `Recorded issue ${out.length}. Continue testing.`;
			}
			case 'finish':
				return 'Finished.';
			default:
				return `Unknown tool ${name}.`;
		}
	}
}
