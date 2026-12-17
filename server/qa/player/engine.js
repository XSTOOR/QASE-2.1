/**
 * The player engine for QA runs.
 *
 *   reasoning model → the plan, once, at the start (what to focus on)
 *   engine loop     → our code: open each page in every selected browser/device,
 *                     clear pop-ups, observe, run tools, queue new links
 *   JEV             → per page, one request: which tools to run here
 *   vision model    → one request per page with every device's screenshot
 *   reasoning model → the written report, once, at the end
 *
 * The loop keeps three lists: pages to visit (grows as links are found), the
 * issues found, and the features seen. It runs until no page is left or the
 * run's time limit is reached; pages not reached are named in the report,
 * never silently dropped. Pages that did not change since the last run are
 * replayed from the stored result instead of tested again (replay.js).
 *
 * The results go through the same verification (triage) and report as every
 * QASE QA run, so findings, the PDF, the Full review and the UI all work as before.
 */
import { CLIP_CLAIM, OVERLAP_CLAIM } from '../visualRules.js';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { redact } from '../../secrets.js';
import { createArtifactStore } from '../../artifactStore.js';
import { checkRuntimeIdentity } from '../../runRuntime.js';
import { createQaBrowser, primaryProfile, VIEWPORTS } from '../browser.js';
import { contextOptionsFor } from '../../deviceProfiles.js';
import { createQaModels, qaModelSettings } from '../models.js';
import { candidate, severityRank } from '../findings.js';
import { triage } from '../triage.js';
import { buildReport, refineWithReasoner } from '../report.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from '../signin.js';
import { accountQuestion, waitForAccount } from '../accountQuestion.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';
import { explore } from '../explorer.js';
import { requestedWorkflow, workflowInstructions, verifyWorkflow, workflowOutcome, savesData } from '../workflow.js';
import { observePage, describeFeatures, templateGroup } from './observe.js';
import { chooseTools } from './decide.js';
import { clearBlockers } from './blockers.js';
import { PAGE_TOOLS, SITE_TOOLS } from './tools.js';
import { createReplayStore, settingsKey } from './replay.js';
import { offlineFallout, polishFindings, compareWithPrevious, identityOf } from './polish.js';
import { planSuites, runSuites, graphAdapter, suiteTargetsText } from './suites.js';
import { discoverAuthRoutes } from '../detectors/security.js';
import { routeTemplate } from '../uiCrawl.js';
import { reviewVisuals } from '../visualReview.js';

export const PLAYER_VERSION = 2; // same public shape as the QA engine (session.hybrid.version 2)
export const PLAYER_ARCHITECTURE = 'player';

const STAGES = [
	['open', 'Open the site and plan'],
	['signin', 'Sign in'],
	['pages', 'Test every page in every selected browser and device'],
	['journey', 'Follow journeys through the site (yours, then the planned ones)'],
	['suites', 'Specialised suites (keyboard, offline, performance, SEO, storage, authorization…)'],
	['site', 'Site-wide checks (security, links, admin routes)'],
	['triage', 'Verify findings (JEV)'],
	['publish', 'Write the report']
];
// Tools that change the page (clicks, typing) run last, after everything that only reads it.
// A page with the same layout as two fully tested siblings: the audit and security checks only.
const LIGHT_TOOLS = ['page_audit', 'page_security'];
const TOOL_ORDER = ['page_audit', 'page_security', 'layout_review', 'ui_walk', 'navigation', 'api_authz', 'injection', 'idle_dom', 'reduced_motion', 'forms', 'hover_menus', 'interactions'];
const SKIP_LINK = /\/(log-?out|sign-?out|logoff|delete|remove|unsubscribe|cancel)(\/|$|\?)|[?&](logout|delete|action=delete)/i;
const ASSET = /\.(pdf|zip|png|jpe?g|gif|svg|webp|avif|ico|mp4|mp3|webm|docx?|xlsx?|pptx?|csv|dmg|exe|apk|xml|json|txt|rss|atom|ics|gz|css|js|map|woff2?)(\?|$)/i;
const DEFAULT_FIX = {
	security: 'Fix on the server and verify with a request from a signed-out browser.',
	navigation: 'Point the link at the correct route and add a test for it.',
	forms: 'Validate the field on the client and the server, and show a clear message next to it.',
	responsive: 'Check the component at every breakpoint and fix the CSS that breaks it.',
	functional: 'Reproduce with the steps, fix the cause, and add a regression test.'
};

const TOOL_LABEL = Object.fromEntries([...PAGE_TOOLS, ...SITE_TOOLS].map(tool => [tool.id, tool.label]));
const CREDENTIAL_JOURNEY = /\b(log ?in|logs ?in|sign ?in|signs ?in|password|passcode|credential|username|2fa|otp|one-time code)\b/i;
/** Checks that measure overlap from the page's boxes, not from a picture. */
const MEASURED_OVERLAP = /^page\.(text_overlap|text_obscured|control_obscured|text_clipped|text_overflow_box|horizontal_overflow)$/;
const MEASURED_CLIP = /^(page\.(text_clipped|text_overflow_box|horizontal_overflow)|motion\.opens_offscreen)$/;
/** Resolves like `promise`, or rejects with { timedOut } after `ms`: nothing the browser does may stall the run. */
function withinLimit(promise, ms) {
	let timer;
	return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), ms); })]).finally(() => clearTimeout(timer));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const JOURNEY_CHECK_PROMPT = 'You check whether an automated tester reached the goal of one test journey on a website. You get the goal and the tester\'s numbered steps, each with what the page did in response. Answer from the steps only. Judge the visitor\'s outcome, not wording: a control whose label differs from the goal\'s ("Get Studio" for "Get started") but does the same job counts, and so does one whose live number changed since the goal was written ("501 comments" for "497 comments", a new price or time). "reached" is true only when the steps show every part of the goal being done and its expected result being observed; false when the steps show a part was not done or the site did not respond as expected; "unknown" when they do not show it either way. If the site itself misbehaved (a correct action got a wrong result), say so in siteProblem. Answer JSON only: {"reached":true|false|"unknown","siteProblem":"one sentence or empty","evidence":"one sentence naming the steps that show it"}.';

/** The reasoning model's independent check that a planned journey reached its goal, from its steps. */
async function judgeJourney({ goal, trail, finishedBecause, models, signal }) {
	if (!trail.length || !models.reasonerAvailable?.()) return undefined;
	const answer = await models.json([
		{ role: 'system', content: `${JOURNEY_CHECK_PROMPT}\n${UNTRUSTED_CONTENT_RULE}` },
		{ role: 'user', content: `Goal: ${goal}\nSteps:\n${trail.slice(-25).join('\n')}\nThe tester stopped because: ${finishedBecause || 'its step or time limit'}` }
	], { maxTokens: 300, signal, purpose: 'journey check' }).catch(() => undefined);
	if (!answer || ![true, false, 'unknown'].includes(answer.reached)) return undefined;
	return { reached: answer.reached, siteProblem: String(answer.siteProblem ?? '').trim().slice(0, 300), evidence: String(answer.evidence ?? '').trim().slice(0, 300) };
}
const pathOf = url => { try { const u = new URL(url); return `${u.pathname}${u.search}` || '/'; } catch { return url; } };
const positive = (value, fallback, max) => { const n = Math.round(Number(value)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback; };

export function playerOptions(env = process.env) {
	return {
		budgetMs: positive(env.QASE_QA_MAX_MINUTES, 15, 120) * 60_000,
		budgetSet: Number(env.QASE_QA_MAX_MINUTES) > 0,
		// Longest one check, and all of one page's checks, may take before they are stopped.
		toolLimitMs: positive(env.QASE_PLAYER_TOOL_SECONDS, 150, 900) * 1000,
		pageLimitMs: positive(env.QASE_PLAYER_PAGE_SECONDS, 300, 1800) * 1000,
		maxPages: positive(env.QASE_PLAYER_MAX_PAGES, 30, 300),
		// Pages tested at the same time; each opens one tab per selected view.
		// Each page opens one tab per view: 3 at a time on a machine with 8+ cores, 1 on a small server.
		parallel: positive(env.QASE_PLAYER_PARALLEL, (() => { const cores = os.availableParallelism?.() ?? os.cpus().length; return cores >= 8 ? 3 : cores >= 4 ? 2 : 1; })(), 6),
		// Journeys the reasoning model plans and JEV drives, after the owner's own journey.
		journeys: Math.min(5, Math.max(0, Number.isFinite(Number(env.QASE_PLAYER_JOURNEYS)) && env.QASE_PLAYER_JOURNEYS !== '' && env.QASE_PLAYER_JOURNEYS !== undefined ? Math.round(Number(env.QASE_PLAYER_JOURNEYS)) : 2)),
		suites: env.QASE_PLAYER_SUITES !== 'false',
		credentialWaitMs: positive(env.QASE_QA_CREDENTIAL_WAIT_MINUTES, 10, 120) * 60_000,
		askForCredentials: env.QASE_QA_ASK_CREDENTIALS !== 'false'
	};
}

/**
 * The browsers and devices to test, as views. session.qaViews (from the launcher)
 * is a list of { engine, device }; without it the run's own browser is tested at
 * its own device size plus tablet and mobile.
 */
export function resolveViews(session) {
	const primary = { ...primaryProfile(session) };
	const engine = session.engine ?? 'chromium';
	const seen = new Set();
	const views = [];
	const add = (engineId, profile) => {
		const key = `${engineId}:${profile.viewport.width}x${profile.viewport.height}:${profile.hasTouch ? 't' : 'p'}`;
		if (seen.has(key) || views.length >= 8) return;
		seen.add(key);
		const browserName = { chromium: 'Chrome', firefox: 'Firefox', webkit: 'Safari', msedge: 'Edge' }[engineId] ?? engineId;
		views.push({ key, engine: engineId, profile, name: views.length ? `${profile.name}-${views.length}` : profile.name, label: `${browserName} · ${profile.label}` });
	};
	const requested = Array.isArray(session.qaViews) ? session.qaViews : [];
	if (requested.length) {
		// Exactly what the owner ticked: each browser × size (or named device) combination.
		for (const item of requested) {
			const engineId = ['chromium', 'firefox', 'webkit'].includes(item?.engine) ? item.engine : engine;
			const emulation = item?.device ? contextOptionsFor(item.device) : undefined;
			const profile = emulation?.viewport
				? { name: emulation.isMobile || emulation.hasTouch ? 'device' : 'desktop', label: `${item.device} ${emulation.viewport.width}×${emulation.viewport.height}`, viewport: emulation.viewport, deviceScaleFactor: emulation.deviceScaleFactor ?? 1, isMobile: Boolean(emulation.isMobile), hasTouch: Boolean(emulation.hasTouch), userAgent: emulation.userAgent }
				: VIEWPORTS[item?.size] ? { ...VIEWPORTS[item.size] } : { ...primary };
			add(engineId, profile);
		}
		return views;
	}
	// Default: the run's browser at its own size, plus tablet and mobile (a device run adds desktop).
	add(engine, primary);
	if (!session.environmentSnapshot) {
		if (!primary.hasTouch) { add(engine, { ...VIEWPORTS.tablet }); add(engine, { ...VIEWPORTS.mobile }); }
		else add(engine, { ...VIEWPORTS.desktop });
	}
	return views;
}

/** The owner's optional focus for this run: the kickoff message without the URL. */
function ownerFocus(session) {
	const first = (session.messages ?? []).find(message => message.role === 'user')?.text ?? '';
	return first.replace(/https?:\/\/\S+/g, '').trim().slice(0, 1200);
}

const PLAN_PROMPT = `You are the lead QA engineer planning an automated test run of a website. Our engine will visit every page it can reach and run predefined checks (layout on each device, navigation, forms, interactions, security). Your plan only steers priorities.
Also propose up to 3 short user journeys that matter most for this site (what a real visitor comes to do); another model will click through them and a third will check, from the steps alone, whether each one reached its outcome. Each journey is ONE task with ONE visible outcome, done in at most 6 clicks or typed fields:
- name the controls with the exact visible text from this page, in quotes ("Pricing", "Get Studio"), never a label you expect but cannot see; leave live numbers out of the names (counts, scores, prices, times: "the comments link", not "497 comments"), because they change before the journey runs;
- end on something a visitor can see when it worked: a page opening with a named heading, a panel or answer expanding, a list filtering, a form showing a message;
- no tours ("scroll through every section"), no lists of several checks, no "then come back", nothing that buys, pays, deletes or sends;
- stay on this site: the tester does not follow links to other domains (a separate app, a sign-up or checkout host), so a journey whose outcome is on another domain cannot be checked.
Good: "Click "Pricing" in the top navigation; the pricing page opens and shows the plan cards." Bad: "Explore the homepage, review all sections, check the CTAs and return home.
Never propose a journey that logs in, signs in, resets a password or types any credential, even when the page shows demo usernames or passwords: signing in is done separately with an account the owner provides.
Answer JSON only: {"focus":["short testing priority", ...up to 6],"priorityPaths":["/path", ...up to 8 paths on this site worth testing first],"journeys":[{"goal":"what the visitor does and what should happen","start":"/path"}],"summary":"one sentence on what this site is"}.`;

export async function runPlayer({ session, runStore, record, signal, fetchImpl = fetch, modelFetch = fetch, env = process.env, settings = qaModelSettings(env), artifactStore = createArtifactStore(), replay = createReplayStore() }) {
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	const options = playerOptions(env);
	session.qaExecutionMode = 'hybrid';
	const previous = session.hybrid ?? {};
	session.qaViews ??= previous.requestedViews;
	const state = session.hybrid = {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
		allowWrites: previous.allowWrites, auth: previous.auth, engineChoice: 'player', requestedViews: previous.requestedViews,
		phase: 'open', phases: {}, limitations: [], candidates: [], findingDetails: {}, models: {},
		pages: [], decisions: { jev: 0, rules: 0, msTotal: 0, skipped: 0 }, replayed: 0,
		coverage: { pages: 0, viewports: [], viewportNames: [], interactions: 0, hoverMenus: 0, forms: 0, securityChecks: 0, injectionUrls: 0, linksChecked: 0, exploration: 0, visualReviews: 0, scenarios: 0 }
	};
	session.qaAuth ??= state.auth;
	const started = Date.now();
	let pausedMs = 0;
	let budgetMs = options.budgetMs; // grows with the number of views once they are known (below)
	const deadline = () => started + budgetMs + pausedMs;
	// Pages share the run with journeys, suites, site checks and verification: they get at most 60% of
	// it, so every kind of test runs on every site, large or small.
	const pagesDeadline = () => started + Math.round(budgetMs * 0.6) + pausedMs;
	const stopped = () => Boolean(signal?.aborted || record?.userStopRequested);
	const host = (() => { try { return new URL(session.targetUrl).host; } catch { return 'site'; } })();
	const origin = (() => { try { return new URL(session.targetUrl).origin; } catch { return ''; } })();
	let artifacts = 0;
	const evidenceBytes = new Map();
	const save = async (bytes, text) => {
		if (!bytes || artifacts >= 150) return undefined;
		try {
			artifacts++;
			const artifactId = artifactStore.save(session, { type: 'screenshot', fileName: 'evidence.jpg', bytes, label: String(text).slice(0, 200) }).artifactId;
			if (artifactId && evidenceBytes.size < 200) evidenceBytes.set(artifactId, bytes);
			return artifactId;
		} catch { return undefined; }
	};
	// A note says how the run went without anything being left untested ("the click-through stopped
	// because links already reach every page"); it is shown under Notes, not under Not tested.
	const note = message => { state.notes ??= []; if (!state.notes.includes(message)) state.notes.push(String(message).slice(0, 500)); };
	const limitation = (stage, message, affectsCoverage = false) => {
		if (!state.limitations.some(item => item.message === message)) state.limitations.push({ phase: stage, message: String(message).slice(0, 500), affectsCoverage });
	};
	const say = async (text, { kind = 'qa-step', id } = {}) => {
		if (id && session.messages?.some(message => message.id === id)) return;
		try { await runStore.addMessage(session, { ...(id ? { id } : {}), role: 'agent', kind, text: redact(session.id, text) }); } catch { /* best effort */ }
	};
	const persist = async ({ checkpoint = false } = {}) => {
		state.updatedAt = Date.now();
		state.elapsedMs = Date.now() - started - pausedMs;
		try { await runStore.commit(session, 'hybrid.state', { hybrid: publicPlayerState(session), ...(checkpoint ? { checkpoint: true } : {}) }); } catch (error) { console.warn('[qa-player] checkpoint failed:', error?.message); }
	};
	const todoStatus = status => ['done', 'skipped', 'failed', 'passed'].includes(status) ? 'completed' : status === 'running' ? 'in_progress' : 'pending';
	const syncTodos = async () => {
		session.todos = [
			...STAGES.map(([id, text]) => ({ id, text: id === 'pages' && state.pages.length ? `${text} (${state.pages.filter(page => page.state !== 'running').length} of ${state.pages.length + queue.length})` : text, status: todoStatus(state.phases[id]?.status) })),
			...state.pages.slice(0, 60).map(page => ({ id: `page:${page.url}`, text: `${pathOf(page.url)}${page.replayed ? ' (unchanged, replayed)' : ''}`, status: todoStatus(page.state), parent: 'pages', state: page.state }))
		];
		try { await runStore.commit(session, 'todos', { todos: session.todos }); } catch { /* best effort */ }
	};
	const stage = async (id, status, detail) => {
		state.phase = id;
		state.phases[id] = { ...state.phases[id], status, ...(detail ? { detail } : {}), ...(status === 'running' ? { startedAt: Date.now() } : { endedAt: Date.now() }) };
		await syncTodos();
		await persist({ checkpoint: status !== 'running' });
	};
	let progressActivity;
	let progressAt = 0;
	const progress = async detail => {
		if (!progressActivity || Date.now() - progressAt < 1000) return;
		progressAt = Date.now();
		try { await runStore.updateActivity(session, progressActivity, { detail: String(detail).slice(0, 160) }); } catch { /* best effort */ }
	};

	// Models: JEV picks tools, the reasoning model plans and writes, vision compares devices.
	const usage = [];
	const outageNotes = [];
	const models = createQaModels({ settings, state: state.models, fetchImpl: modelFetch, onUsage: entry => usage.push(entry), log: line => console.warn(`[qa-player] ${line}`),
		onOutage: ({ role, down, error }) => {
			const name = role === 'jev' ? 'JEV' : 'The reasoning model';
			const why = /\b402\b/.test(String(error)) ? 'its account was refused for billing (HTTP 402: out of credit or payment needed). Top up or fix billing for the model key in Settings'
				: /\b40[13]\b/.test(String(error)) ? `its API key was refused (${error}). Check the key in Settings`
					: `it is not responding (${error ?? 'no answer'})`;
			outageNotes.push(down ? `${name} can't be used: ${why}. Testing continues with the engine's own rules, without ${role === 'jev' ? 'JEV choosing the checks' : 'the plan, planned journeys and visual review'}.` : `${name} is back.`);
			void sayOutages(); // tell the owner now, not when the current page finishes
		} });
	const sayOutages = async () => { while (outageNotes.length) await say(outageNotes.shift()); };
	const flushUsage = async () => {
		if (!usage.length) return;
		const { applyUsage } = await import('../../usageCapture.js');
		for (const entry of usage.splice(0)) session.tokenUsage = applyUsage(session.tokenUsage, entry);
		try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* best effort */ }
	};

	const views = resolveViews(session);
	// More screens make every page slower: without an explicit setting the run gets 2 more minutes for
	// each view beyond two (3 views: 17 min, 6 views: 23 min).
	if (!options.budgetSet) budgetMs = options.budgetMs + Math.max(0, views.length - 2) * 2 * 60_000;
	const queue = [];
	// New links wake the page scheduler at once: the second page starts while the first is still being tested.
	let wake = () => {};
	const wakeScheduler = () => wake();
	const queued = new Set();
	const allLinks = new Map();
	const candidates = state.candidates;
	const blocked = { writes: 0, offsite: 0, samples: [] };
	// Blocked writes per browser context: a tool in its own context counts only its own.
	const blockedByContext = new WeakMap();
	const noteBlocked = event => {
		if (event.kind === 'write_blocked') {
			blocked.writes++;
			if (event.context) blockedByContext.set(event.context, (blockedByContext.get(event.context) ?? 0) + 1);
		} else blocked.offsite++;
		if (blocked.samples.length < 5) blocked.samples.push({ kind: event.kind, url: event.url, method: event.method });
	};
	const browsers = new Map(); // engine id → QaBrowser
	const laneBrowsers = []; // the extra browsers of the parallel lanes
	// Live preview: one lane streams at a time (the page that started last); its frames go to the app.
	const preview = { lane: 0, running: new Map() };
	const previewFrames = laneIndex => frame => {
		if (laneIndex !== preview.lane) return;
		try { runStore.publish?.(session, 'frame', { frame }); } catch { /* the live view is best effort */ }
	};
	let laneOf = () => undefined;
	const showLane = laneIndex => {
		if (preview.lane === laneIndex) return;
		laneOf(preview.lane)?.stopFrames?.();
		preview.lane = laneIndex;
		laneOf(laneIndex)?.startFrames?.();
	};
	let laneSignIn = async () => {};
	const templates = new Map(); // parent path → { full, layouts, examples } of fully tested pages
	const uiWalk = { barren: 0, noted: false };
	const blockedBy = {}; // pop-up text → pages it could not be closed on // pages in a row where clicking through revealed no new screen
	const siteWide = new Set(); // fingerprints of findings from the site-wide tools
	const enqueueLate = new Set(); // screens reached by journeys
	const overflow = new Set(); // distinct links past the page limit
	let loaded = false;
	let mainResponse;
	let cookies = [];
	let plan;

	const enqueue = (url, { front = false } = {}) => {
		if (!url || queued.has(url) || SKIP_LINK.test(url) || ASSET.test(url)) return false;
		if (queued.size >= options.maxPages) { if (overflow.size < 5000) overflow.add(url); state.overflow = overflow.size; return false; }
		queued.add(url);
		if (front) queue.unshift(url); else queue.push(url);
		wakeScheduler();
		return true;
	};

	await runStore.setStatus(session, 'running', 'Testing the site');
	await stage('open', 'running');
	try {
		// One browser per selected engine; every view of that engine is a context in it.
		for (const engineId of [...new Set(views.map(view => view.engine))]) {
			try {
				const instance = await createQaBrowser({
					session: engineId === (session.engine ?? 'chromium') ? session : { ...session, engine: engineId, environmentSnapshot: undefined },
					allowWrites: state.allowWrites,
					publishFrame: engineId === views[0].engine ? previewFrames(0) : undefined,
					onBlocked: noteBlocked,
					env
				});
				browsers.set(engineId, instance);
			} catch (error) {
				if (engineId === views[0].engine) throw error;
				limitation('open', `${{ chromium: 'Chrome', firefox: 'Firefox', webkit: 'Safari' }[engineId] ?? engineId} could not start (${String(error?.message ?? error).split('\n')[0].slice(0, 160)}); its views were not tested.`, true);
			}
		}
		const active = views.filter(view => browsers.has(view.engine));
		const activeViews = active;
		for (const view of active) view.browser = browsers.get(view.engine);
		const primaryBrowser = browsers.get(views[0].engine);
		if (record) record.bridge = { getLastFrame: () => laneOf(preview.lane)?.getLastFrame?.() ?? primaryBrowser.getLastFrame(), stopFrames: () => { for (const instance of [primaryBrowser, ...laneBrowsers]) instance.stopFrames?.(); } };
		// The live preview: frames from whichever page the engine is working on in the first view.
		primaryBrowser.startFrames?.();
		session.runtimeFacts = await primaryBrowser.observeRuntime?.().catch(() => undefined) ?? session.runtimeFacts;
		const identity = checkRuntimeIdentity(session.environmentSnapshot, session.runtimeFacts);
		// With a browser × screen choice the views are the device; the catalogue's device check does not apply.
		if (!identity.ok && !(session.qaViews?.length)) limitation('open', identity.note);
		state.coverage.viewports = active.map(view => view.label);
		state.coverage.viewportNames = active.map(view => view.name);
		state.coverage.engine = [...browsers.values()].map(instance => `${instance.engine} ${instance.version}`).join(', ');
		state.views = active.map(view => ({ key: view.key, label: view.label, engine: view.engine }));
		const fetchGuarded = primaryBrowser.guardedFetch(fetchImpl);

		// Vision self-check: screenshots go to the model only if it proves it can read them.
		if (models.reasonerAvailable() && models.state.reasoner.visionOk === undefined && settings.reasoner.vision) {
			const secret = { digit: String(2 + Math.floor(Math.random() * 7)), colour: ['red', 'blue', 'green'][Math.floor(Math.random() * 3)] };
			const probe = await primaryBrowser.openPage(views[0].profile, { isolated: true }).catch(() => undefined);
			let image;
			if (probe) {
				await probe.page.setContent(`<body style="margin:0;background:${secret.colour};display:grid;place-items:center;height:100vh"><div style="font:700 280px/1 sans-serif;color:white">${secret.digit}</div></body>`).catch(() => {});
				image = await probe.page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => undefined);
				await probe.page.close().catch(() => {});
			}
			const answer = image ? await models.chat([{ role: 'user', content: [{ type: 'text', text: 'Vision check. Reply with JSON only: {"digit":"…","background":"…"} for the large digit and the background colour in this image.' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } }] }], { maxTokens: 60, purpose: 'vision', signal }).catch(() => undefined) : undefined;
			const text = String(answer?.text ?? '').toLowerCase();
			models.state.reasoner.visionOk = answer ? text.includes(secret.digit) && text.includes(secret.colour) : undefined;
			if (answer && !models.state.reasoner.visionOk) limitation('open', `The reasoning model (${models.state.reasoner.model}) could not read a test image, so screenshots were not reviewed visually.`);
		}

		// The plan: one request to the reasoning model, before any page is tested.
		const focus = ownerFocus(session);
		if (models.reasonerAvailable()) {
			const start = await primaryBrowser.openPage(views[0].profile).catch(() => undefined);
			let pageText = '';
			if (start) {
				await primaryBrowser.goto(start.page, session.targetUrl, start.log, { quietMs: 1200 }).catch(() => {});
				pageText = await start.page.evaluate(() => `${document.title}\n${document.body?.innerText ?? ''}`.slice(0, 4000)).catch(() => '');
				await start.page.close().catch(() => {});
			}
			plan = await models.json([
				{ role: 'system', content: `${PLAN_PROMPT}\n${UNTRUSTED_CONTENT_RULE}` },
				{ role: 'user', content: `Site: ${session.targetUrl}\n${focus ? `The owner asked to focus on: ${focus}\n` : ''}Home page text (untrusted):\n${pageText}` }
			], { maxTokens: 700, signal, purpose: 'plan' }).catch(() => undefined);
			if (plan) {
				plan = { focus: (Array.isArray(plan.focus) ? plan.focus : []).map(String).slice(0, 6), priorityPaths: (Array.isArray(plan.priorityPaths) ? plan.priorityPaths : []).map(String).slice(0, 8), summary: String(plan.summary ?? '').slice(0, 300),
					// Backstop to the prompt: a planned journey never signs in or types credentials (page text could ask for it).
					journeys: (Array.isArray(plan.journeys) ? plan.journeys : []).filter(item => typeof item?.goal === 'string' && item.goal.trim() && !CREDENTIAL_JOURNEY.test(item.goal)).slice(0, 3).map(item => ({ goal: item.goal.slice(0, 300), start: typeof item.start === 'string' ? item.start.slice(0, 200) : undefined })) };
				state.plan = plan;
			}
		}
		enqueue(session.targetUrl);
		// The plan's priority paths are the model's guesses: one that does not exist (a /login the site
		// never had) is not a page of the site, and testing its error page would report the server's 404.
		const guessed = [];
		for (const path of plan?.priorityPaths ?? []) {
			try { const url = new URL(path, session.targetUrl).toString(); if (primaryBrowser.inScope(url) && url !== session.targetUrl) guessed.push(url); } catch { /* not a path */ }
		}
		const exists = await Promise.all(guessed.map(async url => {
			try { const response = await fetchGuarded(url, { redirect: 'follow', signal: AbortSignal.timeout(8000) }); await response.body?.cancel?.().catch(() => {}); return response.status < 400; } catch { return true; /* unknown: let the browser try */ }
		}));
		guessed.forEach((url, index) => { if (exists[index]) enqueue(url); });
		await sayOutages();
		await stage('open', 'done', plan?.summary || `Testing ${host} in ${plural(active.length, 'view')}`);
		await say(`I'm testing ${host} in ${active.map(view => view.label).join(', ')}. ${plan?.focus?.length ? `Priorities: ${plan.focus.join('; ')}.` : ''}`.trim(), { id: `player-start-${state.startedAt}` });

		// Sign-in: with an authorized test account, once, before the pages.
		let askedForAccount = false;
		const trySignIn = async () => {
			await stage('signin', 'running');
			const authRoutes = await discoverAuthRoutes(origin, { fetchImpl: fetchGuarded }).catch(() => []);
			state.authRoutes = authRoutes;
			const outcome = await signIn({ browser: primaryBrowser, profile: views[0].profile, session, candidates: [...new Set([session.qaAuth?.loginUrl, ...authRoutes.filter(url => !/logout|redirect|out$/.test(url)), ...state.pages.filter(page => page.login).map(page => page.url), session.targetUrl, `${origin}/login`, `${origin}/signin`, `${origin}/sign-in`, `${origin}/auth/login`].filter(Boolean))] }).catch(error => ({ ok: false, reason: String(error?.message ?? error) }));
			if (outcome.ok) {
				const check = await primaryBrowser.openPage(views[0].profile).catch(() => undefined);
				if (check) {
					await primaryBrowser.goto(check.page, outcome.url, check.log, { quietMs: 1500 }).catch(() => {});
					if (await isSignInPage(check.page)) { outcome.ok = false; outcome.reason = 'The session did not survive opening a new tab.'; await primaryBrowser.useSignedInState(undefined); }
					await check.page.close().catch(() => {});
				}
			}
			state.signedIn = Boolean(outcome.ok);
			if (outcome.ok) { state.signedInUrl = outcome.url; await laneSignIn(); }
			if (outcome.ok) {
				enqueue(outcome.url, { front: true });
				if (browsers.size > 1) limitation('signin', 'The signed-in area was tested in the primary browser only; the other browsers tested the public pages.');
			} else limitation('signin', `Sign-in failed: ${outcome.reason ?? 'unknown reason'}. Pages behind sign-in were not tested.`, true);
			await stage('signin', outcome.ok ? 'done' : 'failed', outcome.ok ? `Signed in (${pathOf(outcome.url)})` : outcome.reason);
			await say(outcome.ok ? `Signed in with the test account; the signed-in pages are in the plan.` : `I couldn't sign in: ${outcome.reason}. I'll test the public pages.`);
		};
		const askForAccount = async () => {
			askedForAccount = true;
			state.awaitingCredentials = true;
			await persist();
			const { answer, waitedMs } = await waitForAccount({ session, runStore, record, signal, waitMs: options.credentialWaitMs, question: accountQuestion({ host }) });
			pausedMs += waitedMs;
			state.awaitingCredentials = false;
			if (answer?.credentials) await trySignIn();
			else {
				await stage('signin', 'skipped', 'No test account');
				await say(answer?.timeout ? 'No account arrived in time; I\'m testing the public pages.' : 'OK, I\'ll test the public pages only.');
			}
		};
		if (session.qaAuth?.authorized) await trySignIn();

		// ── The loop ─────────────────────────────────────────────────────────
		await stage('pages', 'running');
		progressActivity = randomUUID();
		try { await runStore.addActivity(session, { id: progressActivity, type: 'tool', toolName: 'qa_player', status: 'running', label: 'Testing pages' }); } catch { /* best effort */ }
		const replaySettings = settingsKey({ views: active, signedIn: state.signedIn });
		const shared = { checkedNav: new Set(), checkedOnce: new Set(), checkedApi: new Set(), seenControls: {}, uiMemory: {}, filmstrips: [], leakBudget: { left: 6 }, enqueue: url => enqueue(url), testedTemplates: () => new Set([...queued].map(routeTemplate)) };

		// Lanes: each parallel page slot gets its own browser per engine. Headless Chrome draws every
		// screenshot in one GPU process per browser; with one browser, parallel pages queued behind it
		// (measured: that process at 100% of one core while the Mac sat 74% idle).
		const lanes = [new Map(browsers)];
		const freeLanes = [0];
		for (let index = 1; index < options.parallel; index++) {
			const lane = new Map();
			for (const engineId of browsers.keys()) {
				const instance = await createQaBrowser({ session: engineId === (session.engine ?? 'chromium') ? session : { ...session, engine: engineId, environmentSnapshot: undefined },
					allowWrites: state.allowWrites, onBlocked: noteBlocked, publishFrame: engineId === views[0].engine ? previewFrames(index) : undefined, env }).catch(() => undefined);
				if (instance) lane.set(engineId, instance);
			}
			if (lane.size === browsers.size) { lanes.push(lane); freeLanes.push(lanes.length - 1); laneBrowsers.push(...lane.values()); }
			else for (const instance of lane.values()) await instance.close?.().catch(() => {});
		}
		laneOf = laneIndex => lanes[laneIndex]?.get(views[0].engine);
		const syncLaneSignIn = async () => {
			const signedInState = primaryBrowser.signedInState?.();
			for (const lane of lanes.slice(1)) {
				const instance = lane.get(views[0].engine);
				if (instance && signedInState?.state) await instance.useSignedInState(signedInState.state, { sessionStorage: signedInState.sessionStorage });
			}
		};
		await syncLaneSignIn();
		laneSignIn = syncLaneSignIn;

		const testPage = async (url, laneIndex = 0) => {
			const active = activeViews.map(view => ({ ...view, browser: lanes[laneIndex].get(view.engine) ?? view.browser }));
			const pageRecord = { url, state: 'running', tools: [], findings: 0, startedAt: Date.now() };
			state.pages.push(pageRecord);
			void syncTodos().then(() => persist()); // the page shows as running right away
			const openView = async view => {
				try {
					const { page, log } = await view.browser.openPage(view.profile);
					const response = await view.browser.goto(page, url, log, { quietMs: 1500 });
					return { ...view, page, log, status: response?.status?.() ?? log.mainResponse?.status };
				} catch (error) { return { ...view, error: String(error?.message ?? error).split('\n')[0].slice(0, 200) }; }
			};
			// The first view opens first. A page that shares its layout with two fully tested
			// siblings (/blog/post-3 after post-1 and post-2) gets a light pass in that view only.
			const opened = [await openView(active[0])];
			const group = templateGroup(url);
			let lightOf;
			if (group && opened[0].page && (templates.get(group)?.full ?? 0) >= 2) {
				await clearBlockers(opened[0].page).catch(() => undefined);
				const peek = await observePage(opened[0].page, { log: opened[0].log, inScope: opened[0].browser.inScope, origin }).catch(() => undefined);
				if (peek && templates.get(group).layouts.has(peek.layout)) lightOf = templates.get(group);
			}
			if (!lightOf) opened.push(...await Promise.all(active.slice(1).map(openView)));
			const ready = opened.filter(view => view.page && !view.error);
			const closeAll = () => Promise.all(opened.map(view => view.page?.close().catch(() => {})));
			try {
				const primary = ready.find(view => view.key === active[0].key) ?? ready[0];
				// The preview follows the page that started last, in whichever lane it runs.
				if (primary?.page) {
					primary.browser.setActivePage?.(primary.page);
					preview.running.set(laneIndex, Date.now());
					showLane(laneIndex);
				}
				if (!primary) {
					pageRecord.state = 'failed';
					pageRecord.unopened = true;
					pageRecord.note = opened[0]?.error ?? 'The page could not be opened.';
					if (url === session.targetUrl) limitation('pages', `${url} could not be opened: ${pageRecord.note}`, true);
					return;
				}
				loaded = true;
				if (!mainResponse && primary.log.mainResponse) { mainResponse = primary.log.mainResponse; cookies = await primary.page.context().cookies().catch(() => []); }
				for (const view of opened.filter(item => item.error)) limitation('pages', `${pathOf(url)} could not be opened in ${view.label}: ${view.error}`);
				// Pop-ups first: closed, or given a sample value; a page still blocked says so.
				const cleared = await Promise.all(ready.map(view => clearBlockers(view.page)));
				const notes = cleared.flatMap(item => [...item.dismissed, ...item.filled]);
				if (notes.length) pageRecord.popups = [...new Set(notes)].slice(0, 6);
				const stillBlocked = cleared.find(item => item.blocked)?.blocked;
				if (stillBlocked) (blockedBy[stillBlocked] ??= []).push(pathOf(url)); // one note per pop-up, at the end
				const obs = await observePage(primary.page, { log: primary.log, inScope: primary.browser.inScope, origin });
				pageRecord.title = obs.title;
				pageRecord.status = obs.status;
				pageRecord.features = describeFeatures(obs.features);
				pageRecord.featuresRaw = obs.features;
				pageRecord.fingerprint = obs.fingerprint;
				pageRecord.heading = obs.headings[0] ?? obs.title;
				pageRecord.auth = state.signedIn ? 'signed-in' : 'public';
				pageRecord.login = Boolean(obs.features.passwordFields);
				if (obs.features.manifest) state.manifest = true;
				// Unauthenticated visit to a sign-in wall: ask for an account once.
				if (!state.signedIn && !askedForAccount && options.askForCredentials && !session.qaAuth?.authorized && (obs.features.passwordFields || await hasLoginForm(primary.page).catch(() => false))) {
					state.loginWall = true;
					// Only this page's slot waits for the answer; other pages keep testing.
					await askForAccount().catch(error => limitation('signin', `The sign-in question failed: ${String(error?.message ?? error).slice(0, 120)}`));
				}
				for (const link of [...obs.internal, ...obs.external]) {
					const entry = allLinks.get(link.url) ?? { text: link.label, pages: [] };
					if (entry.pages.length < 3) entry.pages.push(url);
					allLinks.set(link.url, entry);
				}
				// Replay: an unchanged page reuses its stored result.
				const stored = await replay.lookup(host, obs.url, { fingerprint: obs.fingerprint, settings: replaySettings });
				if (stored) {
					pageRecord.replayed = true;
					pageRecord.tools = stored.tools;
					state.replayed++;
					for (const item of stored.candidates) candidates.push({ ...item, id: randomUUID(), ts: Date.now() });
					pageRecord.findings = stored.candidates.length;
					state.coverage.pages++;
					state.coverage.replayed = (state.coverage.replayed ?? 0) + 1;
					for (const [key, value] of Object.entries(stored.coverage ?? {})) state.coverage[key] = (state.coverage[key] ?? 0) + (Number(value) || 0);
					for (const link of stored.links) enqueue(link);
					for (const link of obs.internal) enqueue(link.url);
					pageRecord.state = 'passed';
					return;
				}
				for (const link of obs.internal) enqueue(link.url);
				// An error response is not a page to audit: the browser's "401 Not authorized" or a server's
				// 404 page has no title, language or viewport tag, and reporting those would be noise.
				// A page behind HTTP sign-in is protected, not broken; a broken link is reported by the link
				// check with the pages that link to it; a server error is reported here.
				if (obs.status >= 400) {
					pageRecord.note = `HTTP ${obs.status}`;
					// A 403 or 429 with no sign-in on it is the server refusing this browser (a firewall, bot
					// protection, rate limiting), not a page that needs an account. Nothing behind it was tested,
					// and the run must say so rather than count it as covered.
					const signInPage = obs.status === 401 || (obs.features?.passwordFields ?? 0) > 0 || /\b(sign|log)\s?in\b|unauthori[sz]ed|authenticat/i.test(`${obs.title} ${(obs.headings ?? []).join(' ')}`);
					if ((obs.status === 403 || obs.status === 429) && !signInPage) {
						pageRecord.state = 'failed';
						pageRecord.auth = 'refused';
						const why = obs.status === 429 ? 'too many requests (rate limiting)' : /just a moment|attention required|captcha|verify you are human|access denied|cloudflare|request blocked/i.test(`${obs.title} ${(obs.headings ?? []).join(' ')}`) ? `bot protection ("${String(obs.title || obs.headings?.[0]).slice(0, 60)}")` : 'a firewall or bot protection';
						pageRecord.note = `HTTP ${obs.status}: the server refused QASE's browser — ${why}`;
						state.coverage.refused = (state.coverage.refused ?? 0) + 1;
						// Only a page that actually answered makes the site "loaded"; a refusal does not.
						loaded = state.pages.some(item => item !== pageRecord && item.status && item.status < 400 && item.auth !== 'refused');
						if (url === session.targetUrl && !loaded) {
							state.refusedAtStart = true;
							limitation('pages', `${url} answered HTTP ${obs.status}: the server refused QASE's browser (${why}). Nothing on the site could be tested. If the site is yours, allow-list QASE or try again later.`, true);
						} else if (state.coverage.refused === 3 && !state.refusedAtStart) {
							limitation('pages', `The server started refusing QASE's browser (HTTP ${obs.status}, ${why}); pages refused this way were not tested.`, true);
						}
						return;
					}
					if (obs.status === 401 || obs.status === 403) {
						pageRecord.state = 'passed';
						pageRecord.auth = 'protected';
						pageRecord.note = `HTTP ${obs.status}: needs signing in; not tested without an account`;
						state.coverage.protected = (state.coverage.protected ?? 0) + 1;
						state.coverage.pages++;
						return;
					}
					pageRecord.state = 'failed';
					if (obs.status < 500) { state.coverage.pages++; return; }
					// A server error page is still read for what it leaks (stack traces, SQL errors).
					candidates.push(candidate({ detector: 'page.http_error_page', category: 'functional', severity: 'critical', confidence: 0.95, source: 'detector',
						title: `Page returns HTTP ${obs.status}`, url, viewport: primary.label, actual: `${url} responded with HTTP ${obs.status} (server error).`, expected: 'The page loads successfully.',
						steps: [`Open ${url}`], data: { key: String(obs.status) } }));
				}
				const errorPage = obs.status >= 500;
				const context = { views: ready, primary, models, signedIn: state.signedIn, uiWalkDone: uiWalk.barren >= 3 };
				const choice = errorPage
					? { run: PAGE_TOOLS.filter(tool => tool.id === 'page_security'), skipped: [], by: 'error page' }
					: lightOf
					? { run: PAGE_TOOLS.filter(tool => LIGHT_TOOLS.includes(tool.id)), skipped: [], by: 'template' }
					: await chooseTools(PAGE_TOOLS, obs, context, { models, site: session.targetUrl, goal: focus, plan, signal,
						onDecision: entry => { state.decisions.jev++; state.decisions.msTotal += entry.ms; state.decisions.skipped += entry.skipped.length; } });
				if (choice.by === 'rules') state.decisions.rules++;
				if (lightOf) {
					pageRecord.sampled = { like: lightOf.examples.slice(0, 2) };
					state.coverage.sampled = (state.coverage.sampled ?? 0) + 1;
				}
				const tools = [...choice.run].sort((a, b) => TOOL_ORDER.indexOf(a.id) - TOOL_ORDER.indexOf(b.id));
				pageRecord.skipped = choice.skipped.map(item => item.tool.id);
				const found = [];
				const pageCoverage = { forms: 0, interactions: 0, hoverMenus: 0, injectionUrls: 0, visualReviews: 0, securityChecks: 0 };
				// No check may hold up the run: each gets at most toolLimitMs (150 s), and all of a page's checks
				// together at most pageLimitMs (300 s) (never under 20 s). A check that runs over is stopped and
				// noted; the page's other checks and the rest of the run go on.
				const pageEnds = Date.now() + options.pageLimitMs;
				const runTool = async tool => {
					if (stopped()) return;
					await progress(`${pathOf(url)}: ${tool.label}`);
					const toolStarted = Date.now();
					const limitMs = Math.max(20_000, Math.min(options.toolLimitMs, pageEnds - Date.now()));
					let timer;
					try {
						const result = await Promise.race([
							tool.run({ url, obs, views: ready, primary, browser: primaryBrowser, models, save, signal, fetchImpl: fetchGuarded, deadline: Math.min(deadline(), toolStarted + limitMs), blockedWrites: () => blocked.writes, blockedWritesIn: context => blockedByContext.get(context) ?? 0, signedIn: state.signedIn, ...shared }),
							new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), limitMs); })
						]);
						for (const item of result.candidates ?? []) found.push(item);
						pageRecord.tools.push(tool.id);
						(pageRecord.toolMs ??= {})[tool.id] = Date.now() - toolStarted;
						if (tool.id === 'forms') pageCoverage.forms += result.tested ?? 0;
						if (tool.id === 'interactions') pageCoverage.interactions += result.tested ?? 0;
						if (tool.id === 'hover_menus') pageCoverage.hoverMenus += result.tested ?? 0;
						if (tool.id === 'injection') pageCoverage.injectionUrls += 1;
						if (tool.id === 'layout_review') pageCoverage.visualReviews += 1;
						if (tool.id === 'ui_walk') {
							uiWalk.barren = result.screens ? 0 : uiWalk.barren + 1;
							if (uiWalk.barren === 3 && !uiWalk.noted) { uiWalk.noted = true; state.uiWalkStopped = 'Clicking through buttons found no screen without a link on 3 pages in a row, so it stopped; the site\'s links reach its pages.'; }
						}
						if (tool.id === 'ui_walk') { pageCoverage.uiViews = (pageCoverage.uiViews ?? 0) + (result.panels?.length ?? 0); pageCoverage.interactions += result.tested ?? 0; if (result.panels?.length) pageRecord.panels = result.panels.slice(0, 12); }
						if (['page_security', 'injection', 'api_authz'].includes(tool.id)) pageCoverage.securityChecks += result.tested ?? 0;
					} catch (error) {
						if (error?.timedOut) {
							(pageRecord.timedOut ??= []).push(tool.id);
							state.coverage.toolTimeouts = (state.coverage.toolTimeouts ?? 0) + 1;
							note(`${tool.label} did not finish on ${pathOf(url)} within ${Math.round(limitMs / 1000)} s and was stopped; the page's other checks ran.`);
						} else limitation('pages', `${tool.label} failed on ${pathOf(url)}: ${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`);
					} finally { clearTimeout(timer); }
				};
				// Tools with their own tabs run alongside; the rest share the page, one after another.
				const alongside = Promise.all(tools.filter(tool => tool.independent).map(runTool));
				for (const tool of tools.filter(item => !item.independent)) await runTool(tool);
				await alongside;
				// Findings under a pop-up that could not be closed are not trusted.
				const kept = stillBlocked ? found.filter(item => !['functional', 'navigation', 'forms'].includes(item.category)) : found;
				candidates.push(...kept);
				pageRecord.findings = kept.length;
				pageRecord.state = pageRecord.state === 'failed' ? 'failed' : kept.some(item => ['critical', 'high'].includes(item.severity)) ? 'failed' : 'passed';
				state.coverage.pages++;
				if (group && !lightOf) {
					const entry = templates.get(group) ?? { full: 0, layouts: new Set(), examples: [] };
					entry.full++;
					entry.layouts.add(obs.layout);
					entry.examples.push(obs.url);
					templates.set(group, entry);
				}
				for (const [key, value] of Object.entries(pageCoverage)) state.coverage[key] = (state.coverage[key] ?? 0) + value;
				await replay.remember(host, obs.url, { fingerprint: obs.fingerprint, settings: replaySettings, candidates: kept, tools: pageRecord.tools, links: obs.internal.map(link => link.url), coverage: pageCoverage });
			} finally {
				pageRecord.endedAt = Date.now();
				// Closing the page's tabs also ends any check still waiting on them.
				await Promise.race([closeAll(), new Promise(resolve => setTimeout(resolve, 15_000))]);
			}
		};

		// Pages run `parallel` at a time; the queue grows as pages reveal new links.
		const drain = async () => {
			const running = new Set();
			while ((queue.length || running.size) && !stopped()) {
				while (queue.length && running.size < options.parallel && Date.now() < pagesDeadline() && !stopped()) {
					const url = queue.shift();
					const lane = freeLanes.shift() ?? 0;
					// Backstop for a page that hangs outside its checks (opening it, closing it): its lane is
					// freed after the page limit plus a margin, and the page is noted.
					let pageTimer;
					const guarded = Promise.race([testPage(url, lane), new Promise((_, reject) => { pageTimer = setTimeout(() => reject(Object.assign(new Error('page timed out'), { timedOut: true })), options.pageLimitMs + 90_000); })]).finally(() => clearTimeout(pageTimer));
					const task = guarded.catch(error => { if (error?.timedOut) note(`${pathOf(url)} did not finish within ${Math.round((options.pageLimitMs + 90_000) / 60_000)} min and was left; the other pages were tested.`); else limitation('pages', `${pathOf(url)} failed: ${String(error?.message ?? error).slice(0, 160)}`); })
						.finally(async () => {
							preview.running.delete(lane);
							// This page closed: show the most recently started page still running.
							if (preview.lane === lane && preview.running.size) showLane([...preview.running.entries()].sort((a, b) => b[1] - a[1])[0][0]);
							freeLanes.push(lane); running.delete(task); await sayOutages(); await syncTodos(); await persist();
						});
					running.add(task);
				}
				if (!running.size) break;
				await Promise.race([...running, new Promise(resolve => { wake = resolve; })]);
				wake = () => {};
			}
			await Promise.allSettled(running);
		};
		await drain();
		const notReached = queue.splice(0);
		if (notReached.length) {
			// A sample of the site's pages is the run's scope once enough of it, the start page included,
			// was tested: the rest is a note. A run that could not test even that has a real gap.
			const tested = state.pages.filter(page => !page.unopened).length;
			const sampled = tested >= 8 && state.pages.some(page => page.url === session.targetUrl && !page.unopened);
			const text = `${plural(tested, 'page')} tested; ${plural(notReached.length, 'more page')} found ${notReached.length === 1 ? 'was' : 'were'} left for another run so the journeys and suites had time (${notReached.slice(0, 6).map(pathOf).join(', ')}${notReached.length > 6 ? '…' : ''}). Raise QASE_QA_MAX_MINUTES to test more pages per run.`;
			if (sampled) note(text); else limitation('pages', text, true);
		}
		if (overflow.size) {
			// Links past the page limit whose layout was already tested in full (more blog posts, more
			// products) are not missing coverage; links to a kind of page never tested are.
			const covered = [...overflow].filter(url => (templates.get(templateGroup(url))?.full ?? 0) >= 2);
			const missing = [...overflow].filter(url => !covered.includes(url));
			// The page limit is the run's chosen scope, not a failure: what it left out is a note.
			if (missing.length) note(`The site links to more pages than this run tests (up to ${options.maxPages}); ${plural(missing.length, 'page')} of kinds not tested yet ${missing.length === 1 ? 'was' : 'were'} left for another run (${missing.slice(0, 4).map(pathOf).join(', ')}${missing.length > 4 ? '…' : ''}). Raise QASE_PLAYER_MAX_PAGES to test more.`);
			if (covered.length) note(`${plural(covered.length, 'more page')} past the limit of ${options.maxPages} share the layout of pages tested in full (${[...new Set(covered.map(url => templateGroup(url)))].slice(0, 3).join(', ')}), so they were not opened.`);
		}
		if (state.uiWalkStopped) note(state.uiWalkStopped);
		for (const [text, paths] of Object.entries(blockedBy)) limitation('pages', `A pop-up ("${text}") could not be closed on ${plural(paths.length, 'page')} (${paths.slice(0, 4).join(', ')}${paths.length > 4 ? '…' : ''}); checks under it may be incomplete, and features it covered were not reported as broken.`, paths.length > 2);
		const unopened = state.pages.filter(page => page.unopened).length;
		await stage('pages', loaded ? 'done' : 'failed', `${plural(state.pages.length - unopened, 'page')} tested${unopened ? `, ${unopened} could not be opened` : ''}${state.replayed ? `, ${state.replayed} unchanged and replayed` : ''}; JEV chose the tools on ${state.decisions.jev}`);
		try { await runStore.updateActivity(session, progressActivity, { status: 'done', summary: state.phases.pages.detail }); } catch { /* best effort */ }

		showLane(0); // journeys and suites run in the first browser
		// Animation filmstrips captured while clicking: one visual review pass (vision model).
		if (shared.filmstrips.length && models.visionAvailable?.() && models.state.reasoner.visionOk === true && !stopped()) {
			await progress(`Reviewing ${plural(shared.filmstrips.length, 'animation filmstrip')}`);
			const review = await reviewVisuals({ models, shots: [], filmstrips: shared.filmstrips, save, signal, deadline: Date.now() + 120_000, maxCalls: 6, known: candidates.map(item => item.title) }).catch(() => ({ candidates: [], calls: 0 }));
			candidates.push(...review.candidates);
			state.coverage.visualReviews += review.calls ?? 0;
			state.coverage.filmstrips = shared.filmstrips.length;
		}

		// ── Journeys: the owner's ("What should work?") first, then the ones the plan proposed.
		// JEV picks every click; the reasoning model checks the owner's result after a reload.
		const workflow = requestedWorkflow(session);
		const journeys = [
			...(workflow ? [{ goal: workflow, owner: true }] : []),
			// A planned journey that ends on another site cannot be tested here (the tester stays on the
			// site under test), so it is not attempted; the link check covers where such links go.
			...(plan?.journeys ?? []).filter(item => !workflow || item.goal.toLowerCase() !== workflow.toLowerCase()).filter(item => !leavesSite(item.goal, session.targetUrl)).slice(0, options.journeys)
		];
		state.journeys = [];
		if (!journeys.length) state.phases.journey = { status: 'skipped', detail: models.reasonerAvailable() ? 'No journey described or planned' : 'No journey described; planning needs the reasoning model' };
		else if (loaded && !stopped()) {
			await stage('journey', 'running');
			for (const [index, journey] of journeys.entries()) {
				if (stopped() || Date.now() >= deadline()) { limitation('journey', `Journey not run because the run time limit was reached: "${journey.goal}".`, true); continue; }
				const record = { id: `journey-${index}`, goal: journey.goal, owner: Boolean(journey.owner), steps: 0 };
				state.journeys.push(record);
				const writesBefore = blocked.writes;
				let startUrl = state.signedInUrl ?? session.targetUrl;
				if (journey.start) { try { const url = new URL(journey.start, session.targetUrl).toString(); if (primaryBrowser.inScope(url)) startUrl = url; } catch { /* keep the default start */ } }
				const trail = [];
				const failuresBefore = (models.state.jev?.failures ?? 0) + (models.state.reasoner?.failures ?? 0);
				const journeyMs = (journey.owner ? 6 : 2) * 60_000;
				const result = await withinLimit(explore({ browser: primaryBrowser, profile: views[0].profile, startUrl, models, knownIssues: candidates.map(item => item.title).slice(0, 40), maxSteps: journey.owner ? 30 : 10, deadline: Math.min(deadline(), Date.now() + (journey.owner ? 6 : 2) * 60_000), signal,
					blockedWrites: () => blocked.writes, save, signedIn: Boolean(state.signedIn), pages: state.pages.map(page => pathOf(page.url)), goal: journey.owner ? workflowInstructions(journey.goal, { allowWrites: state.allowWrites === true }) : journey.goal, focus: journey.goal,
					onStep: step => { trail.push(String(step.line ?? step.name)); void progress(`Journey ${index + 1}: ${String(step.line ?? step.name).slice(0, 120)}`); } }), journeyMs + 60_000)
					.catch(error => ({ candidates: [], summary: { steps: trail.length, trail: [...trail], error: error?.timedOut ? 'the journey did not finish in time and was stopped' : String(error?.message ?? error) } }));
				for (const item of result.candidates ?? []) candidates.push({ ...item, journey: record.id });
				for (const url of result.summary.visited ?? []) enqueueLate.add(url);
				record.steps = result.summary.steps ?? 0;
				record.evidence = [`${record.steps} step(s)${result.summary.driver === 'jev' ? `, every click chosen by JEV (${result.summary.jevDecisions ?? 0} decisions)` : ''}${result.summary.finished ? '; the journey finished' : '; stopped by its step or time limit'}.`];
				if (journey.owner) {
					const endUrl = [...(result.summary.visited ?? [])].at(-1) ?? startUrl;
					const verdict = record.steps ? await verifyWorkflow({ goal: journey.goal, trail: result.summary.trail ?? trail, url: endUrl, openPage: url => primaryBrowser.openPage(views[0].profile).then(async opened => { await primaryBrowser.goto(opened.page, url, opened.log, { quietMs: 1200 }).catch(() => {}); return opened; }), models, save, signal }).catch(() => undefined) : undefined;
					const outcome = workflowOutcome({ goal: journey.goal, steps: record.steps, verdict, blockedWrites: blocked.writes - writesBefore, allowWrites: state.allowWrites === true, savesData: savesData(journey.goal) });
					for (const item of outcome.candidates ?? []) candidates.push({ ...item, journey: record.id });
					Object.assign(record, { completed: verdict?.completed, persisted: verdict?.persisted, artifactId: verdict?.artifactId, evidence: [...outcome.evidence, ...record.evidence.slice(0)], outcome: outcome.candidates?.length ? 'failed' : outcome.blocked ? 'blocked' : outcome.inconclusive ? 'inconclusive' : 'passed', reason: outcome.blocked ?? outcome.inconclusive });
					if (outcome.inconclusive || outcome.blocked) limitation('journey', `Your journey "${journey.goal}": ${outcome.blocked ?? outcome.inconclusive}`, true);
				} else {
					// A planned journey passes only when an independent check of its steps shows the goal reached;
					// the clicking agent saying "done" is not enough. Not reaching it is not a bug report: the
					// agent may have been the one that failed, so it is shown as not confirmed, with the reason.
					const severe = (result.candidates ?? []).some(item => ['critical', 'high'].includes(item.severity));
					const check = record.steps && !severe ? await judgeJourney({ goal: journey.goal, trail: result.summary.trail?.length ? result.summary.trail : trail, finishedBecause: result.summary.summary, models, signal }) : undefined;
					record.outcome = !record.steps ? 'inconclusive' : severe ? 'failed' : check?.reached === true ? 'passed' : 'inconclusive';
					if (check) {
						record.evidence.push(check.reached === true ? `Goal reached: ${check.evidence}` : `Goal not confirmed: ${check.evidence}`);
						if (check.reached !== true) record.reason = check.siteProblem ? `The site may not have responded as expected: ${check.siteProblem}` : `The steps taken do not show the goal reached${check.reached === false ? '' : ' or missed'}; the agent may not have managed it. ${check.evidence}`.trim();
					} else if (record.steps && !severe) record.reason = 'QASE could not confirm that the goal was reached (no reasoning model answered the check).';
					// The models failing during the journey (a network drop, an outage) is named as the reason, not the site.
					const modelTrouble = (models.state.jev?.failures ?? 0) + (models.state.reasoner?.failures ?? 0) > failuresBefore;
					if (!record.steps) record.reason = result.summary.error ? `It could not start: ${result.summary.error.slice(0, 160)}`
						: result.summary.skipped ? 'No AI model was available to click through it.'
						: modelTrouble ? `The AI models stopped answering during this journey (${String(models.state.jev?.lastError ?? models.state.reasoner?.lastError ?? 'no response').slice(0, 80)}), so it could not be followed; run it again.`
							: `No step could be taken on this site${result.summary.summary ? `: ${String(result.summary.summary).slice(0, 200)}` : ' (the controls for it lead to another site, or did nothing)'}.`;
				}
				state.coverage.exploration = (state.coverage.exploration ?? 0) + record.steps;
			}
			state.journey = state.journeys.find(item => item.owner); // kept for older views
			const done = state.journeys.filter(item => item.outcome === 'passed').length;
			await stage('journey', 'done', `${done} of ${plural(state.journeys.length, 'journey')} completed`);
		}
		// Screens journeys reached that the page loop never saw get the full page tests too.
		const late = [...enqueueLate].filter(url => primaryBrowser.inScope(url) && !queued.has(url));
		if (late.length && !stopped() && Date.now() < deadline()) {
			for (const url of late) enqueue(url);
			await drain();
		}

		// ── Specialised suites (executors.js), aimed at the pages where they mean something ──
		if (!options.suites) state.phases.suites = { status: 'skipped', detail: 'Turned off (QASE_PLAYER_SUITES=false)' };
		else if (loaded && !stopped()) {
			await stage('suites', 'running');
			let suitesStopped = false;
			const suitePlan = planSuites({ pages: state.pages, signedIn: Boolean(state.signedIn), signedInUrl: state.signedInUrl, start: session.targetUrl, manifest: Boolean(state.manifest) });
			// An unchanged site (every page replayed) reuses the stored suite results too.
			const siteFingerprint = settingsKey({ views: state.pages.map(page => ({ key: `${page.url}#${page.fingerprint}` })), signedIn: state.signedIn }) + suitePlan.map(suite => suite.id).join(',');
			const allReplayed = state.pages.length > 0 && state.pages.every(page => page.replayed || (page.status ?? 200) >= 400);
			const storedSuites = allReplayed ? await replay.lookup(host, '__suites__', { fingerprint: siteFingerprint, settings: replaySettings }) : undefined;
			const reauthenticate = async () => {
				const again = await signIn({ browser: primaryBrowser, profile: views[0].profile, session, candidates: [session.qaAuth?.loginUrl, ...(state.authRoutes ?? []), session.targetUrl].filter(Boolean) }).catch(() => ({ ok: false }));
				return Boolean(again.ok);
			};
			const suiteContext = {
				browser: primaryBrowser, profile: views[0].profile, fetchImpl: fetchGuarded, deadline: Math.min(deadline() + 120_000, Date.now() + 6 * 60_000), save,
				open: async (url, opts = {}) => {
					const opened = await primaryBrowser.openPage(opts.profile ?? views[0].profile, { anonymous: opts.anonymous, colorScheme: opts.colorScheme, reducedMotion: opts.reducedMotion, isolated: opts.isolated });
					if (url && url !== 'about:blank') {
						await primaryBrowser.goto(opened.page, url, opened.log, opts.quietMs ? { quietMs: opts.quietMs } : undefined).catch(() => {});
						await clearBlockers(opened.page).catch(() => {});
					}
					return opened;
				},
				model: graphAdapter({ pages: () => state.pages, state }), signedIn: Boolean(state.signedIn), isSignInPage, isLoginUrl: url => /login|signin|sign-in|auth/i.test(String(url)),
				origin, start: session.targetUrl, signedInUrl: state.signedInUrl, reauthenticate
			};
			state.suites = suitePlan.map(suite => ({ id: suite.id, label: suite.label, targets: suite.targets, state: 'pending' }));
			await persist();
			const results = storedSuites ? storedSuites.suites.map(item => ({ ...item, candidates: (item.candidates ?? []).map(candidate => ({ ...candidate, id: randomUUID() })), replayed: true })) : await withinLimit(runSuites(suitePlan, suiteContext, {
				parallel: Math.min(3, options.parallel + 1),
				onStart: suite => { const entry = state.suites.find(item => item.id === suite.id); if (entry) entry.state = 'running'; void progress(`Suite: ${suite.label}`); },
				onDone: result => {
					const entry = state.suites.find(item => item.id === result.id);
					if (entry) Object.assign(entry, { state: result.error ? 'error' : result.inconclusive && !result.tested ? 'inconclusive' : result.candidates.some(item => ['critical', 'high'].includes(item.severity)) ? 'failed' : 'passed', tested: result.tested, evidence: result.evidence.slice(0, 6), reason: result.error ?? result.inconclusive ?? result.skipped, findings: result.candidates.length });
					for (const item of result.candidates) candidates.push({ ...item, suite: result.id });
					void persist();
				}
			}), 8 * 60_000).catch(error => {
				// Suites that hang are stopped; the ones that finished already handed in their findings.
				if (!error?.timedOut) throw error;
				suitesStopped = true;
				const unfinished = state.suites.filter(item => ['running', 'pending', undefined].includes(item.state));
				for (const item of unfinished) Object.assign(item, { state: 'inconclusive', reason: 'did not finish within 8 min and was stopped' });
				if (unfinished.length) limitation('suites', `${plural(unfinished.length, 'suite')} did not finish within 8 min and ${unfinished.length === 1 ? 'was' : 'were'} stopped: ${unfinished.map(item => item.label).join(', ')}.`, true);
				return [];
			});
			if (storedSuites) {
				for (const result of results) {
					const entry = state.suites.find(item => item.id === result.id);
					if (entry) Object.assign(entry, { state: result.state ?? 'passed', tested: result.tested, evidence: ['Site unchanged since the last run: result reused.', ...(result.evidence ?? []).slice(0, 5)], findings: result.candidates.length });
					for (const item of result.candidates) candidates.push({ ...item, suite: result.id });
				}
			} else if (!suitesStopped) {
				await replay.remember(host, '__suites__', { fingerprint: siteFingerprint, settings: replaySettings, tools: [], links: [], candidates: [], suites: results.map(result => ({ id: result.id, label: result.label, targets: result.targets, tested: result.tested, evidence: result.evidence.slice(0, 6), state: state.suites.find(item => item.id === result.id)?.state, candidates: result.candidates.slice(0, 40).map(item => ({ ...item, artifactId: undefined })) })) });
			}
			for (const result of results.filter(item => item.error)) limitation('suites', `${result.label}: the suite failed (${result.error}).`);
			for (const result of results.filter(item => item.skipped)) limitation('suites', `${result.label}: not run because the run time limit was reached.`, true);
			state.coverage.suites = results.filter(item => !item.error && !item.skipped).length;
			await stage('suites', 'done', storedSuites ? `${plural(results.length, 'suite')} reused: the site is unchanged` : `${state.coverage.suites} of ${plural(results.length, 'suite')} run on the key pages`);
		}

		// ── Site-wide tools ──────────────────────────────────────────────────
		if (loaded && !stopped()) {
			await stage('site', 'running');
			const pages = state.pages.map(page => page.url);
			await Promise.all(SITE_TOOLS.map(async tool => {
				try {
					const result = await withinLimit(tool.run({ targetUrl: session.targetUrl, origin, mainResponse, cookies, pages, allLinks, fetchImpl: fetchGuarded, deadline: Date.now() + 120_000 }), 180_000);
					for (const item of result.candidates) siteWide.add(item.fingerprint);
					candidates.push(...result.candidates);
					if (tool.id === 'links') state.coverage.linksChecked = result.tested;
					else state.coverage.securityChecks += result.tested ?? 0;
				} catch (error) { limitation('site', `${tool.label} failed: ${String(error?.message ?? error).slice(0, 160)}`); }
			}));
			await stage('site', 'done', `${SITE_TOOLS.length} site-wide checks`);
		}
	} catch (error) {
		console.error('[qa-player] run failed:', error);
		limitation(state.phase, `The run stopped early: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`, true);
	} finally {
		await replay.save(host).catch(error => console.warn('[qa-player] replay save failed:', error?.message));
		for (const instance of [...browsers.values(), ...laneBrowsers]) await instance.close?.().catch(() => {});
	}

	// The report says plainly when the AI models could not be used: the run is then rules-only.
	for (const [role, name, lost] of [['reasoner', 'The reasoning model', 'the plan, the planned journeys, the visual review and the written summary'], ['jev', 'JEV', 'JEV choosing the checks for each page and verifying findings']]) {
		const model = models.state[role];
		if (!model?.failures) continue;
		const billing = /\b402\b/.test(String(model.lastError)) ? ' The model account was refused for billing (HTTP 402).' : '';
		if (model.failures >= model.calls) limitation('open', `${name} (${model.model}) could not be used in this run (${model.lastError}).${billing} Missing: ${lost}. Findings were kept only where the detector itself was confident.`, true);
		else note(`${name} failed ${model.failures} of ${model.calls} times (${model.lastError}); those steps used the engine's own rules.`);
	}

	// ── Verify and publish (same path as every QA run) ──────────────────────
	if (stopped()) limitation(state.phase, 'Stopped by the owner; the report covers the pages tested until then.', true);
	for (const [id] of STAGES) if (!state.phases[id] && !['triage', 'publish'].includes(id)) state.phases[id] = { status: 'skipped', detail: 'Not reached' };
	// An AI reading of a screenshot that says one thing overlaps or covers another is kept only when a
	// measured check (text boxes and what is on top at each point) found an overlap on the same page.
	// Screenshots cannot tell a fixed header over scrolled content, a glass panel or a decorative overlap
	// from a broken layout; the measurement can.
	try {
		const measured = new Set(candidates.filter(item => MEASURED_OVERLAP.test(String(item.detector))).map(item => pathOf(item.url)));
		const measuredClip = new Set(candidates.filter(item => MEASURED_CLIP.test(String(item.detector))).map(item => pathOf(item.url)));
		const unconfirmed = candidates.filter(item => {
			if (item.source !== 'visual') return false;
			const claim = `${item.title} ${item.actual ?? ''}`;
			// The same rule for "cut off" claims: a table that scrolls sideways or an image cropped on
			// purpose looks clipped in a picture; measured text and box overflow tells them apart.
			return (OVERLAP_CLAIM.test(claim) && !measured.has(pathOf(item.url))) || (CLIP_CLAIM.test(claim) && !OVERLAP_CLAIM.test(claim) && !measuredClip.has(pathOf(item.url)));
		});
		// The tester's own connection dropping (a laptop going to sleep, Wi-Fi changing) makes pages look
		// broken: missing scripts ("$ is not defined"), broken images, failed styles. Pages where that
		// happened have their network and script errors discarded, and the run says so.
		const offline = offlineFallout(candidates, state.limitations);
		if (offline.pages.length) {
			for (const item of offline.dropped) unconfirmed.push(item);
			state.limitations = state.limitations.filter(item => !offline.limitations.includes(item));
			limitation('pages', `This computer's network connection dropped during the run (${offline.pages.slice(0, 5).join(', ')}${offline.pages.length > 5 ? '…' : ''}); script, image and network errors from ${offline.pages.length === 1 ? 'that page' : 'those pages'} were discarded. Run again for a clean result.`, true);
		}
		// The clicking agent can type an address; a "not found" page it reaches that way, at an address
		// nothing on the site links to, is not a broken page of the site (a broken link is reported by
		// the link check, with the pages that link to it).
		const normalise = value => { try { const u = new URL(value); return `${u.origin}${u.pathname.replace(/\/$/, '')}`; } catch { return String(value); } };
		const known = new Set([session.targetUrl, ...state.pages.map(page => page.url), ...allLinks.keys()].map(normalise));
		for (const item of candidates.filter(entry => ['explorer', 'agent', 'brain'].includes(entry.source) && /\b(404|not found|does not exist)\b/i.test(`${entry.title} ${entry.actual ?? ''}`) && !known.has(normalise(entry.url)))) {
			unconfirmed.push(item);
		}
		if (unconfirmed.length) {
			for (const item of unconfirmed) { const index = candidates.indexOf(item); if (index >= 0) candidates.splice(index, 1); }
			state.coverage.visualUnconfirmed = unconfirmed.length;
			state.dismissedVisual = unconfirmed.map(item => ({ title: item.title, url: item.url, reason: item.source === 'visual' ? 'No measured overlap or overflow on this page' : 'An address nothing on the site links to' }));
		}
	} catch (error) {
		// These filters only remove false alarms; if one breaks, the run still finishes with everything it found.
		console.warn('[qa-player] pre-verification filters failed:', error);
		note('Some false-alarm filters could not run, so a few findings may need a second look.');
	}
	await stage('triage', 'running');
	let result;
	try {
		result = await triage({ candidates, models, context: { target: session.targetUrl, pages: state.coverage.pages, viewports: state.coverage.viewports, blocked: blocked.writes ? `${blocked.writes} write requests were blocked during testing.` : '', evidenceImage: id => evidenceBytes.get(id) }, deadline: Date.now() + 240_000, threshold: models.threshold ?? 0.7 });
		await stage('triage', 'done', `${result.findings.length} confirmed of ${result.stats.merged ?? candidates.length}`);
	} catch (error) {
		console.warn('[qa-player] triage failed:', error);
		result = { findings: candidates.filter(item => item.source === 'detector' && item.confidence >= 0.7), dismissed: [], stats: { candidates: candidates.length, verifiedBy: [] } };
		limitation('triage', 'Verification failed; findings were selected by detector confidence only.');
		await stage('triage', 'failed', 'Detector confidence used');
	}
	// A journey marked failed because of a problem it found stays failed only if verification kept that problem.
	for (const record of state.journeys ?? []) {
		if (record.owner || record.outcome !== 'failed') continue;
		if (!result.findings.some(item => item.journey === record.id)) { record.outcome = 'inconclusive'; record.reason = 'The problem this journey ran into was not confirmed by verification, so it is not reported.'; }
	}
	// One issue in several places becomes one finding; third-party failures say whose they are.
	try { result.findings = polishFindings(result.findings, { origin }); } catch (error) { console.warn('[qa-player] grouping failed:', error); note('Similar findings could not be grouped, so some appear more than once.'); }
	// Since the last run of this site: what is new, what was fixed. A run that stopped early or saw no page is not a baseline.
	const previousStored = await replay.previousFindings?.(host).catch(() => undefined);
	// Findings are only comparable between runs verified the same way: AI verification rejects some
	// detector findings and words its own, so against a rules-only run "no longer found" would mislead.
	const verifiedByAi = Boolean(models.state.jev?.calls > (models.state.jev?.failures ?? 0));
	const previousRun = previousStored && Boolean(previousStored.ai) === verifiedByAi ? previousStored : undefined;
	const changes = compareWithPrevious(result.findings, previousRun);
	if (previousStored && !previousRun) note(`Not compared with the last run of ${host}: that run was ${previousStored.ai ? 'verified by AI' : 'not verified by AI'} and this one ${verifiedByAi ? 'was' : 'was not'}, so their findings are not comparable.`);
	await stage('publish', 'running');
	try {
		const refined = await refineWithReasoner({ models, target: session.targetUrl, findings: result.findings, coverage: state.coverage, limitations: state.limitations, signal: AbortSignal.timeout(150_000) }).catch(() => ({}));
		const published = [];
		// Each finding belongs to the page steps it was found on; the rest to the site-wide step.
		const pageIndex = new Map(state.pages.map((page, index) => [page.url.split('#')[0], `page-${index}`]));
		const stepsFor = item => {
			if (item.journey) return [item.journey];
			if (item.suite) return [`suite-${item.suite}`];
			if (item.source === 'workflow' || item.detector === 'workflow') return [state.journeys?.find(journey => journey.owner)?.id ?? 'journey'];
			if (siteWide.has(item.fingerprint) || item.category === 'security' && /header|cookie|cors|https|transport|security\.txt|exposed/i.test(`${item.detector} ${item.title}`) && !item.url?.includes('?')) return ['site'];
			const ids = [...new Set([item.url, ...(item.urls ?? [])].map(url => pageIndex.get(String(url ?? '').split('#')[0])).filter(Boolean))];
			return ids.length ? ids : ['site'];
		};
		for (const [index, item] of result.findings.entries()) {
			const finding = redact(session.id, {
				id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
				steps: item.steps, expected: item.expected || 'The page behaves correctly.', actual: item.actual,
				evidence: [item.evidence, item.viewports?.length ? `Reproduced at: ${item.viewports.join(', ')}` : '', item.urls?.length > 1 ? `Also on: ${item.urls.slice(1, 6).join(', ')}` : '', item.verification ? `Verified by ${item.verification.by} (p=${item.verification.probability})` : 'Not model-verified (detector confidence)'].filter(Boolean).join('\n'),
				engine: session.engine, status: 'open', statusTs: Date.now(), statusNote: '',
				selector: item.selector, viewports: item.viewports, fix: refined.fixes?.get(index) ?? item.fix ?? DEFAULT_FIX[item.category] ?? DEFAULT_FIX.functional,
				artifactId: item.artifactId, source: item.source, detector: item.detector, score: item.score, scenarioIds: stepsFor(item),
				...(changes ? { isNew: changes.newIds.has(identityOf(item)) } : {})
			});
			state.findingDetails[finding.id] = { selector: finding.selector, viewports: finding.viewports, fix: finding.fix, artifactId: finding.artifactId, source: finding.source, detector: finding.detector };
			session.findings = [...(session.findings ?? []), finding];
			published.push(finding);
			try { await runStore.commit(session, 'finding', { finding }); } catch (error) { console.warn('[qa-player] finding commit failed:', error?.message); }
		}
		const report = redact(session.id, buildReport({ session, findings: published, dismissed: result.dismissed, coverage: state.coverage, limitations: state.limitations, notes: state.notes, models, triageStats: result.stats, loaded, refined,
			runtime: { engine: session.runtimeFacts?.launchedEngineId, version: session.runtimeFacts?.browserVersion } }));
		if (changes) {
			report.changes = { since: changes.since, new: changes.newCount, fixed: changes.fixed, stillOpen: changes.stillOpen };
			const fixedText = changes.fixed.length ? `${plural(changes.fixed.length, 'earlier issue')} no longer found (${changes.fixed.slice(0, 3).map(item => item.title).join('; ')}${changes.fixed.length > 3 ? '…' : ''})` : 'nothing fixed';
			report.summary = `${report.summary} Since the last run: ${plural(changes.newCount, 'new issue')}, ${fixedText}, ${changes.stillOpen} still open.`;
		}
		if (!stopped() && state.pages.length) {
			await replay.rememberFindings?.(host, result.findings.map(item => ({ id: identityOf(item), title: item.title, severity: item.severity })), { ai: verifiedByAi });
			await replay.save(host).catch(() => undefined);
		}
		report.engine = { architecture: PLAYER_ARCHITECTURE, views: state.views, pages: state.pages.length, replayed: state.replayed, decisions: { jev: state.decisions.jev, rules: state.decisions.rules, averageMs: state.decisions.jev ? Math.round(state.decisions.msTotal / state.decisions.jev) : undefined, toolsSkipped: state.decisions.skipped }, elapsedMs: Date.now() - started - pausedMs, plan };
		session.report = report;
		state.status = 'done';
		await stage('publish', 'done', `${published.length} findings, verdict ${report.verdict}`);
		await runStore.commit(session, 'report', { report });
		await flushUsage();
		const ordered = [...published].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
		for (const finding of ordered.slice(0, 15)) await say(`**${finding.severity.toUpperCase()}** · ${finding.title}`, { kind: 'qa-finding', id: `qaf-${finding.id}` });
		if (ordered.length > 15) await say(`…and ${plural(ordered.length - 15, 'more finding')} in the Findings tab and the report.`, { id: `qa-more-${report.ts}` });
		await say(report.summary, { kind: 'qa-report', id: `qa-report-${report.ts}` });
		await runStore.setStatus(session, 'done');
	} catch (error) {
		console.error('[qa-player] publish failed:', error);
		state.status = 'error';
		await persist({ checkpoint: true });
		await runStore.setStatus(session, 'error', `The report could not be saved: ${String(error?.message ?? error).slice(0, 200)}`);
	}
}

/** The dashboard projection: the same shape as the QA engine's, so the existing views render it. */
export function publicPlayerState(session) {
	const state = session.hybrid ?? {};
	const pages = state.pages ?? [];
	const scenarios = pages.slice(0, 120).map((page, index) => ({
		id: `page-${index}`, unit: 'page', page: page.url, title: `${pathOf(page.url)}${page.title ? ` — ${page.title}` : ''}`,
		state: page.state === 'running' ? 'running' : page.state === 'failed' ? 'failed' : 'passed',
		reason: page.replayed ? 'Unchanged since the last run: result replayed.' : page.sampled ? 'Same layout as pages already fully tested: audit and security checks only.' : [page.features, page.note].filter(Boolean).join(' · '),
		evidence: [page.replayed ? 'Unchanged since the last run, so the stored result was reused.' : '', page.sampled ? `Same layout as ${page.sampled.like.map(pathOf).join(' and ')}, which were fully tested: this page got the page audit and security checks in the first view.` : '', page.features ? `Contains: ${page.features}` : '', page.tools?.length ? `Checks run: ${page.tools.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.skipped?.length ? `Checks JEV judged unnecessary here: ${page.skipped.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.popups?.length ? `Pop-ups handled: ${page.popups.join('; ')}` : '', page.panels?.length ? `Found by clicking: ${page.panels.join(', ')}` : ''].filter(Boolean),
		priority: index, origin: 'crawl', revision: 0, findings: page.findings ?? 0, candidates: page.findings ?? 0, startedAt: page.startedAt, endedAt: page.endedAt
	}));
	const journeyState = item => item.outcome === 'failed' ? 'failed' : item.outcome === 'passed' ? 'passed' : item.outcome === 'blocked' ? 'blocked' : item.outcome ? 'inconclusive' : 'running';
	const journeys = state.journeys ?? (state.journey ? [{ ...state.journey, id: 'journey', owner: true }] : []);
	scenarios.unshift(...journeys.map((item, index) => ({ id: item.id ?? `journey-${index}`, unit: 'explore', workflow: Boolean(item.owner), title: `${item.owner ? 'Your journey' : 'Journey'}: ${item.goal}`, state: journeyState(item), reason: item.reason, evidence: item.evidence ?? [], artifactId: item.artifactId, priority: -1, origin: item.owner ? 'owner' : 'plan', revision: 0, findings: 0, candidates: 0 })));
	for (const suite of state.suites ?? []) scenarios.push({ id: `suite-${suite.id}`, unit: suite.id, title: suite.label, state: suite.state === 'error' ? 'inconclusive' : suite.state === 'pending' ? 'pending' : suite.state, reason: suite.reason, evidence: [suite.targets?.length ? `Pages: ${suite.targets.slice(0, 6).map(pathOf).join(', ')}` : 'Whole site', ...(suite.evidence ?? [])], priority: scenarios.length, origin: 'suite', revision: 0, findings: suite.findings ?? 0, candidates: suite.findings ?? 0 });
	if (state.phases?.site) scenarios.push({ id: 'site', unit: 'site', title: 'Site-wide checks — security headers, cookies, broken links, admin routes, open redirects', state: state.phases.site.status === 'running' ? 'running' : 'passed', reason: state.phases.site.detail, evidence: [], priority: scenarios.length, origin: 'crawl', revision: 0, findings: 0, candidates: 0 });
	const counts = value => scenarios.filter(item => item.state === value).length;
	return {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: state.status, phase: state.phase,
		phases: STAGES.map(([id, label]) => ({ id, label, status: state.phases?.[id]?.status ?? 'pending', detail: state.phases?.[id]?.detail, startedAt: state.phases?.[id]?.startedAt, endedAt: state.phases?.[id]?.endedAt })),
		coverage: state.coverage, limitations: state.limitations, models: state.models, candidates: state.candidates?.length ?? 0,
		startedAt: state.startedAt, updatedAt: state.updatedAt, elapsedMs: state.elapsedMs,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall),
		views: state.views, replayed: state.replayed ?? 0, decisions: state.decisions,
		plan: { summary: { total: scenarios.length, revisions: 0, passed: counts('passed'), failed: counts('failed'), running: counts('running'), pending: counts('pending') }, revisions: [], scenarios }
	};
}

/** Whether a planned journey's goal is to end up on another site ("navigates away from example.com to IANA"). */
export function leavesSite(goal, target) {
	const text = String(goal ?? '').toLowerCase();
	if (/\b(away from|off[- ]site|another (web)?site|external (site|page|website)|leaves? the site|opens? in a new tab)\b/.test(text)) return true;
	let host = '';
	try { host = new URL(target).hostname.replace(/^www\./, ''); } catch { return false; }
	// "…to iana.org" names a destination that is not this site.
	const named = [...text.matchAll(/\b(?:to|on|at|reach(?:es)?|opens?)\s+(?:the\s+)?(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})\b/g)].map(match => match[1].replace(/^www\./, ''));
	return named.some(name => name !== host && !name.endsWith(`.${host}`) && !host.endsWith(`.${name}`));
}
