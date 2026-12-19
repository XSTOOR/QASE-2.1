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
 * Phase 1 registers functional browser checks and the link checker.
 */
import { NOT_DEFECTS } from '../visualRules.js';
import { candidate } from '../findings.js';
import { auditPage } from '../detectors/page.js';
import { testInteractions, testHoverMenus, testReducedMotion } from '../detectors/interactions.js';
import { testIdle } from '../detectors/dom.js';
import { testForms } from '../detectors/forms.js';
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
			if (!result) return;
			out.candidates.push(...result.candidates);
			out.tested++;
			if (result.metrics?.unmeasured?.length) out.evidence.push(`${view.label} does not report ${result.metrics.unmeasured.join(', ')}.`);
		}));
		out.evidence.unshift(`Audited ${pathOf(url)} in ${views.map(view => view.label).join(', ')}.`);
		return out;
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
	applies: (obs, ctx) => Boolean(ctx.models.visionAvailable?.()) && ctx.models.state?.reasoner?.visionOk === true,
	async run({ url, views, models, save, signal }) {
		const shots = [];
		for (const view of views) {
			// Other tools may have scrolled the page: a fixed header over scrolled content looks like an
			// overlap in a screenshot, so the review always sees the page from its top.
			await view.page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await view.page.waitForTimeout(250).catch(() => {});
			const bytes = await view.page.screenshot({ type: 'jpeg', quality: 60, fullPage: false }).catch(() => undefined);
			if (bytes) shots.push({ label: view.label, bytes });
		}
		if (!shots.length) return empty();
		const content = [{ type: 'text', text: `Page: ${url}\nScreenshots, in order: ${shots.map((shot, index) => `${index + 1}. ${shot.label}`).join('; ')}` }];
		for (const shot of shots) content.push({ type: 'text', text: shot.label }, image(shot.bytes));
		const result = await models.json([{ role: 'system', content: `${LAYOUT_PROMPT}\n${UNTRUSTED_CONTENT_RULE}` }, { role: 'user', content }], { maxTokens: 1500, signal, purpose: 'cross-device layout' }).catch(() => undefined);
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
};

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
		// The desktop view and one touch view: touch changes how menus open.
		const chosen = [views[0], views.find(view => view.profile.hasTouch && view !== views[0])].filter(Boolean);
		await Promise.all(chosen.map(async view => {
			const seen = (seenControls[view.name] ??= new Set());
			// Restoring the base state between controls: a fresh load, but without waiting out analytics traffic.
			const reload = async () => { await view.browser.goto(view.page, url, view.log, { quietMs: 300 }).catch(() => {}); await dismissOverlays(view.page).catch(() => []); };
			// Earlier tools scrolled the page and opened menus: start from a fresh load, as a visitor would.
			await view.browser.goto(view.page, url, view.log, { quietMs: 1000 }).catch(() => {});
			await dismissOverlays(view.page).catch(() => []);
			view.browser.setActivePage?.(view.page);
			const result = await testInteractions(view.page, { url, viewport: view.name, browser: view.browser ?? browser, reload, save, limit: 8, deadline, seen, leakBudget, touch: Boolean(view.profile.hasTouch || view.profile.isMobile) }).catch(() => undefined);
			if (!result) return;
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
	applies: (obs, ctx) => obs.features.menus > 0 && !ctx.primary.profile.hasTouch,
	async run({ url, primary, save, checkedOnce }) {
		if (checkedOnce.has('hover')) return { ...empty(), evidence: ['Hover menus were checked on an earlier page.'] };
		checkedOnce.add('hover');
		const candidates = await testHoverMenus(primary.page, { url, viewport: primary.name, save }).catch(() => []);
		return { candidates, tested: 1, evidence: [`Hovered the navigation on ${pathOf(url)}.`] };
	}
};

const forms = {
	id: 'forms', label: 'Form validation (empty and malformed input, never submitted)', scope: 'page',
	question: 'Does this page have a form or input fields whose validation should be tested?',
	applies: obs => obs.features.forms > 0,
	async run({ url, primary, save }) {
		// Its own private context, so typing into forms runs alongside the clicking on the shared
		// page, and a blocked submission is counted for this form only, never for another tool's click.
		const { page, log } = await primary.browser.openPage(primary.profile, { isolated: true });
		const blockedWrites = () => primary.browser.blocked(page).write_blocked ?? 0;
		try {
			await primary.browser.goto(page, url, log, { quietMs: 1000 }).catch(() => {});
			await dismissOverlays(page).catch(() => []);
			const reload = () => primary.browser.goto(page, url, log, { quietMs: 800 }).catch(() => {});
			const result = await testForms(page, { url, viewport: primary.name, browser: primary.browser, blocked: blockedWrites, reload, save }).catch(() => undefined);
			if (!result) return empty();
			return { candidates: result.candidates, tested: result.tested, evidence: result.evidence, inconclusive: result.inconclusive ?? result.blocked };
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

/**
 * API authorization: every same-origin API endpoint the signed-in page called is
 * requested again with no session. An endpoint that still answers with data is
 * reachable by anyone. GET only; nothing is changed on the server.
 */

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

const links = {
	id: 'links', label: 'Broken links across the site', scope: 'site', always: true,
	async run({ allLinks, origin, fetchImpl, deadline }) {
		const result = await checkLinks({ links: allLinks, origin, fetchImpl, deadline }).catch(() => ({ candidates: [], checked: 0 }));
		return { candidates: result.candidates, tested: result.checked, evidence: [`${result.checked} distinct links requested.`] };
	}
};

export const PAGE_TOOLS = [pageAudit, layoutReview, navigation, interactions, hoverMenus, forms, idle, reducedMotion, uiWalk];
export const SITE_TOOLS = [links];
export const TOOLS = Object.fromEntries([...PAGE_TOOLS, ...SITE_TOOLS].map(tool => [tool.id, tool]));
