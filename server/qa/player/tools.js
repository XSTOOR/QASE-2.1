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
import { candidate } from '../findings.js';
import { auditPage } from '../detectors/page.js';
import { inspectMedia } from '../detectors/media.js';
import { testInteractions, testHoverMenus, testReducedMotion } from '../detectors/interactions.js';
import { testIdle } from '../detectors/dom.js';
import { testForms } from '../detectors/forms.js';
import { isClientRoute, routePath } from './discovery.js';
import { checkLinks } from '../crawl.js';
import { createPlayerLinkReader } from './linkReader.js';
import { reuseInteractionStart } from './interactionStart.js';
import { discoverViews, routeTemplate } from '../uiCrawl.js';
import { dismissOverlays } from '../overlays.js';
import { isSignInPage } from '../signin.js';

const pathOf = url => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return url; } };
const empty = () => ({ candidates: [], tested: 0, evidence: [] });

// ── Page tools ─────────────────────────────────────────────────────────────

const pageAudit = {
	id: 'page_audit', label: 'Layout, accessibility, console and performance audit', scope: 'views', always: true,
	async run({ url, views, save, pageExpectations }) {
		const out = empty();
		out.auditedViews = [];
		const results = await Promise.all(views.map(async view => {
			const viewport = await view.page.evaluate(() => ({
				width: screen.width, height: screen.height, layoutWidth: innerWidth, layoutHeight: innerHeight,
				touch: navigator.maxTouchPoints > 0, dpr: devicePixelRatio
			})).catch(() => undefined);
			const result = await auditPage(view.page, { url, viewport: view.name, touch: view.profile.hasTouch, log: view.log, save, pageExpectations }).catch(() => undefined);
			return { view, viewport, result };
		}));
		const missed = [];
		for (const { view, viewport, result } of results) {
			if (result) out.candidates.push(...result.candidates);
			const expected = view.profile.viewport;
			if (!result || !viewport || viewport.width !== expected.width || viewport.height !== expected.height
				|| (view.profile.hasTouch && !viewport.touch) || (view.status && view.status >= 400)) {
				missed.push(view.label);
				continue;
			}
			out.auditedViews.push({ key: view.key, ...viewport });
			out.evidence.push(`${view.label} · measured screen ${viewport.width}×${viewport.height}, layout ${viewport.layoutWidth}×${viewport.layoutHeight}`);
			if (result.metrics?.unmeasured?.length) out.evidence.push(`${view.label} does not report ${result.metrics.unmeasured.join(', ')}.`);
			out.evidence.push(...(result.contentEvidence ?? []));
			if (result.contentGap) out.inconclusive = result.contentGap;
		}
		out.tested = out.auditedViews.length;
		if (missed.length) out.inconclusive = [out.inconclusive, 'Could not verify the page audit in ' + missed.join(', ') + '.'].filter(Boolean).join(' ');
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
	async run({ url, obs, fetchImpl, models, signal, checkedNav, deadline = Infinity, linkReader }) {
		const targets = [];
		const clientRoutes = [];
		for (const link of obs.internal) {
			if (link.region === 'body' || !link.label || targets.length >= 20) continue;
			const key = `${link.label}|${link.url}`;
			if (checkedNav.has(key)) continue;
			if (isClientRoute(new URL(link.url))) { clientRoutes.push(link.url); continue; }
			targets.push(link);
		}
		if (!targets.length && !clientRoutes.length) return { ...empty(), evidence: ['Menu links were already checked on another page.'] };
		const reader = linkReader ?? createPlayerLinkReader(fetchImpl, { signal });
		const pages = await Promise.all(targets.map(async link => ({ ...await reader.read(link.url, deadline), link })));
		const out = { candidates: [], tested: pages.length, evidence: [`Followed ${pages.length} menu/footer link(s) from ${pathOf(url)}.`] };
		if (clientRoutes.length) {
			out.evidence.push('Requires browser route verification: ' + clientRoutes.map(routePath).join(', '));
			out.inconclusive = 'HTTP cannot verify the content of a client-side menu route.';
		}
		if (pages.some(entry => !entry.status)) out.inconclusive = 'Some links did not return a verifiable response.';
		const reused = pages.filter(page => page.reused && page.status).length;
		const retried = pages.filter(page => page.attempts > 1 && !page.reused).length;
		if (reused) out.evidence.push(`Shared ${reused} destination response(s) from this run.`);
		if (retried) out.evidence.push(`Retried ${retried} timed-out destination request(s).`);
		const markChecked = link => checkedNav.add(`${link.label}|${link.url}`);
		for (const item of pages.filter(entry => entry.status >= 400)) {
			markChecked(item.link);
			out.candidates.push(candidate({ detector: 'player.nav_broken', category: 'navigation', severity: item.link.region === 'footer' ? 'medium' : 'high', confidence: item.status >= 400 ? 0.9 : 0.6,
				title: `Menu link "${item.link.label}" is broken`, url, actual: item.status ? `"${item.link.label}" (${item.link.region}) opens ${pathOf(item.link.url)}, which answers HTTP ${item.status}.` : `"${item.link.label}" could not be opened: ${item.error}.`,
				expected: 'Every menu link opens a working page.', steps: [`Open ${url}`, `Click "${item.link.label}" in the ${item.link.region}`], fix: 'Point the link at the correct route, or restore the missing page.', data: { key: item.link.url } }));
		}
		// The match question needs a destination with a title or heading to compare.
		const judged = pages.filter(entry => entry.status > 0 && entry.status < 400 && (entry.title || entry.h1));
		if (pages.some(entry => entry.status > 0 && entry.status < 400 && !entry.title && !entry.h1)) {
			out.inconclusive ??= 'Some destinations had no title or heading for label matching.';
		}
		if (judged.length) {
			if (Date.now() >= deadline || signal?.aborted) return { ...out, inconclusive: out.inconclusive ?? 'No time remained for label matching.' };
			if (!models.jevAvailable?.('navigation match')) return { ...out, inconclusive: out.inconclusive ?? 'Link responses were observed. JEV was unavailable for label matching.' };
			const questions = {};
			judged.slice(0, 40).forEach((entry, index) => {
				questions[`nav_${index}`] = { type: 'noul', instructions: `A link labelled "${entry.link.label}" opened a page titled "${entry.title}" with the main heading "${entry.h1}". Probability that this is the page a visitor expects from that link label (generic labels like "Home", "Learn more" or a logo match broadly).` };
			});
			const timeLeft = Math.floor(deadline - Date.now());
			const cutoff = Number.isFinite(timeLeft) ? AbortSignal.timeout(Math.max(1, timeLeft)) : undefined;
			const labelSignal = signal && cutoff ? AbortSignal.any([signal, cutoff]) : signal ?? cutoff;
			const answers = await models.decide({ site: obs.url, task: 'Check that menu links open the page their label promises.' }, questions, { signal: labelSignal, purpose: 'navigation match' }).catch(() => undefined);
			let classified = 0;
			judged.slice(0, 40).forEach((entry, index) => {
				const p = answers?.answers?.[`nav_${index}`]?.noul ?? answers?.[`nav_${index}`]?.noul;
				if (!Number.isFinite(p)) return;
				classified++;
				markChecked(entry.link);
				if (p < 0.25) out.evidence.push(`Label review suggested a mismatch: "${entry.link.label}" reached "${entry.title || entry.h1}" (${pathOf(entry.finalUrl)}). An expected destination is needed to confirm it.`);
			});
			out.evidence.push(`JEV assessed ${classified} of ${judged.length} observed link labels.`);
			if (classified < judged.length) out.inconclusive ??= 'Some observed link labels could not be assessed by JEV.';
		}
		return out;
	}
};

const interactions = {
	id: 'interactions', label: 'Menus, toggles, tabs, dialogs and carousels', scope: 'page',
	question: 'Does this page have interactive controls (menus, toggles, tabs, accordions, dialogs, carousels) worth clicking through?',
	applies: obs => (obs.features.disclosures || 0) + (obs.features.dialogs || 0) + (obs.features.menus || 0) + (obs.features.carousels || 0) > 0,
	async run({ url, views, browser, save, deadline, seenControls, leakBudget, publicReadOnly, interactionStarts }) {
		const out = empty();
		// The desktop view and one touch view: touch changes how menus open.
		const chosen = [views[0], views.find(view => view.profile.hasTouch && view !== views[0])].filter(Boolean);
		await Promise.all(chosen.map(async view => {
			const seen = (seenControls[view.name] ??= new Set());
			// Restoring the base state between controls: a fresh load, but without waiting out analytics traffic.
			const reload = async () => { await view.browser.goto(view.page, url, view.log, { quietMs: 300 }).catch(() => {}); await dismissOverlays(view.page).catch(() => []); };
			// Reuse a public start only when the earlier checks preserved the exact document state.
			const reused = publicReadOnly && await reuseInteractionStart(view.page, interactionStarts?.get(view.key), url);
			if (!reused) {
				await view.browser.goto(view.page, url, view.log, { quietMs: 1000 }).catch(() => {});
				await dismissOverlays(view.page).catch(() => []);
			}
			view.browser.setActivePage?.(view.page);
			// Only offer a second document to the detector for a single public view.
			// It partitions identical inventories before the first click, otherwise
			// the original tab owns every action. Never replay an uncertain click.
			const openPeer = publicReadOnly && views.length === 1 ? async () => {
				const peer = await view.browser.openPage(view.profile, { isolated: true, anonymous: true, interaction: true });
				const load = async quietMs => {
					const response = await view.browser.goto(peer.page, url, peer.log, { quietMs });
					if (peer.page.url() !== url || (response?.status?.() ?? peer.log.mainResponse?.status ?? 500) >= 400
						|| await isSignInPage(peer.page)) throw new Error('Public interaction page unavailable');
					await dismissOverlays(peer.page);
				};
				try {
					await load(1000);
					return { page: peer.page, reload: () => load(300) };
				} catch {
					await peer.page.close().catch(() => {});
				}
			} : undefined;
			const result = await testInteractions(view.page, { url, viewport: view.name, browser: view.browser ?? browser, reload, openPeer, save,
				readOnlyPublic: Boolean(publicReadOnly), reserveDialog: Boolean(publicReadOnly),
				limit: 8, deadline, seen, leakBudget, touch: Boolean(view.profile.hasTouch || view.profile.isMobile) });
			if (result.timingGap) out.inconclusive ??= result.timingGap;
			out.candidates.push(...result.candidates);
			out.tested += result.tested;
			out.evidence.push(`${view.label}: ${result.tested} control(s) clicked.`);
			if (reused) out.evidence.push(`${view.label}: reused the unchanged document for the first interaction.`);
			if (result.partitioned) out.evidence.push('Two tabs matched the same control list and split the checks.');
			if (publicReadOnly) out.evidence.push(...result.timings);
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
		return { candidates: [], tested: (stats.clicks ?? 0), panels, screens, evidence: [
			`Clicked ${stats.clicks ?? 0} control(s) on ${pathOf(url)}: ${panels.length} panel/tab/dialog(s)${screens ? `, ${screens} new screen(s) queued` : ''}.`,
			...(stats.observations ?? [])
		] };
	}
};

// ── Site tools (once per run) ──────────────────────────────────────────────

const links = {
	id: 'links', label: 'Broken links across the site', scope: 'site', always: true,
	async run({ allLinks, origin, fetchImpl, deadline, signal, linkReader }) {
		const responses = [];
		const documents = new Map([...allLinks].filter(([url]) => !isClientRoute(new URL(url))));
		const result = await checkLinks({ links: documents, origin, fetchImpl, deadline, signal, retryTimeouts: true,
			reuseResponse: linkReader ? url => linkReader.successful(url) : undefined, onResponse: row => responses.push(row) });
		const cleanUrl = value => { const url = new URL(value); return url.origin + routePath(value); };
		const candidates = result.candidates.filter(item => typeof item.data?.link?.status === 'number');
		const broken = new Set(candidates.map(item => item.data.link.href));
		const byUrl = new Map(responses.map(row => [row.url, row]));
		const records = [...allLinks].map(([url, info]) => {
			if (isClientRoute(new URL(url))) return { url: cleanUrl(url), sources: info.pages.map(cleanUrl),
				outcome: 'Unverified', reason: 'The route is handled in the browser and cannot be verified with HTTP alone.' };
			const response = byUrl.get(url);
			const status = response?.status;
			const outcome = !response ? 'Not run' : broken.has(url) ? 'Broken'
				: typeof status === 'number' && status >= 200 && status < 400 ? 'Verified'
				: [401, 403, 429].includes(status) ? 'Blocked' : 'Unverified';
			return { url: cleanUrl(url), sources: info.pages.map(cleanUrl), destination: response ? cleanUrl(response.finalUrl) : undefined,
				outcome, status: typeof status === 'number' ? status : undefined,
				reason: !response ? 'Link limit or run deadline reached.' : typeof status === 'number' ? undefined : status?.slice(0, 120),
				reused: Boolean(response?.reused), retried: Boolean(response?.retried) };
		});
		const verified = records.filter(row => row.outcome === 'Verified');
		const gaps = records.filter(row => !['Verified', 'Broken'].includes(row.outcome));
		const evidence = records.map(row => `${row.url}${row.destination ? ' → ' + row.destination : ''} · ${row.outcome}${row.status ? ' (HTTP ' + row.status + ')' : ''}${row.reason ? ' — ' + row.reason : ''}`);
		const reused = responses.filter(row => row.reused).length;
		const retried = responses.filter(row => row.retried).length;
		if (reused) evidence.push(`Reused ${reused} successful menu or footer destination response(s) from this run.`);
		if (retried) evidence.push(`Retried ${retried} timed-out link request(s).`);
		return { candidates, tested: result.checked, evidence, records, verified: verified.length,
			inconclusive: gaps.length ? `${gaps.length} of ${records.length} destinations had no verified response.` : undefined };
	}
};

// Explicit media coverage uses the already-open views before tools change the page.
export const selectedMedia = {
	id: 'media', label: 'Media loading, autoplay and captions', scope: 'views',
	async run({ url, views }) {
		const out = { ...empty(), observed: 0 };
		for (const view of views) {
			const result = await inspectMedia(view.page, { url, viewport: view.name }).catch(() => undefined);
			if (!result) { out.inconclusive = 'Media could not be inspected in ' + view.label; continue; }
			out.candidates.push(...result.candidates);
			out.tested += result.tested;
			out.observed += result.observed;
			out.evidence.push(view.label + ': ' + (result.observed ? result.evidence.join('; ') : 'No media element observed.'));
			if (result.inconclusive) out.inconclusive = view.label + ': ' + result.inconclusive;
		}
		if (out.observed > 0 && !out.tested && !out.inconclusive) out.inconclusive = 'No media outcome could be verified.';
		return out;
	}
};
export const PAGE_TOOLS = [pageAudit, navigation, interactions, hoverMenus, forms, idle, reducedMotion, uiWalk];
export const SITE_TOOLS = [links];
export const TOOLS = Object.fromEntries([...PAGE_TOOLS, selectedMedia, ...SITE_TOOLS].map(tool => [tool.id, tool]));
