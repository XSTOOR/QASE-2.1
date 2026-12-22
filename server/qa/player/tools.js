/**
 * The player's tools. Each tool does one job, and its code (not a model) does
 * the work: JEV only decides whether a tool runs on a page (decide.js).
 *
 * Scopes:
 *   page     – runs once per page, in the primary view
 *   views    – runs in every view of the page (each selected browser/device)
 *   site     – runs once per run, after the crawl
 *
 * `independent` tools work in their own tabs or with plain requests, so they run
 * alongside the tools that use the page itself.
 *
 * A tool returns { candidates, tested, evidence[] }. Candidates go through the
 * same triage and report as every other QASE finding.
 *
 * Safety: every tool here is non-destructive. Requests are GET/HEAD only, forms
 * are never submitted (the browser blocks writes unless the owner allowed them),
 * and injection probes are the existing harmless reflection/SQL-error probes.
 */
import { caseTools } from './cases.js';
import { NOT_DEFECTS } from '../visualRules.js';
import { candidate } from '../findings.js';
import { auditPage } from '../detectors/page.js';
import { testInteractions, testHoverMenus, testReducedMotion } from '../detectors/interactions.js';
import { testIdle } from '../detectors/dom.js';
import { testForms } from '../detectors/forms.js';
import { auditOrigin, auditPageSecurity, probeInjection, probeRedirects } from '../detectors/security.js';
import { checkLinks } from '../crawl.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';
import { discoverViews, routeTemplate } from '../uiCrawl.js';
import { dismissOverlays } from '../overlays.js';

const pathOf = url => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return url; } };
const empty = () => ({ candidates: [], tested: 0, evidence: [] });
const image = bytes => ({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}` } });
const textOf = html => String(html ?? '').replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tagText = (html, tag) => textOf((String(html).match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i')) ?? [])[1]).slice(0, 120);

// ── Page tools ─────────────────────────────────────────────────────────────

const pageAudit = {
	id: 'page_audit', label: 'Layout, accessibility, console and performance audit', scope: 'views', always: true,
	async run({ url, views, save }) {
		const out = empty();
		await Promise.all(views.map(async view => {
			const result = await auditPage(view.page, { url, viewport: view.name, touch: view.profile.hasTouch, log: view.log, save }).catch(() => undefined);
			if (!result) { (out.gaps ??= []).push(view.label); return; }
			out.candidates.push(...result.candidates);
			out.tested++;
			if (result.metrics?.unmeasured?.length) out.evidence.push(`${view.label} does not report ${result.metrics.unmeasured.join(', ')}.`);
		}));
		out.evidence.unshift(`Audited ${pathOf(url)} in ${views.map(view => view.label).join(', ')}.`);
		return out;
	}
};

const pageSecurity = {
	id: 'page_security', label: 'Page security (mixed content, scripts, secrets in the page)', scope: 'page', always: true,
	async run({ url, primary, fetchImpl }) {
		const candidates = await auditPageSecurity(primary.page, { url, viewport: primary.name, fetchImpl }).catch(() => []);
		return { candidates, tested: 1, evidence: [`Security checks on ${pathOf(url)}.`] };
	}
};

/** One request to the vision model with this page from every browser/device side by side. */
const LAYOUT_PROMPT = `You are a QA engineer reviewing screenshots of ONE web page at the top of the page, taken at the same moment in one or more browsers and devices.
Report only real UI defects a visitor would hit: text or controls cut off by the screen edge or their container, text colliding with other text so it cannot be read, a control that cannot be reached or clicked because something covers it, missing or broken images, placeholder or broken text ("undefined", "NaN", "lorem ipsum", template tags), a layout that is clearly broken on one device but fine on another.
${NOT_DEFECTS}
Answer JSON only: {"issues":[{"title":"short problem","device":"which screenshot (use its label)","element":"the element affected, by its visible text","actual":"what a visitor cannot read or use","expected":"what should happen","severity":"high|medium|low","confidence":0.0-1.0}]}. Return {"issues":[]} if nothing is wrong; that is the usual answer for a working page.`;

const layoutReview = {
	id: 'layout_review', label: 'Visual review of the page on every selected screen (one vision request)', scope: 'page',
	question: 'Is a visual check of this page on the selected browsers and screens worthwhile (it has visible content, not a redirect or an empty page)?',
	// Only once the model has read the test image correctly: an unproven model costs screenshots and a failing call per page.
	applies: (obs, ctx) => Boolean(ctx.models.visionAvailable?.()) && (ctx.deferReview || ctx.models.state?.reasoner?.visionOk === true),
	async run({ url, views, models, save, signal, deferReview }) {
		const shots = [];
		for (const view of views) {
			// Other tools may have scrolled the page: a fixed header over scrolled content looks like an
			// overlap in a screenshot, so the review always sees the page from its top.
			await view.page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await view.page.waitForTimeout(250).catch(() => {});
			const bytes = await view.page.screenshot({ type: 'jpeg', quality: 60, fullPage: false }).catch(() => undefined);
			if (bytes) shots.push({ label: view.label, bytes });
		}
		const gaps = views.filter(view => !shots.some(shot => shot.label === view.label)).map(view => view.label);
		if (!shots.length) return { ...empty(), gaps };
		const review = () => reviewLayout({ url, shots, models, save, signal });
		if (!deferReview) return review();
		deferReview(review, shots.reduce((total, shot) => total + shot.bytes.length, 0));
		return { ...empty(), gaps };
	}
};

async function reviewLayout({ url, shots, models, save, signal }) {
	const content = [{ type: 'text', text: `Page: ${url}\nScreenshots, in order: ${shots.map((shot, index) => `${index + 1}. ${shot.label}`).join('; ')}` }];
	for (const shot of shots) content.push({ type: 'text', text: shot.label }, image(shot.bytes));
	const result = await models.json([{ role: 'system', content: `${LAYOUT_PROMPT}\n${UNTRUSTED_CONTENT_RULE}` }, { role: 'user', content }], { maxTokens: 1500, signal, purpose: 'cross-device layout' }).catch(() => undefined);
	if (!Array.isArray(result?.issues)) return empty();
	const out = { candidates: [], tested: 1, evidence: [`Reviewed ${shots.length} screenshot(s) of ${pathOf(url)} (${shots.map(shot => shot.label).join(', ')}) in one request.`] };
	for (const issue of Array.isArray(result?.issues) ? result.issues.slice(0, 6) : []) {
		if (!issue?.title || !issue?.actual || Number(issue.confidence) < 0.6) continue;
		const shot = shots.find(item => item.label === issue.device) ?? shots[0];
		const artifactId = await save(shot.bytes, `${shot.label}: ${url}`);
		out.candidates.push(candidate({ source: 'visual', detector: 'player.layout_review', category: 'responsive', severity: ['high', 'low'].includes(issue.severity) ? issue.severity : 'medium',
			confidence: Math.min(0.75, Number(issue.confidence) || 0.6), title: issue.title, url, viewport: shot.label, actual: `${issue.actual}${issue.element ? ` (element: ${String(issue.element).slice(0, 80)})` : ''}`, expected: issue.expected || 'The page displays correctly on this device.',
			steps: [`Open ${url} on ${shot.label}`, 'Compare it with the same page on the other devices'], artifactId, data: { key: `${issue.title}|${shot.label}` } }));
	}
	return out;
}

/**
 * Navigation: request each header/menu/footer link, then ask JEV in ONE request
 * whether each destination matches its label ("Contact" must not open "About").
 */
const navigation = {
	id: 'navigation', label: 'Menu and footer links (reach the right page)', scope: 'page', independent: true,
	question: 'Does this page have a header, menu or footer whose links should be checked?',
	applies: obs => obs.features.navigation > 0,
	async run({ url, obs, fetchImpl, models, signal, checkedNav }) {
		const targets = [];
		for (const link of obs.internal) {
			if (link.region === 'body' || !link.label || targets.length >= 20) continue;
			const key = `${link.label}|${link.url}`;
			if (checkedNav.has(key)) continue;
			checkedNav.add(key);
			targets.push(link);
		}
		if (!targets.length) return { ...empty(), evidence: ['Menu links were already checked on another page.'] };
		const pages = await Promise.all(targets.map(async link => {
			try {
				const response = await fetchImpl(link.url, { redirect: 'follow', signal: AbortSignal.timeout(10_000), headers: { Accept: 'text/html' } });
				const html = /html/i.test(response.headers.get('content-type') ?? '') ? (await response.text()).slice(0, 300_000) : '';
				return { link, status: response.status, finalUrl: response.url, title: tagText(html, 'title'), h1: tagText(html, 'h1') };
			} catch (error) { return { link, status: 0, error: String(error?.message ?? error).slice(0, 120) }; }
		}));
		const out = { candidates: [], tested: pages.length, evidence: [`Followed ${pages.length} menu/footer link(s) from ${pathOf(url)}.`] };
		for (const item of pages.filter(entry => entry.status >= 400 || entry.status === 0)) {
			out.candidates.push(candidate({ detector: 'player.nav_broken', category: 'navigation', severity: item.link.region === 'footer' ? 'medium' : 'high', confidence: item.status >= 400 ? 0.9 : 0.6,
				title: `Menu link "${item.link.label}" is broken`, url, actual: item.status ? `"${item.link.label}" (${item.link.region}) opens ${pathOf(item.link.url)}, which answers HTTP ${item.status}.` : `"${item.link.label}" could not be opened: ${item.error}.`,
				expected: 'Every menu link opens a working page.', steps: [`Open ${url}`, `Click "${item.link.label}" in the ${item.link.region}`], fix: 'Point the link at the correct route, or restore the missing page.', data: { key: item.link.url } }));
		}
		// The match question needs a destination with a title or heading to compare.
		const judged = pages.filter(entry => entry.status > 0 && entry.status < 400 && (entry.title || entry.h1));
		if (judged.length && models.jevAvailable?.()) {
			const questions = {};
			judged.slice(0, 40).forEach((entry, index) => {
				questions[`nav_${index}`] = { type: 'noul', instructions: `A link labelled "${entry.link.label}" opened a page titled "${entry.title}" with the main heading "${entry.h1}". Probability that this is the page a visitor expects from that link label (generic labels like "Home", "Learn more" or a logo match broadly).` };
			});
			const answers = await models.decide({ site: obs.url, task: 'Check that menu links open the page their label promises.' }, questions, { signal, purpose: 'navigation match' }).catch(() => undefined);
			judged.slice(0, 40).forEach((entry, index) => {
				const p = answers?.answers?.[`nav_${index}`]?.noul ?? answers?.[`nav_${index}`]?.noul;
				if (!Number.isFinite(p) || p >= 0.25) return;
				out.candidates.push(candidate({ detector: 'player.nav_mismatch', category: 'navigation', severity: 'medium', confidence: Math.min(0.8, 1 - p),
					title: `Menu link "${entry.link.label}" opens the wrong page`, url, actual: `"${entry.link.label}" opens "${entry.title || entry.h1}" (${pathOf(entry.finalUrl)}).`,
					expected: `"${entry.link.label}" opens the matching page.`, steps: [`Open ${url}`, `Click "${entry.link.label}" in the ${entry.link.region}`], fix: 'Update the link target so it matches its label.', data: { key: `mismatch|${entry.link.url}` } }));
			});
			out.evidence.push(`JEV matched ${judged.length} link label(s) to their destinations in one request.`);
		}
		return out;
	}
};

const interactions = {
	id: 'interactions', label: 'Menus, toggles, tabs, dialogs and carousels', scope: 'page',
	question: 'Does this page have interactive controls (menus, toggles, tabs, accordions, dialogs, carousels) worth clicking through?',
	applies: obs => (obs.features.disclosures || 0) + (obs.features.dialogs || 0) + (obs.features.menus || 0) + (obs.features.carousels || 0) > 0,
	async run({ url, views, browser, save, deadline, seenControls, filmstrips, leakBudget }) {
		const out = empty();
		// Each view can expose a different set of controls.
		const chosen = views;
		await Promise.all(chosen.map(async view => {
			const seen = (seenControls[view.key ?? view.name] ??= new Set());
			// Restoring the base state between controls: a fresh load, but without waiting out analytics traffic.
			const reload = async () => { await view.browser.goto(view.page, url, view.log, { quietMs: 300 }).catch(() => {}); await dismissOverlays(view.page).catch(() => []); };
			// Earlier tools scrolled the page and opened menus: start from a fresh load, as a visitor would.
			await view.browser.goto(view.page, url, view.log, { quietMs: 1000 }).catch(() => {});
			await dismissOverlays(view.page).catch(() => []);
			view.browser.setActivePage?.(view.page);
			const result = await testInteractions(view.page, { url, viewport: view.name, browser: view.browser ?? browser, reload, save, limit: 8, deadline, seen, leakBudget, touch: Boolean(view.profile.hasTouch || view.profile.isMobile) }).catch(() => undefined);
			if (!result) { (out.gaps ??= []).push(view.label); return; }
			out.candidates.push(...result.candidates);
			out.tested += result.tested;
			// Frame-by-frame captures of each animation, reviewed visually after the page loop.
			if (filmstrips && filmstrips.length < 12) filmstrips.push(...(result.filmstrips ?? []).slice(0, 12 - filmstrips.length));
			out.evidence.push(`${view.label}: ${result.tested} control(s) clicked.`);
		}));
		return out;
	}
};

const hoverMenus = {
	id: 'hover_menus', label: 'Hover sub-menus', scope: 'page',
	question: 'Does this page have a desktop navigation menu with sub-menus that open on hover?',
	applies: (obs, ctx) => obs.features.menus > 0 && (ctx.discover ? ctx.views.some(view => !view.profile.hasTouch) : !ctx.primary.profile.hasTouch),
	async run({ url, primary, save, checkedOnce }) {
		if (checkedOnce.has('hover')) return { ...empty(), evidence: ['Hover menus were checked on an earlier page.'] };
		checkedOnce.add('hover');
		const candidates = await testHoverMenus(primary.page, { url, viewport: primary.name, save }).catch(() => []);
		return { candidates, tested: 1, evidence: [`Hovered the navigation on ${pathOf(url)}.`] };
	}
};

export async function runPageTool(tool, context) {
	const isCase = caseTools.includes(tool);
	if (!context.perView || !isCase && !['forms', 'hover_menus', 'idle_dom', 'reduced_motion'].includes(tool.id)) return tool.run(context);
	const eligible = context.views.filter(view => tool.applies(view.observation, { ...context, primary: view, discover: isCase }));
	const results = await Promise.allSettled(eligible.map(primary => tool.run({
		...context, primary, obs: primary.observation, browser: primary.browser,
		checkedOnce: context.viewChecks.get(primary.key)
	})));
	const out = empty();
	for (const [index, result] of results.entries()) {
		if (result.status === 'rejected') { (out.gaps ??= []).push(eligible[index].label); continue; }
		out.candidates.push(...result.value.candidates);
		out.tested += result.value.tested;
		out.evidence.push(...result.value.evidence);
		if (result.value.cases) (out.cases ??= []).push(...result.value.cases);
	}
	return out;
}

const forms = {
	id: 'forms', label: 'Form validation (empty and malformed input, never submitted)', scope: 'page',
	question: 'Does this page have a form or input fields whose validation should be tested?',
	applies: obs => obs.features.forms > 0,
	async run({ url, primary, save, blockedWritesIn }) {
		// Its own private context, so typing into forms runs alongside the clicking on the shared
		// page, and a blocked submission is counted for this form only, never for another tool's click.
		const { page, log } = await primary.browser.openPage(primary.profile, { isolated: true });
		const blockedWrites = () => blockedWritesIn(page.context());
		try {
			await primary.browser.goto(page, url, log, { quietMs: 1000 }).catch(() => {});
			await dismissOverlays(page).catch(() => []);
			const reload = () => primary.browser.goto(page, url, log, { quietMs: 800 }).catch(() => {});
			const result = await testForms(page, { url, viewport: primary.name, browser: primary.browser, blocked: blockedWrites, reload, save }).catch(() => undefined);
			if (!result) throw new Error("Form check did not complete");
			return { candidates: result.candidates, tested: result.tested, evidence: [`${result.tested} form(s) on ${pathOf(url)} tested with empty and malformed input.`] };
		} finally { await page.close().catch(() => {}); }
	}
};

const idle = {
	id: 'idle_dom', label: 'Animations and changes while the page is idle', scope: 'page',
	question: 'Does this page animate or change on its own (carousel, animation, live content), so that watching it while idle could reveal problems?',
	applies: obs => obs.features.animated || obs.features.carousels > 0,
	async run({ url, primary }) {
		await primary.browser.hideCursor?.(primary.page);
		const result = await testIdle(primary.page, { url, viewport: primary.name }).catch(() => undefined);
		if (!result) return empty();
		return { candidates: result.candidates, tested: result.measured ? 1 : 0, evidence: result.measured ? [`${pathOf(url)}: ${result.measured.mutations} DOM changes in ${result.measured.seconds} s idle.`] : [] };
	}
};

const reducedMotion = {
	id: 'reduced_motion', label: 'Reduced-motion preference respected', scope: 'page', independent: true,
	question: 'Does this page use animation that people who prefer reduced motion should not see?',
	applies: obs => obs.features.animated,
	async run({ url, primary, checkedOnce }) {
		if (checkedOnce.has('reduced_motion')) return empty();
		checkedOnce.add('reduced_motion');
		const { page } = await primary.browser.openPage(primary.profile, { reducedMotion: 'reduce' });
		try {
			await primary.browser.goto(page, url, undefined, { quietMs: 800 }).catch(() => {});
			await page.waitForTimeout(600);
			const candidates = await testReducedMotion(page, { url, viewport: primary.name }).catch(() => []);
			return { candidates, tested: 1, evidence: [`Loaded ${pathOf(url)} with reduced motion requested.`] };
		} finally { await page.close().catch(() => {}); }
	}
};

const injection = {
	id: 'injection', label: 'Injection probes on URL parameters and search (harmless payloads)', scope: 'page', independent: true,
	question: 'Does this page take input through URL parameters or a search/GET form that should be probed for injection (XSS, SQL errors)?',
	applies: obs => obs.features.queryParams > 0 || obs.forms.some(form => form.method === 'get' && form.fields.length),
	async run({ url, obs, primary, fetchImpl, deadline }) {
		const params = [...new Set([...(() => { try { return [...new URL(url).searchParams.keys()]; } catch { return []; } })(), ...obs.forms.filter(form => form.method === 'get').flatMap(form => form.fields.map(field => field.name).filter(Boolean))])].slice(0, 8);
		const candidates = await probeInjection({ browser: primary.browser, profile: primary.profile, url, params, fetchImpl, deadline }).catch(() => []);
		return { candidates, tested: params.length || 1, evidence: [`Injection probes on ${pathOf(url)}${params.length ? ` (${params.join(', ')})` : ''}.`] };
	}
};

/**
 * API authorization: every same-origin API endpoint the signed-in page called is
 * requested again with no session. An endpoint that still answers with data is
 * reachable by anyone. GET only; nothing is changed on the server.
 */
const apiAuthz = {
	id: 'api_authz', label: 'API endpoints answer without signing in', scope: 'page',
	question: 'This page called the site\'s own API while signed in. Should those endpoints be checked for answering without a session?',
	applies: (obs, ctx) => ctx.signedIn && obs.api.some(call => call.method === 'GET' && call.status < 300),
	async run({ url, obs, fetchImpl, checkedApi }) {
		const out = { candidates: [], tested: 0, evidence: [] };
		for (const call of obs.api.filter(item => item.method === 'GET' && item.status < 300)) {
			if (checkedApi.has(call.path) || out.tested >= 15) continue;
			checkedApi.add(call.path);
			out.tested++;
			try {
				const response = await fetchImpl(call.url, { redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(8000), headers: { Accept: 'application/json' } });
				const body = response.status === 200 ? (await response.text()).slice(0, 20_000) : '';
				await response.body?.cancel?.().catch(() => {});
				const json = /^\s*[{[]/.test(body) && body.length > 40;
				if (response.status === 200 && json && !/"(error|unauthori[sz]ed|login)"/i.test(body.slice(0, 400))) {
					out.candidates.push(candidate({ detector: 'player.api_no_auth', category: 'security', severity: /admin|user|account|order|payment|billing|invoice|customer|member/i.test(call.path) ? 'critical' : 'high', confidence: 0.7,
						title: `API endpoint answers without signing in: ${call.path}`, url, actual: `${call.path} returned data (HTTP 200, ${body.length}+ bytes of JSON) to a request with no session. The signed-in page uses this endpoint.`,
						expected: 'Endpoints behind sign-in answer 401 or 403 to requests without a valid session.', steps: ['Sign in and open the page; note the API request in the browser\'s network tab', `Request ${call.path} again without cookies or token (e.g. curl)`],
						fix: 'Apply the same authentication and authorization middleware to this endpoint as to the signed-in pages, and check the caller\'s role on the server for every request.', data: { key: call.path } }));
				}
			} catch { /* an unreachable endpoint is not an authorization finding */ }
		}
		out.evidence.push(`Re-requested ${out.tested} API endpoint(s) from ${pathOf(url)} without a session.`);
		return out;
	}
};

/**
 * Clicks through the page's buttons, tabs and menus (uiCrawl.js) to find what
 * links alone never reach: screens that open from a button in an app, and
 * panels, tabs and dialogs. New screens join the engine's page list.
 */
const uiWalk = {
	id: 'ui_walk', label: 'Click through buttons, tabs and menus to find screens and panels without links', scope: 'page', independent: true,
	question: 'Does this page have buttons, tabs or menus that may open other screens or panels (an app-like page), so clicking through them could reveal parts of the site that links do not reach?',
	// Stops once 3 pages in a row revealed no new screen: on a site whose links reach every page it adds no coverage.
	applies: (obs, ctx) => !ctx.uiWalkDone && (obs.features.buttons || 0) + (obs.features.disclosures || 0) + (obs.features.menus || 0) > 0,
	async run({ url, primary, deadline, enqueue, uiMemory, testedTemplates }) {
		const panels = [];
		let screens = 0;
		const stats = {};
		const open = async target => {
			const opened = await primary.browser.openPage(primary.profile);
			await primary.browser.goto(opened.page, target, opened.log, { quietMs: 1200 }).catch(() => {});
			return opened;
		};
		await discoverViews({ browser: primary.browser, open, prepare: page => dismissOverlays(page, { includeToasts: true }).catch(() => []), starts: [url], inScope: primary.browser.inScope,
			deadline: Math.min(deadline, Date.now() + 75_000), maxScreens: 1, memory: uiMemory, stats,
			knownTemplates: new Set([...testedTemplates()].filter(template => template !== routeTemplate(url))),
			onView: view => {
				if (view.kind === 'route') { if (enqueue(view.url)) screens++; }
				else panels.push(`${view.kind} "${view.label}"`);
			} }).catch(() => []);
		return { candidates: [], tested: (stats.clicks ?? 0), panels, screens, evidence: [`Clicked ${stats.clicks ?? 0} control(s) on ${pathOf(url)}: ${panels.length} panel/tab/dialog(s)${screens ? `, ${screens} new screen(s) queued` : ''}.`] };
	}
};

// ── Site tools (once per run) ──────────────────────────────────────────────

const originSecurity = {
	id: 'origin_security', label: 'Headers, cookies, CORS and exposed files', scope: 'site', always: true,
	async run({ targetUrl, mainResponse, cookies, fetchImpl, deadline }) {
		const candidates = await auditOrigin({ targetUrl, mainResponse, cookies, fetchImpl, deadline }).catch(() => []);
		return { candidates, tested: 24, evidence: ['Headers, cookies, CORS, transport and exposed-file probes checked.'] };
	}
};

const redirects = {
	id: 'open_redirects', label: 'Open redirects on sign-in and redirect routes', scope: 'site', always: true,
	async run({ targetUrl, pages, fetchImpl, deadline }) {
		const urls = [...new Set([targetUrl, ...pages.filter(url => /login|signin|sign-in|auth|logout|redirect|account|return|next=/i.test(url))])].slice(0, 6);
		const candidates = await probeRedirects({ urls, fetchImpl, deadline }).catch(() => []);
		return { candidates, tested: urls.length, evidence: [`Open-redirect probes on ${urls.map(pathOf).join(', ')}.`] };
	}
};

const links = {
	id: 'links', label: 'Broken links across the site', scope: 'site', always: true,
	async run({ allLinks, origin, fetchImpl, deadline }) {
		const result = await checkLinks({ links: allLinks, origin, fetchImpl, deadline }).catch(() => ({ candidates: [], checked: 0 }));
		return { candidates: result.candidates, tested: result.checked, evidence: [`${result.checked} distinct links requested.`] };
	}
};

/** Admin and internal routes that should never be open to anonymous visitors. */
export const ADMIN_PATHS = ['/admin', '/administrator', '/admin/login', '/wp-admin/', '/dashboard', '/api/admin', '/api/users', '/api/v1/users', '/api/internal', '/internal', '/manage', '/console', '/graphql', '/actuator', '/actuator/env', '/server-status', '/_debug', '/debug', '/phpinfo.php', '/.git/config'];

const ROUTE_SIGNATURES = {
	'/phpinfo.php': /PHP Version|phpinfo\(\)/i,
	'/.git/config': /\[core\]|repositoryformatversion/i,
	'/server-status': /Server Status|Server uptime|Total accesses/i,
	'/actuator': /"_links"/,
	'/actuator/env': /propertySources|activeProfiles/,
	'/graphql': /graphql|"errors"\s*:|"data"\s*:/i
};

const adminRoutes = {
	id: 'admin_routes', label: 'Admin and internal routes open to anonymous visitors', scope: 'site', always: true,
	async run({ origin, fetchImpl }) {
		const out = { candidates: [], tested: 0, evidence: [] };
		// A single-page app (or a catch-all) answers every path with the same page: a path that cannot
		// exist shows what that looks like, and an admin route that looks the same is not "open".
		const shellOf = body => textOf(body).replace(/\s+/g, ' ').trim().slice(0, 4000);
		let fallback;
		try {
			const probe = await fetchImpl(`${origin}/qase-no-such-page-${Math.random().toString(36).slice(2, 10)}`, { redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(8000) });
			if (probe.status === 200) fallback = { text: shellOf(await probe.text()) }; else await probe.body?.cancel?.().catch(() => {});
		} catch { /* no probe: rely on signatures */ }
		if (fallback) out.evidence.push('The site answers unknown paths with a page (HTTP 200), so a route counts as open only when its content differs from that page or matches what the route really serves.');
		await Promise.all(ADMIN_PATHS.map(async path => {
			const url = `${origin}${path}`;
			try {
				const response = await fetchImpl(url, { redirect: 'manual', credentials: 'omit', signal: AbortSignal.timeout(8000) });
				out.tested++;
				if (response.status !== 200) { await response.body?.cancel?.().catch(() => {}); return; }
				const body = (await response.text()).slice(0, 30_000);
				const signInForm = /type=["']?password|sign ?in|log ?in/i.test(body);
				const notFound = /not found|404|page (does not|doesn't) exist/i.test(textOf(body).slice(0, 600));
				if (signInForm || notFound || body.length < 60) return;
				const json = /^\s*[{[]/.test(body);
				// Routes with a known format must show it: phpinfo() output, a git config, a status page.
				const signature = ROUTE_SIGNATURES[path];
				if (signature && !signature.test(body)) return;
				if (!signature && fallback) {
					const text = shellOf(body);
					if (!json && (text === fallback.text || Math.abs(text.length - fallback.text.length) <= Math.max(40, fallback.text.length * 0.05))) return;
				}
				out.candidates.push(candidate({ detector: 'player.admin_route_open', category: 'security', severity: /users|internal|env|\.git|phpinfo|actuator|debug/.test(path) ? 'critical' : 'high', confidence: json ? 0.75 : 0.55,
					title: `${path} is open without signing in`, url, actual: `An anonymous request to ${path} returned HTTP 200 with ${json ? 'JSON data' : 'page content'} and no sign-in form.`,
					expected: 'Admin, internal and debug routes require an authenticated user with the right role, or are not exposed at all.', steps: [`Open ${url} in a private window (not signed in)`],
					fix: 'Put this route behind authentication and a role check on the server (not only hidden in the UI), or remove it from production.', data: { key: path } }));
			} catch { /* unreachable is fine */ }
		}));
		out.evidence.push(`Requested ${out.tested} common admin, API and debug routes without a session.`);
		return out;
	}
};

export const PAGE_TOOLS = [pageAudit, pageSecurity, layoutReview, navigation, interactions, hoverMenus, forms, idle, reducedMotion, injection, apiAuthz, uiWalk, ...caseTools];
export const SITE_TOOLS = [originSecurity, redirects, links, adminRoutes];
export const TOOLS = Object.fromEntries([...PAGE_TOOLS, ...SITE_TOOLS].map(tool => [tool.id, tool]));
