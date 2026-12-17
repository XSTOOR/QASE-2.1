import { randomUUID } from 'node:crypto';
import { createQaBrowser, primaryProfile } from './browser.js';
import { navigationSections } from './pageTools.js';
import { navigationAdapter } from './navigationTool.js';
import { isSignInPage } from './signin.js';
import { classifyNavigationError } from './navigationDiagnostics.js';

// The first replay format is deliberately small. Only the approved public
// route, device and navigation expectations cross the recording boundary.
// No user messages, HTML, storage state, request data or old evidence.
function validate(spec) {
	const url = new URL(spec.start);
	const path = value => typeof value === 'string' && /^\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]*$/i.test(value)
		&& !/(?:^|\/)(?:logout|signout|delete|remove|unsubscribe|reset|purchase|checkout|submit)(?:\/|$)/i.test(value);
	const text = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} .,'’&()-]{0,119}$/u.test(value) && value.trim() === value;
	if (url.origin + url.pathname !== spec.start || !path(url.pathname)
		|| !['https:', 'http:'].includes(url.protocol) || spec.access !== 'public-read-only'
		|| !['chromium', 'firefox', 'webkit'].includes(spec.engine) || spec.device !== 'desktop'
		|| !Array.isArray(spec.steps) || !spec.steps.length || spec.steps.length > 20) throw Error('Invalid public navigation journey');
	const ids = new Set();
	const steps = spec.steps.map(({ id, label, section, expected, heading }) => {
		if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,47}$/.test(id) || ids.has(id) || !path(expected)
			|| !text(label) || !text(heading) || !['header', 'navigation', 'main', 'footer'].includes(section)) throw Error('Invalid journey step');
		ids.add(id);
		return { id, label, section, expected, heading };
	});
	return { start: spec.start, engine: spec.engine, device: spec.device, access: spec.access, steps };
}

// A caller supplies the approved journey independently on every invocation.
// A saved recording cannot authorize another URL, device, action or expected
// outcome. A changed locator must be explicitly supplied by the caller.
export function planReplay(spec, saved) {
	const approved = validate(spec);
	if (!saved) return { ...approved, version: 1, steps: approved.steps.map(step => ({ ...step, revision: 1 })) };
	const previous = validate(saved);
	if (saved.version !== 1 || typeof saved.runId !== 'string' || !/^[a-f0-9-]{36}$/.test(saved.runId)
		|| previous.start !== approved.start || previous.device !== approved.device || previous.engine !== approved.engine
		|| previous.steps.length !== approved.steps.length) throw Error('Recording does not match the approved journey');
	const steps = approved.steps.map((step, i) => {
		const old = previous.steps[i], revision = saved.steps[i].revision;
		if (step.id !== old.id || step.expected !== old.expected || step.heading !== old.heading
			|| !Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER) throw Error('Replay cannot change step identity or expectations');
		return { ...step, revision: revision + Number(step.label !== old.label || step.section !== old.section) };
	});
	return { ...approved, version: 1, steps };
}

export async function runReadOnlyJourney({ spec, saved, save, sourceSession, env = process.env, signal = AbortSignal.timeout(60000) }) {
	const plan = planReplay(spec, saved);
	const runId = randomUUID();
	const session = { id: runId, mode: 'qa', engine: plan.engine, targetUrl: plan.start, device: plan.device,
		selectedTests: ['navigation'], scopeSelection: ['navigation'] };
	// Only the server's original device settings may affect execution.
	if (sourceSession) {
		session.environmentSnapshot = sourceSession.environmentSnapshot;
		session.deviceLandscape = sourceSession.deviceLandscape;
		session.engineOverride = plan.engine;
		session.browserChannel = sourceSession.browserChannel;
	}
	const profile = primaryProfile(session);
	if (profile.isMobile || profile.hasTouch) throw Error('Replay requires a desktop profile');
	const browser = await createQaBrowser({ session, env, localOnly: true, allowWrites: false });
	const results = [];
	let observedViewport;
	const origin = new URL(plan.start).origin;
	let permitted = plan.start;
	let blocked = false;
	try {
		if (browser.engine !== plan.engine || browser.plan.remote) throw Error('Requested local browser unavailable');
		const { page } = await browser.openPage(profile, { isolated: true, anonymous: true });
		const context = page.context();
		const abort = () => { void context.close().catch(() => {}); };
		signal.addEventListener('abort', abort, { once: true });
		context.once('close', () => signal.removeEventListener('abort', abort));
		signal.throwIfAborted();
		// Replay can load same-origin static assets, never credentials from the
		// original browser, other documents, API calls or write requests.
		await context.routeWebSocket('**/*', socket => { blocked = true; void socket.close(); });
		await context.route('**/*', route => {
			const req = route.request();
			const resource = new URL(req.url());
			if (req.method() === 'GET' && !req.redirectedFrom() && resource.origin === origin && !resource.username && !resource.password) {
				if (req.isNavigationRequest() && req.url() === permitted && req.frame() === page.mainFrame()) return route.fallback();
				if (!req.isNavigationRequest() && ['image', 'stylesheet', 'font', 'script'].includes(req.resourceType())) return route.fallback();
			}
			blocked = true;
			return route.abort('blockedbyclient');
		});
		observedViewport = page.viewportSize();
		if (observedViewport?.width !== profile.viewport.width || observedViewport.height !== profile.viewport.height) throw Error('Unexpected viewport');
		function startBlocked(category, reason, status) {
			return { runId, parentRunId: saved?.runId, runtime: browser.engine, browserVersion: browser.version,
				viewport: observedViewport, startFailure: { category, reason, status },
				results: plan.steps.map(step => ({ stepId: step.id, revision: step.revision, state: 'not_executed' })) };
		}
		if (!await browser.policyAllows(permitted, true)) {
			return startBlocked('target_refused', 'The public start page was refused by the browser policy.');
		}
		let first;
		try { first = await browser.goto(page, permitted, undefined, { timeoutMs: 20000, resolveEntryAlias: false }); }
		catch (error) {
			const category = classifyNavigationError(error);
			const reason = category === 'navigation_timeout' ? 'The start page timed out before any link could be checked.'
				: 'The browser could not open the start page.';
			return startBlocked(category, reason);
		}
		if (!first?.ok()) {
			return startBlocked('http_error_status', first ? 'The start page returned HTTP ' + first.status() + '.'
				: 'The browser did not receive a response from the start page.', first?.status());
		}
		if (page.url() !== permitted || await isSignInPage(page)) {
			return startBlocked('unexpected_redirect', 'The start page did not stay on the recorded public page.');
		}
		for (const step of plan.steps) {
			signal.throwIfAborted();
			const item = { stepId: step.id, revision: step.revision, state: 'blocked' };
			results.push(item);
			const sourceUrl = page.url();
			const target = origin + step.expected;
			const { links, truncated } = await page.evaluate(navigationSections, { inventory: true, label: step.label });
			const inSection = links.filter(link => link.section === step.section);
			if (blocked || sourceUrl !== permitted || truncated || inSection.length !== 1 || inSection[0].href !== target) {
				item.reason = blocked ? 'A disallowed request was blocked.' : 'Expected one matching link in the original section and route.';
				break;
			}
			permitted = target;
			const navigate = navigationAdapter({ browser, request: { label: step.label, expected: step.expected }, isSignInPage,
				replayTarget: target, save: async bytes => bytes && save({ runId, stepId: step.id, bytes, viewport: observedViewport, engine: browser.engine, browserVersion: browser.version, executionLevel: browser.plan.executionLevel }) });
			const result = await navigate({ runId, checkId: step.id, section: step.section, sourceUrl },
				{ page, signal, deadline: Date.now() + 15000 });
			const control = result.controls?.[0];
			if (blocked || result.controls?.length !== 1 || !control?.artifactId || page.url() !== target || control.verdict !== 'passed') {
				item.reason = blocked ? 'A disallowed request was blocked.' : 'Could not verify this navigation with fresh evidence.';
				break;
			}
			item.artifactId = control.artifactId;
			item.status = control.status;
			item.actual = control.actual;
			item.headingMatched = control.heading === step.heading;
			item.state = item.headingMatched ? 'passed' : 'failed';
			if (!item.headingMatched) { item.reason = 'The visible heading differed from the saved expectation.'; break; }
		}
	} finally { await browser.close(); }
	if (blocked && results.at(-1)?.state === 'passed') {
		Object.assign(results.at(-1), { state: 'blocked', reason: 'A disallowed request was blocked.' });
	}
	for (const step of plan.steps.slice(results.length)) results.push({ stepId: step.id, revision: step.revision, state: 'not_executed' });
	const passed = results.every(item => item.state === 'passed');
	return { runId, parentRunId: saved?.runId, runtime: browser.engine, browserVersion: browser.version, viewport: observedViewport, results,
		recording: passed ? { ...plan, runId } : undefined };
}
