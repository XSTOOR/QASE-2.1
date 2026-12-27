/**
 * Browser layer for the QA engine.
 *
 * One primary browser per run, with optional isolated rendering for public checks. The layer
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
import { chromium } from 'playwright';
import { availableParallelism, freemem, totalmem } from 'node:os';
import { classifyNavigationError } from './navigationDiagnostics.js';
import { createRuntimeDiagnostics } from './runtimeDiagnostics.js';
import { createAnimationTiming } from './animationTiming.js';
import { createAssetValidation } from './assetValidation.js';
import { resolveEngine, ensureXvfb } from '../browserEngines.js';
import { revealInLayout } from './viewportAlign.js';
import { contextOptionsFor } from '../deviceProfiles.js';
import { environmentEmulationOptions, connectBrowserstack } from '../browserstackProvider.js';
import { userAgentFor } from '../deviceRuntimeProfiles.js';
import { resolveRunRuntime } from '../runRuntime.js';
import { OBSERVER_SCRIPT } from './detectors/pageAudit.js';
import { createBrowserPolicy } from '../browserPolicy.js';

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

// A redirect from the declared HTTPS entry may identify its www/apex alias.
// Navigate to the alias over TLS even if the server advertises plain HTTP.
export function secureEntryRedirect(entry, location) {
	if (!location || entry.protocol !== 'https:' || entry.port || entry.username || entry.password) return;
	if (!URL.canParse(location, entry)) return;
	const destination = new URL(location, entry);
	if (!['http:', 'https:'].includes(destination.protocol) || destination.port || destination.username || destination.password) return;
	const sameHostDowngrade = destination.hostname === entry.hostname && destination.protocol === 'http:';
	const wwwAlias = entry.hostname === 'www.' + destination.hostname || destination.hostname === 'www.' + entry.hostname;
	if (!sameHostDowngrade && !wwwAlias) return;
	destination.protocol = 'https:';
	if (!destination.hash) destination.hash = entry.hash;
	return destination;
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
	const emulation = environment ? environmentEmulationOptions(environment) : contextOptionsFor(session.device ?? 'desktop', { landscape: session.deviceLandscape === true });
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
		label: `${environment?.device ?? session.device ?? 'Device'} ${viewport.width}×${viewport.height}`,
		viewport,
		deviceScaleFactor: emulation.deviceScaleFactor ?? 1,
		isMobile: Boolean(emulation.isMobile),
		hasTouch: Boolean(emulation.hasTouch),
		userAgent
	};
}

/**
 * Starts the engine. WebKit (Safari's engine) on Linux runs under a virtual display;
 * if it dies on start, the display is restarted and the launch tried once more, and a
 * second failure says what to fix instead of a bare "browser has been closed".
 */
export async function launchEngine(engine, headless, { resolve = resolveEngine, ensureDisplay = ensureXvfb } = {}) {
	try {
		return await engine.type.launch({ headless, ...engine.launch });
	} catch (error) {
		if (engine.id !== 'webkit') throw error;
		const first = String(error?.message ?? error).split('\n')[0].slice(0, 200);
		await ensureDisplay(undefined, { restart: true }).catch(() => undefined);
		const again = await resolve('webkit', { ensureDisplay: () => ensureDisplay() });
		try {
			return await again.type.launch({ headless, ...again.launch });
		} catch (retry) {
			const second = String(retry?.message ?? retry).split('\n')[0].slice(0, 200);
			throw Object.assign(new Error(`Safari's engine (WebKit) could not start on this server, even after restarting its display (${second || first}). Run "npx playwright install --with-deps webkit" on the server, then try again.`), { code: 'ENGINE_UNAVAILABLE' });
		}
	}
}

/**
 * A request that was cancelled or blocked rather than failed: QASE's own safety
 * block, a navigation that interrupted it, or the page aborting it. Each engine
 * words this differently — Chromium net::ERR_ABORTED / ERR_BLOCKED_BY_CLIENT,
 * Firefox NS_BINDING_ABORTED / NS_ERROR_ABORT, WebKit "cancelled" — and none of
 * them is a site defect.
 */
export function cancelledRequest(failure) {
	return /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|NS_BINDING_ABORTED|NS_ERROR_ABORT|cancel+ed|blocked/i.test(String(failure ?? ''));
}

export { revealInLayout };

/** Above this many device pixels across, a screenshot is taken in CSS pixels. */
export const SCREENSHOT_MAX_DEVICE_WIDTH = 1600;

/**
 * A retina desktop or a QHD screen would otherwise send images 2–4× the page's
 * size to the vision model and the live view (slower, no more detail the model
 * can use). Phones stay at device resolution so their small text stays legible.
 * An explicit scale passed by a caller wins.
 */
export function scaleScreenshots(page, deviceScaleFactor = 1, captureViewports, timing) {
	if (!page || typeof page.screenshot !== 'function' || page.__qaseScaled) return page;
	const raw = page.screenshot.bind(page);
	const take = async options => {
		const viewport = page.viewportSize?.();
		const width = viewport?.width ?? 0;
		const scale = width * (deviceScaleFactor || 1) > SCREENSHOT_MAX_DEVICE_WIDTH ? 'css' : 'device';
		const bytes = await raw({ scale, ...options });
		if (viewport && bytes) captureViewports?.set(bytes, viewport);
		return bytes;
	};
	page.screenshot = (options = {}) => timing ? timing.capture(page, () => take(options)) : take(options);
	page.__qaseScaled = true;
	return page;
}

/** The run's runtime plan; old runs without an environment keep their stored engine. */
export function runtimePlan(session, dependencies) {
	// #23844 / Prompt C RCA-01: the cross-browser fan-out's sub-executions
	// carry engineOverride — a caller that DELIBERATELY chose an engine. It
	// must reach resolveRunRuntime (which gives it precedence over the
	// environment mapping); without it every sub-execution launched Chromium
	// under its engine's label.
	return resolveRunRuntime({ environment: session.environmentSnapshot, engine: session.engine ?? 'chromium', engineOverride: session?.engineOverride, permissionScenario: session.permissionScenario, browserChannel: session.browserChannel }, dependencies);
}

// Classify only requests already refused. This cannot authorize a request
// or subtract from the write count. Redirects and first-party writes never qualify.
export function blockedTelemetryCounter(event, request) {
	if (event.kind !== 'write_blocked' || event.method !== 'POST' || request.redirectedFrom()) return;
	const target = new URL(event.url);
	if (target.username || target.password) return;
	const frame = request.frame(), owner = frame.page();
	const host = new URL(owner.url()).hostname.replace(/\.$/, '');
	const main = frame === owner.mainFrame();
	// Firefox uses sendBeacon in the top frame for the same tracking
	// endpoint that other engines submit through a child frame. Never exempt
	// form submissions, arbitrary fetches, or writes to the tested app.
	const pixel = (event.navigation && !main)
		|| (!event.navigation && main && request.resourceType() === 'beacon');
	if (pixel && !/(^|\.)facebook\.com$/i.test(host)
		&& target.origin === 'https://www.facebook.com' && target.pathname === '/tr/') return 'blockedPixelPosts';
	if (!event.navigation && main && request.resourceType() === 'fetch'
		&& !/(^|\.)(google|google-analytics)\.com$/i.test(host) && target.pathname === '/g/collect'
		&& ['https://www.google-analytics.com', 'https://www.google.com'].includes(target.origin)) return 'blockedAnalyticsPosts';
}

// On WebKit and Firefox, emulated touch can deliver taps while maxTouchPoints
// stays at zero. Keep the raw value and check the page's pointer signals too.
export function emulatedTouchDetected(facts) {
	return facts.coarsePointer === true || facts.anyPointerCoarse === true
		|| (facts.launchedEngineId === 'chromium' && facts.maxTouchPoints > 0);
}

export async function navigateDocument(page, url, timeout, commitTimeoutMs) {
	if (!commitTimeoutMs || timeout <= commitTimeoutMs) return page.goto(url, { waitUntil: 'domcontentloaded', timeout });
	// A slow script or stylesheet must not cause a second download of a
	// document that already committed. Only the first response gets a cap.
	const end = Date.now() + timeout;
	const response = await page.goto(url, { waitUntil: 'commit', timeout: commitTimeoutMs });
	await page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, end - Date.now()) });
	return response;
}

/** One bounded retry for an uncommitted public document, before interaction. */
export async function openInteractionPage(launch, deadline, stopped, evidence) {
	const end = Math.min(deadline, Date.now() + 30000);
	const budget = Math.max(1, Math.floor(end - Date.now()));
	if (budget < 20000) return launch({ timeoutMs: budget });
	try {
		return await launch({ timeoutMs: budget, commitTimeoutMs: 15000 });
	} catch (error) {
		const left = Math.floor(end - Date.now());
		if (stopped() || left < 5000 || error.name !== 'TimeoutError' || !error.message.startsWith('page.goto:')) throw error;
		evidence.push('The initial page load timed out. Retried in a fresh tab before clicking any controls.');
		return launch({ timeoutMs: left });
	}
}

export async function createQaBrowser({ session, localOnly = false, allowWrites = false, publishFrame, onBlocked, onScreenMismatch, limitPageLoads, diagnostics = createRuntimeDiagnostics({ session }), runId, logger, trustedOrigins = [], env = process.env, headless = env.QASE_HEADLESS !== 'false' } = {}) {
	// One plan for every mode: the engine follows the selected browser, an
	// unrunnable selection is refused, a branded binary or device farm is used
	// when available (server/runRuntime.js).
	const plan = await runtimePlan(session);
	if (localOnly && plan.remote) throw new Error('This operation requires a local browser.');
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
	} else browser = await launchEngine(engine, headless);
	// Push-SQA runtime diagnostics: a disconnected browser is reported to the
	// run's diagnostics collector (never thrown).
	let closing = false;
	browser.once('disconnected', () => { if (!closing) diagnostics.issue('Browser disconnected'); });
	const origins = allowedOrigins(session.targetUrl, env);
	const entry = new URL(session.targetUrl);
	const assets = createAssetValidation(entry.origin);
	const publicAssets = () => engine.id === 'chromium' && !allowWrites && !plan.remote
		&& !session.qaAuth?.authorized && !session.hybrid?.signedIn && !storageState && !sessionSnapshot && limitPageLoads?.();
	let entryRedirect;
	const showCursor = env.QASE_AGENT_CURSOR !== 'false';
	// The existing browser policy keeps private-network (SSRF) protection and
	// scheme rules identical to every other QASE mode. Verdicts are cached per origin.
	const policy = createBrowserPolicy({ getTargetUrl: () => session.targetUrl, environment: env });
	const verdicts = new Map();
	// Phase 14 P14-4 (#25131): verdicts are cached for a bounded window
	// (QASE_BROWSER_POLICY_VERDICT_TTL_MS). Unbounded caching keeps a stale
	// allowed-verdict alive for the whole browser lifetime, which widens the
	// DNS-rebinding/TOCTOU window between a policy check and a later
	// navigation/request. Default keeps prior behavior only when explicitly
	// configured as 0; the platform default is a 2-minute revalidation window.
	const VERDICT_TTL_MS = (() => {
		const raw = Number(env?.QASE_BROWSER_POLICY_VERDICT_TTL_MS);
		if (!Number.isFinite(raw) || raw < 0) return 120_000;
		return Math.max(0, raw);
	})();
	function cachedVerdict(key, evaluate) {
		const entry = verdicts.get(key);
		if (entry && (VERDICT_TTL_MS === 0 || (Date.now() - entry.at) < VERDICT_TTL_MS)) return entry.promise;
		policyEvaluations += 1;
		const promise = evaluate();
		verdicts.set(key, { at: Date.now(), promise });
		return promise;
	}
	let policyEvaluations = 0;
	const policyAllows = async (url, topLevel = false) => {
		const decision = await policyAllowsDetailed(url, topLevel);
		return decision?.allowed !== false;
	};
	// #24398: the detailed verdict (code + reason) the engine reads to classify
	// a pre-observe navigation failure (DNS, private network, …) into the
	// diagnostics taxonomy. Same cache and policy as policyAllows.
	const policyAllowsDetailed = async (url, topLevel = false) => {
		let parsed;
		try { parsed = new URL(url); } catch { return { allowed: false, code: 'INVALID_URL', reason: 'Browser safety rejected an invalid destination URL.' }; }
		// Phase 14 S1 (#22766) + upstream merge: opaque origins fail closed.
		// about:blank is the harness's own initial page — allowed. Every other
		// data:/blob:/about: URL is unvalidated content (no origin, no DNS
		// check) → rejected.
		if (parsed.protocol === 'about:') return { allowed: parsed.href === 'about:blank' };
		if (['data:', 'blob:'].includes(parsed.protocol)) return { allowed: false, code: 'OPAQUE_ORIGIN', reason: 'Browser safety rejected an opaque (data/blob) origin.' };
		const key = `${topLevel ? 'nav' : 'req'}:${parsed.origin}`;
		const result = await cachedVerdict(key, () => (topLevel ? policy.evaluateNavigation(url) : policy.evaluateRequest(url)).catch(() => ({ allowed: false, code: 'POLICY_ERROR', reason: 'The browser safety policy could not evaluate this destination.' })));
		return { allowed: result?.allowed !== false, code: result?.code, reason: result?.reason ?? (result?.allowed === false ? 'Blocked by the browser safety policy.' : undefined) };
	};
	const contexts = new Map();
	// Evidence can be saved later, after another page or viewport is active.
	// Associate CSS dimensions with the capture without retaining image buffers.
	const captureViewports = new WeakMap();
	const timing = createAnimationTiming();
	let interacting = 0;
	let writesAllowedUntil = 0;
	let storageState;
	let sessionSnapshot; // { origin, items } — sessionStorage is per tab and never part of storageState
	const contextKeys = new WeakMap();
	const pageRequests = new WeakMap(); // page → Map(request → start time)
	const chromeSessions = new WeakMap();
	// Reused CDP session per page (runtime diagnostics; Chromium only).
	function chromeSession(page) {
		if (!chromeSessions.has(page)) chromeSessions.set(page, page.context().newCDPSession(page));
		return chromeSessions.get(page);
	}
	const settledUrls = new WeakMap(); // page → URL of the document last settled
	const recentAims = new WeakMap(); // same locator text can have different positions in parallel tabs
	const touchContexts = new WeakSet(); // contexts emulating a touch screen
	let activePage;
	let frameTimer;
	let framePending = false;
	const measuring = new WeakSet();
	let measuringAnimation = false;
	const localFirefox = () => engine.id === 'firefox' && limitPageLoads?.() && !allowWrites;
	let lastFrameKey;
	let lastFrame;
	// Every refusal is counted so detectors and the explorer can tell harness
	// side-effects (a blocked write or sign-in redirect) from real site defects.
	const blockedCounts = { write_blocked: 0, offsite_navigation: 0, policy: 0 };
	const blockedByPage = new WeakMap();
	const blockedNavigations = new WeakMap();
	const recentBlocked = [];
	const noteBlocked = (event, request) => {
		diagnostics.markBlocked(request);
		try {
			const frame = request.frame();
			const owner = frame.page();
			const counts = blockedByPage.get(owner) ?? { write_blocked: 0, offsite_navigation: 0, policy: 0 };
			counts[event.kind]++;
			blockedByPage.set(owner, counts);
			const counter = blockedTelemetryCounter(event, request);
			if (counter) counts[counter] = (counts[counter] ?? 0) + 1;
		} catch { /* a request with no observable frame counts only at run level */ }
		blockedCounts[event.kind] = (blockedCounts[event.kind] ?? 0) + 1;
		recentBlocked.push({ ...event, ts: Date.now() });
		if (recentBlocked.length > 50) recentBlocked.shift();
		onBlocked?.(event);
	};

	// anonymous: never carries the signed-in state (authorization checks).
	// Animation filmstrips compete with navigation screenshots for the same
	// compositor. On capable local hosts put only isolated, unsigned
	// interaction documents on a second compositor. Context setup, scope,
	// diagnostics, write guards and the timing gate below remain shared.
	let interactionHost;
	async function renderHost() {
		if (closing || !headless || !['firefox', 'chromium'].includes(engine.id) || !limitPageLoads?.() || allowWrites || plan.remote || plan.brandedExecutablePath
			|| session.qaAuth?.authorized || storageState || sessionSnapshot || session.hybrid?.signedIn) return browser;
		if (!interactionHost) {
			if (availableParallelism() < 8 || totalmem() < 12 * 2 ** 30 || freemem() < 2 * 2 ** 30) return browser;
			interactionHost = launchEngine(engine, headless).then(async host => {
				if (closing || host.version() !== browser.version()) {
					await host.close().catch(() => {});
					return browser;
				}
				host.once('disconnected', () => { if (!closing) diagnostics.issue('Interaction browser disconnected'); });
				return host;
			}).catch(() => browser);
		}
		const host = await interactionHost;
		return host.isConnected() ? host : browser;
	}

	// isolated: a private context the caller owns (offline/network emulation).
	async function context(profile, { reducedMotion, colorScheme, anonymous = false, isolated = false, interaction = false } = {}) {
		const key = `${profile.name}:${reducedMotion ?? 'no-preference'}:${colorScheme ?? 'light'}:${anonymous ? 'anon' : 'user'}`;
		if (!isolated && contexts.has(key)) return contexts.get(key);
		const host = isolated && interaction ? await renderHost() : browser;
		// A device-farm browser is the real device: no emulation on top of it.
		const created = plan.remote ? await browser.newContext({
			...(storageState && !anonymous ? { storageState } : {}),
			reducedMotion: reducedMotion ?? 'no-preference',
			colorScheme: colorScheme ?? 'light',
			acceptDownloads: false
		}) : await host.newContext({
			viewport: profile.viewport,
			// Firefox otherwise exposes the host screen to screen.width and
			// device-width media queries, even with a phone-sized viewport.
			screen: profile.viewport,
			deviceScaleFactor: profile.deviceScaleFactor,
			isMobile: engine.id === 'firefox' ? undefined : profile.isMobile,
			hasTouch: profile.hasTouch,
			// Headless Chromium announces itself as "HeadlessChrome", which some sign-in
			// pages and firewalls reject; desktop profiles use the regular Chrome string.
			...(profile.userAgent ? { userAgent: profile.userAgent } : engine.id === 'chromium' ? { userAgent: `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${String(browser.version()).split('.')[0]}.0.0.0 Safari/537.36` } : {}),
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
		await created.addInitScript(OBSERVER_SCRIPT);
		if (showCursor) await created.addInitScript(CURSOR_SCRIPT);
		if (sessionSnapshot && !anonymous) await created.addInitScript(RESTORE_SESSION_STORAGE, sessionSnapshot);
		created.on('response', response => {
			if (publicAssets()) void assets.remember(response).catch(() => {});
		});
		await created.route('**/*', async route => {
			const request = route.request();
			try {
				// request.frame() throws for some navigations (e.g. form POSTs before commit); treat those as top-level.
				const topLevel = request.isNavigationRequest() && (() => { try { return request.frame() === request.frame().page().mainFrame(); } catch { return true; } })();
				// A blocked top-level navigation answers 204 No Content, so the tab stays on
				// the current page (with its state) instead of showing a browser error page.
				const refuse = () => {
					if (!topLevel) return route.abort('blockedbyclient');
					blockedNavigations.set(created, (blockedNavigations.get(created) ?? 0) + 1);
					return route.fulfill({ status: 204, body: '' });
				};
				if (topLevel && !originAllowed(request.url(), origins)) {
					noteBlocked({ kind: 'offsite_navigation', url: request.url(), method: request.method() }, request);
					return await refuse();
				}
				if (!await policyAllows(request.url(), false)) {
					noteBlocked({ kind: 'policy', url: request.url(), method: request.method() }, request);
					return await refuse();
				}
				if (!allowWrites && Date.now() > writesAllowedUntil && !SAFE_METHODS.has(request.method()) && (interacting > 0 || request.isNavigationRequest()) && !isGraphQlQuery(request)) {
					noteBlocked({ kind: 'write_blocked', url: request.url(), method: request.method(), navigation: request.isNavigationRequest() }, request);
					return await refuse();
				}
				if (publicAssets() && await assets.validate(route)) return;
				return await route.continue();
			} catch {
				// Never leave a request unrouted. A write we could not classify is blocked.
				if (!allowWrites && !SAFE_METHODS.has(request.method())) await route.abort('blockedbyclient').catch(() => {});
				else await route.continue().catch(() => {});
			}
		});
		if (!isolated) contexts.set(key, created);
		return created;
	}

	/**
	 * Some branded Chromium binaries (seen: Opera 136) race applying the
	 * context's touch emulation to a new target: the page starts reporting
	 * maxTouchPoints 0 and a fine pointer even though the context was created
	 * with hasTouch, so a tablet or phone run is silently a desktop run. The
	 * bundled engines never do this. Re-asserting the emulation over CDP per
	 * page pins it; Playwright's own tap dispatch is unaffected (taps still
	 * deliver touch events, verified against the same binary).
	 */
	async function ensureTouchEmulation(ctx, page, profile) {
		if (plan.remote || !plan.brandedExecutablePath || engine.id !== 'chromium' || !profile?.hasTouch) return;
		// Detaching the CDP session reverts the emulation (verified against the
		// Opera binary), so the session is left attached for the page's lifetime
		// and closed with it.
		const reassert = async () => {
			const cdp = await ctx.newCDPSession(page).catch(() => null);
			if (!cdp) return false;
			try { await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 }); }
			catch { await cdp.detach().catch(() => {}); return false; }
			page.once('close', () => cdp.detach().catch(() => {}));
			return true;
		};
		const sticks = async () => (await page.evaluate(() => navigator.maxTouchPoints).catch(() => 1)) > 0;
		if (!await reassert() || !await sticks()) { await reassert(); }
	}

	/** Opens a page with observation hooks. Returns { page, log }. */
	async function openPage(profile, options = {}) {
		let ctx = await context(profile, options);
		let page;
		try { page = await ctx.newPage(); }
		catch (error) {
			// The context was retired or closed meanwhile (a re-sign-in in another tab): use a fresh one.
			for (const [key, value] of contexts) if (value === ctx) contexts.delete(key);
			ctx = await context(profile, options);
			page = await ctx.newPage();
		}
		await ensureTouchEmulation(ctx, page, profile);
		scaleScreenshots(page, profile.deviceScaleFactor, captureViewports, timing);
		const log = { console: [], pageErrors: [], failedRequests: [], responses: [], dialogs: [], websockets: [], mainResponse: undefined };
		// Requests in flight, for settle(): an action is done when what it started has finished.
		const inflight = new Map();
		pageRequests.set(page, inflight);
		log.runtime = diagnostics.attach(page, log, inflight);
		if (diagnostics.enabled && engine.id === 'chromium') {
			try { await log.runtime.useCDP(await chromeSession(page)); }
			catch { diagnostics.issue('Chrome session unavailable; Playwright monitoring continued'); }
		}
		// diagnostics.attach owns the in-flight map and writes only masked events to the log.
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
		// Background link workers capture their own destination evidence.
		// Do not redirect the live preview timer to each short-lived worker.
		if (!options.background || !activePage || activePage.isClosed()) activePage = page;
		// Isolated pages own their context: closing the page closes it.
		if (options.isolated) page.once('close', () => { ctx.close().catch(() => {}); });
		return { page, log };
	}

	async function resolveEntryRedirect(page, timeoutMs) {
		if (!await policyAllows(entry.href, true)) return;
		// Some entry points return 405 to HEAD. Inspect the first GET response
		// without following the server's redirect or sending credentials to its host.
		const res = await page.request.get(entry.href, { maxRedirects: 0, timeout: timeoutMs });
		try {
			if (![301, 302, 303, 307, 308].includes(res.status())) return;
			const alias = secureEntryRedirect(entry, res.headers().location);
			if (alias && await policyAllows(alias.href, false)) {
				origins.add(alias.origin);
				return alias;
			}
		} finally { await res.dispose(); }
	}

	/** Navigates and waits for a settled render. Returns the main response or undefined. */
	// Read the site's screen values, since they can differ from a blank probe
	// even when the browser successfully applies the requested viewport.
	const inspectedScreens = new Set();
	async function inspectScreen(page) {
		if (plan.remote || !onScreenMismatch) return;
		const viewport = page.viewportSize();
		if (!viewport) return;
		const key = viewport.width + 'x' + viewport.height;
		if (inspectedScreens.has(key)) return;
		const screen = await page.evaluate(() => ({ width: window.screen.width, height: window.screen.height })).catch(() => null);
		if (!screen || !Number.isFinite(screen.width) || !Number.isFinite(screen.height) || inspectedScreens.has(key)) return;
		inspectedScreens.add(key);
		if (screen.width !== viewport.width || screen.height !== viewport.height) onScreenMismatch({ viewport, screen });
	}

	// Avoid a burst of document requests when link checks and interaction
	// tabs start together. Release the slot at DOMContentLoaded, before the
	// independent waits for fonts, network quiet and animation measurements.
	let loading = 0;
	const waiters = [];
	let pressureUntil = 0;
	const loadLimit = () => Date.now() < pressureUntil ? 2 : 3;
	let foregroundTurns = 0;
	async function loadDocument(page, url, timeoutMs, commitTimeoutMs, restoreDeadline) {
		const navigate = timeout => navigateDocument(page, url, timeout, commitTimeoutMs);
		if (!limitPageLoads?.()) return navigate(timeoutMs);
		const restore = Number.isFinite(restoreDeadline) && publicAssets();
		// Background links share the stage deadline. Time in the load queue
		// should not consume the individual GET timeout before it even starts.
		const end = restore ? Math.min(restoreDeadline, Date.now() + timeoutMs + 15000) : Date.now() + timeoutMs;
		if (loading >= loadLimit()) {
			await new Promise((resolve, reject) => {
				const start = () => { clearTimeout(timer); resolve(); };
				const item = { start, restore };
				const timer = setTimeout(() => {
					waiters.splice(waiters.indexOf(item), 1);
					reject(Error('Queued page reached its navigation deadline.'));
				}, Math.max(1, end - Date.now()));
				waiters.push(item);
			});
		} else loading++;
		try {
			let started;
			try {
				const response = await timing.startLoad(() => {
					const remaining = Math.min(timeoutMs, end - Date.now());
					if (page.isClosed() || remaining <= 0) throw Error('Page closed or navigation deadline reached before loading.');
					started = Date.now();
					return navigate(remaining);
				});
				if (Date.now() - started > 4000) pressureUntil = Date.now() + 8000;
				return response;
			} catch (error) {
				if (error.name === 'TimeoutError') pressureUntil = Date.now() + 8000;
				throw error;
			}
		} finally {
			loading--;
			while (waiters.length && loading < loadLimit()) {
				loading++;
				// Give active checks first use of freed slots, but let an older
				// link through after at most two foreground admissions.
				const index = waiters.findIndex(item => item.restore === (foregroundTurns >= 2));
				const [item] = waiters.splice(Math.max(0, index), 1);
				foregroundTurns = item.restore || !waiters.some(other => other.restore) ? 0 : foregroundTurns + 1;
				item.start();
			}
		}
	}

	async function domAccessibility(page, timeoutMs) {
		const start = Date.now();
		let readiness;
		do {
			const state = await page.evaluate(() => ({
				readiness: document.readyState,
				hasBody: Boolean(document.documentElement && document.body)
			})).catch(() => null);
			readiness = state?.readiness;
			if (state?.hasBody && (readiness === 'interactive' || readiness === 'complete')) {
				return { accessible: true, readiness, waitedMs: Date.now() - start };
			}
			if (page.isClosed() || Date.now() - start >= timeoutMs) break;
			await page.waitForTimeout(100).catch(() => {});
		} while (!page.isClosed());
		return { accessible: false, readiness };
	}

	async function goto(page, url, log, { timeoutMs = 30000, commitTimeoutMs, quietMs, restoringLinks = false, restoreDeadline, resolveEntryAlias = true } = {}) {
		let response;
		if (log) {
			delete log.navigationError;
			delete log.navigationFailure;
			delete log.domAccessibility;
			log.mainResponse = undefined;
		}
		try {
			const requested = new URL(url);
			if (resolveEntryAlias && entry.protocol === 'https:' && !entry.port && (requested.href === entry.href || secureEntryRedirect(entry, url))) {
				entryRedirect ??= resolveEntryRedirect(page, timeoutMs).catch(() => undefined);
				const alias = await entryRedirect;
				if (alias && requested.href === entry.href) url = alias.href;
				else if (alias && requested.hostname === alias.hostname && requested.protocol === 'http:' && !requested.port && !requested.username && !requested.password) {
					requested.protocol = 'https:';
					url = requested.href;
				}
			}
			response = await loadDocument(page, url, timeoutMs, commitTimeoutMs, restoringLinks ? restoreDeadline : undefined);
			if (!originAllowed(page.url(), origins) && !(await policy.evaluateNavigation(page.url())).allowed) {
				throw new Error('Navigation ended outside the selected site at ' + new URL(page.url()).origin);
			}
		} catch (error) {
			if (log) {
				log.navigationError = String(error.message).split('\n')[0].slice(0, 300);
				log.navigationFailure = { category: classifyNavigationError(error), originalError: String(error.message).slice(0, 2000), attempt: 0, ts: Date.now() };
			}
			throw error;
		}
		if (log) log.domAccessibility = await domAccessibility(page, Math.min(5000, timeoutMs));
		// A navigation worker waits for the original anchor to be actionable.
		// Analytics and font requests on the source needn't delay that check.
		if (!restoringLinks) await settle(page, { ...(quietMs ? { quietMs } : {}), load: true, loadCapMs: 5000 });
		await inspectScreen(page);
		if (log && response) {
			let headers = {};
			try {
				const allowed = ['content-security-policy', 'strict-transport-security', 'x-frame-options', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'server', 'x-powered-by', 'x-aspnet-version'];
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
	/** Waits (up to `ms`) until the scroll position stops moving: smooth scrolling changes no DOM. */
	async function scrollStill(page, ms) {
		const until = Date.now() + ms;
		let last;
		while (Date.now() < until && !page.isClosed()) {
			const now = await page.evaluate(() => `${Math.round(scrollX)},${Math.round(scrollY)}`).catch(() => last);
			if (last !== undefined && now === last) return;
			last = now;
			await page.waitForTimeout(120).catch(() => {});
		}
	}

	// WebKit can defer fonts.ready until unrelated resources finish loading.
	async function waitForFonts(page) {
		await page.evaluate(async () => {
			if (!document.fonts?.ready) return;
			let timer;
			try {
				await Promise.race([document.fonts.ready, new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
			} finally { clearTimeout(timer); }
		}).catch(() => {});
	}

	async function settle(page, { quietMs = 2500, load = false, loadCapMs = 15000 } = {}) {
		await page.waitForLoadState('load', { timeout: loadCapMs }).catch(() => {});
		// A fresh document (a navigation, or an action that changed the URL) keeps the
		// careful wait: scripts often finish wiring the page after the load event.
		// A #fragment change is the same document (an anchor jump), not a new page.
		const url = page.url().split('#')[0];
		if (load || settledUrls.get(page) !== url) {
			const grace = limitPageLoads?.() ? page.waitForTimeout(300).catch(() => {}) : undefined;
			const fonts = localFirefox() ? waitForFonts(page) : undefined;
			await page.waitForLoadState('networkidle', { timeout: quietMs + 1000 }).catch(() => {});
			await (fonts ?? waitForFonts(page));
			if (fonts && await page.evaluate(() => document.fonts?.status === 'loading').catch(() => false)) await waitForFonts(page);
			await (grace ?? page.waitForTimeout(300).catch(() => {}));
			await scrollStill(page, 2000);
			settledUrls.set(page, page.url().split('#')[0]);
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
		let lastScroll;
		while (Date.now() < cap && !page.isClosed()) {
			const now = Date.now();
			const pending = inflight ? [...inflight.values()].some(at => now - at < 2000) : false;
			// Smooth scrolling (anchor links, scroll-to-top) changes no DOM: wait until the
			// scroll position stops moving too, so a screenshot never shows a mid-scroll frame.
			const [still, scroll] = await page.evaluate(() => [performance.now() - (window.__qaseLastMutation ?? 0), `${Math.round(scrollX)},${Math.round(scrollY)}`]).catch(() => [1000, lastScroll]);
			const scrolling = lastScroll !== undefined && scroll !== lastScroll;
			lastScroll = scroll;
			if (!pending && !scrolling && still >= 450 && now - started >= 200) break;
			await page.waitForTimeout(100).catch(() => {});
		}
		await waitForFonts(page);
	}

	/** Runs `work` with non-GET requests blocked (unless writes are authorized). */
	/**
	 * Moves the agent cursor to a locator (or a point) and labels the action.
	 * Purely visual; never throws, and costs ~0.4 s so viewers can follow it.
	 */
	async function pointAt(page, target, label, { click = true } = {}) {
		if (target && typeof target.evaluate === 'function') await revealInLayout(target);
		if (!showCursor || !page || page.isClosed()) return;
		// Neither a background page nor a filmstrip displays the preview cursor.
		// activate() still scrolls and hit-tests the target immediately before the press.
		if (measuring.has(page) || (localFirefox() && page !== activePage)) return;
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
	async function activate(locator, options = {}, page) {
		let touch = false;
		// Prefer the caller-supplied page: `locator` can be an ElementHandle
		// (no .page() method), and every caller in the tree passes the page.
		try { touch = touchContexts.has((page ?? locator.page?.())?.context()); } catch { /* detached locator */ }
		await revealInLayout(locator);
		// Press where the element itself is hit, not its geometric centre: the centre of a
		// list row or card is often a nested control (Reply, Delete, a menu) — a wrong click.
		const aim = options.position ? undefined : await aimPoint(locator);
		const pressOptions = aim ? { ...options, position: aim.position } : options;
		if (!touch) return locator.click(pressOptions);
		const { button, clickCount, delay, ...tapOptions } = pressOptions;
		return locator.tap(tapOptions);
	}

	/**
	 * A point inside the element that the browser really routes to it: the hit
	 * element is the element or a non-interactive descendant, never another
	 * control nested inside or laid over it. Returns viewport coordinates and the
	 * element-relative position, or undefined when no such point is visible
	 * (Playwright's own checks then decide).
	 */
	async function aimPoint(locator) {
		// ElementHandles have no .page(); a Locator does. Key the cache by the
		// page when known, else by the locator itself (handles are unique
		// objects; WeakMap accepts any object).
		const owner = locator.page?.() ?? locator;
		const key = String(locator);
		const cached = recentAims.get(owner);
		if (cached?.key === key && Date.now() - cached.at < 1500) return cached.aim;
		const aim = await measureAim(locator);
		if (aim) recentAims.set(owner, { key, aim, at: Date.now() });
		else recentAims.delete(owner);
		return aim;
	}

	async function measureAim(locator) {
		try {
			// Scroll off-screen controls into the middle of the viewport before
			// sampling the hit target. Firefox can otherwise align the control
			// behind a sticky header or footer and wait for a click that cannot land.
			if (localFirefox()) {
				await locator.evaluate(el => {
					const r = el.getBoundingClientRect();
					if (r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth)
						el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
				}, undefined, { timeout: 2000 });
			} else await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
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

	async function interact(work, { measureAnimation = false } = {}) {
		if (measureAnimation) return timing.measure(async () => {
			measuringAnimation = true;
			try { return await interact(work); }
			finally { measuringAnimation = false; }
		});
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
	function retire(ctx) {
		const closeIfIdle = () => { if (!ctx.pages().length) ctx.close().catch(() => {}); };
		if (!ctx.pages().length) return void ctx.close().catch(() => {});
		for (const page of ctx.pages()) page.once('close', () => setTimeout(closeIfIdle, 0));
		// Safety net: a page that never closes cannot keep the context alive forever.
		setTimeout(() => ctx.close().catch(() => {}), 20 * 60_000).unref?.();
	}
	async function useSignedInState(state, { sessionStorage, keep } = {}) {
		storageState = state || undefined;
		sessionSnapshot = state && sessionStorage?.origin && Object.keys(sessionStorage.items ?? {}).length ? sessionStorage : undefined;
		const keepKey = keep && state ? contextKeys.get(keep) : undefined;
		// Checks may be running in other tabs: a context is retired (no new pages) and
		// closed once its last open page closes, never pulled out from under a check.
		for (const ctx of contexts.values()) if (ctx !== keep || !keepKey) retire(ctx);
		contexts.clear();
		if (keepKey) {
			contexts.set(keepKey, keep);
			if (sessionSnapshot) await keep.addInitScript(RESTORE_SESSION_STORAGE, sessionSnapshot).catch(() => {});
		}
	}

	function startFrames(intervalMs = Number(env.QASE_FRAME_INTERVAL_MS) || 700) {
		stopFrames();
		frameTimer = setInterval(async () => {
			const page = activePage;
			if (!page || page.isClosed() || marking || framePending || measuring.has(page) || measuringAnimation) return;
			framePending = true;
			try {
				const bytes = await page.screenshot({ type: 'jpeg', quality: Number(env.QASE_FRAME_QUALITY) || 55, timeout: 1500, animations: 'allow' });
				const base64 = bytes.toString('base64');
				const key = `${base64.length}:${base64.slice(-64)}`;
				if (key === lastFrameKey) return;
				lastFrameKey = key;
				lastFrame = { base64, mimeType: 'image/jpeg', url: page.url(), title: await page.title().catch(() => ''), viewport: page.viewportSize(), ts: Date.now() };
				publishFrame?.(lastFrame);
			} catch { /* frames across navigations fail; the next tick recovers */ }
			finally { framePending = false; }
		}, intervalMs);
		frameTimer.unref?.();
	}

	function stopFrames() {
		if (frameTimer) clearInterval(frameTimer);
		frameTimer = undefined;
	}

	async function close() {
		closing = true;
		stopFrames();
		await diagnostics.flush().catch(() => {});
		for (const ctx of contexts.values()) await ctx.close().catch(() => {});
		contexts.clear();
		const secondary = await interactionHost;
		if (secondary && secondary !== browser) await secondary.close().catch(() => {});
		await browser.close().catch(() => {});
	}

	/**
	 * Wraps a control press so the runtime diagnostics observe the interaction
	 * as an executed action (correlated with the page's network events).
	 */
	function observeAction(page, element, name, run) {
		return diagnostics.action(page, { name, element, run, executed: () => true });
	}

	/**
	 * What the browser really is, read from a page: user agent, viewport,
	 * pixel ratio and touch points, plus how it ran. Stored as runtime facts and
	 * compared with the selection.
	 */
	async function observeRuntime(profile) {
		let facts = {};
		try {
			const { page } = await openPage(profile, { isolated: true });
			try {
				// A device-width page, so a phone reports its screen width rather than
				// the 980px layout viewport it gives pages without a viewport tag.
				await page.setContent('<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><title>runtime</title>').catch(() => {});
				facts = await page.evaluate(() => ({
					userAgent: navigator.userAgent,
					viewport: { width: window.innerWidth, height: window.innerHeight },
					devicePixelRatio: window.devicePixelRatio,
					maxTouchPoints: navigator.maxTouchPoints,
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
			browserVersion: browser.version(),
			executionLevel: plan.executionLevel,
			provider: plan.remote ? 'environment' : 'local',
			engineEquivalent: plan.engineEquivalent,
			brandedBinary: plan.brandedExecutablePath ? { path: plan.brandedExecutablePath, fallbackUsed: Boolean(brandedLaunchError), ...(brandedLaunchError ? { error: brandedLaunchError } : {}) } : null,
			capturedAt: Date.now()
		};
	}

	return {
		pointAt,
		assetStats: assets.stats,
		hideCursor,
		observeRuntime,
		captureViewport: bytes => captureViewports.get(bytes),
		captureFilmstrip: timing.filmstrip,
		plan,
		engine: engine.id,
		version: browser.version(),
		origins,
		inScope: url => originAllowed(url, origins),
		policyAllows,
		policyAllowsDetailed,
		/** fetch() for server-side probes, restricted by the same policy. */
		guardedFetch: fetchImpl => async (url, init) => {
			if (!await policyAllows(String(url), false)) throw new Error(`Blocked by browser safety policy: ${new URL(String(url)).origin}`);
			return fetchImpl(url, init);
		},
		chromeSession, observeAction, context, openPage, goto, settle, interact, activate, aimPoint, markedScreenshot, permitWritesFor, useSignedInState,
		isTouchPage: page => touchContexts.has(page.context()),
		/** Phase 14 P14-4 (#25131): count of live policy evaluations (cache
		 * misses). Observability for the verdict-TTL revalidation window —
		 * used by tests to prove re-evaluation actually happens. */
		policyEvaluationCount: () => policyEvaluations,
		policyVerdictTtlMs: () => VERDICT_TTL_MS,
		signedIn: () => Boolean(storageState),
		startFrames, stopFrames,
		getLastFrame: () => lastFrame,
		/** Counts of refused requests by kind, and the most recent refusals. */
		blockedNavigations: page => blockedNavigations.get(page.context()) ?? 0,
		blocked: page => page ? { write_blocked: 0, offsite_navigation: 0, policy: 0, ...blockedByPage.get(page) } : { ...blockedCounts },
		recentBlocked: (sinceTs = 0) => recentBlocked.filter(event => event.ts >= sinceTs),
		setActivePage: page => { activePage = page; },
		// Avoid adding live-preview captures to measured frame intervals.
		setMeasuring: (page, active) => active ? measuring.add(page) : measuring.delete(page),
		close
	};
}
