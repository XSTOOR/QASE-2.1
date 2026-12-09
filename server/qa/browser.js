/**
 * Browser layer for the QA engine.
 *
 * One Playwright browser per run, one context per viewport profile. The layer
 * owns three safety properties:
 *   1. Scope: top-level navigation stays on the target origin (plus any
 *      operator-allowed origins); off-site navigations are aborted and noted.
 *   2. Read-only interaction: while the engine is interacting (clicking,
 *      typing, submitting) every non-GET request is blocked unless the owner
 *      explicitly authorized test writes. GraphQL *queries* stay allowed so
 *      single-page apps keep rendering.
 *   3. Observation: console errors, page errors, failed requests, response
 *      headers and dialogs are captured per page for the detectors.
 *
 * It also streams JPEG frames to the dashboard's live view.
 */
import { createRuntimeDiagnostics } from './runtimeDiagnostics.js';
import { chromium } from 'playwright';
import { resolveEngine } from '../browserEngines.js';
import { contextOptionsFor } from '../deviceProfiles.js';
import { environmentEmulationOptions, connectBrowserstack } from '../browserstackProvider.js';
import { userAgentFor } from '../deviceRuntimeProfiles.js';
import { resolveRunRuntime } from '../runRuntime.js';
import { OBSERVER_SCRIPT } from './detectors/pageAudit.js';
import { createBrowserPolicy } from '../browserPolicy.js';
import { createCdpConnectionManager } from './cdp/connectionManager.js';

/**
 * The agent cursor: a pointer drawn inside the page (closed shadow root,
 * pointer-events none, invisible to elementFromPoint and to text detectors) so
 * the live preview shows where the agent is about to act. It glides to the
 * target, shows a short label, ripples on click and fades when idle.
 */
const CURSOR_SCRIPT = `(() => {
	if (window.__qaseCursor) return;
	let host, root, dot, tag, ring, hideTimer, x = -40, y = -40;
	function mount() {
		if (host?.isConnected) return true;
		if (!document.documentElement) return false;
		host = document.createElement('qase-cursor');
		host.setAttribute('data-qase-ignore', '');
		host.setAttribute('aria-hidden', 'true');
		host.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;';
		root = host.attachShadow({ mode: 'closed' });
		root.innerHTML = '<style>' +
			'.c{position:fixed;left:0;top:0;transition:transform .42s cubic-bezier(.2,.8,.2,1),opacity .3s;opacity:0;will-change:transform}' +
			'.c svg{display:block;filter:drop-shadow(0 2px 4px rgba(0,0,0,.35))}' +
			'.t{position:absolute;left:20px;top:20px;white-space:nowrap;font:600 11px/1 ui-monospace,SFMono-Regular,Menlo,monospace;letter-spacing:.02em;color:#ffffff;background:#1E40AF;padding:5px 7px;border-radius:4px;box-shadow:0 2px 8px rgba(0,0,0,.25);max-width:280px;overflow:hidden;text-overflow:ellipsis}' +
			'.r{position:fixed;left:0;top:0;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid #1E40AF;opacity:0;pointer-events:none}' +
			'.r.go{animation:p .55s ease-out}' +
			'@keyframes p{0%{opacity:.9;transform:var(--at) scale(.3)}100%{opacity:0;transform:var(--at) scale(1.5)}}' +
			'</style><div class="r"></div><div class="c"><svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2.5l15 8.6-6.6 1.6 3.9 7-2.6 1.4-3.9-7-4.8 4.6z" fill="#1E40AF" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round"/></svg><div class="t">QASE</div></div>';
		dot = root.querySelector('.c'); tag = root.querySelector('.t'); ring = root.querySelector('.r');
		document.documentElement.appendChild(host);
		return true;
	}
	window.__qaseCursor = (nx, ny, label, click) => {
		if (!mount()) return;
		x = nx; y = ny;
		dot.style.opacity = '1';
		dot.style.transform = 'translate(' + (x - 4) + 'px,' + (y - 3) + 'px)';
		tag.textContent = label || 'QASE';
		tag.style.display = label === '' ? 'none' : 'block';
		if (click) {
			ring.style.setProperty('--at', 'translate(' + x + 'px,' + y + 'px)');
			ring.classList.remove('go'); void ring.offsetWidth; ring.classList.add('go');
		}
		clearTimeout(hideTimer);
		hideTimer = setTimeout(() => { if (dot) dot.style.opacity = '0'; }, 2600);
	};
	window.__qaseCursorHide = () => { clearTimeout(hideTimer); if (dot) { dot.style.transition = 'none'; dot.style.opacity = '0'; void dot.offsetWidth; dot.style.transition = ''; } };
})();`;

/** Runs in every new page of a signed-in context: puts back the sign-in tab's sessionStorage. */
function RESTORE_SESSION_STORAGE(snapshot) {
	try {
		if (location.origin !== snapshot.origin) return;
		for (const [key, value] of Object.entries(snapshot.items)) if (sessionStorage.getItem(key) === null) sessionStorage.setItem(key, value);
	} catch { /* storage disabled */ }
}

export const VIEWPORTS = Object.freeze({
	desktop: { name: 'desktop', label: 'Desktop 1440×900', viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
	tablet: { name: 'tablet', label: 'Tablet 820×1180', viewport: { width: 820, height: 1180 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
	mobile: { name: 'mobile', label: 'Mobile 390×844', viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true,
		userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' }
});

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_EVENTS = 400;

function isGraphQlQuery(request) {
	if (request.method() !== 'POST') return false;
	const body = request.postData() ?? '';
	if (!/"query"\s*:/.test(body)) return false;
	return !/\bmutation\b/.test(body);
}

export function allowedOrigins(targetUrl, env = process.env) {
	const origins = new Set();
	try { origins.add(new URL(targetUrl).origin); } catch { /* invalid target is handled by the engine */ }
	for (const entry of String(env.QASE_BROWSER_ALLOWED_ORIGINS ?? '').split(',').map(item => item.trim()).filter(Boolean)) origins.add(entry);
	return origins;
}

function originAllowed(url, origins) {
	let parsed;
	try { parsed = new URL(url); } catch { return false; }
	if (['about:', 'data:', 'blob:'].includes(parsed.protocol)) return true;
	for (const origin of origins) {
		if (origin === parsed.origin) return true;
		const wildcard = origin.match(/^(https?):\/\/\*\.(.+)$/);
		if (wildcard && parsed.protocol === `${wildcard[1]}:` && parsed.hostname.endsWith(`.${wildcard[2]}`)) return true;
	}
	return false;
}

/** The session's own device/environment becomes the "primary" profile. */
export function primaryProfile(session) {
	const environment = session.environmentSnapshot;
	const emulation = environment
		? environmentEmulationOptions(environment)
		: contextOptionsFor(session.device ?? 'desktop', { landscape: session.deviceLandscape === true });
	if (!emulation?.viewport) return { ...VIEWPORTS.desktop };
	let viewport = { ...emulation.viewport };
	// Landscape applies to an environment's device as it does to a legacy device profile.
	if (environment && session.deviceLandscape === true && (emulation.isMobile || emulation.hasTouch) && viewport.height > viewport.width) {
		viewport = { width: viewport.height, height: viewport.width };
	}
	// A selected environment sends its own device's user agent (iPhone Safari,
	// Android Firefox, Windows Edge…), never desktop Chrome's.
	const userAgent = environment
		? userAgentFor(environment.platform, environment.osVersion, environment.browserCode, environment.browserVersion) ?? undefined
		: emulation.userAgent;
	return {
		name: emulation.isMobile || emulation.hasTouch ? 'device' : 'desktop',
		deviceType: environment?.deviceType ?? (emulation.isMobile ? 'mobile' : 'desktop'),
		label: `${environment?.device ?? session.device ?? 'Device'} ${viewport.width}×${viewport.height}`,
		viewport,
		deviceScaleFactor: emulation.deviceScaleFactor ?? 1,
		isMobile: Boolean(emulation.isMobile),
		hasTouch: Boolean(emulation.hasTouch),
		userAgent
	};
}

/** Resolve QA coverage once. The existing tablet preset supplies the narrower
 * layout width, and the mobile layout selection supplies the phone preset. */
export function interactionViewports([primary, ...secondary]) {
	return [primary, ...secondary.filter(profile => profile.isMobile).slice(0, 1)];
}

export function plannedViewports(session, responsive, scopes, retry) {
	const inherited = retry?.viewports;
	const primary = inherited?.[0] ?? primaryProfile(session);
	if (inherited && retry.scenario.unit === 'interactions') return interactionViewports(inherited);
	if (!responsive) return [primary];
	if (inherited) return inherited;
	const profiles = [primary];
	if (primary.isMobile || primary.deviceType === 'tablet') {
		if (!scopes || scopes.includes('desktop-layout')) profiles.push(VIEWPORTS.desktop);
		if (primary.deviceType === 'tablet' && scopes?.includes('mobile-layout')) profiles.push(VIEWPORTS.mobile);
	} else {
		if (!scopes || scopes.includes('mobile-layout')) profiles.push(VIEWPORTS.mobile);
		if (!scopes || scopes.includes('desktop-layout')) profiles.push(VIEWPORTS.tablet);
	}
	return profiles;
}

/** The run's runtime plan; old runs without an environment keep their stored engine. */
export function runtimePlan(session, dependencies) {
	return resolveRunRuntime({ environment: session.environmentSnapshot, engine: session.engine ?? 'chromium', permissionScenario: session.permissionScenario }, dependencies);
}

export async function createQaBrowser({ session, allowWrites = false, publishFrame, onBlocked, viewportPlan, onContext, onViewport, diagnostics = createRuntimeDiagnostics({ session }), runId, logger, env = process.env, headless = env.QASE_HEADLESS !== 'false' } = {}) {	// One plan for every mode: the engine follows the selected browser, an
	// unrunnable selection is refused, a branded binary or device farm is used
	// when available (server/runRuntime.js).
	const plan = await runtimePlan(session);
	const engine = plan.remote ? { id: plan.engineId, launch: {} } : await resolveEngine(plan.engineId);
	if (!plan.remote && !plan.brandedExecutablePath && !engine.available) throw Object.assign(new Error(engine.reason ?? `The ${engine.id} browser is not available.`), { code: 'ENGINE_UNAVAILABLE' });
	let brandedLaunchError;
	let browser;
	if (plan.remote) browser = await connectBrowserstack(chromium, plan.connectOptions);
	else if (plan.brandedExecutablePath) {
		try { browser = await engine.type.launch({ headless, ...engine.launch, executablePath: plan.brandedExecutablePath }); }
		catch (error) {
			// The genuine binary failed to start: use the bundled engine and say so.
			brandedLaunchError = String(error?.message ?? error).split('\n')[0].slice(0, 300);
			if (!engine.available) throw Object.assign(new Error(`The installed browser failed to start (${brandedLaunchError}) and no bundled ${engine.id} is available.`), { code: 'ENGINE_UNAVAILABLE' });
			browser = await engine.type.launch({ headless, ...engine.launch });
		}
	} else browser = await engine.type.launch({ headless, ...engine.launch });
	const runtimeEngine = browser.browserType().name();
	const runtimeVersion = browser.version() || null;
	// Local contexts below apply the selected viewport, DPR and input settings.
	// A remote connection alone cannot establish whether the provider used hardware.
	const launchIdentity = {
		engine: runtimeEngine,
		version: runtimeVersion,
		browserBrand: null,
		emulationMode: plan.remote ? null : 'emulated',
		sources: {
			engine: 'playwright.browserType().name()',
			version: runtimeVersion ? 'playwright.browser.version()' : null,
			browserBrand: null,
			emulationMode: plan.remote ? null : 'local browser context configuration'
		}
	};
	let closing = false;
	browser.once('disconnected', () => { if (!closing) diagnostics.issue('Browser disconnected'); });	// DOM Engine (Phase 2): one CDP connection manager per run-browser, attached
	// to the existing Chromium pages. Non-Chromium engines and remote
	// (connectOverCDP) farms report `unsupported` instead of ever throwing.
	const cdp = createCdpConnectionManager({ browser, engineId: engine.id, plan, runId, logger });
	const origins = allowedOrigins(session.targetUrl, env);
	const showCursor = env.QASE_AGENT_CURSOR !== 'false';
	// The existing browser policy keeps private-network (SSRF) protection and
	// scheme rules identical to every other QASE mode. Verdicts are cached per origin.
	const policy = createBrowserPolicy({ getTargetUrl: () => session.targetUrl, environment: env });
	const verdicts = new Map();
	const policyAllows = async (url, topLevel = false) => {
		let parsed;
		try { parsed = new URL(url); } catch { return false; }
		if (['data:', 'blob:', 'about:'].includes(parsed.protocol)) return true;
		const key = `${topLevel ? 'nav' : 'req'}:${parsed.origin}`;
		if (!verdicts.has(key)) verdicts.set(key, (topLevel ? policy.evaluateNavigation(url) : policy.evaluateRequest(url)).then(result => result.allowed !== false).catch(() => false));
		return verdicts.get(key);
	};
	const contexts = new Map();
	const plannedPosts = new WeakMap();
	let interacting = 0;
	let writesAllowedUntil = 0;
	let storageState;
	let sessionSnapshot; // { origin, items } — sessionStorage is per tab and never part of storageState
	const contextKeys = new WeakMap();
	const chromeSessions = new WeakMap();
	function chromeSession(page) {
		if (!chromeSessions.has(page)) chromeSessions.set(page, page.context().newCDPSession(page));
		return chromeSessions.get(page);
	}
	const pageRequests = new WeakMap(); // page → Map(request → start time)
	const settledUrls = new WeakMap(); // page → URL of the document last settled
	const recentAims = new Map(); // locator → { aim, at }: pointAt and the press share one measurement
	const touchContexts = new WeakSet(); // contexts emulating a touch screen
	let activePage;
	let frameTimer;
	let lastFrameKey;
	let lastFrame;
	// Every refusal is counted so detectors and the explorer can tell harness
	// side-effects (a blocked write or sign-in redirect) from real site defects.
	const blockedCounts = { write_blocked: 0, offsite_navigation: 0, policy: 0 };
	const blockedByPage = new WeakMap();
	const recentBlocked = [];
	const noteBlocked = (event, request) => {
		diagnostics.markBlocked(request);
		blockedCounts[event.kind] = (blockedCounts[event.kind] ?? 0) + 1;
		try {
			const page = request.frame().page();
			const counts = blockedByPage.get(page) ?? {};
			counts[event.kind] = (counts[event.kind] ?? 0) + 1;
			if (event.navigation) counts.navigation = (counts.navigation ?? 0) + 1;
			blockedByPage.set(page, counts);
		} catch { /* Early navigations may have no frame. Global counts still apply. */ }
		recentBlocked.push({ ...event, ts: Date.now() });
		if (recentBlocked.length > 50) recentBlocked.shift();
		onBlocked?.(event);
	};

	// anonymous: never carries the signed-in state (authorization checks).
	// isolated: a private context the caller owns (offline/network emulation).
	async function context(profile, { reducedMotion, colorScheme, anonymous = false, isolated = false } = {}) {
		if (viewportPlan) {
			const allowed = viewportPlan.find(p => p.name === profile.name && p.viewport.width === profile.viewport.width && p.viewport.height === profile.viewport.height);
			if (!allowed || (plan.remote && allowed !== viewportPlan[0])) throw new Error('Viewport unavailable for this run');
			profile = allowed;
		}
		const key = `${profile.name}:${reducedMotion ?? 'no-preference'}:${colorScheme ?? 'light'}:${anonymous ? 'anon' : 'user'}`;
		if (!isolated && contexts.has(key)) return contexts.get(key);
		// A device-farm browser is the real device: no emulation on top of it.
		const created = plan.remote ? await browser.newContext({
			...(storageState && !anonymous ? { storageState } : {}),
			reducedMotion: reducedMotion ?? 'no-preference',
			colorScheme: colorScheme ?? 'light',
			acceptDownloads: false
		}) : await browser.newContext({
			viewport: profile.viewport,
			deviceScaleFactor: profile.deviceScaleFactor,
			isMobile: engine.id === 'firefox' ? undefined : profile.isMobile,
			hasTouch: profile.hasTouch,
			// Headless Chromium announces itself as "HeadlessChrome", which some sign-in
			// pages and firewalls reject; desktop profiles use the regular Chrome string.
			userAgent: contextUserAgent(profile),
			reducedMotion: reducedMotion ?? 'no-preference',
			colorScheme: colorScheme ?? 'light',
			...(storageState && !anonymous ? { storageState } : {}),
			serviceWorkers: 'block',
			acceptDownloads: false,
			ignoreHTTPSErrors: false
		});
		if (plan.permissions.length) await created.grantPermissions(plan.permissions).catch(() => {});
		if (profile.hasTouch && !plan.remote) touchContexts.add(created);
		contextKeys.set(created, key);
		onContext?.(profile);
		if (env.NODE_ENV === 'test' && env.QASE_TEST_VIEWPORT_TRACE === 'true' && new URL(session.targetUrl).hostname === '127.0.0.1') {
			await created.addInitScript(identity => {
				if (location.origin === identity.origin) window.__qaViewportTrace = { ...identity, documentId: crypto.randomUUID() };
			}, { origin: new URL(session.targetUrl).origin, runId: session.id, contextId: crypto.randomUUID(), configured: profile.viewport, configuredDpr: profile.deviceScaleFactor });
		}
		// Every context this run creates becomes CDP-ownable (session isolation).
		cdp.registerContext(created);
		await created.addInitScript(OBSERVER_SCRIPT);
		if (showCursor) await created.addInitScript(CURSOR_SCRIPT);
		if (sessionSnapshot && !anonymous) await created.addInitScript(RESTORE_SESSION_STORAGE, sessionSnapshot);
		await created.route('**/*', async route => {
			const request = route.request();
			try {
				// request.frame() throws for some navigations (e.g. form POSTs before commit); treat those as top-level.
				const topLevel = request.isNavigationRequest() && (() => { try { return request.frame() === request.frame().page().mainFrame(); } catch { return true; } })();
				// A blocked top-level navigation answers 204 No Content, so the tab stays on
				// the current page (with its state) instead of showing a browser error page.
				const refuse = () => topLevel ? route.fulfill({ status: 204, body: '' }) : route.abort('blockedbyclient');
				if (topLevel && !originAllowed(request.url(), origins)) {
					noteBlocked({ kind: 'offsite_navigation', url: request.url(), method: request.method(), navigation: true }, request);
					return await refuse();
				}
				if (!await policyAllows(request.url(), false)) {
					noteBlocked({ kind: 'policy', url: request.url(), method: request.method(), navigation: topLevel }, request);
					return await refuse();
				}
				if (!allowWrites && Date.now() > writesAllowedUntil && !SAFE_METHODS.has(request.method()) && (interacting > 0 || request.isNavigationRequest()) && !isGraphQlQuery(request)) {
					noteBlocked({ kind: 'write_blocked', url: request.url(), method: request.method(), navigation: request.isNavigationRequest() }, request);
					return await refuse();
				}
				if (request.method() === 'POST' && ['xhr','fetch'].includes(request.resourceType())) {
					const frame = request.frame();
					const page = frame.page();
					const planned = plannedPosts.get(page);
					if (planned?.url === request.url() && frame === page.mainFrame() && new URL(frame.url()).origin === new URL(planned.url).origin) {
						if (planned.sent) {
							noteBlocked({kind:'write_blocked', url:planned.url, method:'POST', navigation:false}, request);
							return await route.abort('blockedbyclient');
						}
						planned.sent = true;
						// Chromium may resend a POST on a reused connection if the server
						// commits the write and the response is lost. Forward this save once.
						let response;
						try {
							response = await route.fetch({maxRetries:0, maxRedirects:0});
							await route.fulfill({response});
						} catch {
							await route.abort('failed').catch(() => {});
						} finally {
							await response?.dispose().catch(() => {});
						}
						return;
					}
				}
				return await route.continue();
			} catch {
				// Never leave a request unrouted. A write we could not classify is blocked.
				if (!SAFE_METHODS.has(request.method())) await route.abort('blockedbyclient').catch(() => {});
				else await route.continue().catch(() => {});
			}
		});
		if (!isolated) contexts.set(key, created);
		return created;
	}

	/** Opens a page with observation hooks. Returns { page, log }. `onLogClose` is called when the page closes so callers can harvest the log before it is discarded. */
	async function openPage(profile, options = {}, onLogClose = options.onLogClose) {
		delete options.onLogClose;
		const ctx = await context(profile, options);
		const page = await ctx.newPage();
		const size = page.viewportSize();
		if (size) onViewport?.(profile.name, size);
		const log = { console: [], pageErrors: [], failedRequests: [], responses: [], dialogs: [], websockets: [], mainResponse: undefined, url: undefined };
		// Requests in flight, for settle(): an action is done when what it started has finished.
		const inflight = new Map();
		pageRequests.set(page, inflight);
		log.runtime = diagnostics.attach(page, log, inflight);
		if (diagnostics.enabled && engine.id === 'chromium') {
			try { await log.runtime.useCDP(await chromeSession(page)); }
			catch { diagnostics.issue('Chrome session unavailable; Playwright monitoring continued'); }
		}
		const push = (list, item) => { if (list.length < MAX_EVENTS) list.push(item); };
		page.on('dialog', dialog => {
			push(log.dialogs, { type: dialog.type(), message: diagnostics.policy.message(dialog.message()), ts: Date.now() });
			dialog.dismiss().catch(() => {});
		});
		page.on('popup', popup => popup.close().catch(() => {}));
		page.on('websocket', socket => {
			const entry = { url: diagnostics.policy.url(socket.url()), frames: 0, errors: [], closedAt: undefined, openedAt: Date.now() };
			push(log.websockets, entry);
			socket.on('framereceived', () => { entry.frames++; });
			socket.on('framesent', () => { entry.frames++; });
			socket.on('socketerror', error => { if (entry.errors.length < 5) entry.errors.push(diagnostics.policy.message(error)); });
			socket.on('close', () => { entry.closedAt = Date.now(); });
		});
		activePage = page;
		// Isolated pages own their context: closing the page closes it.
		// Phase 11 (#21820): hand the finished log to the engine's evidence
		// registry before it goes out of scope. Best effort, never blocks.
		if (onLogClose) page.once('close', () => { try { onLogClose(log); } catch { /* best effort */ } });
		if (options.isolated) page.once('close', () => { ctx.close().catch(() => {}); });
		return { page, log };
	}

	/** Navigates and waits for a settled render. Returns the main response or undefined. */
	async function goto(page, url, log, { timeoutMs = 30000, quietMs } = {}) {
		let response;
		if (log) log.url = url;
		try {
			response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
		} catch (error) {
			if (log) log.navigationError = String(error.message).split('\n')[0].slice(0, 300);
			throw error;
		}
		await settle(page, { ...(quietMs ? { quietMs } : {}), load: true });
		if (log && response) {
			let headers = {};
			try {
				const allowed = ['content-security-policy', 'strict-transport-security', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'server', 'x-powered-by', 'x-aspnet-version'];
				const received = response.headers();
				for (const name of allowed) if (received[name]) headers[name] = received[name].replace(/'nonce-[^']+'/gi, "'nonce-[redacted]'");
			} catch { /* headers unavailable */ }
			log.mainResponse = { url: response.url(), status: response.status(), headers, statusContract: log.runtime?.hasStatusContract(response.request()) };
		}
		return response;
	}

	/** Waits briefly for network quiet and fonts/images, never failing. */
	/**
	 * Waits until the page has reacted: no request started by the action is still
	 * pending and the DOM has been still for a moment. Long-lived connections
	 * (polling, streams, analytics beacons older than 2 s) do not count, so a
	 * busy app settles as soon as it is visibly done instead of waiting out the
	 * cap; the cap (quietMs + 1 s) still bounds pages that never go still.
	 */
	async function settle(page, { quietMs = 2500, load = false } = {}) {
		await page.waitForLoadState('load', { timeout: 15000 }).catch(() => {});
		// A fresh document (a navigation, or an action that changed the URL) keeps the
		// careful wait: scripts often finish wiring the page after the load event.
		const url = page.url();
		if (load || settledUrls.get(page) !== url) {
			await page.waitForLoadState('networkidle', { timeout: quietMs + 1000 }).catch(() => {});
			await page.evaluate(() => document.fonts?.ready?.then(() => true)).catch(() => {});
			await page.waitForTimeout(300).catch(() => {});
			settledUrls.set(page, page.url());
			return;
		}
		const started = Date.now();
		const cap = started + quietMs + 1000;
		const inflight = pageRequests.get(page);
		await page.evaluate(() => {
			if (window.__qaseMutationWatch) return;
			window.__qaseMutationWatch = true;
			window.__qaseLastMutation = performance.now();
			new MutationObserver(list => {
				for (const record of list) {
					const node = record.target.nodeType === 1 ? record.target : record.target.parentElement;
					if (node?.closest?.('[id^="__qase"]')) continue;
					window.__qaseLastMutation = performance.now();
					return;
				}
			}).observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
		}).catch(() => {});
		while (Date.now() < cap && !page.isClosed()) {
			const now = Date.now();
			const pending = inflight ? [...inflight.values()].some(at => now - at < 2000) : false;
			const still = await page.evaluate(() => performance.now() - (window.__qaseLastMutation ?? 0)).catch(() => 1000);
			if (!pending && still >= 450 && now - started >= 200) break;
			await page.waitForTimeout(100).catch(() => {});
		}
		await page.evaluate(() => document.fonts?.ready?.then(() => true)).catch(() => {});
	}

	/** Runs `work` with non-GET requests blocked (unless writes are authorized). */
	/**
	 * Moves the agent cursor to a locator (or a point) and labels the action.
	 * Purely visual; never throws, and costs ~0.4 s so viewers can follow it.
	 */
	async function pointAt(page, target, label, { click = true } = {}) {
		if (!showCursor || !page || page.isClosed()) return;
		try {
			// The cursor shows the exact point the press will use (aimPoint), not a guess.
			const aim = target && typeof target.boundingBox === 'function' ? await aimPoint(target) : undefined;
			let box = aim ? { x: aim.x, y: aim.y, width: 0, height: 0 } : target && typeof target.boundingBox === 'function' ? await target.boundingBox({ timeout: 1500 }) : target;
			if (!box) return;
			const x = Math.round(box.x + (box.width ?? 0) / 2);
			const y = Math.round(box.y + (aim ? 0 : Math.min((box.height ?? 0) / 2, 24)));
			await page.evaluate(([px, py, text]) => window.__qaseCursor?.(px, py, text, false), [x, y, String(label ?? '').slice(0, 60)]);
			await page.waitForTimeout(240);
			if (click) await page.evaluate(([px, py, text]) => window.__qaseCursor?.(px, py, text, true), [x, y, String(label ?? '').slice(0, 60)]);
		} catch { /* the cursor is cosmetic */ }
	}

	/**
	 * A screenshot for the model with each listed control's ref drawn on it
	 * (set-of-marks), so what the model sees maps to what it can press. The
	 * marks exist only for the capture; evidence screenshots never carry them.
	 */
	let marking = false; // live-view frames skip the instant the marks are drawn
	async function markedScreenshot(page, { quality = 55 } = {}) {
		await hideCursor(page);
		marking = true;
		await page.evaluate(() => {
			document.getElementById('__qase_marks')?.remove();
			const layer = document.createElement('div');
			layer.id = '__qase_marks'; layer.setAttribute('aria-hidden', 'true');
			layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;contain:strict';
			const placed = [];
			for (const element of document.querySelectorAll('[data-qase-ref]')) {
				const r = element.getBoundingClientRect();
				if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) continue;
				const style = getComputedStyle(element);
				if (style.visibility === 'hidden' || style.display === 'none') continue;
				const box = document.createElement('div');
				box.style.cssText = `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;outline:1px solid rgba(220,30,30,.55)`;
				const tag = document.createElement('div');
				tag.textContent = element.getAttribute('data-qase-ref');
				let x = Math.max(0, Math.min(r.left, innerWidth - 30)); let y = Math.max(0, r.top - 11 < 0 ? r.top : r.top - 11);
				// Keep tags readable when controls are packed together.
				while (placed.some(([px, py]) => Math.abs(px - x) < 26 && Math.abs(py - y) < 11)) y += 11;
				placed.push([x, y]);
				tag.style.cssText = `position:fixed;left:${x}px;top:${y}px;font:600 9px/11px ui-monospace,Menlo,monospace;background:#d01e1e;color:#fff;padding:0 2px;border-radius:2px`;
				layer.append(box, tag);
			}
			document.documentElement.appendChild(layer);
		}).catch(() => {});
		try { return await page.screenshot({ type: 'jpeg', quality }); }
		finally { await page.evaluate(() => document.getElementById('__qase_marks')?.remove()).catch(() => {}); marking = false; }
	}

	/** Hides the cursor before evidence screenshots, so reviewers never see it. */
	async function hideCursor(page) {
		if (showCursor && page && !page.isClosed()) await page.evaluate(() => window.__qaseCursorHide?.()).catch(() => {});
	}

	/**
	 * Presses a control the way the device's user would: a tap (touch events,
	 * then the click) on a touch screen, a mouse click elsewhere.
	 */
	function observeAction(page, element, name, run) {
		return diagnostics.action(page, { name, element, run, executed: () => true });
	}

	async function activate(locator, options = {}, page) {
		let touch = false;
		try { touch = touchContexts.has((page ?? locator.page()).context()); } catch { /* detached locator */ }
		// Press where the element itself is hit, not its geometric centre: the centre of a
		// list row or card is often a nested control (Reply, Delete, a menu) — a wrong click.
		const aim = options.position ? undefined : await aimPoint(locator);
		const pressOptions = aim ? { ...options, position: aim.position } : options;
		const perform = () => {
			if (!touch) return locator.click(pressOptions);
			const { button, clickCount, delay, ...tapOptions } = pressOptions;
			return locator.tap(tapOptions);
		};
		return observeAction(page ?? locator.page?.(), locator, 'click', perform);
	}

	/**
	 * A point inside the element that the browser really routes to it: the hit
	 * element is the element or a non-interactive descendant, never another
	 * control nested inside or laid over it. Returns viewport coordinates and the
	 * element-relative position, or undefined when no such point is visible
	 * (Playwright's own checks then decide).
	 */
	async function aimPoint(locator) {
		const key = locator;
		const cached = recentAims.get(key);
		if (cached && Date.now() - cached.at < 1500) return cached.aim;
		const aim = await measureAim(locator);
		recentAims.clear();
		if (aim) recentAims.set(key, { aim, at: Date.now() });
		return aim;
	}

	async function measureAim(locator) {
		try {
			await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
			return await locator.evaluate(element => {
				const interactive = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=switch],[contenteditable=true],[onclick]';
				const r = element.getBoundingClientRect();
				if (r.width < 1 || r.height < 1) return undefined;
				const owns = hit => {
					if (!hit || !(hit === element || element.contains(hit))) return false;
					const control = hit.closest(interactive);
					return !control || control === element || !element.contains(control);
				};
				const xs = [0.5, 0.25, 0.75, 0.1, 0.9]; const ys = [0.5, 0.3, 0.7, 0.15, 0.85];
				// Text first: the label of a row or button is the safest place to press.
				const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
				for (let node = walker.nextNode(), n = 0; node && n < 40; node = walker.nextNode(), n++) {
					if (!node.textContent.trim()) continue;
					const range = document.createRange(); range.selectNodeContents(node);
					const box = range.getBoundingClientRect();
					const px = Math.min(box.left + Math.min(box.width / 2, 12), r.right - 1); const py = box.top + box.height / 2;
					if (box.width > 0 && px >= 0 && py >= 0 && px < innerWidth && py < innerHeight && owns(document.elementFromPoint(px, py))) return { x: px, y: py, position: { x: px - r.left, y: py - r.top } };
				}
				for (const fy of ys) for (const fx of xs) {
					const px = r.left + r.width * fx; const py = r.top + r.height * fy;
					if (px < 0 || py < 0 || px >= innerWidth || py >= innerHeight) continue;
					if (owns(document.elementFromPoint(px, py))) return { x: px, y: py, position: { x: px - r.left, y: py - r.top } };
				}
				return undefined;
			}, undefined, { timeout: 2000 });
		} catch { return undefined; }
	}

	async function interact(work) {
		interacting++;
		try { return await work(); }
		finally { setTimeout(() => { interacting = Math.max(0, interacting - 1); }, 1500); }
	}

	/** Permits writes for a bounded window (the test-account sign-in submit only). */
	async function permitWritesFor(windowMs, work) {
		writesAllowedUntil = Date.now() + windowMs;
		try { return await work(); }
		finally { writesAllowedUntil = 0; }
	}

	/** Later contexts start signed in; existing contexts are closed and recreated on demand. */
	/**
	 * Adopts a signed-in session for every later page. `state` carries cookies,
	 * localStorage and IndexedDB; `sessionStorage` (one origin's items) is restored
	 * into each new tab, because many single-page apps keep their tokens there.
	 * `keep` is the context that actually signed in: it stays open and is reused,
	 * so pages for that profile run in the exact browser state that logged in.
	 */
	async function useSignedInState(state, { sessionStorage, keep } = {}) {
		storageState = state || undefined;
		sessionSnapshot = state && sessionStorage?.origin && Object.keys(sessionStorage.items ?? {}).length ? sessionStorage : undefined;
		const keepKey = keep && state ? contextKeys.get(keep) : undefined;
		for (const ctx of contexts.values()) if (ctx !== keep || !keepKey) await ctx.close().catch(() => {});
		contexts.clear();
		if (keepKey) {
			contexts.set(keepKey, keep);
			if (sessionSnapshot) await keep.addInitScript(RESTORE_SESSION_STORAGE, sessionSnapshot).catch(() => {});
		}
	}

	function startFrames(intervalMs = Number(env.QASE_FRAME_INTERVAL_MS) || 700) {
		stopFrames();
		let capturing = false;
		const timer = setInterval(async () => {
			const page = activePage;
			if (!page || page.isClosed() || marking || capturing) return;
			capturing = true;
			try {
				const quality = Number(env.QASE_FRAME_QUALITY) || 55;
				// A clipped Chromium screenshot can resize a high-DPI document as its target closes.
				// Capture the current compositor surface directly for asynchronous live frames.
				const base64 = engine.id === 'chromium' && !plan.remote
					? (await (await chromeSession(page)).send('Page.captureScreenshot', { format: 'jpeg', quality, fromSurface: true, captureBeyondViewport: false })).data
					: (await page.screenshot({ type: 'jpeg', quality, timeout: 1500, animations: 'allow' })).toString('base64');
				const key = `${base64.length}:${base64.slice(-64)}`;
				if (key === lastFrameKey) return;
				const title = await page.title().catch(() => '');
				if (timer !== frameTimer || page !== activePage || page.isClosed()) return;
				lastFrameKey = key;
				lastFrame = { base64, mimeType: 'image/jpeg', url: page.url(), title, viewport: page.viewportSize(), ts: Date.now() };
				publishFrame?.(lastFrame);
			} catch { /* frames across navigations fail; the next tick recovers */ }
			finally { capturing = false; }
		}, intervalMs);
		frameTimer = timer;
		frameTimer.unref?.();
	}

	function stopFrames() {
		if (frameTimer) clearInterval(frameTimer);
		frameTimer = undefined;
	}

	async function close() {
		closing = true;
		await diagnostics.flush();
		stopFrames();
		// DOM Engine: release every CDP session before the browser goes away.
		await cdp.cleanupAll().catch(() => {});
		for (const ctx of contexts.values()) await ctx.close().catch(() => {});
		contexts.clear();
		await browser.close().catch(() => {});
	}

	function contextUserAgent(profile) {
		if (plan.remote) return undefined;
		if (profile.userAgent) return profile.userAgent;
		if (engine.id === 'chromium' && runtimeVersion) {
			return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${runtimeVersion.split('.')[0]}.0.0.0 Safari/537.36`;
		}
	}

	/** Read the page's user agent, viewport, pixel ratio and touch settings. */
	async function observeRuntime(profile) {
		let facts = {};
		try {
			const { page } = await openPage(profile, { isolated: true });
			try {
				// A device-width page, so a phone reports its screen width rather than
				// the 980px layout viewport it gives pages without a viewport tag.
				await page.setContent('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>runtime</title>').catch(() => {});
				// Branded Chromium-family builds (e.g. Opera GX) finish their internal
				// device-capability init after the first content settles: evaluating
				// immediately can read hasTouch as false even though the context
				// requested it (verified 2026-11-27: fresh contexts misreport before
				// a real navigation, and are correct after goto + settle). A real
				// navigation plus a short settle makes the touch facts deterministic.
				await page.goto('data:text/html,<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>runtime</title>', { waitUntil: 'domcontentloaded' }).catch(() => {});
				await page.waitForTimeout(150).catch(() => {});
			facts = await page.evaluate(() => ({
				userAgent: navigator.userAgent,
				viewport: { width: window.innerWidth, height: window.innerHeight },
				devicePixelRatio: window.devicePixelRatio,
				maxTouchPoints: navigator.maxTouchPoints,
				// Engine-honest touch signal: navigator.maxTouchPoints is 0 under
				// Playwright emulation on WebKit AND Firefox no matter what hasTouch
				// says (verified 2026-11-27; the device-matrix tests then fail on
				// every engine that is not Chromium). matchMedia('(pointer: coarse)')
				// tracks hasTouch faithfully on all three engines, so it is the
				// cross-engine touch fact; maxTouchPoints stays recorded (real
				// hardware reports > 0) but is never the sole touch evidence.
				coarsePointer: matchMedia('(pointer: coarse)').matches,
				anyPointerCoarse: matchMedia('(any-pointer: coarse)').matches,
				platform: navigator.platform,
				orientation: matchMedia('(orientation: landscape)').matches ? 'landscape' : 'portrait'
			}));
			} finally { await page.close().catch(() => {}); }
		} catch { /* facts stay empty; identity is then reported as not observable */ }
		return {
			...facts,
			launchedEngineId: engine.id,
			browserVersion: runtimeVersion,
			executionLevel: plan.executionLevel,
			provider: plan.remote ? 'environment' : 'local',
			engineEquivalent: plan.engineEquivalent,
			brandedBinary: plan.brandedExecutablePath ? { path: plan.brandedExecutablePath, fallbackUsed: Boolean(brandedLaunchError), ...(brandedLaunchError ? { error: brandedLaunchError } : {}) } : null,
			capturedAt: Date.now()
		};
	}

	return {
		pointAt,
		hideCursor,
		observeRuntime,
		launchIdentity,
		contextUserAgent,
		plan,
		engine: engine.id,
		pendingRequests: page => pageRequests.get(page)?.size,
		version: runtimeVersion,
		origins,
		inScope: url => originAllowed(url, origins),
		armPlannedPost(page, url) {
			if (allowWrites && !plan.remote && engine.id === 'chromium' && !plannedPosts.has(page) &&
				originAllowed(url, origins) && new URL(url).origin === new URL(page.url()).origin) {
				plannedPosts.set(page, {url, sent:false});
			}
		},
		policyAllows,
		/** fetch() for server-side probes, restricted by the same policy. */
		guardedFetch: fetchImpl => async (url, init) => {
			if (!await policyAllows(String(url), false)) throw new Error(`Blocked by browser safety policy: ${new URL(String(url)).origin}`);
			return fetchImpl(url, init);
		},
		chromeSession, observeAction, context, openPage, goto, settle, interact, activate, aimPoint, markedScreenshot, permitWritesFor, useSignedInState,
		signedIn: () => Boolean(storageState),
		startFrames, stopFrames,
		getLastFrame: () => lastFrame,
		/** Counts of refused requests by kind, and the most recent refusals. */
		blocked: page => ({ ...(page ? blockedByPage.get(page) : blockedCounts) }),
		recentBlocked: (sinceTs = 0) => recentBlocked.filter(event => event.ts >= sinceTs),
		setActivePage: page => { activePage = page; },
		/** DOM Engine (Phase 2): the per-run CDP connection manager. */
		cdp,
		close
	};
}
