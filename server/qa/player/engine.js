/**
 * The player engine for QA runs.
 *
 *   engine loop     → our code: open each page in every selected browser/device,
 *                     clear pop-ups, observe, run tools, queue new links
 *   JEV             → testing tool and journey action decisions from observations
 *   reasoning model → final findings review and report text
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
import { createHash, randomUUID } from 'node:crypto';
import os from 'node:os';
import { redact, secretScopeTag } from '../../secrets.js';
import { createArtifactStore } from '../../artifactStore.js';
import { checkRuntimeIdentity } from '../../runRuntime.js';
import { createQaBrowser, primaryProfile, VIEWPORTS, openInteractionPage } from '../browser.js';
import { measurePerformance } from '../executors.js';
import { contextOptionsFor } from '../../deviceProfiles.js';
import { candidate, severityRank } from '../findings.js';
import { triage } from '../triage.js';
import { buildReport, refineWithReasoner } from '../report.js';
import { selectedCoverage } from '../../../public/qaSelectedCoverage.js';
import { planSummary } from '../planner.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from '../signin.js';
import { accountQuestion, waitForAccount } from '../accountQuestion.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';
import { explore } from '../explorer.js';
import { requestedWorkflow, workflowInstructions, savesData } from '../workflow.js';
import { journeyHeading, observeJourneyOutcome, playerJourneyRequest } from './workflowEvidence.js';
import { createPlayerModels, playerModelSettings } from './models.js';
import { captureReview, reviewScreenshots, visionChallenge } from './screenshotReview.js';
import { pinnedAuditUrls, prioritizeLinks, routePath, routeUrl } from './discovery.js';
import { caseTools, inspectCases } from './cases.js';
import { observePage, describeFeatures, templateGroup } from './observe.js';
import { chooseTools, prioritizeSignInPages } from './decide.js';
import { observedJourneys, followObservedJourney } from './observedJourneys.js';
import { executeSignedInJourney } from './signedInJourney.js';
import { businessOutcomeCaseFor, notebookFinding, runBusinessOutcomeCase, selectsBusinessOutcomeCase, taskCase } from './businessOutcomeCase.js';
import { pilotCaseFor, recordPilotExecution, runPilotCase } from './pilotCases.js';
import { selectReviewedCases } from './caseSelection.js';
import { planOptionalCases } from './casePlanner.js';
import { runAssistedCases } from './assistedCases.js';
import { clearBlockers } from './blockers.js';
import { PAGE_TOOLS, SITE_TOOLS, selectedMedia } from './tools.js';
import { playerLaunchScope } from './launchPlan.js';
import { createPlayerLinkReader } from './linkReader.js';
import { rememberInteractionStart } from './interactionStart.js';
import { playerCompanionLayout } from '../../../public/qaPlayerPlanView.js';
import { createReplayStore, settingsKey } from './replay.js';
import { offlineFallout, polishFindings, compareWithPrevious, identityOf } from './polish.js';
import { planSuites, runSuites, graphAdapter, suiteTargetsText } from './suites.js';
import { readDiagnosticConfig } from '../runtimePolicy.js';
import { routeTemplate } from '../uiCrawl.js';

export const PLAYER_VERSION = 2; // same public shape as the QA engine (session.hybrid.version 2)
export const PLAYER_ARCHITECTURE = 'player';

const STAGES = [
	['open', 'Open the site'],
	['signin', 'Sign in'],
	['pages', 'Test every page in every selected browser and device'],
	['journey', 'Follow journeys from the test request and the observed site'],
	['suites', 'Specialised suites (keyboard, offline, performance, SEO, storage, authorization…)'],
	['site', 'Site-wide link checks'],
	['triage', 'Final review of findings'],
	['publish', 'Write the report']
];
// Tools that change the page (clicks, typing) run last, after everything that only reads it.
// A page with the same layout as two fully tested siblings: the audit only.
const LIGHT_TOOLS = ['page_audit'];
const TOOL_ORDER = ['page_audit', 'media', 'ui_walk', 'navigation', 'idle_dom', 'reduced_motion', 'forms', 'hover_menus', 'interactions', 'case_boundaries', 'case_filter'];
const SKIP_LINK = /\/(log-?out|sign-?out|logoff|delete|remove|unsubscribe|cancel)(\/|$|\?)|[?&](logout|delete|action=delete)/i;
const ASSET = /\.(pdf|zip|png|jpe?g|gif|svg|webp|avif|ico|mp4|mp3|webm|docx?|xlsx?|pptx?|csv|dmg|exe|apk|xml|json|txt|rss|atom|ics|gz|css|js|map|woff2?)(\?|$)/i;
const DEFAULT_FIX = {
	security: 'Fix on the server and verify with a request from a signed-out browser.',
	navigation: 'Point the link at the correct route and add a test for it.',
	forms: 'Validate the field on the client and the server, and show a clear message next to it.',
	responsive: 'Check the component at every breakpoint and fix the CSS that breaks it.',
	functional: 'Reproduce with the steps, fix the cause, and add a regression test.'
};

const TOOL_LABEL = Object.fromEntries([...PAGE_TOOLS, ...caseTools, selectedMedia, ...SITE_TOOLS].map(tool => [tool.id, tool.label]));
/** Checks that measure overlap from the page's boxes, not from a picture. */
const MEASURED_OVERLAP = /^page\.(text_overlap|text_obscured|control_obscured|text_clipped|text_overflow_box|horizontal_overflow)$/;
const MEASURED_CLIP = /^(page\.(text_clipped|text_overflow_box|horizontal_overflow)|motion\.opens_offscreen)$/;
/** Resolves like `promise`, or rejects with { timedOut } after `ms`: nothing the browser does may stall the run. */
function withinLimit(promise, ms) {
	let timer;
	return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), ms); })]).finally(() => clearTimeout(timer));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const pathOf = url => { try { const u = new URL(url); return u.hash ? routePath(url) : u.pathname + u.search; } catch { return url; } };
const positive = (value, fallback, max) => { const n = Math.round(Number(value)); return Number.isFinite(n) && n > 0 ? Math.min(n, max) : fallback; };

export function pageStartBudget(budgetMs, { suites, maxPages }, startedPages, viewCount = 1) {
	// When suites are disabled the final planned page can use part of their
	// reserve. For parallel layouts, leave at least 60s or 20% for the
	// remaining work. Small budgets keep the original 30% reserve.
	const lastPage = startedPages > 0 && startedPages + 1 === maxPages;
	const normal = Math.round(budgetMs * 0.6);
	if (suites || !lastPage) return normal;
	const extra = Math.min(30_000, Math.round(budgetMs * 0.1));
	const additional = viewCount > 1 ? Math.max(0, Math.min(extra, budgetMs - normal - extra - 60_000)) : 0;
	return normal + extra + additional;
}

export function playerOptions(env = process.env) {
	return {
		budgetMs: positive(env.QASE_QA_MAX_MINUTES, 15, 120) * 60_000,
		budgetSet: Number(env.QASE_QA_MAX_MINUTES) > 0,
		// Longest one check, and all of one page's checks, may take before they are stopped.
		toolLimitMs: positive(env.QASE_PLAYER_TOOL_SECONDS, 150, 900) * 1000,
		pageLimitMs: positive(env.QASE_PLAYER_PAGE_SECONDS, 300, 1800) * 1000,
		maxPages: positive(env.QASE_PLAYER_MAX_PAGES, 30, 300),
		visualPages: positive(env.QASE_PLAYER_VISION_PAGES, 3, 30),
		// Pages tested at the same time; each opens one tab per selected view.
		// Each page opens one tab per view: 3 at a time on a machine with 8+ cores, 1 on a small server.
		parallel: positive(env.QASE_PLAYER_PARALLEL, (() => { const cores = os.availableParallelism?.() ?? os.cpus().length; return cores >= 8 ? 3 : cores >= 4 ? 2 : 1; })(), 6),
		// Read-only journeys drawn from observed links, after the owner's journey.
		journeys: Math.min(5, Math.max(0, Number.isFinite(Number(env.QASE_PLAYER_JOURNEYS)) && env.QASE_PLAYER_JOURNEYS !== '' && env.QASE_PLAYER_JOURNEYS !== undefined ? Math.round(Number(env.QASE_PLAYER_JOURNEYS)) : 2)),
		suites: env.QASE_PLAYER_SUITES !== 'false',
		credentialWaitMs: positive(env.QASE_QA_CREDENTIAL_WAIT_MINUTES, 10, 120) * 60_000,
		askForCredentials: env.QASE_QA_ASK_CREDENTIALS !== 'false'
	};
}

/**
 * The browsers and devices to test, as views. session.qaViews (from the launcher)
 * is authoritative. Otherwise keep the launcher's device and add the
 * complementary layout size only when responsive coverage requests it.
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
		const browserName = { chromium: session.hybrid?.approvedSignedInJourney ? 'Chromium' : 'Chrome', firefox: 'Firefox', webkit: 'Safari', msedge: 'Edge' }[engineId] ?? engineId;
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
	add(engine, primary);
	const scope = session.scopeSelection;
	const tests = session.selectedTests;
	if (scope?.length || tests?.length) {
		const companion = playerCompanionLayout(tests, scope, primary.isMobile);
		if (companion) add(engine, VIEWPORTS[companion]);
	} else if (!session.environmentSnapshot) {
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

export function createPlayerLaunchPlan(session, profile, env) {
	const options = playerOptions(env);
	const scope = playerLaunchScope(profile, { ...options, selectedTests: session.selectedTests, scopeSelection: session.scopeSelection });
	return { ...scope, views: resolveViews(session) };
}

function publicLaunchPlan(plan) {
	if (!plan) return undefined;
	return { ...plan, views: plan.views.map(({ key, label, engine, profile }) => ({ key, label, engine, viewport: profile.viewport })) };
}

export async function runPlayer({ session, runStore, record, signal, fetchImpl = fetch, modelFetch = fetch, env = process.env, settings = playerModelSettings(env), artifactStore = createArtifactStore(), replay = createReplayStore({ enabled: false }) }) {
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	if (selectsBusinessOutcomeCase(session.testCaseSnapshot)) {
		return runBusinessOutcomePlayer({ session, runStore, env, signal, artifactStore });
	}
	if (session.hybrid?.approvedSignedInJourney) {
		return runSignedInPlayer({ session, runStore, env, signal, artifactStore });
	}
	const options = playerOptions(env);
	session.qaExecutionMode = 'hybrid';
	const previous = session.hybrid ?? {};
	session.qaViews ??= previous.requestedViews;
	const launchPlan = previous.launchPlan;
	const visualRequested = !launchPlan || launchPlan.checks.includes('responsive');
	if (launchPlan) {
		options.maxPages = launchPlan.maxPages;
		options.suites = launchPlan.suiteIds.length > 0;
	}
	const pageTools = launchPlan ? [...PAGE_TOOLS, ...caseTools].filter(tool => launchPlan.pageTools.includes(tool.id)) : PAGE_TOOLS;
	const siteTools = launchPlan ? SITE_TOOLS.filter(tool => launchPlan.siteTools.includes(tool.id)) : SITE_TOOLS;
	const pilot = pilotCaseFor(session.testCaseSnapshot);
	const plannerMode = env.QASE_PLAYER_PLANNER;
	const observations = [];
	const state = session.hybrid = {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
		allowWrites: previous.allowWrites, auth: previous.auth, engineChoice: 'player', requestedViews: session.qaViews,
		...(launchPlan ? { launchPlan } : {}),
		...(pilot ? { pilotCase: pilot.result } : {}),
		...(previous.planning ? { planning: previous.planning } : {}),
		...(previous.optionalCases ? { optionalCases: previous.optionalCases } : {}),
		phase: 'open', phases: {}, limitations: [], candidates: [], findingDetails: {}, models: {},
		pages: [], decisions: { jev: 0, rules: 0, msTotal: 0, skipped: 0 }, replayEnabled: replay.enabled, replayed: 0,
		coverage: { pages: 0, viewports: [], viewportNames: [], interactions: 0, hoverMenus: 0, forms: 0, securityChecks: 0, injectionUrls: 0, linksChecked: 0, exploration: 0, visualReviews: 0, scenarios: 0 }
	};
	session.qaAuth ??= state.auth;
	const started = Date.now();
	let pausedMs = 0;
	let budgetMs = options.budgetMs; // grows with the number of views once they are known (below)
	const deadline = () => started + budgetMs + pausedMs;
	const pagesDeadline = () => started + pageStartBudget(budgetMs, options, state.pages.length, views.length) + pausedMs;
	const stopped = () => Boolean(signal?.aborted || record?.userStopRequested);
	const host = (() => { try { return new URL(session.targetUrl).host; } catch { return 'site'; } })();
	const origin = (() => { try { return new URL(session.targetUrl).origin; } catch { return ''; } })();
	let artifacts = 0;
	const save = async (bytes, text, checkId) => {
		if (!bytes || artifacts >= 150) return undefined;
		try {
			artifacts++;
			return artifactStore.save(session, { type: 'screenshot', fileName: bytes[0] === 0x89 ? 'evidence.png' : 'evidence.jpg', bytes, label: String(text).slice(0, 200), checkId }).artifactId;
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
		try {
			await runStore.commit(session, 'hybrid.state', { hybrid: publicPlayerState(session), ...(checkpoint ? { checkpoint: true } : {}) });
			return true;
		} catch (error) {
			console.warn('[qa-player] checkpoint failed:', error?.message);
			return false;
		}
	};
	const todoStatus = status => ['done', 'skipped', 'failed', 'passed'].includes(status) ? 'completed' : status === 'running' ? 'in_progress' : 'pending';
	const syncTodos = async () => {
		session.todos = [
			...STAGES.map(([id, text]) => ({ id, text: id === 'pages' && state.pages.length ? `${text} (${state.pages.filter(page => page.state !== 'running').length} of ${state.pages.length + queue.length})` : text, status: todoStatus(state.phases[id]?.status) })),
			...state.pages.slice(0, 60).map(page => ({ id: `page:${page.url}`, text: `${pathOf(page.url)}${page.replayed ? ' (unchanged, replayed)' : ''}`, status: todoStatus(page.state), parent: 'pages', state: page.state }))
		];
		try { await runStore.commit(session, 'todos', { todos: session.todos }); } catch { /* best effort */ }
	};
	const stage = async (id, status, detail, background = false) => {
		if (!background) state.phase = id;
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

	// Keep the transport trace separate from the aggregate token meter.
	const usage = [];
	const modelCalls = [];
	let planning;
	const outageNotes = [];
	const shots = [];
	let plannedScreenshotViews = 0;
	let outsideScreenshotSample = 0;
	let challenge;
	const { execution: models, beginFinalReview, vision } = createPlayerModels({ sessionId: session.id, phase: () => state.phase, trace: modelCalls,
		ownerJourney: !pilot && Boolean(playerJourneyRequest(requestedWorkflow(session), session.testCaseSnapshot?.expected).goal),
		navigationRemaining: () => pageTools.some(tool => tool.id === 'navigation') ? Math.max(0, options.maxPages - state.coverage.pages) : 0,
		settings, state: state.models, fetchImpl: modelFetch, onUsage: entry => usage.push(entry), log: line => console.warn(`[qa-player] ${line}`),
		onOutage: ({ role, down, error }) => {
			const name = role === 'jev' ? 'JEV' : 'The reasoning model';
			const why = /\b402\b/.test(String(error)) ? 'its account was refused for billing (HTTP 402: out of credit or payment needed). Top up or fix billing for the model key in Settings'
				: /\b40[13]\b/.test(String(error)) ? `its API key was refused (${error}). Check the key in Settings`
					: `it is not responding (${error ?? 'no answer'})`;
			outageNotes.push(down ? `${name} can't be used: ${why}. Testing continues with the engine's own rules, without ${role === 'jev' ? 'JEV choosing the checks' : 'reasoning review'}.` : `${name} is back.`);
			void sayOutages(); // tell the owner now, not when the current page finishes
		} });
	const sayOutages = async () => { while (outageNotes.length) await say(outageNotes.shift()); };
	const flushUsage = async () => {
		if (!usage.length) return;
		const { applyUsage } = await import('../../usageCapture.js');
		for (const entry of usage.splice(0)) session.tokenUsage = applyUsage(session.tokenUsage, entry);
		try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* best effort */ }
	};

	const views = launchPlan?.views ?? resolveViews(session);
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
	const pageReviews = new Map();
	const performanceObservations = new Map();
	const blocked = { writes: 0, offsite: 0, samples: [] };
	const noteBlocked = event => {
		if (event.kind === 'write_blocked') {
			blocked.writes++;
		} else blocked.offsite++;
		if (blocked.samples.length < 5) blocked.samples.push({ kind: event.kind, url: event.url, method: event.method });
	};
	const browsers = new Map(); // engine id → QaBrowser
	const laneBrowsers = []; // the extra browsers of the parallel lanes
	const publicBrowserRun = () => !state.allowWrites && !session.qaAuth?.authorized && !state.signedIn && !state.loginWall && !replay.enabled;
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
	let entryLinks = [];
	let fixedAudit = new Set();

	const enqueue = (url, { front = false } = {}) => {
		if (!url || queued.has(url) || SKIP_LINK.test(url) || ASSET.test(url)) return false;
		if ((fixedAudit.size && !fixedAudit.has(url)) || queued.size >= options.maxPages) {
			if (overflow.size < 5000) overflow.add(url);
			state.overflow = overflow.size;
			return false;
		}
		queued.add(url);
		if (front) queue.unshift(url); else queue.push(url);
		wakeScheduler();
		return true;
	};

	await runStore.setStatus(session, 'running', 'Testing the site');
	await stage('open', 'running');
	try {
		if (env.QASE_PLAYER_AUDIT_URLS && launchPlan?.profile === 'site-audit' && !state.allowWrites && !session.qaAuth?.authorized) {
			const urls = pinnedAuditUrls(env.QASE_PLAYER_AUDIT_URLS, session.targetUrl, options.maxPages);
			if (urls.some(url => SKIP_LINK.test(url) || ASSET.test(url))) throw new Error('Fixed audit URLs must identify pages.');
			fixedAudit = new Set(urls);
			state.fixedAuditUrls = urls;
		}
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
		session.runtimeFacts = await primaryBrowser.observeRuntime?.(views[0].profile).catch(() => undefined) ?? session.runtimeFacts;
		const identity = checkRuntimeIdentity(session.environmentSnapshot, session.runtimeFacts);
		// With a browser × screen choice the views are the device; the catalogue's device check does not apply.
		if (!identity.ok && !(session.qaViews?.length)) limitation('open', identity.note);
		state.coverage.engine = [...browsers.values()].map(instance => `${instance.engine} ${instance.version}`).join(', ');
		state.views = active.map(view => ({ key: view.key, label: view.label, engine: view.engine, viewport: view.profile.viewport }));
		const fetchGuarded = primaryBrowser.guardedFetch(fetchImpl);
		const publicLinkReader = createPlayerLinkReader(fetchGuarded, { signal });
		if (visualRequested) {
			if (!vision) limitation('open', `Screenshot interpretation is unavailable. JEV Decisions uses text inputs only. ${models.screenshotReviewReason} Browser measurements and screenshot evidence are still collected.`, settings.reasoner.enabled && settings.reasoner.vision);
			else if (!session.qaAuth?.authorized) challenge = await visionChallenge(primaryBrowser, views[0].profile).catch(() => undefined);
		}

		const focus = ownerFocus(session);
		for (const url of fixedAudit.size ? fixedAudit : [session.targetUrl]) enqueue(url);
		await sayOutages();
		await stage('open', 'done', `Testing ${host} in ${plural(active.length, 'view')}`);
		await say(`I'm testing ${host} in ${active.map(view => view.label).join(', ')}.`, { id: `player-start-${state.startedAt}` });

		// Sign-in: with an authorized test account, once, before the pages.
		let askedForAccount = false;
		const trySignIn = async () => {
			await stage('signin', 'running');
			const observed = state.pages.filter(page => page.login && primaryBrowser.inScope(page.url)).map(page => page.url);
			const ranked = session.qaAuth?.loginUrl ? observed : await prioritizeSignInPages(observed, { models, signal });
			const outcome = await signIn({
				browser: primaryBrowser, profile: views[0].profile, session,
				candidates: [...new Set([session.qaAuth?.loginUrl, ...ranked, session.targetUrl, `${origin}/login`, `${origin}/signin`, `${origin}/sign-in`, `${origin}/auth/login`].filter(Boolean))]
			}).catch(error => ({ ok: false, reason: String(error?.message ?? error) }));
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
		const replaySettings = settingsKey({ views: active, signedIn: state.signedIn }) +
			(launchPlan ? JSON.stringify([launchPlan.profile, launchPlan.checks, launchPlan.pageTools, launchPlan.suiteIds, launchPlan.siteTools]) : '');
		let pageExpectations = [];
		try { pageExpectations = readDiagnosticConfig(env.QASE_QA_RUNTIME_DIAGNOSTICS).pageExpectations ?? []; }
		catch { if (env.QASE_QA_RUNTIME_DIAGNOSTICS?.includes('pageExpectations')) limitation('pages', 'Configured page expectations could not be read.', true); }
		const shared = { checkedNav: new Set(), checkedOnce: new Set(), seenControls: {}, uiMemory: {}, leakBudget: { left: 6 }, enqueue: url => enqueue(url), testedTemplates: () => new Set([...queued].map(routeTemplate)), pageExpectations };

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
		state.executionLanes = lanes.length;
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
				const evidence = [];
				const launch = async budget => {
					const { page, log } = await view.browser.openPage(view.profile);
					try {
						const response = await view.browser.goto(page, url, log, { quietMs: 1500, ...budget });
						return { ...view, page, log, status: response?.status?.() ?? log.mainResponse?.status };
					} catch (error) {
						await page.close().catch(() => {});
						throw error;
					}
				};
				try {
					return await (!state.signedIn && !session.qaAuth?.authorized && !state.allowWrites && !state.loginWall
						? openInteractionPage(launch, deadline(), stopped, evidence) : launch({}));
				} catch (error) {
					return { ...view, error: String(error?.message ?? error).split('\n')[0].slice(0, 200) };
				} finally {
					if (evidence.length) (pageRecord.openEvidence ??= []).push(...evidence.map(line => `${view.label} · ${line}`));
				}
			};
			// Only defer secondary views when template sampling could omit them.
			const group = templateGroup(url);
			const inspectTemplate = !launchPlan && group && (templates.get(group)?.full ?? 0) >= 2;
			const deferViews = inspectTemplate && !session.selectedTests?.includes('responsive') && !session.qaViews?.length;
			const opened = await Promise.all((deferViews ? active.slice(0, 1) : active).map(openView));
			let lightOf;
			if (inspectTemplate && opened[0].page) {
				await clearBlockers(opened[0].page).catch(() => undefined);
				const peek = await observePage(opened[0].page, { log: opened[0].log, inScope: opened[0].browser.inScope, origin }).catch(() => undefined);
				if (peek && templates.get(group).layouts.has(peek.layout)) lightOf = templates.get(group);
			}
			if (deferViews && !lightOf) opened.push(...await Promise.all(active.slice(1).map(openView)));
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
					limitation('pages', `${pathOf(url)} could not be opened in ${opened.map(view => view.label).join(', ')}: ${pageRecord.note}`, true);
					return;
				}
				loaded = true;
				if (!mainResponse && primary.log.mainResponse) { mainResponse = primary.log.mainResponse; cookies = await primary.page.context().cookies().catch(() => []); }
				for (const view of opened.filter(item => item.error)) limitation('pages', `${pathOf(url)} could not be opened in ${view.label}: ${view.error}`, true);
				// Pop-ups first: closed, or given a sample value; a page still blocked says so.
				const cleared = await Promise.all(ready.map(view => clearBlockers(view.page)));
				const notes = cleared.flatMap(item => [...item.dismissed, ...item.filled]);
				if (notes.length) pageRecord.popups = [...new Set(notes)].slice(0, 6);
				const stillBlocked = cleared.find(item => item.blocked)?.blocked;
				if (stillBlocked) (blockedBy[stillBlocked] ??= []).push(pathOf(url)); // one note per pop-up, at the end
				// Secondary views contribute links only. Keep the primary page authoritative for actions and the planner.
				const observed = await Promise.all(ready.map(async (view, index) => {
					if (view !== primary && (cleared[index].blocked || view.page.url() !== primary.page.url() || !(view.status >= 200 && view.status < 300))) return;
					const observation = observePage(view.page, { log: view.log, inScope: view.browser.inScope, origin });
					return view === primary ? observation : observation.catch(() => undefined);
				}));
				const obs = observed[ready.indexOf(primary)];
				const discovered = new Map();
				for (const view of [obs, ...observed]) {
					if (!view || view.url !== obs.url || (view !== obs && view.features.passwordFields)) continue;
					for (const link of view.internal) if (!discovered.get(link.url)?.visible) discovered.set(link.url, link);
				}
				const links = prioritizeLinks([...discovered.values()], focus);
				if (observed.length > 1) obs.fingerprint = createHash('sha256').update(JSON.stringify(observed.map(view => view?.fingerprint))).digest('hex');
				pageRecord.title = obs.title;
				pageRecord.status = obs.status;
				pageRecord.features = describeFeatures(obs.features);
				pageRecord.featuresRaw = obs.features;
				pageRecord.fingerprint = obs.fingerprint;
				pageRecord.heading = obs.headings[0] ?? obs.title;
				pageRecord.auth = state.signedIn ? 'signed-in' : 'public';
				pageRecord.login = Boolean(obs.features.passwordFields);
				if ((launchPlan?.checks ?? session.selectedTests)?.includes('authentication')) {
					const authViews = await Promise.all(ready.map(view => detectAuth(view.page)));
					const auth = authViews[ready.indexOf(primary)];
					pageRecord.authInspection = {
						inspected: authViews.every(result => result.inspected) && ready.length === opened.length && obs.status >= 200 && obs.status < 400 && !stillBlocked,
						detected: authViews.some(result => result.password || result.identifierStep || result.loginLinks.length || result.sso.length || result.logout),
						loginEntries: [...new Set(authViews.flatMap(result => result.loginLinks).flatMap(href => {
							try { const entry = new URL(href); return ['http:', 'https:'].includes(entry.protocol) ? [entry.origin + entry.pathname] : []; }
							catch { return []; }
						}))]
					};
					pageRecord.login ||= auth.identifierStep;
				}
				if (obs.features.manifest) state.manifest = true;
				// Unauthenticated visit to a sign-in wall: ask for an account once.
				if (!state.signedIn && !askedForAccount && options.askForCredentials && !session.qaAuth?.authorized && (pageRecord.login || await hasLoginForm(primary.page).catch(() => false))) {
					state.loginWall = true;
					// Only this page's slot waits for the answer; other pages keep testing.
					await askForAccount().catch(error => limitation('signin', `The sign-in question failed: ${String(error?.message ?? error).slice(0, 120)}`));
				}
				if (url === session.targetUrl && obs.url === url && obs.status === 200) entryLinks = prioritizeLinks(obs.internal, focus);
				if (launchPlan && obs.caseFeatures?.length && primary.browser.inScope(obs.url)
					&& new URL(obs.url).origin === origin && !replay.enabled) {
					observations.push({
						pageId: 'page-' + state.pages.indexOf(pageRecord), viewKey: primary.key, url: obs.url,
						status: obs.status, public: !pageRecord.login && pageRecord.auth === 'public',
						blocked: Boolean(stillBlocked), features: obs.caseFeatures
					});
				}
				for (const link of [...links, ...obs.external]) {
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
					for (const link of links) enqueue(link.url);
					pageRecord.state = 'passed';
					return;
				}
				for (const link of links) enqueue(link.url);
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
						pageRecord.state = 'blocked';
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
				if (vision && visualRequested && !errorPage && !pageRecord.login && !state.signedIn && !session.qaAuth?.authorized && !state.loginWall) {
					const index = state.pages.indexOf(pageRecord);
					if (index >= options.visualPages) outsideScreenshotSample += views.length;
					else {
						plannedScreenshotViews += views.length;
					}
					if (index < options.visualPages && challenge && !stopped()) {
						const captures = await Promise.all(ready.map(async view => {
							if (view.status >= 400 || view.page.url() !== primary.page.url()) return;
							const record = view === primary ? pageRecord : { auth: pageRecord.auth, login: pageRecord.login };
							if (view !== primary && await isSignInPage(view.page).catch(() => true)) return;
							const shot = await captureReview({ page: view.page, record, origin, checkId: 'page-' + index, save }).catch(() => undefined);
							if (shot && view !== primary) (pageRecord.secondaryReviews ??= []).push({ label: view.label, record });
							return shot;
						}));
						shots.push(...captures.filter(Boolean));
					}
				}
				const allowLocalCases = launchPlan?.profile === 'site-audit' && !pilot && !session.testCaseSnapshot
					&& !state.allowWrites && !state.signedIn && !session.qaAuth?.authorized && !state.loginWall
					&& !stillBlocked && !pageRecord.login && obs.status === 200 && obs.url === url && !obs.caseFeatures?.length
					&& new URL(url).origin === origin && primary.key === active[0].key && !lightOf && !replay.enabled;
				if (allowLocalCases && pageTools.some(tool => caseTools.includes(tool))) {
					const inventory = await primary.page.evaluate(inspectCases).catch(() => undefined);
					if (inventory) {
						if (launchPlan.checks.includes('forms')) obs.features.case_boundaries = inventory.fields.length;
						if (launchPlan.checks.includes('search')) obs.features.case_filter = inventory.filter;
					}
				}
				const context = { allowLocalCases, views: ready, primary, models, signedIn: state.signedIn, uiWalkDone: uiWalk.barren >= 3 };
				const choice = errorPage
					? { run: [], skipped: [], by: 'error page' }
					: lightOf
					? { run: PAGE_TOOLS.filter(tool => LIGHT_TOOLS.includes(tool.id)), skipped: [], by: 'template' }
					: await chooseTools(pageTools, obs, context, { models, site: session.targetUrl, goal: focus, signal,
						required: launchPlan ? ['navigation', 'forms'] : [],
						onDecision: entry => { state.decisions.jev++; state.decisions.msTotal += entry.ms; state.decisions.skipped += entry.skipped.length; } });
				if (choice.by === 'rules') state.decisions.rules++;
				pageRecord.decision = { by: choice.by, ...(choice.reason ? { reason: choice.reason } : {}) };
				if (lightOf) {
					pageRecord.sampled = { like: lightOf.examples.slice(0, 2) };
					state.coverage.sampled = (state.coverage.sampled ?? 0) + 1;
				}
				if (!errorPage && (launchPlan?.checks ?? session.selectedTests)?.includes('media')) choice.run.push(selectedMedia);
				const tools = [...choice.run].sort((a, b) => TOOL_ORDER.indexOf(a.id) - TOOL_ORDER.indexOf(b.id));
				pageRecord.skipped = choice.skipped.map(item => item.tool.id);
				const found = [];
				const pageCoverage = { forms: 0, interactions: 0, hoverMenus: 0, injectionUrls: 0, visualReviews: 0, securityChecks: 0 };
				// No check may hold up the run: each gets at most toolLimitMs (150 s), and all of a page's checks
				// together at most pageLimitMs (300 s) (never under 20 s). A check that runs over is stopped and
				// noted; the page's other checks and the rest of the run go on.
				const pageEnds = Date.now() + options.pageLimitMs;
				const publicReadOnly = !state.allowWrites && !state.signedIn && !session.qaAuth?.authorized && !state.loginWall
					&& pageRecord.auth === 'public' && !pageRecord.login && !errorPage;
				if (publicReadOnly && !replay.enabled && options.suites && (!launchPlan || launchPlan.suiteIds.includes('performance'))
					&& state.pages.indexOf(pageRecord) < 4 && primary.key === activeViews[0].key && primary.page.url() === url) {
					const measurement = await withinLimit(measurePerformance(primary.page), 5000).catch(() => undefined);
					if (measurement) performanceObservations.set(url, measurement);
				}
				const interactionStarts = new Map();
				if (publicReadOnly && tools.some(tool => tool.id === 'interactions')) {
					await Promise.all(ready.map(async view => {
						const start = await rememberInteractionStart(view.page);
						if (start) interactionStarts.set(view.key, start);
					}));
				}
				const runTool = async tool => {
					if (stopped()) return;
					await progress(`${pathOf(url)}: ${tool.label}`);
					const toolStarted = Date.now();
					const limitMs = Math.max(20_000, Math.min(options.toolLimitMs, pageEnds - Date.now()));
					let timer;
					try {
						const result = await Promise.race([
							tool.run({ url, obs, views: ready, primary, browser: primaryBrowser, models, save, signal, fetchImpl: fetchGuarded, deadline: Math.min(deadline(), toolStarted + limitMs), signedIn: state.signedIn,
								publicReadOnly, interactionStarts, linkReader: publicReadOnly ? publicLinkReader : undefined, ...shared }),
							new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), limitMs); })
						]);
						for (const item of result.candidates ?? []) found.push(item);
						pageRecord.tools.push(tool.id);
						(pageRecord.toolEvidence ??= {})[tool.id] = { tested: result.tested ?? 0,
							evidence: tool.id === 'interactions' ? result.evidence ?? [] : (result.evidence ?? []).slice(0, 12),
							...(tool.id === 'media' ? { observed: result.observed } : {}),
							...(result.cases ? { cases: result.cases } : {}),
							...(result.auditedViews ? { auditedViews: result.auditedViews } : {}),
							...(result.inconclusive ? { inconclusive: result.inconclusive } : {}) };
						if (tool.id === 'page_audit') {
							const keys = new Set(state.pages.flatMap(page => page.toolEvidence?.page_audit?.auditedViews?.map(view => view.key) ?? []));
							const audited = activeViews.filter(view => keys.has(view.key));
							state.coverage.viewports = audited.map(view => view.label);
							state.coverage.viewportNames = audited.map(view => view.name);
						}
						if (result.inconclusive) limitation('pages', `${tool.label} on ${pathOf(url)}: ${result.inconclusive}`, true);
						(pageRecord.toolMs ??= {})[tool.id] = Date.now() - toolStarted;
						if (tool.id === 'forms') pageCoverage.forms += result.tested ?? 0;
						if (tool.id === 'interactions') pageCoverage.interactions += result.tested ?? 0;
						if (tool.id === 'hover_menus') {
							pageCoverage.hoverMenus += result.tested ?? 0;
							if (result.tested) {
								await interactionStarts.get(primary.key)?.dispose().catch(() => {});
								interactionStarts.delete(primary.key);
							}
						}
						if (tool.id === 'ui_walk') {
							uiWalk.barren = result.screens ? 0 : uiWalk.barren + 1;
							if (uiWalk.barren === 3 && !uiWalk.noted) { uiWalk.noted = true; state.uiWalkStopped = 'Clicking through buttons found no screen without a link on 3 pages in a row, so it stopped; the site\'s links reach its pages.'; }
						}
						if (tool.id === 'ui_walk') { pageCoverage.uiViews = (pageCoverage.uiViews ?? 0) + (result.panels?.length ?? 0); pageCoverage.interactions += result.tested ?? 0; if (result.panels?.length) pageRecord.panels = result.panels.slice(0, 12); }
					} catch (error) {
						if (error?.timedOut) {
							(pageRecord.timedOut ??= []).push(tool.id);
							state.coverage.toolTimeouts = (state.coverage.toolTimeouts ?? 0) + 1;
							limitation('pages', `${tool.label} did not finish on ${pathOf(url)} within ${Math.round(limitMs / 1000)} s.`, true);
						} else limitation('pages', `${tool.label} failed on ${pathOf(url)}: ${String(error?.message ?? error).split('\n')[0].slice(0, 160)}`, true);
					} finally { clearTimeout(timer); }
				};
				// Tools with their own tabs run alongside; the rest share the page, one after another.
				const independent = tool => tool.independent || (publicReadOnly && tool.id === 'forms');
				const alongside = Promise.all(tools.filter(independent).map(runTool));
				for (const tool of tools.filter(item => !independent(item))) await runTool(tool);
				await alongside;
				await Promise.allSettled([...interactionStarts.values()].map(start => start.dispose()));
				// Findings under a pop-up that could not be closed are not trusted.
				const kept = stillBlocked ? found.filter(item => !['functional', 'navigation', 'forms'].includes(item.category)) : found;
				candidates.push(...kept);
				pageRecord.candidates = kept.length;
				const outcome = launchPlan && !launchPlan.pageTools.includes('page_audit')
					? Object.values(pageRecord.toolEvidence ?? {}).some(tool => tool.tested > 0) ? 'passed' : 'not_applicable'
					: pageRecord.toolEvidence?.page_audit?.tested === opened.length ? 'passed' : 'inconclusive';
				const audit = pageRecord.state === 'failed' ? 'failed' : outcome;
				pageRecord.state = audit;
				if (kept.length || pageRecord.timedOut?.length || Object.values(pageRecord.toolEvidence ?? {}).some(tool => tool.inconclusive)) {
					pageReviews.set(pageRecord, { audit, kept });
					if (audit === 'passed' && kept.some(item => ['critical', 'high'].includes(item.severity))) pageRecord.state = 'inconclusive';
				}
				state.coverage.pages++;
				if (group && !lightOf) {
					const entry = templates.get(group) ?? { full: 0, layouts: new Set(), examples: [] };
					entry.full++;
					entry.layouts.add(obs.layout);
					entry.examples.push(obs.url);
					templates.set(group, entry);
				}
				for (const [key, value] of Object.entries(pageCoverage)) state.coverage[key] = (state.coverage[key] ?? 0) + value;
				await replay.remember(host, obs.url, { fingerprint: obs.fingerprint, settings: replaySettings, candidates: kept, tools: pageRecord.tools, links: links.map(link => link.url), coverage: pageCoverage });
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
				while (queue.length && freeLanes.length && Date.now() < pagesDeadline() && !stopped()) {
					const url = queue.shift();
					const lane = freeLanes.shift() ?? 0;
					// Backstop for a page that hangs outside its checks (opening it, closing it): its lane is
					// freed after the page limit plus a margin, and the page is noted.
					let pageTimer;
					const guarded = Promise.race([testPage(url, lane), new Promise((_, reject) => { pageTimer = setTimeout(() => reject(Object.assign(new Error('page timed out'), { timedOut: true })), options.pageLimitMs + 90_000); })]).finally(() => clearTimeout(pageTimer));
					const task = guarded.catch(error => {
						const reason = error?.timedOut ? 'Page execution timed out.' : String(error?.message ?? error).slice(0, 160);
						limitation('pages', `${pathOf(url)} failed: ${reason}`, true);
					})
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
			const paths = notReached.slice(0, 6).map(routePath).join(', ');
			const text = `${stopped() ? 'Run stopped' : 'Page execution time limit reached'} before checking ${paths}${notReached.length > 6 ? ' and other queued pages' : ''}.`;
			limitation('pages', text, true);
		}
		if (state.uiWalkStopped) note(state.uiWalkStopped);
		for (const [text, paths] of Object.entries(blockedBy)) limitation('pages', `A pop-up ("${text}") could not be closed on ${plural(paths.length, 'page')} (${paths.slice(0, 4).join(', ')}${paths.length > 4 ? '…' : ''}); checks under it may be incomplete, and features it covered were not reported as broken.`, paths.length > 2);
		const unopened = state.pages.filter(page => page.unopened).length;
		await stage('pages', loaded ? 'done' : 'failed', `${plural(state.pages.length - unopened, 'page')} tested${unopened ? `, ${unopened} could not be opened` : ''}${state.replayed ? `, ${state.replayed} unchanged and replayed` : ''}; JEV chose the tools on ${state.decisions.jev}`);
		try { await runStore.updateActivity(session, progressActivity, { status: 'done', summary: state.phases.pages.detail }); } catch { /* best effort */ }

		showLane(0); // journeys and suites run in the first browser
		if (launchPlan && !replay.enabled && (observations.length || pilot)) {
			// Use scheduler order even when pages complete out of order.
			observations.sort((a, b) => Number(a.pageId.slice(5)) - Number(b.pageId.slice(5)));
			state.caseSelection = await selectReviewedCases({
				cases: runStore.testCases?.(), session, launchPlan, observations, stopped
			}).catch(() => ({
				status: 'unavailable', requiredChecks: [...launchPlan.checks],
				...(session.testCaseId ? { requiredCase: session.testCaseId } : {}), candidates: []
			}));
			if (plannerMode === 'shadow' || plannerMode === 'assisted') {
				planning = planOptionalCases({
					mode: plannerMode,
					selection: state.caseSelection, previous: previous.planning, settings, deadline, signal, stopped,
					fetchImpl: modelFetch, onUsage: entry => usage.push(entry),
					checkpoint: claim => {
						state.planning = claim;
						return persist({ checkpoint: true });
					}
				}).then(result => { state.planning = result; });
			}
		}
		if (pilot && loaded && !stopped()) {
			await stage('journey', 'running', 'Running the reviewed case');
			await runPilotCase({ pilot, runStore, session, launchPlan, browser: primaryBrowser, view: views[0],
				target: session.targetUrl, deadline: deadline(), stopped, signal, save, onStep: () => persist({ checkpoint: true }) });
			await stage('journey', 'done', `${pilot.result.caseNumber}: ${pilot.result.state}`);
		}

		// Owner journeys use JEV actions and require a browser-verifiable outcome.
		const workflow = pilot ? {} : playerJourneyRequest(requestedWorkflow(session), session.testCaseSnapshot?.expected);
		const journeys = [
			...(workflow.goal ? [{ ...workflow, owner: true }] : []),
			...(!state.allowWrites && (!launchPlan || launchPlan.discoverJourneys) ? observedJourneys({ source: session.targetUrl, links: entryLinks, pages: state.pages, limit: options.journeys }) : [])
		];
		// With a full, freshly audited public page inventory, a journey cannot
		// admit another page into the plan. Begin the independent suites on the
		// other existing lanes while the primary lane completes its journey.
		const overlapSuites = options.suites && publicBrowserRun() && loaded && !stopped()
			&& lanes.length > 1 && journeys.length > 0 && !savesData(workflow.goal ?? '')
			&& state.pages.length === options.maxPages && !unopened && !notReached.length;
		let releaseSuitePrimary;
		const primaryReady = overlapSuites ? new Promise(resolve => { releaseSuitePrimary = resolve; }) : undefined;
		const earlySuites = overlapSuites ? executeSuiteStage(primaryReady).catch(error => ({ error })) : undefined;
		state.journeys = [];
		try {
			if (!journeys.length && !pilot) state.phases.journey = { status: 'skipped', detail: 'No requested journey or verified link suitable for a read-only journey' };
			else if (journeys.length && loaded && !stopped()) {
				await stage('journey', 'running');
				for (const [index, journey] of journeys.entries()) {
					const record = { id: `journey-${index}`, goal: journey.goal, owner: Boolean(journey.owner), steps: 0 };
					state.journeys.push(record);
					if (stopped() || Date.now() >= deadline()) {
						record.outcome = 'not_executed';
						record.reason = 'The run ended before this journey could start.';
						limitation('journey', `“${journey.goal}” was not run. ${record.reason}`, true);
						continue;
					}
					const saveJourney = (bytes, label) => save(bytes, label, record.id);
					if (!journey.owner) {
						const outcome = await followObservedJourney({ browser: primaryBrowser, profile: views[0].profile, journey, deadline: deadline(), stopped, save: saveJourney });
						Object.assign(record, outcome);
						state.coverage.exploration += record.steps;
						if (outcome.outcome !== 'passed') limitation('journey', `Observed link journey: ${outcome.reason}`, true);
						continue;
					}
					const countWrites = () => overlapSuites ? primaryBrowser.blocked().write_blocked : blocked.writes;
					const writesBefore = countWrites();
					const saving = savesData(journey.goal);
					const heading = journeyHeading(journey.expected);
					const stopAfterAction = heading && !saving ? async (page, fromUrl) => page.url() !== fromUrl && primaryBrowser.inScope(page.url())
						&& await page.getByRole('heading', { name: heading, exact: true }).filter({ visible: true }).count().catch(() => 0) > 0 : undefined;
					const startUrl = state.signedInUrl ?? session.targetUrl;
					const trail = [];
					let finalUrl;
					const journeyMs = 6 * 60_000;
					const result = await withinLimit(explore({ browser: primaryBrowser, profile: views[0].profile, startUrl, models, knownIssues: candidates.map(item => item.title).slice(0, 40), maxSteps: 30, deadline: Math.min(deadline(), Date.now() + journeyMs), signal,
						blockedWrites: countWrites, save, signedIn: Boolean(state.signedIn), pages: state.pages.map(page => pathOf(page.url)), goal: [workflowInstructions(journey.goal, { allowWrites: state.allowWrites === true }), journey.expected].filter(Boolean).join(' '), focus: journey.goal, stopAfterAction,
						onStep: step => { finalUrl = step.url; trail.push(String(step.line ?? step.name)); void progress(`Journey ${index + 1}: ${String(step.line ?? step.name).slice(0, 120)}`); } }), journeyMs + 60_000)
						.catch(error => ({ candidates: [], summary: { steps: trail.length, trail: [...trail], error: error?.timedOut ? 'the journey did not finish in time and was stopped' : String(error?.message ?? error) } }));
					for (const item of result.candidates ?? []) candidates.push({ ...item, journey: record.id });
					for (const url of result.summary.visited ?? []) enqueueLate.add(url);
					record.steps = result.summary.steps ?? 0;
					const outcome = await observeJourneyOutcome({
						expected: journey.expected,
						saving, finalUrl, steps: record.steps, blockedWrites: countWrites() - writesBefore, deadline: deadline(),
						allowWrites: state.allowWrites === true, browser: primaryBrowser, profile: views[0].profile, save: saveJourney, signal
					}).catch(() => ({ evidence: [], outcome: 'inconclusive', reason: 'The browser could not verify the final page.' }));
					Object.assign(record, outcome);
					record.evidence = [`${record.steps} step(s) executed, ${result.summary.jevDecisions ?? 0} JEV decisions.`, ...trail.slice(-6), ...outcome.evidence];
					if (outcome.reason) limitation('journey', `Your journey "${journey.goal}": ${outcome.reason}`, true);
					state.coverage.exploration = (state.coverage.exploration ?? 0) + record.steps;
				}
				state.journey = state.journeys.find(item => item.owner); // kept for older views
				const done = state.journeys.filter(item => item.outcome === 'passed').length;
				await stage('journey', 'done', `${done} of ${plural(state.journeys.length, 'journey')} completed`);
			}
		} finally {
			releaseSuitePrimary?.();
			if (earlySuites) {
				const result = await earlySuites;
				if (result?.error) throw result.error;
			}
		}
		// Screens journeys reached that the page loop never saw get the full page tests too.
		const late = [...enqueueLate].filter(url => primaryBrowser.inScope(url) && !queued.has(url));
		if (late.length && !stopped() && Date.now() < deadline()) {
			for (const url of late) enqueue(url);
			await drain();
		}
		// A shared layout cannot establish the behaviour of an unopened route.
		if (overflow.size) {
			const missing = [...overflow];
			const label = fixedAudit.size ? 'The fixed audit route list' : `The ${options.maxPages}-page plan`;
			limitation('pages', `${label} excluded ${plural(missing.length, 'additional page')}: ${missing.slice(0, 30).map(routePath).join(', ')}${missing.length > 30 ? ', and other pages' : ''}.`, true);
		}
		// Journey discovery can add new routes after the initial crawl.
		if (queue.length) {
			limitation('pages', `The page time limit left ${plural(queue.length, 'journey-discovered page')} unchecked: ${queue.slice(0, 30).map(routePath).join(', ')}.`, true);
		}
		state.unvisitedPages = [...new Map([
			...notReached.map(url => [url, { path: routePath(url), reason: 'time limit' }]),
			...queue.map(url => [url, { path: routePath(url), reason: 'time limit' }]),
			...[...overflow].map(url => [url, { path: routePath(url), reason: fixedAudit.size ? 'outside the fixed audit route list' : 'page limit' }])
		]).values()];

		// ── Specialised suites (executors.js), aimed at the pages where they mean something ──
		if (!options.suites) state.phases.suites = { status: 'skipped', detail: launchPlan ? 'No additional suites in the saved scope' : 'Turned off (QASE_PLAYER_SUITES=false)' };
		else if (!earlySuites && loaded && !stopped()) await executeSuiteStage();
		async function executeSuiteStage(primaryReady) {
			await stage('suites', 'running', undefined, Boolean(primaryReady));
			let suitesStopped = false;
			const suitePlan = planSuites({ pages: state.pages, signedIn: Boolean(state.signedIn), signedInUrl: state.signedInUrl, start: session.targetUrl, manifest: Boolean(state.manifest) })
				.filter(suite => !launchPlan || launchPlan.suiteIds.includes(suite.id));
			// An unchanged site (every page replayed) reuses the stored suite results too.
			const siteFingerprint = settingsKey({ views: state.pages.map(page => ({ key: `${page.url}#${page.fingerprint}` })), signedIn: state.signedIn }) + suitePlan.map(suite => suite.id).join(',');
			const allReplayed = state.pages.length > 0 && state.pages.every(page => page.replayed || (page.status ?? 200) >= 400);
			const storedSuites = allReplayed ? await replay.lookup(host, '__suites__', { fingerprint: siteFingerprint, settings: replaySettings }) : undefined;
			const reauthenticate = async () => {
				const again = await signIn({ browser: primaryBrowser, profile: views[0].profile, session, candidates: [session.qaAuth?.loginUrl, session.targetUrl].filter(Boolean) }).catch(() => ({ ok: false }));
				return Boolean(again.ok);
			};
			const suiteDeadline = Math.min(deadline() + 120_000, Date.now() + 6 * 60_000);
			const makeSuiteContext = browser => ({
				browser, profile: views[0].profile, fetchImpl: fetchGuarded, deadline: suiteDeadline, save,
				functionalSearchOnly: Boolean(launchPlan), performanceObservations: publicBrowserRun() ? performanceObservations : undefined,
				open: async (url, opts = {}) => {
					const opened = await browser.openPage(opts.profile ?? views[0].profile, { anonymous: opts.anonymous, colorScheme: opts.colorScheme, reducedMotion: opts.reducedMotion, isolated: opts.isolated });
					if (url && url !== 'about:blank') {
						await browser.goto(opened.page, url, opened.log, opts.quietMs ? { quietMs: opts.quietMs } : undefined).catch(() => {});
						await clearBlockers(opened.page).catch(() => {});
					}
					return opened;
				},
				model: graphAdapter({ pages: () => state.pages, state }), signedIn: Boolean(state.signedIn), isSignInPage, isLoginUrl: url => /login|signin|sign-in|auth/i.test(String(url)),
				origin, targetUrl: session.targetUrl, start: session.targetUrl, signedInUrl: state.signedInUrl, reauthenticate
			});
			const suiteContext = makeSuiteContext(primaryBrowser);
			const suiteWorkers = publicBrowserRun() ? lanes.map(lane => makeSuiteContext(lane.get(views[0].engine))) : [];
			state.suites = suitePlan.map(suite => ({ id: suite.id, label: suite.label, targets: suite.targets, state: 'pending' }));
			await persist();
			const results = storedSuites ? storedSuites.suites.map(item => ({ ...item, candidates: (item.candidates ?? []).map(candidate => ({ ...candidate, id: randomUUID() })), replayed: true })) : await withinLimit(runSuites(suitePlan, suiteContext, {
				parallel: suiteWorkers.length > 1 ? Math.min(suiteWorkers.length, suitePlan.length) : Math.min(3, options.parallel + 1),
				workerContexts: suiteWorkers,
				workerReady: primaryReady ? [primaryReady] : [],
				onStart: suite => { const entry = state.suites.find(item => item.id === suite.id); if (entry) entry.state = 'running'; void progress(`Suite: ${suite.label}`); },
				onDone: result => {
					const entry = state.suites.find(item => item.id === result.id);
					if (entry) Object.assign(entry, { state: result.skipped ? 'not_executed' : result.error ? 'error' : result.inconclusive && !result.tested ? 'inconclusive' : result.candidates.some(item => ['critical', 'high'].includes(item.severity)) ? 'failed' : 'passed', tested: result.tested, evidence: result.evidence.slice(0, 6), reason: result.error ?? result.inconclusive ?? result.skipped, findings: result.candidates.length });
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
			await stage('suites', 'done', storedSuites ? `${plural(results.length, 'suite')} reused: the site is unchanged` : `${state.coverage.suites} of ${plural(results.length, 'suite')} run on the key pages`, Boolean(primaryReady));
		}

		// ── Site-wide tools ──────────────────────────────────────────────────
		if (siteTools.length && loaded && !stopped()) {
			await stage('site', 'running');
			const pages = state.pages.map(page => page.url);
			await Promise.all(siteTools.map(async tool => {
				try {
					const result = await withinLimit(tool.run({ targetUrl: session.targetUrl, origin, mainResponse, cookies, pages, allLinks,
						fetchImpl: fetchGuarded, deadline: Math.min(deadline(), Date.now() + 120_000), signal,
						linkReader: !state.signedIn && !session.qaAuth?.authorized && !state.loginWall ? publicLinkReader : undefined }), 180_000);
					for (const item of result.candidates) siteWide.add(item.fingerprint);
					candidates.push(...result.candidates);
					if (tool.id === 'links') {
						state.coverage.linksChecked = result.tested;
						state.siteLinks = { evidence: result.evidence, records: result.records, state: result.candidates.length ? 'failed'
							: result.verified && !result.inconclusive ? 'passed' : 'inconclusive', reason: result.inconclusive };
					} else state.coverage.securityChecks += result.tested ?? 0;
				} catch (error) { limitation('site', `${tool.label} failed: ${String(error?.message ?? error).slice(0, 160)}`); }
			}));
			await stage('site', 'done', `${siteTools.length} site-wide checks`);
		}
		if (plannerMode === 'assisted' && planning && loaded) {
			await planning;
			await runAssistedCases({
				session, runStore, observations, browser: primaryBrowser, view: views[0], deadline, stopped, signal, save,
				checkpoint: () => persist({ checkpoint: true })
			}).catch(() => note('Optional case execution stopped early. See the individual case outcomes.'));
		}
	} catch (error) {
		console.error('[qa-player] run failed:', error);
		limitation(state.phase, `The run stopped early: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`, true);
	} finally {
		await replay.save(host).catch(error => console.warn('[qa-player] replay save failed:', error?.message));
		for (const instance of [...browsers.values(), ...laneBrowsers]) await instance.close?.().catch(() => {});
	}

	if (!models.jevAvailable()) limitation('pages', `JEV decisions were unavailable (${models.jevActionsReason()}). Applicable deterministic tools continued. Semantic link checks and any remaining JEV journey actions could be incomplete.`, settings.jev.enabled);

	// ── Verify and publish (same path as every QA run) ──────────────────────
	if (stopped()) limitation(state.phase, 'Stopped by the owner; the report covers the pages tested until then.', true);
	if (pilot) {
		const result = pilot.result;
		if (['pending', 'running'].includes(result.state)) Object.assign(result, {
			state: 'not_executed', reason: 'The run ended before the reviewed case could finish.'
		});
		if (!['passed', 'failed'].includes(result.state)) {
			limitation('journey', `${result.caseNumber}: ${result.reason ?? 'The reviewed case was not verified.'}`, true);
		}
	}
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
	const reviewModels = beginFinalReview();
	// Both reviewers start after browser execution and share the same final review window.
	const reviewDeadline = Date.now() + 240_000;
	// Screenshot checks write page evidence only. Candidate triage can proceed
	// independently, but publishing requires both sets of results.
	let imageReview;
	if (vision && visualRequested) {
		if (state.signedIn || session.qaAuth?.authorized || state.loginWall) {
			limitation('triage', 'Screenshot interpretation is restricted to public runs. No account screenshots were sent.', true);
		} else {
			if (plannedScreenshotViews > shots.length) {
				limitation('triage', `Screenshot interpretation is incomplete. Captured ${shots.length} of ${plannedScreenshotViews} planned page views.`, true);
			}
			if (!challenge && plannedScreenshotViews) limitation('triage', 'Screenshot interpretation is incomplete. The browser could not capture the test image.', true);
			if (shots.length) imageReview = reviewScreenshots({ vision, challenge, shots, signal, stopped, deadline: () => reviewDeadline, coverage: state.coverage, limitation })
				.catch(() => limitation('triage', 'Screenshot interpretation is incomplete. The image review was interrupted.', true));
		}
	}
	let result;
	try {
		result = await triage({ candidates, models: reviewModels, context: { target: session.targetUrl, pages: state.coverage.pages, viewports: state.coverage.viewports, blocked: blocked.writes ? `${blocked.writes} write requests were blocked during testing.` : '' }, deadline: reviewDeadline, threshold: models.threshold ?? 0.7 });
		await imageReview;
		await stage('triage', 'done', `${result.findings.length} confirmed of ${result.stats.merged ?? candidates.length}`);
	} catch (error) {
		await imageReview;
		console.warn('[qa-player] triage failed:', error);
		result = { findings: candidates.filter(item => item.source === 'detector' && item.confidence >= 0.7), dismissed: [], stats: { candidates: candidates.length, verifiedBy: [] } };
		limitation('triage', 'Verification failed; findings were selected by detector confidence only.');
		await stage('triage', 'failed', 'Detector confidence used');
	}
	if (vision && visualRequested && !state.signedIn && !session.qaAuth?.authorized && !state.loginWall) {
		state.coverage.screenshotReview = {
			planned: plannedScreenshotViews,
			captured: shots.length,
			verified: shots.filter(shot => shot.record.screenshotReview?.verified).length,
			outsideSample: outsideScreenshotSample
		};
	}
	shots.length = 0;
	// Do not freeze provisional detector failures into the final plan before
	// the verifier has had the chance to dismiss or regrade them.
	for (const [page, { audit, kept }] of pageReviews) {
		finalizePageReview(page, audit, kept, result);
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
	const verifiedByAi = result.stats.verifiedBy.some(role => role === 'jev' || role === 'reasoner');
	const previousRun = previousStored && Boolean(previousStored.ai) === verifiedByAi ? previousStored : undefined;
	const changes = compareWithPrevious(result.findings, previousRun);
	if (previousStored && !previousRun) note(`Not compared with the last run of ${host}: that run was ${previousStored.ai ? 'verified by AI' : 'not verified by AI'} and this one ${verifiedByAi ? 'was' : 'was not'}, so their findings are not comparable.`);
	await stage('publish', 'running');
	try {
		if (planning) await planning;
		const { plan } = publicPlayerState(session);
		const selections = selectedCoverage({
			selectedTests: launchPlan?.checks ?? session.selectedTests, scenarios: plan.scenarios, signedIn: state.signedIn,
			playerViews: views.map(view => ({ key: view.key, viewport: view.profile.viewport })),
			findings: result.findings, loaded,
			graph: {
				pages: state.pages,
				auth: {
					detected: state.pages.some(page => page.authInspection?.detected || ['protected', 'refused'].includes(page.auth))
						? true : state.pages.length > 0 && state.pages.every(page => page.authInspection?.inspected) ? false : undefined,
					blockedReason: !state.signedIn && state.phases.signin?.status === 'failed' ? state.phases.signin.detail : undefined,
					loginEntries: [...new Set(state.pages.flatMap(page => page.authInspection?.loginEntries ?? []))]
				},
				features: Object.fromEntries(['forms', 'media', 'search'].map(id => [id, state.pages.some(page => page.featuresRaw?.[id] > 0)]))
			}
		});
		for (const row of selections.filter(row => row.gap)) {
			if (row.id === 'search' && !options.suites && row.status === 'Not run'
				&& state.pages.some(page => page.featuresRaw?.[row.id] > 0)) {
				row.reason = 'A matching control was observed, but specialized suites were disabled for this run.';
			}
			limitation('pages', row.title + ': ' + row.reason, true);
		}
		const refined = await refineWithReasoner({ models: reviewModels, target: session.targetUrl, findings: result.findings, checks: plan.scenarios, coverage: state.coverage, limitations: state.limitations, signal: AbortSignal.timeout(150_000) }).catch(() => ({}));
		if (!refined.summary && !refined.recommendations?.length && !refined.fixes?.size) note('The final reasoning summary was unavailable. The report was generated from the recorded checks and findings.');
		const published = [];
		// Each finding belongs to the page steps it was found on; the rest to the site-wide step.
		const pageIndex = new Map(state.pages.map((page, index) => [routeUrl(page.url) ?? page.url, `page-${index}`]));
		const stepsFor = item => {
			if (item.journey) return [item.journey];
			if (item.suite) return [`suite-${item.suite}`];
			if (item.source === 'workflow' || item.detector === 'workflow') return [state.journeys?.find(journey => journey.owner)?.id ?? 'journey'];
			if (siteWide.has(item.fingerprint) || item.category === 'security' && /header|cookie|cors|https|transport|security\.txt|exposed/i.test(`${item.detector} ${item.title}`) && !item.url?.includes('?')) return ['site'];
			const ids = [...new Set([item.url, ...(item.urls ?? [])].map(url => pageIndex.get(routeUrl(url))).filter(Boolean))];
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
		report.qaEngine.plan = redact(session.id, plan);
		if (state.caseSelection) report.qaEngine.caseSelection = redact(session.id, state.caseSelection);
		if (state.planning) report.qaEngine.planning = redact(session.id, state.planning);
		if (launchPlan) report.qaEngine.launchPlan = redact(session.id, publicLaunchPlan(launchPlan));
		report.qaEngine.selectedCoverage = redact(session.id, selections);
		report.qaEngine.unvisitedPages = redact(session.id, state.unvisitedPages ?? []);
		if (vision) {
			report.qaEngine.models.vision = { ...state.models.vision };
			report.qaEngine.models.vision.verified = state.coverage.visualReviews;
		}
		report.notes = redact(session.id, state.notes ?? []);
		report.coverageGaps = state.limitations.some(item => item.affectsCoverage);
		if (report.coverageGaps && loaded) {
			const incomplete = selections.filter(row => row.gap).map(row => row.title);
			const audited = state.pages.filter(page => page.toolEvidence?.page_audit?.tested > 0).length;
			const remaining = state.limitations.filter(item => item.affectsCoverage).map(item => item.message);
			report.summary = [
				`QASE audited ${plural(audited, 'page')} across ${plural(state.coverage.viewports.length, 'viewport')} and confirmed ${plural(published.length, 'finding')}.`,
				incomplete.length ? 'Incomplete selections include ' + incomplete.join(', ') + '.' : '',
				remaining.find(message => message.startsWith('Page execution time limit')),
				remaining.find(message => message.includes('-page plan excluded')) ?? remaining.find(message => !message.startsWith('Page execution time limit'))
			].filter(Boolean).join(' ');
		}
		const completedTools = new Set(state.pages.filter(page => !page.replayed).flatMap(page =>
			page.tools.filter(id => page.toolEvidence?.[id]?.tested > 0)));
		report.covered = [
			...(state.coverage.visualReviews ? [`Screenshot heading, position and visibility verified on ${plural(state.coverage.visualReviews, 'page view')}`] : []),
			...Array.from(completedTools, tool => TOOL_LABEL[tool] ?? tool),
			...(state.suites ?? []).filter(suite => suite.state === 'passed' || suite.state === 'failed').map(suite => suite.label),
			...(state.phases.site?.status === 'done' && state.coverage.linksChecked ? ['Site-wide link checks'] : [])
		];
		if (state.coverage.sampled) {
			report.summary += ` Used the page audit for ${plural(state.coverage.sampled, 'page')} sharing the layout of pages fully tested.`;
		}
		if (changes) {
			report.changes = { since: changes.since, new: changes.newCount, fixed: changes.fixed, stillOpen: changes.stillOpen };
			const fixedText = changes.fixed.length ? `${plural(changes.fixed.length, 'earlier issue')} no longer found (${changes.fixed.slice(0, 3).map(item => item.title).join('; ')}${changes.fixed.length > 3 ? '…' : ''})` : 'nothing fixed';
			report.summary = `${report.summary} Since the last run: ${plural(changes.newCount, 'new issue')}, ${fixedText}, ${changes.stillOpen} still open.`;
		}
		if (!stopped() && state.pages.length) {
			await replay.rememberFindings?.(host, result.findings.map(item => ({ id: identityOf(item), title: item.title, severity: item.severity })), { ai: verifiedByAi });
			await replay.save(host).catch(() => undefined);
		}
		report.engine = { architecture: PLAYER_ARCHITECTURE, views: state.views, pages: state.pages.length, replayEnabled: state.replayEnabled, replayed: state.replayed, decisions: { jev: state.decisions.jev, rules: state.decisions.rules, averageMs: state.decisions.jev ? Math.round(state.decisions.msTotal / state.decisions.jev) : undefined, toolsSkipped: state.decisions.skipped }, elapsedMs: Date.now() - started - pausedMs, planning: 'observed-pages' };
		report.engine.modelCalls = redact(session.id, modelCalls);
		if (pilot) {
			const result = pilot.result;
			const verified = result.steps.filter(step => step.state === 'passed').length;
			if (result.state === 'failed') report.verdict = 'fail';
			report.summary = `${result.caseNumber} ${result.state.replaceAll('_', ' ')}. ${verified} of ${result.steps.length} step expectations matched. ${report.summary}`;
		}
		if (state.optionalCases?.length) {
			const outcomes = state.optionalCases.map(item => item.pilotId + ' ' + item.state.replaceAll('_', ' '));
			report.summary = 'Optional cases: ' + outcomes.join(', ') + '. ' + report.summary;
			if (state.optionalCases.some(item => item.state === 'failed')) report.verdict = 'fail';
		}
		report.engine.parallelLanes = state.executionLanes;
		session.report = report;
		state.status = 'done';
		await stage('publish', 'done', `${published.length} findings, verdict ${report.verdict}`);
		await runStore.commit(session, 'report', { report });
		const reviewedCases = [...(pilot ? [pilot.result] : []), ...(state.optionalCases ?? []).filter(item => item.view)];
		for (const result of reviewedCases) {
			await recordPilotExecution(runStore, session, result).catch(() => {
				console.warn('[qa-player] Could not record the reviewed case execution.');
			});
		}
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

async function signedInReplaySource({ session, runStore, artifactStore, plan }) {
	if (!plan.replayFromRunId || !session.ownerUserId) return undefined;
	const previous = await runStore.get(plan.replayFromRunId);
	const previousPlan = previous?.hybrid?.approvedSignedInJourney;
	const matrix = previous?.report?.qaEngine?.signedInJourney;
	const accountTag = session.hybrid.signedInReplayAccountTag;
	if (previous?.status !== 'done' || previous.ownerUserId !== session.ownerUserId || !matrix
		|| previousPlan?.start !== plan.start || previousPlan.startHeading !== plan.startHeading
		|| previous.hybrid.auth?.loginUrl !== session.qaAuth.loginUrl || !accountTag
		|| previous.hybrid.signedInReplayAccountTag !== accountTag) return undefined;

	// The earlier run can supply proof of a result only after this view freshly checks the same destination.
	return ({ view, step, action }) => {
		const stepIndex = plan.steps.indexOf(step);
		const original = matrix.views.find(candidate => candidate.key === view.key);
		const prior = original?.actions[stepIndex];
		const priorRuntime = original?.runtime;
		const runtime = view.runtime;
		if (JSON.stringify(previousPlan.steps.slice(0, stepIndex + 1)) !== JSON.stringify(plan.steps.slice(0, stepIndex + 1))
			|| !original?.signIn?.verified || priorRuntime?.engine !== runtime.engine || priorRuntime.version !== runtime.version
			|| priorRuntime.viewport.width !== runtime.viewport.width || priorRuntime.viewport.height !== runtime.viewport.height
			|| priorRuntime.executionLevel !== runtime.executionLevel
			|| prior?.state !== 'passed' || prior.stepId !== step.id || !prior.artifactId || prior.reusedFrom
			|| prior.fingerprint !== action.fingerprint || Boolean(prior.recoveredDialog) !== Boolean(action.recoveredDialog)) return undefined;

		try {
			const evidence = artifactStore.getWithIntegrity(previous.id, prior.artifactId);
			if (evidence?.integrity?.verified && evidence.meta.sessionId === previous.id && evidence.meta.checkId === `${original.id}:${step.id}`
				&& evidence.meta.executionId === original.id && evidence.meta.url === new URL(step.expected, plan.start).href
				&& evidence.meta.launchedEngine === runtime.engine && evidence.meta.browserVersion === runtime.version
				&& evidence.meta.viewport?.width === runtime.viewport.width && evidence.meta.viewport?.height === runtime.viewport.height) {
				return { runId: previous.id, viewId: original.id, artifactId: prior.artifactId };
			}
		} catch { /* missing or invalid earlier evidence falls back to a fresh capture */ }
		return undefined;
	};
}

async function runBusinessOutcomePlayer({ session, runStore, env, signal, artifactStore }) {
	const state = session.hybrid ??= {};
	const views = state.launchPlan?.views ?? [];
	const definition = businessOutcomeCaseFor(session.testCaseSnapshot);
	const result = {
		id: 'case:' + session.testCaseSnapshot.caseNumber, caseNumber: session.testCaseSnapshot.caseNumber,
		title: definition.title, pilotId: 'BO-001', definitionRevision: 1, state: 'running', steps: [],
		...(definition === taskCase && { recordType: 'task' })
	};
	state.views = views.map(({ key, label, engine, profile }) => ({ key, label, engine, viewport: profile.viewport }));
	if (state.views.length === 1) result.view = state.views[0];
	const startedAt = Date.now();
	Object.assign(state, { version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player',
		status: 'running', phase: 'journey', startedAt, replayEnabled: false, replayed: 0, businessOutcomeCase: result,
		phases: { journey: { status: 'running', startedAt } }, limitations: [],
		coverage: { pages: 0, viewports: [], interactions: 0, forms: 0, securityChecks: 0, linksChecked: 0 }
	});
	session.qaExecutionMode = 'hybrid';
	await runStore.setStatus(session, 'running');
	const checkpoint = () => runStore.commit(session, 'hybrid.state', { hybrid: publicPlayerState(session), checkpoint: true });
	await checkpoint();
	try {
		await runBusinessOutcomeCase({ session, runStore, env, signal, artifactStore, views, result });
	} catch {
		Object.assign(result, { state: 'inconclusive', reason: 'The Player could not prepare the business outcome attempt.' });
	}
	const endedAt = Date.now();
	const verdict = { passed: 'pass', failed: 'fail', blocked: 'blocked' }[result.state] ?? 'partial';
	const gaps = ['partial', 'blocked'].includes(verdict);
	const outcome = result.businessOutcome;
	state.signedIn = Boolean(outcome && outcome.facts.before?.account === outcome.facts.account);
	if (outcome?.facts.before) {
		state.coverage.pages = 1;
		state.coverage.viewports = [result.view.label];
		state.coverage.forms = Number(outcome.facts.submission.createRequests > 0);
	}
	state.status = 'done';
	state.phase = 'publish';
	state.updatedAt = endedAt;
	state.elapsedMs = endedAt - startedAt;
	Object.assign(state.phases.journey, { status: 'done', endedAt });
	state.phases.publish = { status: 'done', startedAt: endedAt, endedAt };
	if (gaps) state.limitations = [{ message: result.reason, affectsCoverage: true }];
	const candidate = notebookFinding(session, result, endedAt);
	const finding = candidate && redact(session.id, candidate);
	const newFinding = finding && !(session.findings ?? []).some(item => item.id === finding.id);
	if (newFinding) (session.findings ??= []).push(finding);
	session.report = {
		verdict, summary: 'BO-001 · ' + result.reason, ts: endedAt, findings: session.findings?.length ?? 0,
		covered: gaps ? [] : [result.title], notCovered: state.limitations.map(item => item.message), coverageGaps: gaps,
		engine: { architecture: PLAYER_ARCHITECTURE, views: state.views, replayEnabled: false, replayed: 0 },
		qaEngine: { plan: publicPlayerState(session).plan, coverage: state.coverage }
	};
	await checkpoint();
	if (newFinding) await runStore.commit(session, 'finding', { finding });
	await runStore.commit(session, 'report', { report: session.report });
	await runStore.setStatus(session, 'done');
}

async function runSignedInPlayer({ session, runStore, env, signal, artifactStore }) {
	const state = session.hybrid;
	const plan = state.approvedSignedInJourney;
	session.qaViews ??= state.requestedViews;
	session.qaAuth = state.auth;
	const views = resolveViews(session);
	const startedAt = Date.now();
	const replayEnabled = env.QASE_REPLAY === 'true' && plan.replay !== false;
	Object.assign(state, { version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player',
		status: 'running', phase: 'signin', startedAt, phases: {}, limitations: [], replayEnabled, replayed: 0,
		views: views.map(view => ({ key: view.key, label: view.label, engine: view.engine, viewport: view.profile.viewport })),
		coverage: { pages: 0, viewports: [], interactions: 0, forms: 0, securityChecks: 0, linksChecked: 0 }
	});
	await runStore.setStatus(session, 'running');
	const project = () => runStore.commit(session, 'hybrid.state', { hybrid: publicPlayerState(session), checkpoint: true });
	const save = ({ bytes, view, stepId, url }) => {
		const checkId = `${view.id}:${stepId}`;
		return artifactStore.save({ id: session.id, runtimeFacts: {
			launchedEngineId: view.runtime.engine, executionLevel: view.runtime.executionLevel, provider: 'local'
		} }, { type: 'screenshot', fileName: 'journey.jpg', bytes, checkId, executionId: view.id,
			label: `${view.label} · ${stepId}`, viewport: view.runtime.viewport, deviceProfile: view.label,
			environment: { browser: view.runtime.engine, browserVersion: view.runtime.version, device: view.label },
			url: new URL(url, plan.start).href
		}).artifactId;
	};
	try {
		if (new URL(session.targetUrl).href !== plan.start || !session.qaAuth?.authorized) {
			throw Error('The saved approval does not match this run’s target or test account.');
		}
		if (replayEnabled) {
			state.signedInReplayAccountTag = secretScopeTag(session.id, 'QA_USERNAME',
				['signed-in-journey', session.ownerUserId, plan.start, session.qaAuth.loginUrl]);
		}
		const reuse = replayEnabled ? await signedInReplaySource({ session, runStore, artifactStore, plan }).catch(() => undefined) : undefined;
		state.signedInJourney = await executeSignedInJourney({ session, plan, views, env, runSignal: signal, save, replayEnabled, reuse,
			async progress(phase, rows) {
				const now = Date.now();
				if (state.phase !== phase && state.phases[state.phase]) {
					Object.assign(state.phases[state.phase], { status: 'done', endedAt: now });
				}
				state.phase = phase;
				state.phases[phase] ??= { status: 'running', startedAt: now };
				state.signedInJourney = { views: rows, steps: plan.steps.map(({ id, label }) => ({ id, label })) };
				state.updatedAt = now;
				await project();
			}
		});
		const rows = state.signedInJourney.views;
		state.replayed = rows.reduce((total, view) => total + view.actions.filter(action => action.reusedFrom).length, 0);
		const passed = rows.filter(view => view.state === 'passed').length;
		const signedIn = rows.filter(view => view.signIn?.verified).length;
		const verdict = rows.some(view => view.state === 'failed') ? 'fail'
			: passed === rows.length && rows.length > 0 ? 'pass' : signedIn ? 'partial' : 'blocked';
		const endedAt = Date.now();
		state.signedIn = signedIn === rows.length && rows.length > 0;
		state.status = 'done';
		state.phase = 'publish';
		state.updatedAt = endedAt;
		state.elapsedMs = endedAt - startedAt;
		Object.assign(state.phases.journey, { status: 'done', endedAt });
		state.phases.publish = { status: 'done', startedAt: endedAt, endedAt };
		state.coverage.viewports = rows.filter(view => view.runtime).map(view => view.label);
		state.coverage.pages = new Set(rows.flatMap(view => [
			...(view.signIn?.verified ? [view.signIn.path] : []),
			...view.actions.filter(action => action.state === 'passed').map(action => action.actual)
		])).size;
		state.coverage.interactions = rows.reduce((total, view) => total + view.actions.filter(action => action.startedAt).length, 0);
		state.limitations = rows.filter(view => view.state !== 'passed').map(view => ({
			message: `${view.label} · ${view.reason}`, affectsCoverage: true
		}));
		const summary = `${passed} of ${rows.length} views completed the journey. Sign-in was verified in ${signedIn} views. ${state.signedInJourney.peakConcurrentActions} actions overlapped at peak.`
			+ (replayEnabled ? ` ${state.replayed} step results reused after checking the current pages.` : '');
		session.report = { verdict, summary, ts: endedAt, covered: rows.filter(view => view.state === 'passed').map(view => view.label),
			notCovered: state.limitations.map(item => item.message), coverageGaps: passed !== rows.length,
			engine: { architecture: PLAYER_ARCHITECTURE, views: state.views, replayEnabled, replayed: state.replayed },
			qaEngine: { plan: publicPlayerState(session).plan, coverage: state.coverage, signedInJourney: state.signedInJourney }
		};
		await project();
		await runStore.commit(session, 'report', { report: session.report });
		await runStore.setStatus(session, 'done');
	} catch (error) {
		state.status = 'error';
		await runStore.setStatus(session, 'error', redact(session.id, String(error?.message ?? error)).slice(0, 180));
	}
}

export function finalizePageReview(page, audit, kept, { findings, dismissed }) {
	const matches = (review, original) => review.fingerprint && review.fingerprint === original.fingerprint
		|| (original.source === 'detector' && review.detector === original.detector && review.engine === original.engine
			&& review.title === original.title && review.urls?.includes(original.url));
	const confirmed = findings.filter(item => kept.some(original => matches(item, original)));
	const serious = item => ['critical', 'high'].includes(item.severity);
	const unresolved = kept.some(original => serious(original) && !confirmed.some(item => matches(item, original))
		&& !dismissed.some(item => item.verification && matches(item, original)));
	page.findings = confirmed.length;
	page.state = audit === 'failed' || confirmed.some(serious) ? 'failed'
		: unresolved || page.timedOut?.length || Object.values(page.toolEvidence ?? {}).some(tool => tool.inconclusive) ? 'inconclusive' : audit;
}

/** The dashboard projection: the same shape as the QA engine's, so the existing views render it. */
export function publicPlayerState(session) {
	const state = session.hybrid ?? {};
	const pages = state.pages ?? [];
	const scenarios = pages.slice(0, 120).map((page, index) => ({
		id: `page-${index}`, unit: 'page', page: page.url, title: `${pathOf(page.url)}${page.title ? ` — ${page.title}` : ''}`,
		state: page.state ?? 'inconclusive',
		...(page.screenshotReview ? { artifactId: page.screenshotReview.artifactId, headingArtifactId: page.screenshotReview.detailId, screenshotVerified: page.screenshotReview.verified } : {}),
		...(page.toolEvidence ? { toolEvidence: redact(session.id, page.toolEvidence) } : {}),
		...(page.featuresRaw ? { mediaObserved: page.toolEvidence?.media?.observed ?? page.featuresRaw.media ?? 0 } : {}),
		...(page.authInspection ? { authInspection: redact(session.id, page.authInspection) } : {}),
		reason: page.replayed ? 'Unchanged since the last run: result replayed.' : page.sampled ? 'Same layout as pages already fully tested: audit only.' : [page.features, page.note].filter(Boolean).join(' · '),
		evidence: [page.replayed ? 'Unchanged since the last run, so the stored result was reused.' : '', page.sampled ? `Same layout as ${page.sampled.like.map(pathOf).join(' and ')}, which were fully tested: this page got the page audit in the first view.` : '', page.heading ? `Observed heading: ${redact(session.id, page.heading)}` : '', page.features ? `Contains: ${page.features}` : '', page.decision?.by === 'jev' ? 'JEV selected the tools from this page.' : page.decision?.reason ?? '', page.tools?.length ? `Checks run: ${page.tools.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.skipped?.length ? `Checks JEV judged unnecessary here: ${page.skipped.map(id => TOOL_LABEL[id] ?? id).join(', ')}` : '', page.popups?.length ? `Pop-ups handled: ${page.popups.join('; ')}` : '', page.panels?.length ? `Found by clicking: ${page.panels.join(', ')}` : ''].filter(Boolean),
		priority: index, origin: 'crawl', revision: 0, findings: page.findings ?? 0, candidates: page.candidates ?? page.findings ?? 0, startedAt: page.startedAt, endedAt: page.endedAt
	}));
	for (const [index, scenario] of scenarios.entries()) {
		if (pages[index].openEvidence?.length) scenario.evidence.push(...redact(session.id, pages[index].openEvidence));
		const review = pages[index].screenshotReview;
		if (review) scenario.evidence.push(redact(session.id, review.evidence));
		for (const view of pages[index].secondaryReviews ?? []) {
			const secondary = view.record.screenshotReview;
			if (!secondary) continue;
			(scenario.additionalScreenshots ??= []).push({ label: view.label, artifactId: secondary.artifactId,
				headingArtifactId: secondary.detailId, verified: secondary.verified });
			scenario.evidence.push(redact(session.id, view.label + ' · ' + secondary.evidence));
		}
		scenario.evidence.push(...(scenario.toolEvidence?.page_audit?.evidence ?? []));
		for (const tool of caseTools) scenario.evidence.push(...(scenario.toolEvidence?.[tool.id]?.evidence ?? []));
	}
	for (const view of state.signedInJourney?.views ?? []) {
		scenarios.push({ id: view.id, unit: 'signed_in_view', title: view.label, state: view.state === 'queued' ? 'pending' : view.state,
			reason: view.reason, signedInView: view, startedAt: view.startedAt, endedAt: view.endedAt });
	}
	const journeyState = item => item.outcome === 'failed' ? 'failed' : item.outcome === 'passed' ? 'passed' : item.outcome === 'blocked' ? 'blocked' : item.outcome === 'not_executed' ? 'not_executed' : item.outcome ? 'inconclusive' : 'running';
	const journeys = state.journeys ?? (state.journey ? [{ ...state.journey, id: 'journey', owner: true }] : []);
	scenarios.unshift(...journeys.map((item, index) => ({ id: item.id ?? `journey-${index}`, unit: 'explore', workflow: Boolean(item.owner), title: `${item.owner ? 'Your journey' : 'Journey'}: ${item.goal}`, state: journeyState(item), reason: item.reason, evidence: item.evidence ?? [], artifactId: item.artifactId, priority: -1, origin: item.owner ? 'owner' : 'observed', revision: 0, findings: 0, candidates: 0 })));
	if (state.pilotCase || state.businessOutcomeCase) {
		const pilot = redact(session.id, state.pilotCase ?? state.businessOutcomeCase);
		scenarios.unshift({ id: pilot.id, unit: 'reviewed_case', title: `${pilot.caseNumber} · ${pilot.title}`,
			state: pilot.state, reason: pilot.reason, origin: 'owner', reviewedCase: pilot });
	}
	for (const item of state.optionalCases ?? []) {
		const reviewed = redact(session.id, item);
		scenarios.push({ id: reviewed.id, unit: 'reviewed_case', title: reviewed.caseNumber + ' · ' + reviewed.title + ' · Optional',
			state: reviewed.state, reason: reviewed.reason, origin: 'optional', reviewedCase: reviewed });
	}
	for (const suite of state.suites ?? []) scenarios.push({ id: `suite-${suite.id}`, unit: suite.id, title: suite.label, state: suite.state === 'error' ? 'inconclusive' : suite.state, tested: suite.tested, reason: suite.reason, evidence: [suite.targets?.length ? `Pages: ${suite.targets.slice(0, 6).map(pathOf).join(', ')}` : 'Whole site', ...(suite.evidence ?? [])], priority: scenarios.length, origin: 'suite', revision: 0, findings: suite.findings ?? 0, candidates: suite.findings ?? 0 });
	if (state.phases?.site && (!state.launchPlan || state.launchPlan.siteTools.includes('links'))) scenarios.push({ id: 'site', unit: 'site', title: 'Site-wide link checks',
		state: state.phases.site.status === 'running' ? 'running' : state.siteLinks?.state ?? 'inconclusive',
		tested: state.coverage?.linksChecked ?? 0,
		reason: state.siteLinks?.reason ?? state.phases.site.detail, evidence: state.siteLinks?.evidence ?? [],
		linkRecords: state.siteLinks?.records,
		priority: scenarios.length, origin: 'crawl', revision: 0, findings: 0, candidates: 0 });
	const plan = { revisions: [], scenarios };
	return {
		version: PLAYER_VERSION, architecture: PLAYER_ARCHITECTURE, engine: 'qase-player', status: state.status, phase: state.phase,
		phases: STAGES.filter(([id]) => state.businessOutcomeCase ? ['journey', 'publish'].includes(id)
			: !state.approvedSignedInJourney || ['signin', 'journey', 'publish'].includes(id))
			.map(([id, label]) => ({ id, label, status: state.phases?.[id]?.status ?? 'pending', detail: state.phases?.[id]?.detail, startedAt: state.phases?.[id]?.startedAt, endedAt: state.phases?.[id]?.endedAt })),
		coverage: state.coverage, limitations: state.limitations, models: state.models, candidates: state.candidates?.length ?? 0,
		startedAt: state.startedAt, updatedAt: state.updatedAt, elapsedMs: state.elapsedMs,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall),
		views: state.views, replayEnabled: state.replayEnabled, replayed: state.replayed ?? 0, decisions: state.decisions,
		signedInJourney: state.signedInJourney,
		...(state.caseSelection ? { caseSelection: redact(session.id, state.caseSelection) } : {}),
		...(state.planning ? { planning: redact(session.id, state.planning) } : {}),
		...(state.optionalCases ? { optionalCases: redact(session.id, state.optionalCases) } : {}),
		...(state.launchPlan ? { launchPlan: redact(session.id, publicLaunchPlan(state.launchPlan)) } : {}),
		plan: { ...plan, summary: planSummary(plan) }
	};
}
