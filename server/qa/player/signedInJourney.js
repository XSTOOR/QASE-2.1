import { createHash } from 'node:crypto';
import { createQaBrowser } from '../browser.js';
import { planReplay } from '../journeyReplay.js';
import { dismissOverlays, openOverlays } from '../overlays.js';
import { navigationSections } from '../pageTools.js';
import { isSignInPage, signIn } from '../signin.js';
import { redact } from '../../secrets.js';
import { observePage } from './observe.js';

/** Validate a fresh, explicitly approved journey using the existing navigation step schema. */
export function validateSignedInJourney(value, { targetUrl, account, views, allowWrites }) {
	if (!value || typeof value !== 'object' || Array.isArray(value) || allowWrites) {
		throw new Error('Choose a read-only signed-in journey.');
	}
	const { replayFromRunId } = value;
	if (value.replay === false && replayFromRunId !== undefined) throw new Error('Fresh journeys cannot reuse a previous run.');
	if (replayFromRunId !== undefined && (typeof replayFromRunId !== 'string'
		|| !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(replayFromRunId))) {
		throw new Error('Choose a valid source run for signed-in journey replay.');
	}
	const base = new URL(targetUrl);
	if (!account?.loginUrl || account.expectedUrl !== base.href) {
		throw new Error('Provide an authorized test account with an explicit login URL and the protected start URL.');
	}
	const login = new URL(account.loginUrl);
	if (login.origin !== base.origin || login.href === base.href || login.username || login.password || login.search || login.hash) {
		throw new Error('The login page must be a separate route on the target origin.');
	}
	if (!views?.length) throw new Error('Select the browser and screen combinations for this journey.');
	if (views.some(view => !['chromium', 'firefox'].includes(view.engine) || !['desktop', 'tablet', 'mobile'].includes(view.size) || view.device)
		|| new Set(views.map(view => `${view.engine}:${view.size}`)).size !== views.length) {
		throw new Error('Choose distinct Chromium or Firefox views at desktop, tablet, or mobile size.');
	}
	const plan = planReplay({ start: base.href, engine: 'chromium', device: 'desktop', access: 'public-read-only', steps: value.steps });
	// The start heading uses the same exact visible-text contract as each destination.
	const start = planReplay({ start: base.href, engine: 'chromium', device: 'desktop', access: 'public-read-only',
		steps: [{ id: 'start', label: 'Start', section: 'main', expected: base.pathname, heading: value.startHeading }] });
	if (plan.steps.some(step => step.id === 'signin' || step.expected === login.pathname)) {
		throw new Error('Journey steps must follow links within the signed-in area.');
	}
	return { start: base.href, startHeading: start.steps[0].heading, steps: plan.steps,
		...(value.replay === false ? { replay: false } : {}),
		...(replayFromRunId ? { replayFromRunId } : {}) };
}

const pathOf = url => new URL(url).pathname;
const sizeOf = ({ width, height }) => `${width}×${height}`;
const bounded = signal => {
	signal.throwIfAborted();
	return { timeout: 9000 };
};

async function hasHeading(page, heading, signal) {
	const headings = page.getByRole('heading', { name: heading, exact: true });
	await headings.first().waitFor({ state: 'visible', ...bounded(signal) }).catch(() => {});
	return await headings.count() === 1 && await headings.first().isVisible();
}

export function peakOverlap(intervals) {
	const edges = intervals.filter(item => item.startedAt < item.endedAt)
		.flatMap(item => [[item.startedAt, 1], [item.endedAt, -1]])
		.sort(([at, change], [next, nextChange]) => at - next || change - nextChange);
	let active = 0;
	let peak = 0;
	for (const [, change] of edges) peak = Math.max(peak, active += change);
	return peak;
}

/** One independent browser and login per view, then one approved step dispatched to all ready views. */
export async function executeSignedInJourney({ session, plan, views, env, runSignal, save, replayEnabled, reuse, progress = async () => {} }) {
	const timer = AbortSignal.timeout(180_000);
	const signal = runSignal ? AbortSignal.any([runSignal, timer]) : timer;
	const account = session.qaAuth;
	const lanes = views.map((view, i) => ({
		view, result: { id: `signed-in-view-${i + 1}`, key: view.key, label: view.label, requestedEngine: view.engine,
			requestedViewport: view.profile.viewport, state: 'queued', queuedAt: Date.now(), actions: [] }
	}));
	const results = lanes.map(lane => lane.result);
	const stop = () => Promise.allSettled(lanes.map(lane => lane.browser?.close()));
	const abort = () => { void stop(); };
	signal.addEventListener('abort', abort, { once: true });

	async function evidence(lane, stepId) {
		if (!lane.page || lane.page.isClosed() || !lane.browser.inScope(lane.page.url()) || await isSignInPage(lane.page).catch(() => true)) return undefined;
		const bytes = await lane.page.screenshot({ type: 'jpeg', quality: 70, timeout: 4000,
			mask: [lane.page.locator('input, textarea, [contenteditable], iframe, frame')] }).catch(() => undefined);
		return bytes && await save({ bytes, view: lane.result, stepId, url: pathOf(lane.page.url()) });
	}

	async function authenticate(lane) {
		const { view, result } = lane;
		result.startedAt = Date.now();
		result.state = 'running';
		try {
			signal.throwIfAborted();
			try {
				lane.browser = await createQaBrowser({ session: { id: session.id, mode: 'qa', targetUrl: plan.start, engine: view.engine },
					env, localOnly: true, allowWrites: false });
			} catch {
				result.reason = `The ${view.engine} runtime could not start on this host.`;
				return;
			}
			signal.throwIfAborted();
			// A viewport selection keeps the chosen engine's user agent.
			const profile = { ...view.profile, userAgent: undefined };
			const start = await lane.browser.openPage(profile, { isolated: true, anonymous: true });
			try {
				const response = await lane.browser.goto(start.page, plan.start, start.log, { timeoutMs: 12000 });
				const loginRedirect = start.page.url() === account.loginUrl && await isSignInPage(start.page);
				if (!loginRedirect && ![401, 403].includes(response?.status())) {
					result.reason = 'The start route was not verified as protected in a fresh anonymous browser.';
					return;
				}
			} finally { await start.page.close().catch(() => {}); }
			const outcome = await signIn({ browser: lane.browser, profile, session, candidates: [account.loginUrl] });
			if (!outcome.ok) {
				result.reason = redact(session.id, outcome.reason ?? 'This view could not sign in.');
				return;
			}
			signal.throwIfAborted();
			const opened = await lane.browser.openPage(profile, { isolated: true });
			lane.page = opened.page;
			const response = await lane.browser.goto(lane.page, plan.start, opened.log, { timeoutMs: 12000 });
			const viewport = await lane.page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
			result.runtime = { engine: lane.browser.engine, version: lane.browser.version, viewport, executionLevel: lane.browser.plan.executionLevel };
			const signedIn = response?.ok() && lane.page.url() === plan.start && !await isSignInPage(lane.page)
				&& await hasHeading(lane.page, plan.startHeading, signal);
			if (!signedIn || lane.browser.engine !== view.engine || sizeOf(viewport) !== sizeOf(view.profile.viewport)) {
				result.reason = signedIn ? 'The observed browser or viewport differs from the selected view.' : 'The new tab did not show the protected route and heading.';
				return;
			}
			result.signIn = { verified: true, heading: plan.startHeading, at: Date.now(), path: pathOf(plan.start), artifactId: await evidence(lane, 'signin') };
			if (!result.signIn.artifactId) result.reason = 'The protected page was reached, but its sign-in evidence could not be saved.';
		} catch {
			result.reason = signal.aborted ? 'Sign-in stopped before this view was verified.' : 'This view could not prove sign-in within the browser checks.';
		} finally {
			if (result.reason) {
				result.state = 'blocked';
				result.endedAt = Date.now();
			}
		}
	}

	async function follow(lane, step, source) {
		const item = { stepId: step.id, state: 'blocked', ...(replayEnabled ? { verification: 'fresh' } : {}) };
		lane.result.actions.push(item);
		const page = lane.page;
		const destination = new URL(step.expected, plan.start).href;
		const onResponse = response => {
			const request = response.request();
			if (response.url() !== destination || !request.isNavigationRequest()) return;
			try {
				if (request.frame() === page.mainFrame()) item.status = response.status();
			} catch { /* A frame can disappear before its navigation response arrives. */ }
		};
		try {
			signal.throwIfAborted();
			if (page.url() !== source || await isSignInPage(page)) throw Error('The view left the expected signed-in page.');
			if ((await openOverlays(page)).some(overlay => overlay.modal)) {
				const dismissed = await dismissOverlays(page, { rounds: 1 });
				if ((await openOverlays(page)).some(overlay => overlay.modal)) throw Error('A dialog still blocks this view.');
				if (dismissed.length) item.recoveredDialog = true;
			}
			const inventory = await page.evaluate(navigationSections, { inventory: true, label: step.label });
			const candidates = inventory.links.filter(link => link.section === step.section);
			if (inventory.truncated || candidates.length !== 1 || candidates[0].href !== destination) {
				throw Error('The expected link was not unique in this view.');
			}
			const control = page.getByRole('link', { name: step.label, exact: true });
			if (await control.count() !== 1 || await control.evaluate(el =>
				el.tagName === 'A' && !el.hasAttribute('download') && (!el.target || el.target === '_self') ? el.href : null) !== destination) {
				throw Error('The link changed before dispatch.');
			}
			signal.throwIfAborted();
			item.startedAt = Date.now();
			page.on('response', onResponse);
			await lane.browser.interact(() => lane.browser.activate(control, bounded(signal), page));
			await page.waitForURL(destination, { waitUntil: 'domcontentloaded', ...bounded(signal) });
			if (await isSignInPage(page)) {
				item.reason = 'Sign-in expired before the expected outcome could be verified.';
			} else if (item.status >= 400) {
				item.state = 'failed';
				item.reason = `The destination returned HTTP ${item.status}.`;
			} else if (await hasHeading(page, step.heading, signal) && page.url() === destination) {
				item.state = 'passed';
				item.actual = step.expected;
				item.heading = step.heading;
				if (replayEnabled && await openOverlays(page).then(dialogs => !dialogs.some(dialog => dialog.modal)).catch(() => false)) {
					const observation = await observePage(page, { inScope: lane.browser.inScope, origin: new URL(plan.start).origin })
						.catch(() => undefined);
					if (observation?.url === destination) {
						item.fingerprint = createHash('sha256')
							.update(JSON.stringify([observation.url, observation.fingerprint, observation.layout, observation.headings, item.heading, item.status]))
							.digest('hex');
						item.reusedFrom = reuse?.({ view: lane.result, step, action: item });
						if (item.reusedFrom) item.verification = 'reused';
					}
				}
			} else {
				item.state = 'failed';
				item.reason = 'The destination did not show the expected heading.';
				item.expectedHeading = step.heading;
				item.observedHeading = redact(session.id, (await page.getByRole('heading', { level: 1 }).first()
					.innerText({ timeout: 500 }).catch(() => '')).trim().slice(0, 120)) || undefined;
			}
		} catch (error) {
			item.reason = signal.aborted ? 'The run stopped before this action was verified.'
				: !item.startedAt && error.constructor === Error ? String(error.message).slice(0, 150)
				: 'The action or its outcome could not be confirmed. The action was not repeated.';
		} finally {
			page.off('response', onResponse);
			if (item.startedAt) item.endedAt = Date.now();
			if (!item.reusedFrom) item.artifactId = await evidence(lane, step.id).catch(() => undefined);
			if (item.state === 'passed' && !item.artifactId && !item.reusedFrom) {
				item.state = 'inconclusive';
				item.reason = 'The heading matched, but the action evidence could not be saved.';
			}
		}
		if (item.state !== 'passed') {
			lane.result.state = item.state;
			lane.result.reason = item.reason;
			lane.result.endedAt = Date.now();
		}
	}

	try {
		await progress('signin', results);
		// Bound simultaneous browser startup and sign-in on the host. Keep each
		// verified session open so the shared action can still run in all views.
		const queued = [...lanes];
		async function signInNext() {
			while (queued.length && !signal.aborted) await authenticate(queued.shift());
		}
		await Promise.all([signInNext(), signInNext()]);
		await progress('journey', results);
		let source = plan.start;
		for (const step of plan.steps) {
			if (signal.aborted) break;
			await Promise.all(lanes.filter(lane => lane.result.state === 'running').map(lane => follow(lane, step, source)));
			source = new URL(step.expected, plan.start).href;
			await progress('journey', results);
		}
	} finally {
		signal.removeEventListener('abort', abort);
		await stop();
	}
	for (const result of results) {
		for (const step of plan.steps.slice(result.actions.length)) result.actions.push({ stepId: step.id, state: 'not_executed' });
		if (result.state === 'running') {
			result.state = result.actions.every(item => item.state === 'passed') ? 'passed' : 'blocked';
			if (result.state === 'blocked') result.reason = 'The run stopped before every action could be verified.';
		} else if (result.state === 'queued') {
			result.state = 'blocked';
			result.reason = 'The run stopped before this view was admitted.';
		}
		result.endedAt ??= Date.now();
	}
	return { views: results, steps: plan.steps.map(step => ({ id: step.id, label: step.label })),
		peakConcurrentActions: Math.max(0, ...plan.steps.map(step => peakOverlap(results.flatMap(view => view.actions.filter(action => action.stepId === step.id))))) };
}
