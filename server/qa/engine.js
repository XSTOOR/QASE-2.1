/**
 * QASE QA engine — adaptive architecture (state version 2, architecture "adaptive").
 *
 * The engine observes the application before it plans anything:
 *
 *   observe   open the target; record DOM features, accessibility snapshot,
 *             console/network, sign-in entry points and a screenshot
 *   signin    detect authentication; use the vault account (asked for once via
 *             the secure card), handle two-step sign-in, verify the session
 *   discover  crawl public pages (signed-out context) and the signed-in area
 *             into the application graph; re-authenticate on session expiry
 *   plan      scenarios from graph × capability registry, plus journeys the
 *             reasoner proposes from the graph (deterministic fallback)
 *   execute   run scenarios by priority; every scenario is checkpointed; the
 *             plan is revised whenever execution adds pages, features or roles
 *   triage    merge, verify with JEV, escalate uncertain verdicts to the reasoner
 *   publish   capability coverage (154 categories), completion gate, report
 *
 * Models: the reasoner (planning, exploration, visual review, report writing)
 * and JEV (verification) are called through the router, which logs every
 * routing decision and the tokens it cost. CleanSlate is not used.
 *
 * Completion: the run is "complete" only when the deterministic completion
 * gate holds; a model's claim that testing is finished never ends the plan.
 * A user stop, budget end or unexpected error still publishes a partial
 * report with every unexecuted scenario marked "not executed" and why.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { checkRuntimeIdentity, runtimeName } from '../runRuntime.js';
import { randomUUID } from 'node:crypto';
import { createArtifactStore } from '../artifactStore.js';
import { redact } from '../secrets.js';
import { createQaBrowser, primaryProfile, VIEWPORTS } from './browser.js';
import { requestedWorkflow, workflowScenario, workflowInstructions, verifyWorkflow, workflowOutcome, savesData } from './workflow.js';
import { createQaModels, qaModelSettings } from './models.js';
import { choosePageTool, navigationSections } from './pageTools.js';
import { finishNavigation, navigationSnapshot } from './navigationTool.js';
import { applyCardReviews, cardConflicts, reviewNavigationIntent } from './navigationIntent.js';
import { scopedRequest, scopedScenarios, scopedAdapters, scopedOutcome, scopedCoverage, standardChecks, prioritizePageTools } from './scopedTools.js';
import { candidate, severityRank } from './findings.js';
import { auditPage } from './detectors/page.js';
import { testInteractions, testHoverMenus, testReducedMotion } from './detectors/interactions.js';
import { testIdle } from './detectors/dom.js';
import { testForms } from './detectors/forms.js';
import { auditOrigin, auditPageSecurity, probeInjection, probeRedirects, discoverAuthRoutes } from './detectors/security.js';
import { createFrontier, checkLinks, normalizeUrl } from './crawl.js';
import { explore } from './explorer.js';
import { reviewVisuals } from './visualReview.js';
import { triage } from './triage.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from './signin.js';
import { accountQuestion, waitForAccount } from './accountQuestion.js';
import { buildReport, refineWithReasoner } from './report.js';
import { createAppGraph, observeFeatures } from './appGraph.js';
import { createPlan, scenariosFromGraph, scenariosByPage, proposeJourneys, fallbackJourney, revisePlan, nextScenario, recoverInterrupted, closeOutPlan, unitOutcomes, planSummary } from './planner.js';
import { capabilityCoverage, summarizeCoverage } from './capabilities.js';
import { createRouter, ESCALATION_BAND } from './router.js';
import { evaluateCompletion } from './completionGate.js';
import { selectedCoverage } from '../../public/qaSelectedCoverage.js';
import { QA_STANDARD_TESTS } from '../qaTestCatalog.js';
import { EXECUTORS } from './executors.js';
import { clearBlockingDialogs, dismissOverlays } from './overlays.js';
import { discoverViews, routeTemplate } from './uiCrawl.js';

export const ENGINE_VERSION = 2;
export const ENGINE_ARCHITECTURE = 'adaptive';

/** Fallback guidance when neither a detector nor the reasoner supplied one. */
const DEFAULT_FIX = {
	functional: 'Reproduce with the steps above, find the handler or data path that produces the wrong result, fix it, and add a regression test for this journey.',
	navigation: 'Fix the route or link target and add a test that follows the link.',
	forms: 'Fix the form\'s validation and feedback for this input, both in the browser and on the server.',
	layout: 'Inspect the element at the reported viewport, fix the CSS (sizing, positioning or stacking) and verify at every breakpoint.',
	visual: 'Inspect the screenshot area, fix the component styling and verify at every breakpoint.',
	animation: 'Review the component\'s transition/animation start and end states and stacking during the animation.',
	responsive: 'Fix the layout at this breakpoint with flexible sizing and verify on real device widths.',
	accessibility: 'Fix the semantics (roles, names, labels, focus handling) and verify with a screen reader and keyboard.',
	content: 'Correct the content or the data binding that renders it.',
	security: 'Fix the weakness on the server side and add a regression test for it.',
	performance: 'Profile the page, remove the bottleneck and re-measure.',
	dom: 'Fix the markup or component that builds this part of the DOM (nesting, ids, references, what is created and removed), then re-check it with the DOM inspector.'
};

const STAGES = [
	['observe', 'Open the app and observe it'],
	['signin', 'Sign in and verify the session'],
	['discover', 'Map pages, features and roles'],
	['plan', 'Plan scenarios from what was found'],
	['execute', 'Run the plan (revised as it learns)'],
	['triage', 'Verify findings (JEV, escalate to reasoner)'],
	['publish', 'Coverage, completion gate and report']
];
const STAGE_SHARE = { observe: 5, signin: 8, discover: 22, plan: 3, execute: 56, triage: 5, publish: 1 };
// Page-by-page runs map links only, so discovery needs a fraction of the time.
const PAGE_STAGE_SHARE = { ...STAGE_SHARE, discover: 7, execute: 71 };
const STAGE_IDS = STAGES.map(([id]) => id);
const label = id => STAGES.find(([key]) => key === id)?.[1] ?? id;
// Checks run side by side, so a page needs about as long as its journey.
const PAGE_MIN_MS = 50_000;
const TIMING_UNITS = new Set(['page_audit', 'performance', 'memory', 'slow_network', 'offline']);
const FIRST_PAGE_MIN_MS = 90_000;
const UNIT_WEIGHT = { explore: 4, interactions: 3, ui_map: 4, navigation: 3, viewports: 2, forms: 2, search: 2, visual: 2 };
// The least time a check needs to be worth starting (it still stops at the run's end).
const UNIT_FLOOR_MS = { explore: 45_000, interactions: 30_000, ui_map: 45_000, viewports: 20_000, forms: 20_000, search: 20_000 };
// Checks that take a few seconds. A page runs them first, so a slow check (mapping
// panels, clicking every control) can never starve them, and they still get a short
// grace when the page's time is up: they are what usually showed up as coverage gaps.
const QUICK_UNITS = new Set(['media', 'keyboard', 'dom_idle', 'reduced_motion', 'dark_mode', 'websocket', 'hover']);
const QUICK_GRACE_MS = 25_000;

// Keep early screen reviews (including retries) out of the final review budget.
// A single-call run can still plan. Release the last call when writing the report.
export function reviewReserve(limit, phase) {
	const available = Math.max(0, limit - 1);
	if (phase === 'publish') return 0;
	if (phase === 'triage') return limit >= 3 ? 1 : 0;
	if (phase === 'review') return Math.min(2, available);
	return Math.min(available, Math.max(3, Math.min(25, Math.floor(limit / 5))));
}

// A final drain can start after the initial one has already used most of
// the execution window. Don't take another 88% of the review time then.
export function navigationReviewMs(remaining) {
	return Math.min(Math.max(0, remaining), Math.max(15000, Math.min(30000, remaining * 0.12)));
}

// Give the long page checks an early slot. A journey must not occupy the
// only worker before the selected form, search or menu has even started.
export function executionQueue(group) {
	const rank = item => {
		if (item.phase === 'page' && ['forms', 'search', 'interactions'].includes(item.unit)) return 0;
		if (item.unit === 'explore') return 1;
		return QUICK_UNITS.has(item.unit) ? 2 : 3;
	};
	return [...group].sort((a, b) => rank(a) - rank(b) || (a.order ?? 0) - (b.order ?? 0));
}

export function pageDeadline({ now, end, first, checks, share, remainingPages, parallel }) {
	const base = first ? FIRST_PAGE_MIN_MS : PAGE_MIN_MS;
	const inputs = checks.filter(item => ['forms', 'search'].includes(item.unit)).length;
	const interactions = checks.some(item => item.unit === 'interactions');
	const extra = interactions ? 45_000 : inputs ? 20_000 : 0;
	const serial = parallel === 1 ? inputs * UNIT_FLOOR_MS.forms : 0;
	const available = Math.max(0, end - now);
	// Do not borrow the last useful slice from later pages for the bonus.
	const bonus = Math.min(extra + serial, Math.max(0, available - base - remainingPages * PAGE_MIN_MS));
	return Math.min(end, now + Math.max(base + bonus, share));
}

// A page can have a desktop and a phone pass. Each produces a summary,
// one line per control and at most one repeat measurement per control.
export function scenarioEvidence(unit, evidence, triggersPerPage, sanitize) {
	const limit = unit === 'interactions' ? 2 * (1 + 2 * triggersPerPage) : 12;
	return (evidence ?? []).slice(0, limit).map(line => sanitize(String(line).slice(0, 400)));
}

// Take turns in the requested profile order. A fast tab must not consume
// every visual review slot while the other tab is still capturing frames.
export function selectFilmstrips(groups, remaining) {
	const result = [];
	for (let i = 0; groups.some(group => i < group.length); i++) {
		for (const group of groups) {
			if (result.length >= remaining) return result;
			if (group[i]) result.push(group[i]);
		}
	}
	return result;
}

// The page budget includes the next viewport and supplemental checks. A
// minimum useful slice must never consume the last seconds they still need.
export function pageCheckSlice(check, pending, left) {
	const weight = item => UNIT_WEIGHT[item.unit] ?? 1;
	const total = pending.reduce((sum, item) => sum + weight(item), 0) || 1;
	const share = Math.max(UNIT_FLOOR_MS[check.unit] ?? 15_000, left * weight(check) / total);
	return check.scoped && pending.length > 1 ? Math.min(share, left * 0.6) : share;
}
const UNIT_LABEL = scenario => String(scenario.title ?? scenario.unit).replace(/ — .*$/, '');

// The standard public run has one decision stream. Keep it serial while
// independent browser checks use other tabs on the SAME page. Finish all
// active work before mapping another page or starting a timing measurement.
export async function runPublicPage({ group, slots, deadline, stopped, run, select, drain, prepareDocument, queuedLinks, firefox = false, priorities = [] }) {
	const active = () => !stopped() && Date.now() < deadline;
	let count = 0;
	for (const check of group.filter(item => TIMING_UNITS.has(item.unit))) {
		if (!active()) return count;
		await run(check, deadline);
		count++;
	}
	const ordinary = group.filter(item => item.standardCheck && !TIMING_UNITS.has(item.unit));
	// Start long interactions early when there is enough time for the quick checks.
	const ample = deadline - Date.now() > QUICK_GRACE_MS * 2;
	ordinary.sort((a, b) => ample ? Number(b.unit === 'interactions') - Number(a.unit === 'interactions')
		: Number(QUICK_UNITS.has(b.unit)) - Number(QUICK_UNITS.has(a.unit)));
	const workers = Math.min(firefox && slots < 5 ? 1 : 2, slots - 1, ordinary.length);
	// Reserve a document slot only for an explicitly paired read-only layout.
	const pair = (slots === 6 || (firefox && slots >= 4)) && prepareDocument && group.some(item => item.scoped && !item.sideEffects
		&& item.unit === 'layout' && item.layoutScope === 'desktop-layout'
		&& group.some(other => other.scoped && other.page === item.page && other.profile === 'mobile'
			&& other.unit === 'layout' && other.layoutScope === 'mobile-layout' && !other.sideEffects));
	const linkSlots = group.some(item => item.scoped && item.unit === 'navigation')
		? Math.min(3, slots - 1 - workers - Number(Boolean(pair))) : 0;
	let spareSlots = slots - 1 - workers - linkSlots;
	let prepared;
	// On Firefox the source restore and the interaction tabs can occupy the
	// whole page slice. Load the phone while the initial decision uses the
	// audited desktop tab, then give both phone checks the next turn.
	const scheduled = group.filter(item => item.scoped);
	if (firefox && scheduled.some(item => item.profile === 'mobile' && item.unit === 'scroll')) {
		// If the reasoner prefers forms, prepare a separate clean layout
		// document during validation. A form may change or close its tab.
		const formsFirst = priorities.find(unit => ['forms', 'layout', 'scroll'].includes(unit)) === 'forms';
		const rank = item => item.unit === 'navigation' ? 0 : item.profile === 'mobile' ? 1
			: (formsFirst ? item.unit === 'forms' : ['layout', 'scroll'].includes(item.unit)) ? 2 : 3;
		scheduled.sort((a, b) => rank(a) - rank(b));
	}
	const pending = () => scheduled.filter(item => item.state === 'pending');
	let links, busy = true, reserveDocument = Boolean(pair);
	// Start outstanding clicks as soon as the exclusive timing checks
	// finish. A second selection can append work while the first drain runs.
	// Keep one drain at a time so each link has exactly one owner.
	function startLinks() {
		if (!linkSlots || !busy || !active()) return;
		const capacity = () => linkSlots + Math.max(0, spareSlots - (prepared || reserveDocument ? 1 : 0));
		const drainOnce = () => busy && active() ? drain(linkSlots, () => busy && active(), capacity) : undefined;
		const previous = links;
		links = Promise.allSettled([previous ? previous.then(([result]) => {
			if (result.status === 'rejected') throw result.reason;
			return drainOnce();
		}) : drainOnce()]);
	}
	async function decisions() {
		while (active()) {
			const checks = pending();
			if (!checks.length) return;
			const now = Date.now();
			// The tool chooser pairs width and scroll for one profile on a
			// single document. Count their shared page load once for budgeting,
			// retaining both checks, including a scroll left pending after a change.
			const decisionsLeft = checks.filter((item, i) => !(item.unit === 'scroll' && !item.sideEffects
				&& checks.slice(0, i).some(prev => prev.unit === 'layout' && !prev.sideEffects
					&& prev.profile === item.profile && prev.layoutScope === item.layoutScope)));
			// A public selection includes loading the source and the model turn.
			// Leave one short slot per subsequent document, but let slow tools
			// finish within the page budget rather than lose a completed action.
			const left = deadline - now;
			const slice = firefox && decisionsLeft.length > 1
				? Math.max(left / decisionsLeft.length, Math.min(35000, left - 15000 * (decisionsLeft.length - 1)))
				: Math.max(pageCheckSlice(checks[0], decisionsLeft, left),
					Math.min(55000, left - 10000 * (decisionsLeft.length - 1)));
			// Overlap only document loading. Dialog handling, model turns and
			// tool dispatch still wait for the preceding profile to finish.
			const first = checks[0];
			const opened = prepared?.check === first ? await prepared.ready : undefined;
			if (!active()) return;
			if (prepared?.check === first) prepared = undefined;
			// Once only the phone document remains, the decision worker owns
			// it. Outstanding links may use the spare slot immediately.
			if (checks.every(item => item.profile === 'mobile') || (firefox && first.profile === 'mobile')) reserveDocument = false;
			// Pipeline one same-page document in the reserved slot. No form
			// actions, model proposals or navigation clicks run speculatively.
			if (prepareDocument && !prepared && spareSlots > 0 && checks.every(item => !item.sideEffects && item.page === first.page)) {
				const next = decisionsLeft[1];
				const primaryNext = pair && next?.profile === 'primary' &&
					((first.unit === 'navigation' && next.unit === 'forms') ||
					(['navigation', 'forms'].includes(first.unit) && next.unit === 'layout' && next.layoutScope === 'desktop-layout'));
				const mobileNext = first.unit === 'layout' && first.layoutScope === 'desktop-layout' && first.profile !== 'mobile'
					&& checks.every(item => ['layout', 'scroll'].includes(item.unit))
					&& next?.unit === 'layout' && next.profile === 'mobile' && next.layoutScope === 'mobile-layout';
				const phoneFirst = firefox && pair && first.unit === 'navigation' && next?.profile === 'mobile' && next.unit === 'layout';
				// The phone and desktop use different contexts. While JEV works
				// through the phone checks, warm the next planned desktop page.
				const desktopNext = firefox && pair && first.profile === 'mobile' && next?.profile === 'primary'
					&& (next.unit === 'forms' || next.unit === 'layout');
				if (primaryNext || mobileNext || phoneFirst || desktopNext) {
					prepared = { check: next, ready: prepareDocument(next).catch(() => undefined) };
				}
			}
			const handoff = firefox && !prepared && !first.sideEffects && first.profile === 'primary'
				? (check, document) => {
					if (prepared || !active() || pending()[0] !== check || check.profile !== first.profile
						|| check.sideEffects || check.page !== first.page || check.unit !== 'forms') return false;
					prepared = { check, ready: Promise.resolve(document) };
					return true;
				} : undefined;
			const ran = await select(first, Math.min(deadline, (firefox ? Date.now() : now) + slice), opened, handoff);
			count += ran;
			if (firefox && first.unit === 'navigation' && first.state === 'pending' && ran) {
				// JEV can select a different desktop tool. The prepared phone
				// still needs its turn before another desktop document loads.
				scheduled.splice(scheduled.indexOf(first), 1);
				scheduled.push(first);
			}
			if (checks.some(item => item.unit === 'navigation' && item.navigation)) startLinks();
			if (pending().length >= checks.length) return;
		}
	}
	async function worker() {
		while (active() && ordinary.length) {
			const item = ordinary.shift();
			if (item.state !== 'pending') continue;
			await run(item, deadline);
			count++;
		}
		spareSlots++;
	}
	if (queuedLinks?.()) startLinks();
	const results = await Promise.allSettled([decisions().then(() => { reserveDocument = false; return worker(); }), ...Array.from({ length: workers }, worker)]);
	busy = false;
	if (prepared) {
		const unused = await prepared.ready;
		if (unused) await unused.page.close().catch(() => {});
	}
	if (links) results.push(...await links);
	const failure = results.find(result => result.status === 'rejected');
	if (failure) throw failure.reason;
	return count;
}

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const pathOf = url => { try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url; } };
const hostOf = url => { try { return new URL(url).hostname; } catch { return ''; } };
/** The site a URL belongs to: its host without "www.", so drytis.com and www.drytis.com match but studio.drytis.ai does not. */
export const siteOf = url => hostOf(url).replace(/^www\./, '');

/** What the first look says about sign-in, for the chat. */
export function signInSentence(check, auth = {}) {
	if (check?.form) return `There is a sign-in page (${pathOf(check.url)}).`;
	if (auth.sso?.length) return `There is single sign-on (${auth.sso.join(', ')}).`;
	if (check?.elsewhere) return `The "Log in" link goes to ${check.elsewhere.host}, a different site, so I'll test this site's public pages without asking for an account.`;
	if (check?.link) return `The "Log in" link (${pathOf(check.link)}) has no sign-in form, so I won't ask for an account.`;
	return 'I saw no sign-in.';
}
const LOGIN_PATH = /\/(log-?in|sign-?in|auth\/login|session\/new)(\/|$|\?)/i;

/** "5 possible issues (3 accessibility, 2 layout)" for the narration. */
export function describeCandidates(list) {
	if (!list.length) return 'nothing suspicious';
	const counts = {};
	for (const item of list) counts[item.category] = (counts[item.category] ?? 0) + 1;
	const parts = Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([category, count]) => `${count} ${category}`);
	return `${plural(list.length, 'possible issue')} (${parts.join(', ')})`;
}

const positive = (value, fallback, max) => {
	const number = Number(value);
	return Number.isFinite(number) && number > 0 ? Math.min(max, Math.floor(number)) : fallback;
};

export function engineOptions(env = process.env) {
	return {
		budgetMs: positive(env.QASE_QA_MAX_MINUTES, 15, 120) * 60_000,
		maxPages: positive(env.QASE_QA_MAX_PAGES, 12, 60),
		secondaryPages: positive(env.QASE_QA_VIEWPORT_PAGES, 5, 30),
		interactionPages: positive(env.QASE_QA_INTERACTION_PAGES, 4, 20),
		triggersPerPage: positive(env.QASE_QA_TRIGGERS_PER_PAGE, 8, 30),
		exploreSteps: positive(env.QASE_QA_EXPLORE_STEPS, 30, 120),
		// A journey on one page needs fewer steps than one across the site.
		pageJourneySteps: positive(env.QASE_QA_PAGE_JOURNEY_STEPS, 14, 60),
		journeys: positive(env.QASE_QA_JOURNEYS, 6, 12),
		uiScreens: positive(env.QASE_QA_UI_SCREENS, 12, 40),
		visualShots: positive(env.QASE_QA_VISUAL_SHOTS, 8, 30),
		maxArtifacts: positive(env.QASE_QA_MAX_ARTIFACTS, 120, 500),
		maxScenarios: positive(env.QASE_QA_MAX_SCENARIOS, env.QASE_QA_ORDER === 'unit' ? 80 : 200, 400),
		// page (default): map quickly, then test one page completely before the next.
		// unit: the earlier order (full map, then each kind of check across all pages).
		order: env.QASE_QA_ORDER === 'unit' ? 'unit' : 'page',
		// Checks of one page run in this many parallel tabs (1 = one after another).
		parallel: Math.min(6, Math.max(1, Math.round(Number(env.QASE_QA_PARALLEL) || 3))),
		// Share of the execute time spent page by page; the rest is for site-wide checks and cross-page journeys.
		pageShare: Math.min(0.9, Math.max(0.3, Number(env.QASE_QA_PAGE_SHARE) || 0.7)),
		maxReauth: positive(env.QASE_QA_MAX_REAUTH, 5, 10),
		// How long the agent waits for the owner to answer the sign-in question.
		credentialWaitMs: positive(env.QASE_QA_CREDENTIAL_WAIT_MINUTES, 10, 120) * 60_000,
		askForCredentials: env.QASE_QA_ASK_CREDENTIALS !== 'false'
	};
}

export function isQaEngineSession(session) {
	return session?.mode === 'qa';
}

/** Public, bounded projection of engine state for the dashboard. */
export function publicQaState(session) {
	const state = session.hybrid;
	if (state?.version !== ENGINE_VERSION) return undefined;
	const plan = state.plan ?? { scenarios: [], revisions: [] };
	return {
		version: state.version, architecture: state.architecture, engine: state.engine, status: state.status, phase: state.phase,
		phases: STAGES.map(([id, text]) => ({ id, label: text, status: state.phases?.[id]?.status ?? 'pending', detail: state.phases?.[id]?.detail, startedAt: state.phases?.[id]?.startedAt, endedAt: state.phases?.[id]?.endedAt })),
		coverage: state.coverage, limitations: state.limitations, models: state.models,
		candidates: state.candidates?.length ?? 0, startedAt: state.startedAt, updatedAt: state.updatedAt,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall || state.coverage?.loginForm || state.graph?.auth?.detected),
		plan: {
			summary: planSummary(plan),
			revisions: (plan.revisions ?? []).slice(-12).map(item => ({ revision: item.revision, trigger: item.trigger, added: item.added.length, ts: item.ts })),
			scenarios: (plan.scenarios ?? []).slice(0, 120).map(item => ({ id: item.id, unit: item.unit, title: item.title, state: item.state, reason: item.reason, priority: item.priority, origin: item.origin, revision: item.revision, findings: item.findings ?? 0, candidates: item.candidates ?? 0 }))
		},
		graph: state.graph ? { pages: Object.keys(state.graph.pages ?? {}).length, protected: Object.values(state.graph.pages ?? {}).filter(page => page.auth === 'protected').length, features: Object.fromEntries(Object.entries(state.graph.features ?? {}).filter(([, n]) => n > 0)), roles: state.graph.roles, auth: state.graph.auth ? { detected: state.graph.auth.detected, signedIn: state.graph.auth.signedIn, identifierStep: state.graph.auth.identifierStep, reauthentications: state.graph.auth.reauthentications ?? 0, blockedReason: state.graph.auth.blockedReason } : undefined } : undefined,
		capabilities: state.capabilitySummary, gate: state.gate ? { status: state.gate.status, failed: state.gate.failed } : undefined,
		routing: state.routing ? { decisions: state.routing.decisions?.length ?? 0, tokens: state.routing.tokens } : undefined
	};
}

/** Run state created at launch; allowWrites/auth are the owner's choices for this run. */
export function createQaState({ allowWrites = false, auth } = {}) {
	return { ...initialState(), allowWrites: allowWrites === true, auth: auth ? { authorized: auth.authorized === true, loginUrl: auth.loginUrl, expectedUrl: auth.expectedUrl } : undefined };
}

function initialState() {
	return {
		version: ENGINE_VERSION, architecture: ENGINE_ARCHITECTURE, engine: 'qase-qa-engine', status: 'running', startedAt: Date.now(), updatedAt: Date.now(),
		phase: 'observe', phases: {}, visited: [], candidates: [], limitations: [], findingDetails: {}, models: {},
		graph: undefined, plan: undefined, routing: undefined, authEvents: [],
		coverage: { pages: 0, viewports: [], viewportNames: [], interactions: 0, hoverMenus: 0, forms: 0, securityChecks: 0, injectionUrls: 0, linksChecked: 0, exploration: 0, visualReviews: 0, scenarios: 0 }
	};
}

/**
 * Runs (or resumes) one QA engine run to completion.
 * record: the live record (controller, running flags, bridge shim for frames).
 */
export async function runQaEngine({ session, runStore, record, signal, fetchImpl: probeFetch = fetch, modelFetch = fetch, env = process.env, settings = qaModelSettings(env), artifactStore = createArtifactStore() }) {
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	const options = engineOptions(env);
	session.qaExecutionMode = 'hybrid';
	if (session.hybrid?.version !== ENGINE_VERSION || session.hybrid?.architecture !== ENGINE_ARCHITECTURE) session.hybrid = { ...initialState(), allowWrites: session.hybrid?.allowWrites, auth: session.hybrid?.auth };
	const state = session.hybrid;
	session.qaAuth ??= state.auth;
	state.status = 'running';
	state.resumedAt = state.phases.observe ? Date.now() : undefined;
	state.coverage.viewportNames ??= [];
	state.authEvents ??= [];
	const started = Date.now();
	const elapsedBefore = state.elapsedMs ?? 0;
	const budgetMs = Math.max(120_000, options.budgetMs - elapsedBefore);
	let pausedMs = 0; // time spent waiting for the owner does not consume the budget
	const budgetEnd = () => started + budgetMs + pausedMs;
	const stageDeadline = id => {
		const remaining = Math.max(0, budgetEnd() - Date.now());
		const pending = STAGE_IDS.slice(STAGE_IDS.indexOf(id)).filter(key => key === id || !['done', 'skipped', 'failed'].includes(state.phases[key]?.status));
		const shares = options.order === 'page' ? PAGE_STAGE_SHARE : STAGE_SHARE;
		const total = pending.reduce((sum, key) => sum + shares[key], 0) || 1;
		return Date.now() + remaining * shares[id] / total;
	};
	let artifacts = 0;

	const model = createAppGraph(state.graph);
	state.graph = model.graph;
	const plan = createPlan(state.plan);
	state.plan = plan;
	const recovered = recoverInterrupted(plan);
	// Keep existing checkpoints on their original executor.
	const scoped = plan.scenarios.some(item => !item.scoped && !item.standardCheck && item.unit !== 'navigation')
		? undefined : scopedRequest(session, requestedWorkflow(session));
	// Public local QA may use three foreground workers plus the existing three
	// link workers. An explicit operator limit applies to the entire group.
	let publicSlots = env.QASE_QA_PARALLEL ? options.parallel : 6;
	const publicBatch = () => scoped?.standard && !state.signedIn && !session.qaAuth?.authorized
		&& !browser.plan.remote && options.order === 'page' && publicSlots > 1;
	if (scoped) {
		options.order = 'page';
		state.coverage.selectedTools = scoped.standard ? session.selectedTests : scoped.tools;
	}

	// checkpoint=true marks a durable checkpoint (stage and scenario boundaries).
	const persist = async ({ checkpoint = false } = {}) => {
		state.updatedAt = Date.now();
		state.elapsedMs = elapsedBefore + (Date.now() - started) - pausedMs;
		state.routing = router?.state();
		try { await runStore.commit(session, 'hybrid.state', { hybrid: publicQaState(session), ...(checkpoint ? { checkpoint: true } : {}) }); }
		catch (error) { console.warn('[qa-engine] checkpoint failed:', error?.message); }
	};
	/** Posts an agent message to the conversation. `id` makes the message idempotent across a resume. */
	const say = async (text, { kind = 'qa-step', id } = {}) => {
		if (id && session.messages?.some(message => message.id === id)) return;
		try { await runStore.addMessage(session, { ...(id ? { id } : {}), role: 'agent', kind, text: redact(session.id, text) }); } catch { /* best effort */ }
	};
	let progressAt = 0;
	let currentActivity;
	/** Live one-line status under the conversation ("Checking /pricing on mobile…"). */
	const progress = async detail => {
		if (!currentActivity || Date.now() - progressAt < 1200) return;
		progressAt = Date.now();
		try { await runStore.updateActivity(session, currentActivity, { detail: String(detail).slice(0, 160) }); } catch { /* best effort */ }
	};
	/**
	 * Durable activity records for real work: scenarios, plan revisions, discoveries and
	 * AI tester actions. Lifecycle: running → done | failed | blocked | cancelled.
	 */
	const activityLog = {
		async start(label, extra = {}) {
			const id = randomUUID();
			try { await runStore.addActivity(session, { id, type: extra.type ?? 'tool', toolName: extra.toolName ?? 'qa_scenario', status: 'running', label: redact(session.id, String(label).slice(0, 200)), runId: session.id, scenarioId: extra.scenarioId, category: extra.category, ts: Date.now() }); } catch { /* feed is best effort */ }
			return id;
		},
		async end(id, status, summary, extra = {}) {
			try { await runStore.updateActivity(session, id, { status, summary: redact(session.id, String(summary ?? '').slice(0, 300)), endedAt: Date.now(), ...extra }); } catch { /* best effort */ }
		},
		async note(label, summary, extra = {}) {
			try { await runStore.addActivity(session, { id: randomUUID(), type: extra.type ?? 'note', toolName: extra.toolName ?? 'qa_note', status: extra.status ?? 'done', label: redact(session.id, String(label).slice(0, 200)), summary: redact(session.id, String(summary ?? '').slice(0, 300)), runId: session.id, scenarioId: extra.scenarioId, category: extra.category, ts: Date.now() }); } catch { /* best effort */ }
		}
	};
	const ACTIVITY_STATUS = { passed: 'done', failed: 'done', not_applicable: 'done', inconclusive: 'blocked', blocked: 'blocked', not_executed: 'cancelled', unsupported: 'blocked' };
	// Evidence screenshots kept in memory for the run, so triage can show a doubted
	// visual result to the brain (bounded by maxArtifacts).
	const evidenceBytes = new Map();
	const save = async (bytes, text, { checkId = scenarioContext.getStore(), controlIndex } = {}) => {
		// Public navigation stores one image per observed control. Honour any
		// configured cap, including deployments with smaller evidence stores.
		const limit = !env.QASE_QA_MAX_ARTIFACTS && publicBatch() && !state.allowWrites
			? Math.max(options.maxArtifacts, 180) : options.maxArtifacts;
		if (!bytes || artifacts >= limit) return undefined;
		try {
			artifacts++;
			const artifactId = artifactStore.save(session, {
				type: 'screenshot', fileName: 'evidence.jpg', bytes, label: String(text).slice(0, 200),
				viewport: browser?.captureViewport(bytes), checkId, controlIndex
			}).artifactId;
			if (artifactId && evidenceBytes.size < 200) evidenceBytes.set(artifactId, bytes);
			return artifactId;
		} catch { return undefined; }
	};
	const usage = [];
	// Model outages are told to the owner at once, not only in the final report.
	const outageNotes = [];
	const onOutage = ({ role, down, error, httpStatus, retryInMs, downForMs }) => {
		const name = role === 'jev' ? 'JEV' : 'The reasoning model (the brain)';
		const cause = httpStatus === 402 ? 'received HTTP 402. Check gateway billing or quota' : `is not responding (${error ?? 'no answer'})`;
		outageNotes.push(down
			? `${name} ${cause}. Other checks can continue. QASE can retry after ${Math.round(retryInMs / 60_000) || 1} min if the run still needs this model and has budget.`
			: `${name} responded again after ${Math.max(1, Math.round(downForMs / 60_000))} min.`);
		if (down) state.modelOutages = (state.modelOutages ?? 0) + 1;
	};
	const sayOutages = async () => { while (outageNotes.length) await say(outageNotes.shift(), { kind: 'qa-step' }).catch(() => {}); };
	let finalReview = false;
	const reservedCalls = () => reviewReserve(settings.reasoner.maxCalls,
		finalReview && state.phase === 'execute' ? 'review' : state.phase);
	const baseModels = createQaModels({ settings, reservedCalls, state: state.models, fetchImpl: modelFetch, onUsage: entry => usage.push(entry), log: line => console.warn(`[qa-engine] ${line}`), onOutage });
	const router = createRouter({ models: baseModels, log: state.routing });
	const models = router.models;
	const flushUsage = async () => {
		if (!usage.length) return;
		const { applyUsage } = await import('../usageCapture.js');
		for (const entry of usage.splice(0)) session.tokenUsage = applyUsage(session.tokenUsage, entry);
		try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* usage display is best effort */ }
	};
	const todoStatus = status => ['done', 'skipped', 'failed', 'passed', 'not_applicable', 'unsupported'].includes(status) ? 'completed' : status === 'running' ? 'in_progress' : ['failed', 'blocked', 'inconclusive', 'not_executed'].includes(status) ? 'completed' : 'pending';
	// The plan view shows the stages and, once the plan exists, its scenarios as they run.
	const todos = () => [
		...STAGES.map(([id, text]) => ({ id, text, status: todoStatus(state.phases[id]?.status) })),
		...plan.scenarios.slice(0, 60).map(item => ({ id: `scenario:${item.id}`, text: item.title, status: todoStatus(item.state), parent: 'execute', state: item.state }))
	];
	const syncTodos = async () => {
		session.todos = todos();
		try { await runStore.commit(session, 'todos', { todos: session.todos }); } catch { /* plan view is best effort */ }
	};
	const limitation = (stage, message, affectsCoverage = false) => {
		if (!state.limitations.some(item => item.message === message)) state.limitations.push({ phase: stage, message: String(message).slice(0, 500), affectsCoverage });
	};
	// Checks of one page run side by side; each finding is attributed to the check
	// that produced it through the async context, not a shared "current" variable.
	const scenarioContext = new AsyncLocalStorage();
	const addCandidates = items => {
		const scenarioId = scenarioContext.getStore();
		for (const item of items ?? []) if (state.candidates.length < 1500) state.candidates.push(redact(session.id, scenarioId ? { ...item, scenarioId } : item));
	};

	let browser;
	let fetchImpl = probeFetch;
	const blocked = { writes: 0, offsite: 0, samples: [] };
	const stopped = () => signal?.aborted;

	async function stage(id, work, narrate) {
		if (['done', 'skipped'].includes(state.phases[id]?.status)) return;
		if (stopped()) { state.phases[id] = { status: 'skipped', detail: 'Stopped by user' }; return; }
		state.phase = id;
		const startedAt = Date.now();
		state.phases[id] = { status: 'running', startedAt };
		await syncTodos();
		await persist();
		const activityId = randomUUID();
		currentActivity = activityId;
		const before = state.candidates.length;
		try { await runStore.addActivity(session, { id: activityId, type: 'tool', toolName: `qa_${id}`, status: 'running', label: label(id) }); } catch { /* feed is best effort */ }
		try {
			if (Date.now() >= stageDeadline(id) && !['triage', 'publish', 'plan'].includes(id)) {
				state.phases[id] = { status: 'skipped', detail: 'Run time budget reached' };
				limitation(id, `${label(id)} was skipped because the run time budget was reached.`, true);
			} else {
				const detail = await work(stageDeadline(id));
				state.phases[id] = { status: /^skipped/i.test(detail ?? '') ? 'skipped' : 'done', detail: detail ?? undefined, startedAt, endedAt: Date.now() };
			}
		} catch (error) {
			if (stopped()) state.phases[id] = { status: 'skipped', detail: 'Stopped by user' };
			else {
				const message = String(error?.message ?? error).split('\n')[0].slice(0, 300);
				if (!error?.expected) console.warn(`[qa-engine] stage ${id} failed:`, error);
				state.phases[id] = { status: 'failed', detail: message, startedAt, endedAt: Date.now() };
				limitation(id, `${label(id)} did not complete: ${message}`, ['observe', 'discover'].includes(id));
				if (error?.expected || error?.policyBlocked) throw error;
			}
		}
		currentActivity = undefined;
		try { await runStore.updateActivity(session, activityId, { status: state.phases[id].status === 'failed' ? 'failed' : state.phases[id].status === 'skipped' ? 'blocked' : 'done', summary: state.phases[id].detail ?? state.phases[id].status, detail: '' }); } catch { /* best effort */ }
		const added = state.candidates.slice(before);
		if (state.phases[id].status === 'done' && narrate) {
			const text = narrate(added, state.phases[id].detail);
			if (text) await say(text, { id: `qa-step-${id}-${state.startedAt}` });
		} else if (state.phases[id].status === 'failed') {
			await say(`I couldn't finish this step (${label(id).toLowerCase()}): ${state.phases[id].detail}. I'm carrying on; the report will list what was missed.`, { id: `qa-step-${id}-failed-${state.startedAt}` });
		}
		await flushUsage();
		await syncTodos();
		await persist({ checkpoint: true });
	}

	let primary = primaryProfile(session);
	// For a layout-only selection, use the selected size even during discovery.
	if (scoped?.tools.length && scoped.tools.every(unit => ['layout', 'scroll'].includes(unit))) {
		const desktop = session.scopeSelection?.includes('desktop-layout');
		const mobile = session.scopeSelection?.includes('mobile-layout');
		if (mobile && !desktop && !primary.isMobile) primary = VIEWPORTS.mobile;
		if (desktop && !mobile && primary.isMobile) primary = VIEWPORTS.desktop;
	}
	const secondary = (primary.isMobile ? [VIEWPORTS.desktop] : [VIEWPORTS.mobile, VIEWPORTS.tablet])
		.filter(profile => !scoped || session.scopeSelection?.includes(profile.isMobile ? 'mobile-layout' : 'desktop-layout'));
	const pages = new Map(state.pages ? Object.entries(state.pages) : []);
	const shots = [];
	const filmstrips = [];
	const links = new Map(Object.entries(state.links ?? {}));
	let mainResponse;
	let cookies = [];
	let loaded = Boolean(state.loaded);
	const host = (() => { try { return new URL(session.targetUrl).host; } catch { return session.targetUrl; } })();
	const origin = (() => { try { return new URL(session.targetUrl).origin; } catch { return ''; } })();
	const pageList = () => [...pages.keys()];
	const noteViewport = profile => {
		if (!state.coverage.viewports.includes(profile.label)) state.coverage.viewports.push(profile.label);
		if (!state.coverage.viewportNames.includes(profile.name)) state.coverage.viewportNames.push(profile.name);
	};
	const isLoginUrl = url => { try { const parsed = new URL(url); return LOGIN_PATH.test(parsed.pathname) || (state.loginUrl && parsed.pathname === new URL(state.loginUrl).pathname); } catch { return false; } };

	/**
	 * Pauses the run and asks the owner for a test account through the secure
	 * card in the conversation (at most once, plus once after a rejection).
	 */
	async function askForAccount({ retry = false, reason } = {}) {
		state.awaitingCredentials = true;
		const { answer, waitedMs } = await waitForAccount({ session, runStore, record, signal, waitMs: options.credentialWaitMs, question: accountQuestion({ host, retry, reason }) });
		pausedMs += waitedMs;
		state.awaitingCredentials = false;
		if (answer.skip || answer.timeout) state.credentialsDeclined = true;
		if (answer.timeout) await say(`I didn't get an answer within ${Math.round(options.credentialWaitMs / 60000)} minutes, so I'm continuing with the public pages. Start a new run with a test account to cover the signed-in area.`);
		else if (answer.skip) await say('OK, I\'ll test the public pages only.');
		return answer;
	}

	/** Signs in with the vault credentials and verifies the session. */
	async function signInOnce() {
		const authRoutes = await discoverAuthRoutes(origin, { fetchImpl }).catch(() => []);
		const auth = model.graph.auth;
		const outcome = await signIn({ browser, profile: primary, session, candidates: [state.loginUrl, ...(auth.loginLinks ?? []), session.targetUrl, ...pageList().filter(url => pages.get(url)?.login), ...authRoutes.filter(url => !/logout|redirect|out$/.test(url))].filter(Boolean) });
		if (outcome.ok) {
			// Verification: a page reached through the session must not bounce back to sign-in.
			const { page } = await openPage(outcome.url, { noReauth: true });
			let bounced = await isSignInPage(page);
			// Single-page apps often show their sign-in screen for a moment while they restore
			// the session from storage; give them time before concluding the session was lost.
			for (let wait = 0; bounced && wait < 3; wait++) {
				await page.waitForTimeout(2000);
				await browser.settle(page, { quietMs: 800 }).catch(() => {});
				bounced = await isSignInPage(page);
			}
			const after = await detectAuth(page);
			await page.close().catch(() => {});
			if (bounced) {
				await browser.useSignedInState(undefined);
				const kept = outcome.verified?.storage;
				return { ok: false, retry: false, reason: `The sign-in form disappeared, but a new tab opened on ${pathOf(outcome.url)} showed the sign-in form again, even with the session's cookies (${kept?.cookies ?? 0}), local storage, IndexedDB and session storage (${kept?.sessionStorageKeys ?? 0} keys) carried over. The app may tie its session to a single tab or device check.` };
			}
			outcome.verifiedBy = [outcome.verified?.logoutControl || after.logout ? 'sign-out control visible' : '', !isLoginUrl(outcome.url) ? `landed on ${pathOf(outcome.url)}` : '', 'reload kept the session'].filter(Boolean).join(', ');
		}
		state.signedIn = outcome.ok;
		if (outcome.ok) state.signedInUrl = outcome.url;
		state.authEvents.push({ ts: Date.now(), kind: 'signin', ok: outcome.ok, steps: outcome.steps, reason: outcome.ok ? undefined : outcome.reason });
		return outcome;
	}

	/** Session expired mid-run: sign in again (bounded), never asking the owner again. */
	async function reauthenticate(url) {
		const auth = model.graph.auth;
		state.authEvents.push({ ts: Date.now(), kind: 'expired', url: pathOf(url) });
		if ((auth.reauthentications ?? 0) >= options.maxReauth) {
			limitation('signin', `The session expired again after ${options.maxReauth} re-authentications; later signed-in checks may have seen the sign-in page.`, true);
			return false;
		}
		const outcome = await signInOnce();
		model.setAuth({ reauthentications: (auth.reauthentications ?? 0) + 1, signedIn: outcome.ok, lastReauthOk: outcome.ok });
		state.authEvents.push({ ts: Date.now(), kind: 'reauth', ok: outcome.ok });
		if (outcome.ok) await say(`The session expired while I was on \`${pathOf(url)}\`; I signed in again and carried on.`, { id: `qa-reauth-${model.graph.auth.reauthentications}-${state.startedAt}` });
		return outcome.ok;
	}

	const dialogProofs = new Map();
	async function dialogProof(page, checkId) {
		const blocked = await clearBlockingDialogs(page, { touch: browser.isTouchPage(page) });
		if (!blocked) return;
		const bytes = await page.screenshot({ type: 'jpeg', quality: 65, timeout: 3000 }).catch(() => undefined);
		const artifactId = await save(bytes, 'Blocking dialog · ' + pathOf(page.url()), { checkId });
		return { blocked, artifactId, tested: 0, evidence: ['QASE could not safely dismiss the dialog.'] };
	}

	async function prepareView(page) {
		if (!scoped) return dismissOverlays(page, { includeToasts: true, cursor: (target, text) => browser.pointAt(page, target, text) }).catch(() => []);
		const dialog = await dialogProof(page);
		if (dialog) throw Object.assign(new Error(dialog.blocked), { dialog });
		return [];
	}

	/** Opens a page, re-authenticating once when a signed-in page bounces to sign-in. */
	async function openPage(url, { profile = primary, anonymous, colorScheme, reducedMotion, isolated, noReauth, quietMs, dialogCheckId } = {}) {
		let { page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated });
		// Until this function returns the caller has no handle to close on failure.
		const load = async () => {
			try { await browser.goto(page, url, log, quietMs ? { quietMs } : undefined); }
			catch (error) { await page.close().catch(() => {}); throw error; }
		};
		if (url && url !== 'about:blank') await load();
		if (state.signedIn && !anonymous && !noReauth && url && url !== 'about:blank' && !isLoginUrl(url) && await isSignInPage(page)) {
			await page.close().catch(() => {});
			const again = await reauthenticate(url);
			({ page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated }));
			await load();
			if (!again) log.sessionLost = true;
		}
		// Tours, welcome modals and consent banners block every click: clear them first.
		if (scoped && url && url !== 'about:blank' && !page.isClosed()) {
			log.dialog = await dialogProof(page, dialogCheckId);
			if (log.dialog && scenarioContext.getStore()) {
				await page.close().catch(() => {});
				throw Object.assign(new Error(log.dialog.blocked), { dialog: log.dialog });
			}
		} else if (!scoped && url && url !== 'about:blank' && !page.isClosed()) {
			const cleared = await dismissOverlays(page, { cursor: (target, text) => browser.pointAt(page, target, text) }).catch(() => []);
			for (const item of cleared) if (!(state.overlaysDismissed ??= []).includes(item) && state.overlaysDismissed.length < 20) {
				state.overlaysDismissed.push(item);
				void say(`A pop-up was covering the app (${item}); I closed it so testing can continue.`, { id: `qa-overlay-${state.overlaysDismissed.length}-${state.startedAt}` });
			}
		}
		return { page, log };
	}

	/** The sign-in step: the account from launch, or asked for once when sign-in was detected. */
	async function accountStep() {
		const needsAsk = !session.qaAuth?.authorized && !state.credentialsDeclined && options.askForCredentials && !session.matrixRunId;
		if (!session.qaAuth?.authorized && !needsAsk) {
			model.setAuth({ blockedReason: state.credentialsDeclined ? 'No test account was given.' : 'No test account was provided for this run (asking is disabled).' });
			if (state.phases.signin?.status !== 'done') state.phases.signin = { status: 'skipped', detail: 'No test account' };
			return false;
		}
		let signedIn = false;
		state.phases.signin = undefined;
		await stage('signin', async () => {
			if (!session.qaAuth?.authorized) {
				const answer = await askForAccount();
				if (!answer.credentials) {
					model.setAuth({ blockedReason: answer.stopped ? 'Stopped before a test account was given.' : 'The owner chose to test public pages only.' });
					return answer.stopped ? 'skipped (stopped by user)' : 'skipped (public pages only)';
				}
				await say('Thanks, I have the test account. Signing in…');
			}
			for (let attempt = 0; attempt < 2; attempt++) {
				const outcome = await signInOnce();
				if (outcome.ok) {
					signedIn = true;
					model.setAuth({ signedIn: true, verifiedBy: outcome.verifiedBy, steps: outcome.steps, identifierStep: model.graph.auth.identifierStep || Boolean(outcome.steps?.includes('identifier')), blockedReason: undefined });
					await say(`Signed in${outcome.steps?.includes('identifier') ? ' (two steps: username, then password)' : ''} and verified the session (${outcome.verifiedBy}). I'm testing the signed-in area too, read-only, starting at \`${pathOf(outcome.url)}\`.`);
					return 'signed in';
				}
				if (outcome.human) {
					model.setAuth({ challenge: outcome.human, blockedReason: `The site requires ${outcome.human === 'captcha' ? 'a CAPTCHA' : 'a verification code'} — a person must complete it.` });
					limitation('signin', `Signed-in areas were not tested: ${outcome.reason} QASE does not bypass security controls.`, true);
					await say(`The sign-in needs a person: ${outcome.reason} I won't try to get around it. I'll test the public pages; start a run with an account that does not require this (or complete it and resume) to cover the signed-in area.`);
					return 'public only';
				}
				if (attempt === 1 || outcome.retry === false || !options.askForCredentials || session.matrixRunId) {
					model.setAuth({ blockedReason: outcome.reason });
					limitation('signin', `Signed-in areas were not tested. ${outcome.reason} Public pages were tested instead.`, true);
					await say(`I couldn't sign in. ${outcome.reason} I'll continue with the public pages; the report lists this as blocked.`);
					return 'public only';
				}
				await say(`That didn't work. ${outcome.reason}`);
				const retry = await askForAccount({ retry: true, reason: outcome.reason.replace(/\.$/, '') });
				if (!retry.credentials) {
					model.setAuth({ blockedReason: outcome.reason });
					limitation('signin', `Signed-in areas were not tested. ${outcome.reason}`, true);
					return 'public only';
				}
				await say('Trying the new test account…');
			}
			return 'public only';
		});
		return signedIn;
	}

	/** Audits one page into the graph. Returns 'ok' | 'skip' | 'error'. */
	/**
	 * Opens a page and records it in the graph. Full (default): every page check runs.
	 * light: the quick map of a page-by-page run — status, features, sign-in form and
	 * links only; the page's checks run later when its turn comes (page_audit).
	 */
	// Hand the just-discovered public document and its network log to the
	// first audit. Never carry a tab across pages, auth changes or a resume.
	let discoveryTab, auditedTab;
	async function auditInto(url, { discoveredBy, depth = 0, from, frontier, anonymous = false, light = false, review } = {}) {
		let page, log;
		try {
			const previous = discoveryTab;
			discoveryTab = undefined;
			if (auditedTab) {
				await auditedTab.page.close().catch(() => {});
				auditedTab = undefined;
			}
			if (previous && !light && review && publicBatch() && previous.url === url && !previous.page.isClosed()
				&& previous.document === await documentState(previous.page) && !await isSignInPage(previous.page).catch(() => true)) {
				({ page, log } = previous);
			} else {
				if (previous) await previous.page.close().catch(() => {});
				({ page, log } = await openPage(url, { anonymous }));
			}
		} catch (error) {
			if (error.dialog) throw error;
			addCandidates([candidate({ detector: 'page.unreachable', category: 'functional', severity: 'high', confidence: 0.7, title: `Page fails to load: ${pathOf(url)}`, url, viewport: primary.name, actual: String(error.message).split('\n')[0], expected: 'The page loads.', steps: [`Open ${url}`], data: { key: url } })]);
			return 'error';
		}
		try {
			const finalUrl = normalizeUrl(page.url(), url) ?? url;
			if (from) model.addTransition(from, finalUrl, 'link');
			// A signed-in page that bounced to sign-in in the anonymous pass is protected.
			if (anonymous && finalUrl !== url && isLoginUrl(finalUrl)) { model.addPage(url, { status: 302, auth: 'protected', discoveredBy, depth, audited: true, protection: 'redirects to sign-in', features: { protected: 1 } }); return 'skip'; }
			if (finalUrl !== url && (state.visited.includes(finalUrl) || pages.has(finalUrl))) return 'skip';
			// A redirect to a fresh id of a screen we already have (e.g. a new chat per visit) adds nothing.
			if (finalUrl !== url && model.hasTemplate(finalUrl) && !model.page(finalUrl)) { if (!model.page(url)) model.addTransition(url, finalUrl, 'redirect'); return 'skip'; }
			const status = log.mainResponse?.status ?? 200;
			if (status >= 400) {
				if (status >= 500) addCandidates([candidate({ detector: 'page.http_error_page', category: 'functional', severity: 'critical', confidence: 0.95, title: `Page returns HTTP ${status}`, url: finalUrl, viewport: primary.name,
					actual: `${finalUrl} responded with HTTP ${status}.`, expected: 'The page loads successfully.', steps: [`Open ${finalUrl}`], fix: 'Fix the server error for this route and serve a helpful error page.', data: { key: String(status) } })]);
				const features = await observeFeatures(page);
				model.addPage(finalUrl, { status, title: features.title, heading: features.heading, discoveredBy, depth, audited: true, features: { restricted: [401, 403].includes(status) ? 1 : features.restricted } });
				return 'skip';
			}
			if (log.dialog) {
				dialogProofs.set(finalUrl, log.dialog);
				light = true;
			}
			const result = light
				? { candidates: [], metrics: await page.evaluate(() => ({ title: document.title, forms: document.forms.length, controls: document.querySelectorAll('button, input, select, textarea, [role=button]').length, links: [...document.querySelectorAll('a[href]')].slice(0, 400).map(anchor => ({ href: anchor.href, text: (anchor.innerText || anchor.getAttribute('aria-label') || '').trim().slice(0, 80) })) })).catch(() => ({ links: [] })) }
				: await auditPage(page, { url: finalUrl, viewport: primary.name, touch: primary.hasTouch, log, save });
			if (review) {
				review.notes.push(...(result.visualEvidence ?? []));
				review.gap ??= result.visualGap;
			}
			addCandidates(result.candidates);
			// Firefox and Safari do not expose every timing API Chrome does: say which checks
			// could not run in this browser instead of letting them pass silently.
			if (!light && result.metrics?.unmeasured?.length && !state.unmeasuredNoted) {
				state.unmeasuredNoted = true;
				limitation('execute', `This browser (${browser.engine}) does not report ${result.metrics.unmeasured.join(', ')}, so those performance checks were not run here; run the same test in a Chrome-family browser to measure them.`);
			}
			if (!light && !scoped) {
				addCandidates(await auditPageSecurity(page, { url: finalUrl, viewport: primary.name, fetchImpl }).catch(() => []));
				state.coverage.securityChecks += 7;
			}
			const login = await hasLoginForm(page) || (await detectAuth(page)).identifierStep;
			if (login) { state.coverage.loginForm = true; state.loginUrl ??= finalUrl; model.setAuth({ detected: true }); }
			const features = await observeFeatures(page);
			if (scoped && !light && pages.has(finalUrl)) features.links = model.page(finalUrl)?.features?.links ?? 0;
			// Inventory destinations before JEV prioritizes controls. Two controls
			// can legitimately (or incorrectly) lead to the same destination.
			if (light && !log.dialog && scoped?.tools.includes('navigation') && !scoped.navigation.label && !login) {
				const inventory = await page.evaluate(navigationSections, { inventory: true });
				if (inventory.truncated) limitation('discover', 'Link inventory capped at 400 anchors on ' + pathOf(finalUrl), true);
				features.links = inventory.links.length;
				for (const { href } of inventory.links) {
					if (!frontier?.add(href, finalUrl)) continue;
					depthOf.set(href, depth + 1);
					(state.navigationSeen ??= []).push(href);
				}
			}
			const added = model.addPage(finalUrl, { status, title: features.title, heading: features.heading, features, login, discoveredBy, depth, audited: light ? (model.page(finalUrl)?.audited ?? false) : true, auth: model.page(finalUrl)?.auth === 'protected' ? 'protected' : discoveredBy === 'signed-in' ? 'signed-in' : 'public' });
			if (log.websockets?.length) model.websocket(finalUrl);
			if (added.length) state.discoveries = [...(state.discoveries ?? []), ...added.map(feature => `${feature} on ${pathOf(finalUrl)}`)].slice(-40);
			if (!light) {
				await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
				await browser.hideCursor(page);
				const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
				if (shot && shots.length < options.visualShots) shots.push({ url: finalUrl, viewport: primary.label, bytes: shot });
			}
			for (const link of log.dialog ? [] : result.metrics?.links ?? []) {
				const normalized = normalizeUrl(link.href, finalUrl);
				if (!normalized) continue;
				if (!links.has(normalized)) links.set(normalized, { text: link.text, pages: [] });
				const entry = links.get(normalized);
				if (entry.pages.length < 10 && !entry.pages.includes(finalUrl)) entry.pages.push(finalUrl);
				if (!scoped && frontier?.add(normalized, finalUrl)) depthOf.set(normalized, depth + 1);
			}
			pages.set(finalUrl, { title: result.metrics?.title, forms: result.metrics?.forms ?? 0, controls: result.metrics?.controls ?? 0, params: [...new URL(finalUrl).searchParams.keys()], login, signedIn: discoveredBy === 'signed-in' });
			if (finalUrl !== url) state.visited.push(finalUrl);
			state.coverage.pages = pages.size;
			state.pages = Object.fromEntries(pages);
			state.links = Object.fromEntries([...links].slice(0, 400));
			if (light && !anonymous && publicBatch() && !login && !log.dialog && finalUrl === url
				&& standardChecks([{ unit: 'page_audit' }], session).length) {
				const document = await documentState(page);
				if (document) discoveryTab = { url, page, log, document };
			} else if (review && !light && !anonymous && publicBatch() && !login && !log.dialog
				&& finalUrl === url && log.mainResponse?.status === 200 && !page.isClosed()) {
				const document = await documentState(page);
				if (document) auditedTab = { url, page, log, document };
			}
			return 'ok';
		} finally {
			if (page !== discoveryTab?.page && page !== auditedTab?.page) await page.close().catch(() => {});
		}
	}
	const depthOf = new Map();
	// Page-by-page: links found on the pages tested so far, in the order found; the next page comes from here.
	let pageFrontier;

	/** Bounded crawl into the graph. */
	async function crawlPass(deadline, starts, { maxPages = options.maxPages, discoveredBy = 'crawl', anonymous = false } = {}) {
		const frontier = createFrontier({ start: starts[0], inScope: browser.inScope, maxPages });
		for (const url of starts.slice(1)) frontier.add(url);
		pageFrontier = frontier;
		frontier.restore(state.visited);
		let url;
		let audited = 0;
		// Check the limits before taking a URL, so the next link is not lost from the queue.
		while (pages.size < maxPages && Date.now() < deadline && !stopped() && (url = frontier.next())) {
			if (state.visited.includes(url) && pages.has(url)) continue;
			// /items/123 and /items/456 are one screen: audit a route template once.
			if (!starts.includes(url) && model.hasTemplate(url) && !model.page(url)) { state.visited.push(url); continue; }
			await progress(`Mapping ${pathOf(url)}`);
			const outcome = await auditInto(url, { discoveredBy, depth: depthOf.get(url) ?? 0, frontier, anonymous, light: options.order === 'page' });
			state.visited.push(url);
			if (outcome === 'ok') audited++;
			await persist();
		}
		noteViewport(primary);
		if (options.order !== 'page' && frontier.size > pages.size && pages.size >= maxPages) limitation('discover', `Mapped the first ${pages.size} pages (limit QASE_QA_MAX_PAGES=${options.maxPages}); ${frontier.size - pages.size} more discovered pages were not audited.`, true);
		return audited;
	}

	const graphScenarios = () => (options.order === 'page' ? scenariosByPage : scenariosFromGraph)({ graph: model, start: session.targetUrl, signedInUrl: state.signedInUrl, signedIn: Boolean(state.signedIn),
		options: { ...options, publicStandard: Boolean(scoped?.standard && !state.signedIn && !session.qaAuth?.authorized && !state.allowWrites), journeysAvailable: Boolean(baseModels.reasonerAvailable() || baseModels.jevActionsAvailable?.()), plannedPages: [...new Set(plan.scenarios.filter(item => item.phase === 'page').map(item => item.page))] } });
	const deriveScenarios = () => {
		if (!scoped) return graphScenarios();
		const urls = pageList().filter(url => !pages.get(url).login && (!state.signedIn || pages.get(url).signedIn));
		const checks = scopedScenarios(urls, scoped, session, primary, model);
		if (scoped.standard) checks.push(...standardChecks(graphScenarios(), session));
		return checks;
	};

	/**
	 * Page by page: when the current page is finished (and the quick site checks),
	 * open the next page from the links found so far and plan its checks. Pages that
	 * are sign-in forms, error pages or another instance of a tested route template
	 * are skipped. Stops at QASE_QA_MAX_PAGES or when page testing used its share.
	 */
	async function openNextPage(deadline) {
		if (scoped?.navigation.label) return;
		if (!pageFrontier || stopped()) return;
		const pending = plan.scenarios.filter(item => item.state === 'pending');
		if (pending.some(item => item.phase === 'page' || item.phase === 'site_first')) return;
		if (plan.pagePhaseEnd && Date.now() >= plan.pagePhaseEnd) return;
		if (Date.now() >= deadline - 60_000) return;
		let url;
		while ((url = pageFrontier.next())) {
			if (pages.size >= options.maxPages) {
				if (!state.pageLimitNoted) { state.pageLimitNoted = true; limitation('execute', `Tested the first ${pages.size} pages (limit QASE_QA_MAX_PAGES=${options.maxPages}); more pages were linked but not tested.`, true); }
				return;
			}
			if (state.visited.includes(url) || pages.has(url)) continue;
			if (!scoped && model.hasTemplate(url) && !model.page(url)) { state.visited.push(url); continue; }
			await progress(`Opening the next page: ${pathOf(url)}`);
			const outcome = await auditInto(url, { discoveredBy: state.signedIn ? 'signed-in' : 'crawl', depth: depthOf.get(url) ?? 1, frontier: pageFrontier, light: true });
			state.visited.push(url);
			if (state.reachedBy?.[url] && model.page(url)) model.page(url).via = state.reachedBy[url];
			state.coverage.pages = pages.size;
			if (outcome !== 'ok' || model.page(url)?.login || (model.page(url)?.status ?? 200) >= 400) continue;
			const before = plan.scenarios.length;
			await replan(`next page ${pathOf(url)}`);
			if (plan.scenarios.length > before) return;
		}
	}

	/**
	 * Runs a group of checks in parallel tabs, at most options.parallel at once.
	 * The journey starts first (it is the longest); only one journey runs at a
	 * time, since it drives the models. Returns how many ran.
	 */
	async function runSideBySide(group, groupDeadline) {
		// Checks that measure timing (load metrics, layout shift, memory, throttled
		// network) run alone first, so parallel tabs cannot slow them into false findings.
		let count = 0;
		for (const item of group.filter(entry => TIMING_UNITS.has(entry.unit))) {
			if (stopped() || Date.now() >= groupDeadline) break;
			await runScenario(item, groupDeadline);
			count++;
		}
		group = group.filter(entry => !TIMING_UNITS.has(entry.unit) && entry.state === 'pending');
		const queue = executionQueue(group);
		let journeyRunning = false;
		const worker = async slot => {
			for (;;) {
				if (stopped() || Date.now() >= groupDeadline) return;
				const index = queue.findIndex(item => item.state === 'pending' && !(journeyRunning && item.unit === 'explore'));
				// Nothing this slot may take (only a second journey waiting): the busy slot picks it up next.
				if (index < 0) return;
				const item = queue.splice(index, 1)[0];
				const isJourney = item.unit === 'explore';
				if (isJourney) journeyRunning = true;
				try { await runScenario(item, groupDeadline); count++; } finally { if (isJourney) journeyRunning = false; }
			}
		};
		await Promise.all(Array.from({ length: Math.min(options.parallel, group.length) }, (_, slot) => worker(slot)));
		return count;
	}

	/** Page by page: once every page is tested, the brain plans journeys across them, from the whole site seen. */
	async function planCrossPageJourneys(deadline) {
		if (scoped) return;
		if (state.crossJourneysPlanned || stopped() || Date.now() >= deadline - 90_000) return;
		state.crossJourneysPlanned = true;
		if (router.decide('planning').model !== 'reasoner') return;
		const proposal = await proposeJourneys({ models, model, focus: session.testCaseSnapshot?.title ?? session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500), signal, max: Math.min(options.journeys, 4) }).catch(() => ({ journeys: [] }));
		const journeys = (proposal.journeys ?? []).map(item => ({ ...item, origin: 'reasoner', phase: 'site' }));
		if (!journeys.length) return;
		const revision = revisePlan(plan, [], { trigger: `Journeys across the ${plural(model.stats().pages, 'page')} tested`, journeys });
		if (revision) await say(`Every page is tested. Next, ${plural(journeys.length, 'journey')} across pages: ${journeys.slice(0, 3).map(item => item.goal).join('; ')}.`, { kind: 'qa-step' }).catch(() => {});
	}

	/** Re-derive the plan from the graph; records a revision when anything new is planned. */
	const replan = async trigger => {
		if (!scoped && plan.scenarios.length >= options.maxScenarios) return undefined;
		// Scoped tools re-derive all visited pages. Old checks must not consume
		// the remaining slots before the new page reaches revisePlan.
		const known = scoped && new Set(plan.scenarios.map(item => item.id));
		const available = deriveScenarios().filter(item => !known?.has(item.id));
		const derived = available.slice(0, Math.max(0, options.maxScenarios - plan.scenarios.length));
		if (scoped && derived.length < available.length) limitation('plan', 'The check limit left some discovered checks outside the plan.', true);
		const revision = revisePlan(plan, derived, { trigger });
		if (revision) router.record({ task: 'planning', model: 'deterministic', reason: `Plan revision ${revision.revision}: ${trigger}`, outcome: `+${revision.added.length} scenario(s)` });
		return revision;
	};

	// ---- Scenario units -------------------------------------------------------------------
	let exploreSummaries = [];
	// What the per-page UI walks already clicked (shared sidebar/header) and reported.
	const uiMemory = {};
	const visitedLinks = new Set();
	const navigationJobs = [];
	const navigationReviews = new Map();
	function updateNavigation({ check, selection, profile }, result) {
		const outcome = scopedOutcome({ status: 'dispatched', selection, result }, check, profile, browser.engine, addCandidates, scoped);
		check.evidence = outcome.evidence.map(text => redact(session.id, text.slice(0, 400)));
		check.tested = outcome.tested;
		check.reason = outcome.inconclusive;
		check.state = outcome.inconclusive ? 'inconclusive' : 'passed';
		check.endedAt = Date.now();
	}
	// Controls the menu/toggle check already tested, per viewport (not persisted: a Set).
	const testedControls = {};
	// Labels the journeys have clicked or filled, shared across journeys, so each continues where the last stopped.
	const exercised = new Set(state.exercised ?? []);
	const untestedAreas = (onlyUrl) => {
		const done = [...exercised].map(text => text.toLowerCase());
		const hit = label => done.some(text => text && (text.includes(label.toLowerCase()) || label.toLowerCase().includes(text)));
		const onPage = url => !onlyUrl || routeTemplate(url) === routeTemplate(onlyUrl);
		const screens = Object.entries(model.graph.pages).filter(([url, page]) => onPage(url) && !page.login && (page.status ?? 200) < 400 && (!state.signedIn || page.auth !== 'public')).map(([url, page]) => ({ url, page }))
			.filter((item, index, list) => list.findIndex(other => other.page.template === item.page.template) === index)
			.filter(item => !item.page.via || !hit(item.page.via.label))
			.map(item => `screen ${pathOf(item.url)} "${item.page.heading || item.page.title || ''}"${item.page.via ? ` (click "${item.page.via.label}")` : ''}`);
		const views = model.graph.views.filter(view => onPage(view.url) && !hit(view.label)).map(view => `${view.kind} "${view.label}" on ${pathOf(view.url)}${view.appeared?.length ? ` — ${view.appeared.slice(0, 5).join(', ')}` : ''}`);
		return [...views, ...screens].slice(0, 30);
	};
	const executorContext = deadline => ({
		browser, profile: primary, open: (url, opts) => openPage(url, opts), fetchImpl, deadline, save, model, signedIn: Boolean(state.signedIn),
		isSignInPage, isLoginUrl, origin, start: session.targetUrl, signedInUrl: state.signedInUrl,
		observedEntryUrl: state.observation?.url,
		reauthenticate: url => reauthenticate(url)
	});
	// A layout/scroll pair shares only the currently open document. A changed
	// document, profile, or page size leaves the next check pending for replanning.
	async function documentState(page) {
		return page.evaluate(() => JSON.stringify([performance.timeOrigin, location.href, innerWidth, innerHeight,
			devicePixelRatio, scrollX, scrollY, document.scrollingElement?.scrollHeight, document.scrollingElement?.scrollWidth]))
			.catch(() => undefined);
	}
	async function prepareDocument(check) {
		if (stopped() || state.allowWrites || !publicBatch() || primary.isMobile || !browser.inScope(check.page)) return;
		const profile = check.profile === 'mobile' ? VIEWPORTS.mobile : primary;
		const { page, log } = await browser.openPage(profile);
		try {
			if (!stopped() && check.state === 'pending') {
				await browser.goto(page, check.page, log);
				const document = await documentState(page);
				if (document && page.url() === check.page && log.mainResponse?.status === 200) {
					return { page, log, document, url: check.page, profile };
				}
			}
		} catch { /* A failed preload leaves the ordinary launch path available. */ }
		await page.close().catch(() => {});
	}
	async function runScopedCheck(first, deadline, prepared, handoff) {
		const profile = first.profile === 'mobile' ? VIEWPORTS.mobile : first.profile === 'desktop' ? VIEWPORTS.desktop : primary;
		const pending = plan.scenarios.filter(item => !item.standardCheck && item.state === 'pending' && item.page === first.page
			&& (item.profile ?? 'primary') === (first.profile ?? 'primary'));
		let page, decision, opened;
		try {
			try {
				const fresh = prepared ?? auditedTab;
				auditedTab = undefined;
				const reusable = fresh && profile === (prepared ? prepared.profile : primary) && publicBatch() && first.page === fresh.url
					&& !fresh.page.isClosed() && fresh.page.url() === fresh.url
					&& fresh.document === await documentState(fresh.page);
				if (fresh && !reusable) await fresh.page.close().catch(() => {});
				opened = reusable ? fresh : await openPage(first.page, { profile, dialogCheckId: first.id });
				page = opened.page;
				if (reusable) opened.log.dialog = await dialogProof(page, first.id);
				noteViewport(profile);
				if (opened.log.dialog) {
					decision = { dialog: opened.log.dialog };
				} else if (page.url() !== first.page || opened.log.mainResponse?.status >= 400 || await isSignInPage(page)) {
					decision = { reason: 'The planned page redirected, failed to load or needs sign-in.' };
				} else {
					decision = await choosePageTool({
						session, pending, page, models, frontier: pageFrontier, inScope: browser.inScope, signal, deadline,
						filter: { label: scoped.navigation.label },
						priorities: plan.toolPriority?.source === 'reasoner' ? plan.toolPriority.order : undefined,
						onSelection: ({ tool, section, checkId }) => activityLog.note('JEV selected ' + tool, section + ' · ' + pathOf(first.page),
							{ toolName: 'qa_' + tool, scenarioId: checkId }),
						adapters: scopedAdapters({ browser, save, dialogProof, request: scoped.navigation, isSignInPage, visitedLinks,
							parallelLinks: publicBatch() && browser.engine === 'firefox' && !state.allowWrites,
							deferNavigation: scoped.standard && !state.signedIn ? job => {
								const check = pending.find(item => item.id === job.selection.checkId);
								if (check) navigationJobs.push({ ...job, check, profile });
							} : undefined,
							standardForms: scoped.standard ? async ({ runId, checkId }) => ({
								runId, checkId, outcome: await units.forms({ targets: [first.page] }, deadline, opened)
							}) : undefined })
					});
				}
			} catch (error) {
				decision = { reason: 'Could not select a page tool: ' + String(error?.message ?? error).split('\n')[0].slice(0, 150) };
			}
			const runDecision = async decision => {
				const check = decision.check ?? first;
				await runScenario(check, deadline, async () => {
					check.modelGap = decision.modelGap;
					if (decision.dialog) return decision.dialog;
					if (!decision.execute) return { tested: 0, inconclusive: decision.reason };
					const dialog = await dialogProof(page);
					if (dialog) return dialog;
					const dispatch = await decision.execute();
					if (dispatch.status === 'dispatched' && dispatch.result.outcome && !dispatch.result.controls?.length) {
						const { runId, checkId, section, tool } = dispatch.selection;
						const { outcome } = dispatch.result;
						check.toolResult = { runId, checkId, tool, section, engine: browser.engine, viewport: profile.viewport };
						return { ...outcome, evidence: ['JEV selected ' + tool + ' · ' + section + '.', ...outcome.evidence] };
					}
					for (const url of dispatch.queued ?? []) (state.navigationSeen ??= []).push(url);
					for (const url of dispatch.result?.discoveredUrls ?? []) {
						const control = dispatch.result.controls?.find(item => item.actual === new URL(url).pathname);
						model.addTransition(check.page, url, 'click ' + (control?.label ?? dispatch.result.label));
					}
					const outcome = scopedOutcome(dispatch, check, profile, browser.engine, addCandidates, scoped);
					if (dispatch.result?.outcome) {
						const dialog = dispatch.result.outcome;
						return { ...dialog, evidence: [...outcome.evidence, ...dialog.evidence] };
					}
					if (check.unit === 'navigation' && dispatch.result?.controls && !scoped.navigation.expected && !state.signedIn) {
						navigationReviews.set(check, { check, selection: dispatch.selection, profile });
					}
					if (check.unit === 'forms') state.coverage.forms += outcome.tested;
					return outcome;
				});
			};
			const before = decision.next?.execute && await documentState(page);
			await runDecision(decision);
			if (!before || !decision.next || !decision.check.toolResult || decision.next.check.state !== 'pending'
				|| stopped() || Date.now() >= deadline || page.isClosed() || before !== await documentState(page)
				|| await isSignInPage(page).catch(() => true)) return 1;
			await runDecision(decision.next);
			// The read-only pair returns to its original scroll position. A
			// pending form can inspect this exact document after another scope,
			// geometry, dialog and sign-in check, with its own JEV decision.
			const forms = pending.find(item => item.unit === 'forms' && item.state === 'pending');
			if (handoff && forms && publicBatch() && !state.allowWrites && profile === primary
				&& decision.check.unit === 'layout' && decision.next.check.unit === 'scroll'
				&& decision.check.state === 'passed' && decision.next.check.state === 'passed'
				&& opened.log.mainResponse?.status === 200 && page.url() === first.page && before === await documentState(page)
				&& handoff(forms, { page, log: opened.log, document: before, url: first.page, profile })) page = undefined;
			return 2;
		} finally { if (page && !page.isClosed()) await page.close().catch(() => {}); }
	}
	const units = {
		async page_audit(scenario) {
			let tested = 0;
			const review = { notes: [] };
			for (const url of scenario.targets) {
				const page = model.page(url);
				const outcome = await auditInto(url, { discoveredBy: page?.discoveredBy ?? 'explore', depth: page?.depth ?? 1, review });
				if (outcome !== 'error') tested++;
				if (model.page(url)) model.page(url).audited = true;
			}
			return { tested, inconclusive: review.gap, evidence: [`Audited ${scenario.targets.map(pathOf).join(', ')} (layout, content, accessibility, console, network${scoped ? '' : ', client-side security'}).`, ...review.notes] };
		},
		async viewports(scenario, deadline) {
			let tested = 0;
			let inconclusive;
			for (const profile of secondary) {
				for (const url of scenario.targets) {
					if (Date.now() >= deadline || stopped()) break;
					await progress(`Checking ${pathOf(url)} on ${profile.label}`);
					const { page, log } = await openPage(url, { profile });
					try {
						const audit = await auditPage(page, { url, viewport: profile.name, touch: profile.hasTouch, log, save });
						addCandidates(audit.candidates);
						inconclusive ??= audit.visualGap;
						tested++;
						await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await browser.hideCursor(page);
						const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
						if (shot && shots.length < options.visualShots + 4 && profile.isMobile) shots.push({ url, viewport: profile.label, bytes: shot });
					} catch { /* one page failing is recorded by its own candidates */ }
					finally { await page.close().catch(() => {}); }
				}
				noteViewport(profile);
			}
			return { tested, inconclusive, evidence: [`${scenario.targets.length} key page(s) audited on ${secondary.map(profile => profile.label).join(' and ')}.`] };
		},
		async interactions(scenario, deadline) {
			let tested = 0;
			let timingGap;
			const evidence = [];
			// Page by page, the phone pass runs on the two most important pages; the other
			// pages share the same header and menus, already tested at both sizes.
			const phone = options.order !== 'page' || (scenario.pageRank ?? 0) < 2;
			const profiles = [primary, ...(phone ? secondary.filter(profile => profile.isMobile).slice(0, 1) : [])];
			const remaining = 8 - filmstrips.length;
			const captures = profiles.map(() => []);
			// Desktop and phone are tested at the same time, in their own tabs.
			const outcomes = await Promise.allSettled(profiles.map(async (profile, index) => {
				for (const url of scenario.targets) {
					if (Date.now() >= deadline || stopped()) {
						timingGap ??= 'The interaction budget ended before testing ' + profile.label + '.';
						break;
					}
					await progress(`Clicking menus and toggles on ${pathOf(url)} (${profile.label})`);
					// A toggle may persist a colour scheme or other preference.
					// Keep public probes out of later page audits and sibling tabs.
					const { page, log } = await openPage(url, { profile, isolated: Boolean(publicBatch()) });
					browser.setActivePage(page);
					try {
						const reload = async () => { await browser.goto(page, url, log, { quietMs: 800 }).catch(() => {}); };
						const seen = options.order === 'page' ? (testedControls[profile.name] ??= new Set()) : undefined;
						// A loader that never finishes does so in every viewport: check it once per page.
						const loaders = !(state.loadersChecked ??= new Set()).has(url);
						state.loadersChecked.add(url);
						const openPeer = publicBatch() && publicSlots === 6 ? async () => {
							const other = await openPage(url, { profile, isolated: true });
							if (other.page.url() !== url || other.log.mainResponse?.status >= 400 || await isSignInPage(other.page).catch(() => true)) {
								await other.page.close().catch(() => {});
								return;
							}
							return { page: other.page, reload: () => browser.goto(other.page, url, other.log, { quietMs: 800 }) };
						} : undefined;
						const result = await testInteractions(page, { url, viewport: profile.name, browser, reload, save, limit: options.triggersPerPage, deadline, seen, loaders, openPeer,
							readOnlyPublic: Boolean(publicBatch()) && !state.allowWrites, touch: Boolean(profile.hasTouch || profile.isMobile) });
						addCandidates(result.candidates);
						state.coverage.interactions += result.tested;
						tested += result.tested;
						const usable = result.filmstrips.filter(strip => strip.frames.length >= 2);
						captures[index].push(...usable.slice(0, remaining - captures[index].length));
						evidence.push(`${pathOf(url)} (${profile.label}): ${result.tested} control(s) clicked, ${result.filmstrips.length} filmstrip(s).`);
						evidence.push(...result.timings);
						timingGap ??= result.timingGap;
					} finally { await page.close().catch(() => {}); }
				}
			}));
			for (const [index, outcome] of outcomes.entries()) {
				if (outcome.status !== 'rejected') continue;
				if (!publicBatch() || stopped() || outcome.reason?.dialog || outcome.reason?.policyBlocked) throw outcome.reason;
				const message = profiles[index].label + ': interaction check interrupted. ' + String(outcome.reason?.message ?? '').split('\n')[0].slice(0, 140);
				timingGap ??= message;
				evidence.push(message);
			}
			filmstrips.push(...selectFilmstrips(captures, 8 - filmstrips.length));
			return { tested, evidence, inconclusive: timingGap, notApplicable: tested || timingGap ? undefined : 'No clickable menus, toggles or dialogs were found on this page.' };
		},
		async hover(scenario) {
			const url = scenario.targets[0];
			const { page } = await openPage(url);
			try { addCandidates(await testHoverMenus(page, { url, viewport: primary.name, save })); state.coverage.hoverMenus += 1; }
			finally { await page.close().catch(() => {}); }
			return { tested: 1, evidence: [`Hovered the navigation on ${pathOf(url)}.`] };
		},
		async dom_idle(scenario, deadline) {
			let tested = 0;
			const evidence = [];
			for (const url of scenario.targets) {
				if (Date.now() >= deadline || stopped()) break;
				await progress(`Watching ${pathOf(url)} while idle (DOM changes and animations)`);
				const { page } = await openPage(url);
				try {
					await browser.settle(page, { quietMs: 800 }).catch(() => {});
					await browser.hideCursor?.(page);
					const result = await testIdle(page, { url, viewport: primary.name });
					addCandidates(result.candidates);
					evidence.push(...result.warnings);
					if (result.measured) {
						tested++;
						const m = result.measured;
						evidence.push(`${pathOf(url)}: ${m.mutations} DOM changes in ${m.seconds} s idle, ${m.infinite.length} infinite animation(s) (${m.infinite.filter(item => !item.visible).length} hidden), ${m.rafCalls} animation-frame requests.`);
					}
				} finally { await page.close().catch(() => {}); }
			}
			return { tested, evidence };
		},
		async reduced_motion(scenario) {
			const url = scenario.targets[0];
			const { page } = await openPage(url, { reducedMotion: 'reduce' });
			try { await page.waitForTimeout(600); addCandidates(await testReducedMotion(page, { url, viewport: primary.name })); }
			finally { await page.close().catch(() => {}); }
			return { tested: 1, evidence: [`Loaded ${pathOf(url)} with prefers-reduced-motion: reduce and measured running animations.`] };
		},
		async forms(scenario, deadline, opened) {
			let tested = 0, inconclusive;
			const evidence = [];
			for (const url of scenario.targets) {
				await progress(`Testing the form on ${pathOf(url)}`);
				const { page, log } = opened ?? await openPage(url);
				browser.setActivePage(page);
				try {
					// Inspect uploads on the original page, before validation changes the DOM.
					const uploads = await page.evaluate(() => [...document.querySelectorAll('input[type=file]')].map(input => ({ name: input.name || input.id || 'file', accept: input.accept, label: Boolean(input.labels?.length || input.getAttribute('aria-label')) }))).catch(() => []);
					const result = await testForms(page, { url, viewport: primary.name, browser, guard: scoped ? () => dialogProof(page) : undefined, blocked: () => browser.blocked(page).write_blocked, reload: () => browser.goto(page, url, log, { quietMs: 800 }).catch(() => {}), save });
					addCandidates(result.candidates);
					if (result.blocked) return result;
					evidence.push(...result.evidence);
					inconclusive ??= result.inconclusive;
					state.coverage.forms += result.tested;
					tested += result.tested;
					if (result.inventory.some(form => form.role === 'login')) state.coverage.loginForm = true;
					for (const upload of uploads.filter(item => !item.accept)) addCandidates([candidate({ detector: 'forms.upload_no_type_limit', category: 'forms', severity: 'low', confidence: 0.55, url, viewport: primary.name, title: `File input "${upload.name}" accepts any file type`, actual: 'The file input has no accept attribute, so users get no guidance and any file can be chosen.', expected: 'Upload inputs declare the accepted types (and the server enforces them).', steps: [`Open ${url}`, `Inspect the "${upload.name}" file input`], data: { key: `${url}|${upload.name}`, harness: 'QASE did not upload a file; server-side type checks were not tested.' } })]);
				} finally { await page.close().catch(() => {}); }
			}
			return { tested, inconclusive, evidence: [`Checked ${tested} form(s) on ${scenario.targets.map(pathOf).join(', ')} for client-side validation.`, ...evidence], notApplicable: tested ? undefined : 'No testable form fields.' };
		},
		async security_origin(scenario, deadline) {
			await progress('Checking headers, cookies and exposed files');
			addCandidates(await auditOrigin({ targetUrl: session.targetUrl, mainResponse, cookies, fetchImpl, deadline }));
			state.coverage.securityChecks += 24;
			return { tested: 24, evidence: ['Headers, cookies, CORS, transport, 13 exposed-file probes and security.txt checked.'] };
		},
		async injection(scenario, deadline) {
			let tested = 0;
			for (const url of scenario.targets) {
				if (Date.now() >= deadline || stopped()) break;
				await progress(`Probing ${pathOf(url)} for injection`);
				addCandidates(await probeInjection({ browser, profile: primary, url, params: pages.get(url)?.params ?? [], fetchImpl, deadline }));
				state.coverage.injectionUrls++;
				state.coverage.securityChecks += 4;
				tested++;
			}
			return { tested, evidence: [`Reflected/DOM XSS and SQL-error probes on ${scenario.targets.map(pathOf).join(', ')}.`] };
		},
		async redirects(scenario, deadline) {
			const authRoutes = await discoverAuthRoutes(origin, { fetchImpl }).catch(() => []);
			const targets = [...new Set([session.targetUrl, ...pageList().filter(url => /login|signin|sign-in|auth|logout|redirect|account/i.test(url)), ...authRoutes])].slice(0, 5);
			addCandidates(await probeRedirects({ urls: targets, fetchImpl, deadline }));
			state.coverage.securityChecks += targets.length;
			return { tested: targets.length, evidence: [`Open-redirect probes on ${targets.map(pathOf).join(', ')}.`] };
		},
		async links(scenario, deadline) {
			await progress(`Checking ${plural(links.size, 'link')}`);
			const result = await checkLinks({ links, origin, fetchImpl, deadline });
			addCandidates(result.candidates);
			state.coverage.linksChecked = result.checked;
			return { tested: result.checked, evidence: [`${result.checked} distinct links requested.`] };
		},
		/** Page-by-page: walk this page's own menus, tabs, panels and dialogs (not the shared chrome again). */
		async ui_map(scenario, deadline) {
			const url = scenario.targets[0];
			const stats = (state.uiWalk ??= {});
			const before = model.graph.views.length;
			const clicksBefore = stats.clicks ?? 0;
			const closesBefore = stats.dialogCloses ?? 0;
			const unconfirmedBefore = stats.unconfirmedClicks ?? 0;
			const views = await discoverViews({
				// Discovery clicks can change local storage (for example, a theme
				// toggle). Keep that state within this walk on public local runs.
				browser, open: target => openPage(target, { isolated: Boolean(publicBatch()) }), prepare: prepareView,
				starts: [url], inScope: browser.inScope, deadline, maxScreens: 1, memory: uiMemory,
				readOnlyPublic: Boolean(publicBatch()) && !state.allowWrites,
				reservedLinks: scoped?.tools.includes('navigation')
					? async page => (await page.evaluate(navigationSections, { inventory: true })).links
					: undefined,
				knownTemplates: new Set(model.pages().map(routeTemplate).filter(template => template !== routeTemplate(url))), progress, stats, knownPopupTexts: state.overlaysDismissed ?? [],
				onView: async view => {
					await activityLog.note(`Found ${view.kind} · ${view.label}`, view.appeared?.length ? `shows ${view.appeared.slice(0, 6).join(', ')}` : view.heading, { type: 'discovery', toolName: 'qa_discover', scenarioId: scenario.id });
					if (view.kind === 'route') {
						model.addTransition(view.from, view.url, `click "${view.label}"`);
						// A new screen joins the queue unopened; it is opened and tested completely when its turn comes.
						if (pageFrontier?.add(view.url, view.from)) { depthOf.set(view.url, 1); (state.reachedBy ??= {})[view.url] = { from: view.from, label: view.label }; }
					} else model.addView(view);
				}
			});
			state.coverage.uiViews = (state.coverage.uiViews ?? 0) + views.length;
			const clicks = Math.max(0, (stats.clicks ?? 0) - clicksBefore);
			const unconfirmed = (stats.unconfirmedClicks ?? 0) - unconfirmedBefore;
			state.coverage.interactions += clicks;
			const found = model.graph.views.length - before;
			const routes = views.filter(view => view.kind === 'route').length;
			const evidence = [`${plural(found, 'panel/tab/dialog')} found on ${pathOf(url)}${routes ? `, ${plural(routes, 'new screen')} queued` : ''}.`];
			if (clicks) evidence.push(`Page discovery recorded ${plural(clicks, 'click')}. Other checks may use the same controls.`);
			const closed = (stats.dialogCloses ?? 0) - closesBefore;
			if (closed) evidence.push(`Observed ${plural(closed, 'dialog')} close after dismissal.`);
			const inconclusive = unconfirmed ? `Could not confirm ${plural(unconfirmed, 'click')} during page discovery.` : undefined;
			return { tested: Math.max(1, views.length), evidence, inconclusive };
		},
		async explore(scenario, deadline) {
			// Keep enough reasoning calls for visual review, verification and the report.
			const reserve = reservedCalls();
			const left = settings.reasoner.maxCalls - baseModels.state.reasoner.calls;
			// JEV drives the actions and the reasoner is the brain (QASE_QA_DRIVER=jev, the default).
			const jevDrives = (settings.driver ?? 'jev') === 'jev' && Boolean(baseModels.jevActionsAvailable?.());
			// Models down for now (not out of budget): run this journey later, after the other checks.
			const modelsDown = !jevDrives && !baseModels.reasonerAvailable() && (baseModels.temporarilyDown?.('jev') || baseModels.temporarilyDown?.('reasoner'));
			if (modelsDown && !scenario.deferredForModels) return { defer: 'The AI models are not responding; this journey runs again at the end.' };
			if ((settings.driver ?? 'jev') === 'jev' && !jevDrives && !state.jevDriverNoted) {
				state.jevDriverNoted = true;
				// Precise reason: a mis-set reserve shows as configuration guidance, not a vague budget.
				const why = baseModels.jevActionsReason?.() ?? (baseModels.state.jev.enabled ? baseModels.state.jev.lastError ?? 'JEV action budget reached' : 'no JEV key configured');
				limitation('execute', baseModels.reasonerAvailable() ? `JEV could not drive the browser actions (${why}); the reasoning model drove them instead.` : `JEV could not drive the browser actions (${why}), and the reasoning model was unavailable too.`);
			}
			if (jevDrives) {
				router.decide('action', { reason: `JEV chooses every action in "${scenario.goal}"; the brain (${baseModels.reasonerAvailable() ? 'reasoner' : 'unavailable'}) reviews each new screen.` });
				if (!baseModels.reasonerAvailable() && !state.brainMissingNoted) {
					state.brainMissingNoted = true;
					limitation('execute', left > 0 && left <= reserve
						? 'Remaining reasoning calls were reserved for final verification and reporting. JEV continued without further screen reviews.'
						: 'The reasoning model (the brain) was unavailable, so JEV tested without screen reviews: fewer visual issues can be found.', true);
				}
			} else if (baseModels.state.reasoner.enabled && left <= reserve) {
				limitation('execute', `AI journey "${scenario.goal}" was not run: the reasoning-model call budget is nearly used (${baseModels.state.reasoner.calls}/${settings.reasoner.maxCalls}; raise QASE_QA_REASONER_CALLS for deeper runs).`, true);
				return { tested: 0, inconclusive: `Reasoning-model call budget reached (${baseModels.state.reasoner.calls}/${settings.reasoner.maxCalls}).` };
			}
			const choice = jevDrives ? { model: 'jev' } : router.decide('exploration');
			if (choice.model !== 'reasoner' && !jevDrives) {
				limitation('execute', baseModels.state.reasoner.enabled ? `AI journey "${scenario.goal}" was not run (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'unknown'}).` : 'AI journeys were skipped: no reasoning model is configured.');
				return { tested: 0, inconclusive: 'The reasoning model was unavailable for this journey.' };
			}
			const startUrl = scenario.start ? new URL(scenario.start, state.signedInUrl ?? session.targetUrl).href : state.signedInUrl ?? session.targetUrl;
			const pendingJourneys = plan.scenarios.filter(item => item.unit === 'explore' && item.state === 'pending').length + 1;
			const jevLeft = settings.jev.maxCalls - (settings.jev.triageReserve ?? 0) - baseModels.state.jev.calls;
			// The owner's own workflow gets the full step budget: it is what they asked to see working.
			const stepBudget = scenario.workflow ? options.exploreSteps : Math.max(8, Math.min(scenario.pageJourney ? options.pageJourneySteps : options.exploreSteps, Math.floor((jevDrives ? jevLeft : left - reserve) / pendingJourneys)));
			const writesBefore = blocked.writes;
			const result = await explore({ browser, profile: primary, startUrl: browser.inScope(startUrl) ? startUrl : session.targetUrl, models, knownIssues: state.candidates.map(item => item.title).slice(0, 40), maxSteps: stepBudget, deadline, signal,
				blockedWrites: () => blocked.writes, save, signedIn: Boolean(state.signedIn), pages: pageList().map(pathOf), goal: scenario.workflow ? workflowInstructions(scenario.goal, { allowWrites: state.allowWrites === true }) : scenario.goal,
				exercised, untested: untestedAreas(scenario.pageJourney ? scenario.page : undefined),
				focus: session.testCaseSnapshot?.title ?? session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500),
				onStep: step => {
					state.coverage.exploration = (state.coverage.exploration ?? 0) + 1;
					// Who did it: JEV (an action), the brain (a screen review) or the reasoner explorer.
					const actor = step.by === 'jev' ? 'JEV' : step.by === 'brain' ? 'Brain' : 'AI tester';
					void progress(`${actor}: ${step.name === 'brain' ? 'reviewing the screen' : step.name}${step.args?.url ? ` ${pathOf(step.args.url)}` : ''} on ${pathOf(step.url)}`);
					const [action, outcome] = String(step.line ?? step.name).replace(/^\d+\.\s*/, '').replace(/^Brain · /, '').split(' → ');
					// The step shows what it pressed, what it expected, what happened, and its reasoning.
					const detail = [(outcome ?? '').replace(/ @ .*$/, ''), step.thought ? `${step.by === 'brain' ? 'Review' : step.by === 'jev' ? 'Following' : 'Reasoning'}: ${step.thought}` : ''].filter(Boolean).join('\n');
					void activityLog.note(`${actor} · ${action.slice(0, 180)}`, redact(session.id, detail), { type: 'agent_step', toolName: `qa_explore_${step.name}`, scenarioId: scenario.id, status: /failed|no longer exists|Refused/.test(outcome ?? '') ? 'failed' : 'done' });
				} });
			addCandidates(result.candidates);
			// Pages the journey reached that the crawl never saw join the graph (and get audited).
			for (const url of result.summary.visited ?? []) {
				const normalized = normalizeUrl(url, session.targetUrl);
				if (!normalized || !browser.inScope(normalized) || model.page(normalized) || model.hasTemplate(normalized) || isLoginUrl(normalized)) continue;
				// Page by page: it waits in the queue and is tested completely when its turn comes.
				if (options.order === 'page' && pageFrontier) pageFrontier.add(normalized);
				else model.addPage(normalized, { discoveredBy: 'explore', audited: false, depth: 1, auth: state.signedIn ? 'signed-in' : 'public' });
			}
			exploreSummaries.push(result.summary.summary);
			// The step-by-step trail is kept so a run can be reviewed (and the agent improved) afterwards.
			scenario.trail = (result.summary.trail ?? []).slice(-60).map(step => redact(session.id, step));
			state.exercised = [...exercised].filter(Boolean).slice(-300);
			state.coverage.explorationSummary = exploreSummaries.filter(Boolean).join(' ').slice(0, 1500);
			const evidence = [`${result.summary.steps} step(s); ${result.summary.finished ? 'the model finished the journey' : 'stopped by its step/time limit'}${result.summary.loopWarnings ? `; ${result.summary.loopWarnings} loop warning(s)${result.summary.loopStopped ? ', ended for looping' : ''}` : ''}.`];
			if (result.summary.driver === 'jev') evidence.push(`JEV chose every action (${result.summary.jevDecisions} decision${result.summary.jevDecisions === 1 ? '' : 's'}); the brain reviewed ${result.summary.brainReviews} screen${result.summary.brainReviews === 1 ? '' : 's'}.`);
			if (result.summary.jevFallback) {
				evidence.push(`JEV stopped mid-journey (${result.summary.jevFallback}); the reasoning model drove the remaining steps.`);
				limitation('execute', `In "${scenario.goal}", JEV stopped driving (${result.summary.jevFallback}) and the reasoning model took over the remaining steps.`);
			}
			if (result.summary.summary) evidence.push(`Model summary (not used as completion evidence): ${result.summary.summary.slice(0, 300)}`);
			if (scenario.workflow) {
				// Judge the owner's workflow end to end: reload where it ended and check the result is still there.
				const visited = [...(result.summary.visited ?? [])];
				const endUrl = visited.at(-1) ?? startUrl;
				await progress('Checking your workflow after a reload');
				const verdict = result.summary.steps ? await verifyWorkflow({ goal: scenario.goal, trail: scenario.trail, url: endUrl, openPage, models, save, signal }).catch(() => undefined) : undefined;
				const outcome = workflowOutcome({ goal: scenario.goal, steps: result.summary.steps, verdict, blockedWrites: blocked.writes - writesBefore, allowWrites: state.allowWrites === true, savesData: savesData(scenario.goal) });
				if (outcome.candidates?.length) addCandidates(outcome.candidates);
				scenario.workflowVerdict = verdict ? { completed: verdict.completed, persisted: verdict.persisted, url: verdict.url, artifactId: verdict.artifactId } : undefined;
				if (verdict?.artifactId) scenario.artifactId = verdict.artifactId;
				return { ...outcome, evidence: [...outcome.evidence, ...evidence.slice(1)] };
			}
			if (!result.summary.steps) return { tested: 0, evidence, inconclusive: baseModels.reasonerAvailable() ? 'The journey ran out of time before its first step.' : `The reasoning model was unavailable (${baseModels.state.reasoner.lastError ?? `call budget ${baseModels.state.reasoner.calls}/${settings.reasoner.maxCalls} reached`}).` };
			return { tested: result.summary.steps, evidence };
		},
		async visual(scenario, deadline) {
			finalReview = true;
			const choice = router.decide('vision');
			if (choice.model !== 'reasoner' || !baseModels.visionAvailable()) {
				if (baseModels.state.reasoner.enabled) limitation('execute', `AI visual review was unavailable (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'budget reached'}).`);
				return { tested: 0, inconclusive: baseModels.state.reasoner.enabled ? 'The reasoning model was unavailable for visual review.' : 'No reasoning model is configured, so screenshots were not reviewed.' };
			}
			await progress(`Reviewing ${plural(shots.length, 'screenshot')} and ${plural(filmstrips.length, 'animation filmstrip')}`);
			const result = await reviewVisuals({ models, shots, filmstrips, save, signal, deadline, maxCalls: options.visualShots + 4, known: state.candidates.map(item => item.title) });
			addCandidates(result.candidates);
			state.coverage.visualReviews = result.calls;
			return { tested: result.calls, evidence: [`${result.calls} screenshot/filmstrip review(s) (${shots.length} screenshots, ${filmstrips.length} filmstrips).`], inconclusive: result.calls ? undefined : 'No review call succeeded.' };
		}
	};
	for (const [unit, executor] of Object.entries(EXECUTORS)) {
		units[unit] ??= async (scenario, deadline) => {
			const result = await executor(executorContext(deadline), scenario, { auditPage });
			addCandidates(result.candidates);
			return result;
		};
	}

	/** Runs one scenario and records its outcome. */
	function runScenario(scenario, deadline, executor) {
		scenario.state = 'running';
		return scenarioContext.run(scenario.id, () => runScenarioNow(scenario, deadline, executor));
	}
	async function runScenarioNow(scenario, deadline, executor) {
		scenario.startedAt = Date.now();
		const activityId = await activityLog.start(scenario.title, { scenarioId: scenario.id, category: scenario.unit, toolName: `qa_${scenario.unit}` });
		scenario.activityId = activityId;
		const addedSoFar = () => state.candidates.filter(item => item.scenarioId === scenario.id).length;
		await syncTodos();
		await persist({ checkpoint: true });
		try {
			const unit = executor ?? units[scenario.unit];
			if (!unit) { scenario.state = 'unsupported'; scenario.reason = `No executor for "${scenario.unit}".`; return; }
			const dialog = scenario.standardCheck && dialogProofs.get(scenario.page ?? scenario.targets?.[0] ?? session.targetUrl);
			const result = dialog || (await unit(scenario, deadline) ?? {});
			if (result.artifactId) scenario.artifactId = result.artifactId;
			if (result.defer && !stopped()) {
				// Back of the queue: it runs after the remaining checks, when the model may be back.
				scenario.state = 'pending';
				scenario.deferredForModels = true;
				scenario.phase = 'site';
				scenario.reason = result.defer;
				return;
			}
			scenario.tested = result.tested ?? 0;
			scenario.evidence = scenarioEvidence(scenario.unit, result.evidence, options.triggersPerPage, text => redact(session.id, text));
			const added = addedSoFar();
			scenario.candidates = added;
			if (stopped()) { scenario.state = added || scenario.tested ? (added ? 'failed' : 'passed') : 'not_executed'; scenario.reason = scenario.state === 'not_executed' ? 'Stopped by the owner.' : undefined; }
			else if (result.notApplicable && !added) { scenario.state = 'not_applicable'; scenario.reason = result.notApplicable; }
			else if (result.inconclusive && !added) { scenario.state = 'inconclusive'; scenario.reason = result.inconclusive; }
			else if (result.blocked && !added) { scenario.state = 'blocked'; scenario.reason = result.blocked; }
			else if (!scenario.tested && !added) { scenario.state = Date.now() >= deadline ? 'not_executed' : 'inconclusive'; scenario.reason = Date.now() >= deadline ? 'Its time slice ended before anything was tested.' : 'The executor ran but had nothing it could test.'; }
			else { scenario.state = added ? 'failed' : 'passed'; scenario.reason = added ? `${plural(added, 'possible issue')} pending verification.` : undefined; }
		} catch (error) {
			if (error.dialog) {
				scenario.state = 'blocked';
				scenario.reason = error.dialog.blocked;
				scenario.artifactId = error.dialog.artifactId;
				scenario.evidence = error.dialog.evidence;
			} else if (stopped()) { scenario.state = 'not_executed'; scenario.reason = 'Stopped by the owner.'; }
			else {
				scenario.state = 'inconclusive';
				scenario.reason = `The executor failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`;
				console.warn(`[qa-engine] scenario ${scenario.id} failed:`, error?.message);
			}
		} finally {
			await sayOutages();
			if (scenario.state === 'pending') {
				await activityLog.end(scenario.activityId, 'blocked', `Deferred · ${scenario.reason}`, { outcome: 'deferred' });
				return;
			}
			scenario.endedAt = Date.now();
			const crashed = scenario.state === 'inconclusive' && /executor failed/.test(scenario.reason ?? '');
			await activityLog.end(scenario.activityId, crashed ? 'failed' : ACTIVITY_STATUS[scenario.state] ?? 'done',
				scenario.state === 'passed' ? `Passed · ${scenario.tested ?? 0} checked` : scenario.state === 'failed' ? `${plural(scenario.candidates ?? 0, 'possible issue')} → verification` : `${scenario.state.replace(/_/g, ' ')}${scenario.reason ? ` · ${scenario.reason}` : ''}`,
				{ outcome: scenario.state });
			state.coverage.scenarios = plan.scenarios.filter(item => !['pending', 'running'].includes(item.state)).length;
		}
	}

	try {
		await runStore.setStatus(session, 'running', 'Testing the site');
		browser = await createQaBrowser({
			session, allowWrites: !scoped && state.allowWrites === true, env,
			limitPageLoads: publicBatch,
			onScreenMismatch: ({ viewport, screen }) => limitation('observe',
				`The browser reported a ${screen.width}×${screen.height} screen for the ${viewport.width}×${viewport.height} emulated viewport. Checks that depend on screen dimensions may differ on the selected device.`),
			publishFrame: frame => { try { runStore.publish?.(session, 'frame', { frame }); } catch { /* live view is best effort */ } },
			onBlocked: event => {
				if (event.kind === 'write_blocked') blocked.writes++;
				else blocked.offsite++;
				if (blocked.samples.length < 20) blocked.samples.push(event);
			}
		});
		if (record) record.bridge = { getLastFrame: () => browser?.getLastFrame(), stopFrames: () => browser?.stopFrames() };
		fetchImpl = browser.guardedFetch(fetchImpl);
		if (!await browser.policyAllows(session.targetUrl, true)) throw Object.assign(new Error('The target is blocked by the browser safety policy (private or reserved network address). Allow it with QASE_BROWSER_ALLOWED_PRIVATE_HOSTS for an authorized internal target.'), { policyBlocked: true });
		// Firefox tab startup competes with the page being measured. Keep
		// the same checks and viewport list with fewer simultaneous loads.
		if (browser.engine === 'firefox' && publicBatch()) publicSlots = Math.min(publicSlots, 5);
		browser.startFrames();
		session.runtimeFacts = { ...(session.runtimeFacts ?? {}), ...await browser.observeRuntime(primary) };
		// The browser that ran must be the one selected; any gap is reported, never hidden.
		const runtimeIdentity = checkRuntimeIdentity(session.environmentSnapshot, session.runtimeFacts);
		if (!runtimeIdentity.ok) limitation('observe', runtimeIdentity.note);
		if (session.runtimeFacts.brandedBinary?.fallbackUsed) limitation('observe', `The installed ${session.environmentSnapshot?.browser ?? 'browser'} failed to start (${session.runtimeFacts.brandedBinary.error}); the run used the bundled ${browser.engine} engine instead.`);
		state.coverage.engine = `${browser.engine} ${browser.version}`;
		// Vision self-check: prove the reasoning model reads images before relying on screenshots.
		if (!scoped && baseModels.reasonerAvailable() && baseModels.state.reasoner.visionOk === undefined && settings.reasoner.vision) {
			const [fixedDigit, fixedColour] = String(env.QASE_QA_VISION_PROBE ?? '').split(':'); // tests only
			const secret = { digit: fixedDigit || String(2 + Math.floor(Math.random() * 7)), colour: fixedColour || ['red', 'blue', 'green'][Math.floor(Math.random() * 3)] };
			const probe = await browser.openPage(primary, { isolated: true }).catch(() => undefined);
			let image;
			if (probe) {
				await probe.page.setContent(`<body style="margin:0;background:${secret.colour};display:grid;place-items:center;height:100vh"><div style="font:700 280px/1 sans-serif;color:white">${secret.digit}</div></body>`).catch(() => {});
				image = await probe.page.screenshot({ type: 'jpeg', quality: 70 }).catch(() => undefined);
				await probe.page.close().catch(() => {});
			}
			const started = Date.now();
			const answer = image ? await models.chat([{ role: 'user', content: [{ type: 'text', text: 'Vision check. Reply with JSON only: {"digit":"…","background":"…"} for the large digit and the background colour in this image.' }, { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } }] }], { maxTokens: 60, purpose: 'vision' }) : undefined;
			const text = String(answer?.text ?? '').toLowerCase();
			baseModels.state.reasoner.visionOk = Boolean(answer) ? text.includes(secret.digit) && text.includes(secret.colour) : undefined;
			state.vision = { checked: Boolean(answer), ok: baseModels.state.reasoner.visionOk ?? false, latencyMs: Date.now() - started, model: baseModels.state.reasoner.model };
			if (answer && !baseModels.state.reasoner.visionOk) limitation('observe', `The reasoning model (${baseModels.state.reasoner.model}) failed the vision self-check (could not read a test image), so screenshots were not used for reasoning; visual review relied on DOM checks only.`, true);
		}
		const browserName = runtimeName(session.environmentSnapshot, browser);
		await say(`I'm opening **${host}** in ${browserName} on ${primary.label} to see what the app is before I plan anything.`, { id: `qa-hello-${state.startedAt}` });
		if (recovered.length) await say(`Resumed after an interruption: ${recovered.map(item => `${item.id} → ${item.state === 'pending' ? 're-queued (read-only)' : 'inconclusive (not replayed)'}`).join('; ')}.`, { id: `qa-recovered-${Date.now()}` });

		/** Follows up to two sign-in links; returns where a real sign-in form was found, or why not. */
		async function confirmSignIn(links, from) {
			const site = siteOf(from);
			let elsewhere;
			for (const link of links.slice(0, 2)) {
				let opened;
				try {
					opened = await openPage(link, { noReauth: true });
					const landed = opened.page.url();
					if (siteOf(landed) !== site) { elsewhere ??= { url: landed, host: hostOf(landed) }; continue; }
					const form = await hasLoginForm(opened.page) || (await detectAuth(opened.page)).identifierStep;
					if (form) return { url: normalizeUrl(landed, from) ?? landed, form: true, link };
				} catch { /* an unreachable link is not a sign-in */ } finally { await opened?.page.close().catch(() => {}); }
			}
			return { form: false, link: links[0], elsewhere };
		}

		// Stage A. Observe — before any plan exists.
		await stage('observe', async () => {
			let attempt = 0;
			let lastError;
			while (attempt++ < 3 && !stopped()) {
				try {
					const { page, log } = await openPage(session.targetUrl, { noReauth: true });
					mainResponse = log.mainResponse;
					cookies = await page.context().cookies();
					const finalUrl = normalizeUrl(page.url(), session.targetUrl) ?? session.targetUrl;
					const features = await observeFeatures(page);
					const auth = await detectAuth(page);
					const passwordWall = await hasLoginForm(page);
					const aria = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '');
					const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
					const artifactId = await save(shot, `First look at ${pathOf(finalUrl)}`);
					state.loadMs = await page.evaluate(() => Math.round(performance.getEntriesByType('navigation')[0]?.loadEventEnd || 0)).catch(() => 0);
					state.loginWall = passwordWall || auth.identifierStep;
					await page.close().catch(() => {});
					// A "Log in" link is only a sign-in when it leads to a real sign-in form on this site:
					// follow it before asking for an account (a link to another product's login is not this site's).
					const signIn = state.loginWall ? { url: finalUrl, form: true } : (!scoped || scoped.standard) && auth.loginLinks.length ? await confirmSignIn(auth.loginLinks, finalUrl) : undefined;
					state.signInCheck = signIn;
					if (state.loginWall) state.loginUrl = finalUrl;
					else if (signIn?.form) state.loginUrl = signIn.url;
					model.setAuth({ detected: Boolean(state.loginWall || signIn?.form || auth.sso.length || session.qaAuth?.authorized), passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: signIn?.form ? auth.loginLinks : [], sso: auth.sso, challenge: auth.challenge, loginUrl: state.loginUrl });
					model.addPage(finalUrl, { status: mainResponse?.status, title: features.title, heading: features.heading, features, login: state.loginWall, discoveredBy: 'observe', depth: 0, audited: false, auth: 'public' });
					state.observation = {
						at: Date.now(), url: finalUrl, status: mainResponse?.status, title: features.title, heading: features.heading,
						features: Object.fromEntries(Object.entries(features).filter(([key, value]) => typeof value === 'number' && value > 0 && !['links', 'controls', 'headings'].includes(key))),
						links: features.links, controls: features.controls, auth: { passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: auth.loginLinks.map(pathOf), sso: auth.sso, challenge: auth.challenge },
						ariaLines: aria ? aria.split('\n').length : 0, ariaExcerpt: aria ? redact(session.id, aria.slice(0, 1200)) : undefined,
						console: log.console.length, pageErrors: log.pageErrors.length, failedRequests: log.failedRequests.length, requests: log.responses.length, screenshot: artifactId
					};
					loaded = Boolean(mainResponse) && mainResponse.status < 500;
					break;
				} catch (error) { lastError = error; await new Promise(resolve => setTimeout(resolve, 2000 * attempt)); }
			}
			state.loaded = loaded;
			if (!loaded) throw Object.assign(new Error(lastError ? `The site could not be loaded: ${String(lastError.message).split('\n')[0]}` : `The site responded with HTTP ${mainResponse?.status}.`), { expected: true });
			state.mainResponse = { status: mainResponse.status, headers: mainResponse.headers };
			return `HTTP ${mainResponse.status}`;
		}, () => {
			const obs = state.observation ?? {};
			const seen = Object.keys(obs.features ?? {}).filter(key => !['external_links', 'third_party', 'navigation'].includes(key));
			const auth = obs.auth ?? {};
			return `It's up (HTTP ${obs.status}${state.loadMs ? `, ${(state.loadMs / 1000).toFixed(1)} s` : ''}): "${obs.heading || obs.title || pathOf(obs.url)}" with ${plural(obs.controls ?? 0, 'control')}${seen.length ? ` and ${seen.join(', ')}` : ''}. ${auth.passwordForm ? 'The start page is a sign-in screen.' : auth.identifierStep ? 'The start page asks for a username first (two-step sign-in).' : signInSentence(state.signInCheck, auth)}`;
		});
		mainResponse ??= state.mainResponse;
		if (!loaded) throw Object.assign(new Error('target_unreachable'), { expected: true });

		// Stage B. Authenticate when sign-in exists (or an account was supplied). Re-done on resume:
		// browser sessions are not persisted.
		if (state.phases.signin?.status === 'done' && session.qaAuth?.authorized) state.phases.signin = undefined;
		if (session.qaAuth?.authorized || model.graph.auth.detected) await accountStep();
		else if (!state.phases.signin) state.phases.signin = { status: 'pending' };

		// Stage C. Discover: public pages signed out, then the signed-in area.
		await stage('discover', async deadline => {
			state.visited = [];
			pages.clear();
			const share = state.signedIn ? 0.45 : 1;
			const publicDeadline = Date.now() + (deadline - Date.now()) * share;
			// Page by page: no up-front map. Only the start page is opened now; every
			// other page is found through the links of the pages tested before it.
			const firstPages = options.order === 'page' ? 1 : state.signedIn ? Math.ceil(options.maxPages / 2) : options.maxPages;
			await crawlPass(publicDeadline, [session.targetUrl], { maxPages: firstPages, discoveredBy: 'crawl', anonymous: Boolean(state.signedIn) });
			// A sign-in form found only while crawling: ask now (once), then map the signed-in area.
			if (!state.signedIn && state.coverage.loginForm && !['done', 'skipped'].includes(state.phases.signin?.status)) {
				model.setAuth({ detected: true });
				await accountStep();
			}
			if (state.signedIn && !stopped()) {
				const before = pages.size;
				state.visited = state.visited.filter(url => pages.has(url));
				await crawlPass(deadline, [state.signedInUrl, session.targetUrl].filter(Boolean), { maxPages: pages.size + (options.order === 'page' ? 1 : Math.max(4, Math.ceil(options.maxPages / 2))), discoveredBy: 'signed-in' });
				state.coverage.signedInPages = pages.size - before;
			}
			// Walk the UI itself: sidebars, tabs and menus that navigate without links.
			// (Page-by-page runs walk each page's UI when that page's turn comes: ui_map.)
			if (options.order !== 'page' && !stopped() && Date.now() < deadline) {
				const starts = model.ranked(session.targetUrl, state.signedInUrl).filter(url => !model.page(url)?.login && (state.signedIn ? model.page(url)?.auth !== 'public' || url === state.signedInUrl : true)).slice(0, 4);
				const discovered = await discoverViews({
					browser, open: url => openPage(url), prepare: prepareView, starts: starts.length ? starts : [state.signedInUrl ?? session.targetUrl], inScope: browser.inScope, deadline, maxScreens: options.uiScreens,
					knownTemplates: new Set(model.pages().map(routeTemplate)), progress, stats: (state.uiWalk ??= {}), knownPopupTexts: state.overlaysDismissed ?? [],
					onView: async view => {
						await activityLog.note(`Found ${view.kind} · ${view.label}`, view.appeared?.length ? `shows ${view.appeared.slice(0, 6).join(', ')}` : view.heading, { type: 'discovery', toolName: 'qa_discover' });
						if (view.kind === 'route') {
							model.addTransition(view.from, view.url, `click "${view.label}"`);
							await auditInto(view.url, { discoveredBy: state.signedIn ? 'signed-in' : 'crawl', depth: 1, from: view.from });
							if (model.page(view.url)) model.page(view.url).via = { from: view.from, label: view.label };
						} else model.addView(view);
					}
				}).catch(error => { console.warn('[qa-engine] UI walk failed:', error?.message); return []; });
				state.coverage.uiViews = discovered.length;
			}
			const stats = model.stats();
			return `${plural(stats.screens, 'screen')} mapped${stats.views ? `, ${plural(stats.views, 'panel')}` : ''}${stats.protected ? `, ${stats.protected} signed-in only` : ''}`;
		}, () => {
			const stats = model.stats();
			const features = Object.keys(stats.features).filter(key => !['external_links', 'third_party', 'navigation', 'headings'].includes(key));
			const views = model.graph.views.slice(0, 8).map(view => view.label);
			if (scoped) return 'JEV will select from the requested checks available on each page. The browser will record the outcome of each action.';
			if (options.order === 'page') return `I'll test one page at a time, starting with ${pathOf(state.signedInUrl ?? session.targetUrl)}: everything on it first, then the next page from its links, most important first.${features.length ? ` This page has: ${features.join(', ')}.` : ''}`;
			return `I mapped ${plural(stats.screens, 'screen')}${state.coverage.signedInPages ? ' including the signed-in area' : ''}${stats.views ? ` and ${plural(stats.views, 'panel/tab/dialog')} reached by clicking (${views.join(', ')}${stats.views > 8 ? '…' : ''})` : ''}. Features: ${features.join(', ') || 'basic pages only'}.`;
		});
		if (state.phases.signin?.status === 'pending') {
			state.phases.signin = { status: 'skipped', detail: model.graph.auth.detected ? 'Public pages only' : 'No sign-in found' };
			if (!model.graph.auth.detected) model.setAuth({ detected: false });
		}

		if (scoped && !pageFrontier) {
			pageFrontier = createFrontier({ start: session.targetUrl, inScope: browser.inScope, maxPages: options.maxPages });
			pageFrontier.restore(state.visited);
			for (const url of state.navigationSeen ?? []) pageFrontier.add(url);
		}
		// Stage D. Plan from observation: graph × capability registry, plus reasoner journeys.
		await stage('plan', async deadline => {
			if (plan.scenarios.length) return `${plan.scenarios.length} scenarios (resumed plan)`;
			const derived = deriveScenarios();
			if (scoped) {
				if (!scoped.tools.length) limitation('plan', 'The selected tests and coverage do not overlap. No browser actions are permitted.', true);
				if (derived.length > options.maxScenarios) limitation('plan', 'The check limit left some discovered checks outside the plan.', true);
				revisePlan(plan, derived.slice(0, options.maxScenarios), { trigger: 'Page tools selected at launch' });
				if (scoped.standard && !plan.toolPriority) {
					const timeout = AbortSignal.timeout(Math.max(1, Math.min(45000, Math.ceil(deadline - Date.now()))));
					plan.toolPriority = await prioritizePageTools(plan.scenarios, models, signal ? AbortSignal.any([signal, timeout]) : timeout);
					const { source, order, reason } = plan.toolPriority;
					if (source === 'deterministic' && baseModels.state.reasoner.enabled && order.length) {
						limitation('plan', 'The reasoning model did not supply a usable plan. QASE kept the original check order.');
					}
					await sayOutages();
					await activityLog.note('Page tool priority', [source, order.join(' → '), reason].filter(Boolean).join(' · '), { toolName: 'qa_plan' });
				}
				return plan.scenarios.length + ' scoped checks';
			}
			const choice = router.decide('planning');
			let journeys = [];
			// Page by page, only the first page is known now: journeys across pages are
			// planned once every page has been tested (planCrossPageJourneys).
			if (choice.model === 'reasoner' && options.order !== 'page') {
				const proposal = await proposeJourneys({ models, model, focus: session.testCaseSnapshot?.title ?? session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500), signal, max: options.journeys });
				// Page-by-page: the proposed journeys cross pages, so they run after every page was tested.
				journeys = proposal.journeys.map(item => ({ ...item, origin: 'reasoner', ...(options.order === 'page' ? { phase: 'site' } : {}) }));
			}
			if (!journeys.length && baseModels.reasonerAvailable() && options.order !== 'page') journeys = [{ ...fallbackJourney(model), origin: 'deterministic' }];
			if (!journeys.length && !(options.order === 'page' && baseModels.reasonerAvailable())) {
				router.record({ task: 'planning', model: 'deterministic', reason: 'No reasoning model: journeys were not planned; every other scenario comes from the graph.', fallback: true });
				limitation('plan', baseModels.state.reasoner.enabled ? `AI exploratory testing was unavailable (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'no response'}); user journeys were not planned.` : 'AI exploratory testing was skipped: no reasoning model is configured, so user journeys were not planned.');
			}
			revisePlan(plan, derived.slice(0, options.maxScenarios), { trigger: `Initial plan from observing ${plural(model.stats().pages, 'page')}`, journeys });
			// The owner's own workflow ("What should work?") runs before every other check.
			const workflow = requestedWorkflow(session);
			if (workflow && !plan.scenarios.some(item => item.workflow)) {
				plan.scenarios.unshift({ ...workflowScenario(workflow), ...(state.signedIn && state.signedInUrl ? { start: state.signedInUrl } : {}) });
				if (savesData(workflow) && !state.allowWrites) limitation('plan', 'Your workflow saves data, but "Allow test data writes" is off: QASE follows it up to the final save and cannot confirm that saving works.');
			}
			return `${plan.scenarios.length} scenarios`;
		}, () => {
			const units = {};
			for (const item of plan.scenarios) units[item.unit] = (units[item.unit] ?? 0) + 1;
			const journeys = plan.scenarios.filter(item => item.unit === 'explore');
			return `Plan: ${plural(plan.scenarios.length, 'scenario')} built from what I found${journeys.length ? `, including ${plural(journeys.length, 'user journey')} (${journeys.map(item => item.goal).slice(0, 2).join('; ')})` : ''}. It will change as I learn more.`;
		});

		// Stage E. Execute with continuous replanning.
		await stage('execute', async deadline => {
			let processed = 0;
			const freeLinkSlots = () => publicBatch() && !state.allowWrites ? Math.min(browser.engine === 'firefox' ? 3 : 5, publicSlots) : 0;
			const drainLinks = async (parallel, takeMore, capacity) => {
				const total = processed + navigationJobs.reduce((n, job) => n + job.pending.length, 0);
				if (total === processed) return;
				const left = Math.max(0, deadline - Date.now());
				const canReview = settings.reasoner.enabled && settings.reasoner.maxCalls - baseModels.state.reasoner.calls >= 3;
				const reserve = !canReview ? 0 : browser.engine === 'firefox' && publicBatch()
					? navigationReviewMs(left) : Math.min(30000, left * 0.12);
				await finishNavigation({
					jobs: navigationJobs, session, browser, signal, parallel, takeMore, capacity, deadline: deadline - reserve,
					async update({ check, selection, profile }, result, latest) {
						for (const url of latest.discoveredUrls ?? []) model.addTransition(check.page, url, 'click ' + latest.label);
						updateNavigation({ check, selection, profile }, result);
						const count = ++processed;
						if (count % 10 === 0) await persist({ checkpoint: true });
						await progress(`Navigation · ${count} of ${total} queued controls checked`);
					}
				});
			};
			let scenario;
			let ran = 0;
			while (!stopped()) {
				if (options.order === 'page') {
					await openNextPage(deadline);
					if (!plan.scenarios.some(item => item.state === 'pending' && (item.phase === 'page' || item.phase === 'site_first'))) await planCrossPageJourneys(deadline);
				}
				if (!(scenario = nextScenario(plan))) break;
				if (!scoped && scenario.phase === 'page' && options.parallel === 1 && scenario.unit !== 'page_audit') {
					const waiting = plan.scenarios.filter(item => item.phase === 'page' && item.page === scenario.page && item.state === 'pending');
					scenario = executionQueue(waiting).find(item => ['forms', 'search', 'interactions'].includes(item.unit)) ?? scenario;
				}
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				// Rough cost of each check, used to share time fairly.
				const weightOf = item => UNIT_WEIGHT[item.unit] ?? 1;
				let slice;
				if (scenario.phase === 'page') {
					// Page testing has a fixed share of the run, so site-wide checks and
					// cross-page journeys always get theirs, however many pages there are.
					plan.pagePhaseEnd ??= Date.now() + remaining * (plan.scenarios.some(item => item.phase !== 'page' && item.state === 'pending') ? options.pageShare : 1);
					if (plan.currentPage !== scenario.page && Date.now() >= plan.pagePhaseEnd) {
						const left = plan.scenarios.filter(item => item.phase === 'page' && item.state === 'pending');
						const pagesLeft = [...new Set(left.map(item => item.page))];
						for (const item of left) { item.state = 'not_executed'; item.reason = 'Page-by-page testing used its share of the run; the site-wide checks and cross-page journeys ran instead.'; }
						limitation('execute', `${plural(pagesLeft.length, 'page')} (${pagesLeft.slice(0, 4).map(pathOf).join(', ')}${pagesLeft.length > 4 ? '…' : ''}) were not tested page by page: the page testing time was used up. Raise QASE_QA_MAX_MINUTES or lower QASE_QA_MAX_PAGES to cover them.`);
						await persist({ checkpoint: true });
						continue;
					}
					// A new page: give it its share of the page-by-page time, then test it completely.
					if (plan.currentPage !== scenario.page) {
						plan.currentPage = scenario.page;
						// Its share follows how much it has to test: a page with forms, menus and a journey gets more than a plain one.
						const pagePending = plan.scenarios.filter(item => item.phase === 'page' && item.state === 'pending');
						const mine = pagePending.filter(item => item.page === scenario.page).reduce((sum, item) => sum + weightOf(item), 0);
						const all = pagePending.reduce((sum, item) => sum + weightOf(item), 0) || 1;
						// Pages not opened yet are still to come: count them (up to the page limit) as
						// pages like this one, so the first page cannot take the whole page phase.
						const toCome = Math.max(0, Math.min(pageFrontier?.pending ?? 0, options.maxPages - pages.size));
						// A page is tested completely or not at all: it gets at least PAGE_MIN_MS
						// (more for the first page), so fewer pages are covered rather than all half-done.
						const now = Date.now();
						plan.pageDeadline = pageDeadline({ now, end: Math.min(plan.pagePhaseEnd, deadline), first: !plan.pagesStarted,
							checks: pagePending.filter(item => item.page === scenario.page), parallel: options.parallel,
							remainingPages: new Set(pagePending.map(item => item.page)).size - 1 + toCome,
							share: (plan.pagePhaseEnd - now) * mine / (all + mine * toCome) });
						// Keep a usable final page slice when its discovery consumed
						// most of the default share. The link workers keep running.
						if (!env.QASE_QA_PAGE_SHARE && publicBatch() && browser.engine === 'firefox'
							&& pages.size >= options.maxPages && !state.allowWrites
							&& pagePending.every(item => item.page === scenario.page)) {
							plan.pageDeadline = Math.max(plan.pageDeadline, Math.min(now + 85_000,
								plan.pagePhaseEnd + 35_000, deadline - 150_000));
						}
						plan.pagesStarted = (plan.pagesStarted ?? 0) + 1;
						await activityLog.note(`Page ${plan.pagesStarted} · ${pathOf(scenario.page)}`, `Testing this page completely (${Math.round((plan.pageDeadline - Date.now()) / 1000)}s), then the next.`, { type: 'plan', toolName: 'qa_page' });
					}
					const samePage = plan.scenarios.filter(item => item.page === scenario.page && item.state === 'pending');
					const pageLeft = plan.pageDeadline - Date.now();
					if (pageLeft <= 0) {
						// Only a still-pending, read-only selection may use spare page
						// time. An interrupted dispatch already has a terminal outcome.
						const mobile = samePage.find(item => item.phase === 'page' && item.scoped && item.profile === 'mobile'
							&& !item.sideEffects && (item.unit === 'layout' || item.unit === 'scroll'));
						const remainingPageTime = Math.min(plan.pagePhaseEnd, deadline) - Date.now();
						if (publicBatch() && browser.engine === 'firefox' && mobile && remainingPageTime > QUICK_GRACE_MS * 2
							&& !plan.mobileGrace?.includes(scenario.page)) {
							(plan.mobileGrace ??= []).push(scenario.page);
							plan.pageDeadline = Date.now() + QUICK_GRACE_MS;
							ran += await runScopedCheck(mobile, plan.pageDeadline);
							continue;
						}
						// Quick checks still waiting get a short grace while the run has time left, instead of becoming gaps.
						const quick = samePage.filter(item => QUICK_UNITS.has(item.unit) && (!scoped || item.standardCheck));
						if (quick.length && plan.pagePhaseEnd - Date.now() > QUICK_GRACE_MS && deadline - Date.now() > QUICK_GRACE_MS * 2 && !plan.graced?.has(scenario.page)) {
							(plan.graced ??= new Set()).add(scenario.page);
							await progress(`Page ${plan.pagesStarted} · ${pathOf(scenario.page)}: finishing ${plural(quick.length, 'quick check')}`);
							ran += await runSideBySide(quick, Math.min(deadline, Date.now() + QUICK_GRACE_MS));
							continue;
						}
						for (const item of samePage) { item.state = 'not_executed'; item.reason = `Page time share used up; moved on to the next page.`; }
						limitation('execute', `${pathOf(scenario.page)}: its time share ran out, so ${plural(samePage.length, 'check')} (${samePage.slice(0, 3).map(item => UNIT_LABEL(item)).join(', ')}) did not run.`);
						await persist({ checkpoint: true });
						continue;
					}
					slice = pageCheckSlice(scenario, samePage, pageLeft);
				} else if (scenario.phase === 'workflow') {
					// The owner's workflow: up to a third of the run, at least 4 minutes.
					slice = Math.max(240_000, remaining * 0.35);
				} else if (scenario.phase === 'site_first') {
					// Quick site-wide checks before the pages: together at most ~15% of the run.
					const firstLeft = plan.scenarios.filter(item => item.phase === 'site_first' && item.state === 'pending').length;
					slice = Math.max(30_000, remaining * 0.15 / Math.max(1, firstLeft));
				} else {
					const pending = plan.scenarios.filter(item => item.state === 'pending').length;
					slice = Math.max(scenario.unit === 'explore' ? 180_000 : 20_000, remaining * weightOf(scenario) / (pending + 2));
				}
				// Side by side: the checks of the current page (or the quick site-wide checks)
				// run in parallel browser tabs, the journey among them, so the page takes as
				// long as its longest check instead of the sum of all of them.
				const sideBySide = options.parallel > 1 && scenario.phase !== 'workflow' && (options.order === 'page' || scenario.phase === 'page' || scenario.phase === 'site_first');
				const group = sideBySide
					? plan.scenarios.filter(item => (!scoped || item.standardCheck) && item.state === 'pending' && (item.phase ?? 'site') === (scenario.phase ?? 'site') && (scenario.phase !== 'page' || item.page === scenario.page) && (item.unit !== 'visual' || item === scenario))
					: [scenario];
				if (publicBatch() && scenario.phase === 'page' && scenario.scoped) {
					const checks = plan.scenarios.filter(item => item.state === 'pending' && item.phase === 'page'
						&& item.page === scenario.page && (item.scoped || item.standardCheck));
					ran += await runPublicPage({ group: checks, slots: publicSlots, deadline: Math.min(deadline, plan.pageDeadline),
						firefox: browser.engine === 'firefox',
						priorities: plan.toolPriority?.source === 'reasoner' ? plan.toolPriority.order : undefined,
						stopped, run: runScenario, select: runScopedCheck, prepareDocument,
						queuedLinks: () => navigationJobs.some(job => job.pending.length),
						drain: (slots, more, capacity) => {
							const max = freeLinkSlots();
							return max ? drainLinks(max, more, capacity) : drainLinks(slots, more);
						} });
				} else if (scoped && !scenario.standardCheck) {
					// A scoped tool used to consume the whole page, leaving no time
					// for the other viewport, form checks or the parallel audit group.
					ran += await runScopedCheck(scenario, Math.min(deadline, plan.pageDeadline, Date.now() + slice));
				} else if (group.length > 1) {
					const groupDeadline = Math.min(deadline, scenario.phase === 'page' ? plan.pageDeadline : scenario.phase === 'site_first' ? Date.now() + Math.max(45_000, remaining * 0.15) : deadline);
					await progress(scenario.phase === 'page' ? `Page ${plan.pagesStarted} · ${pathOf(scenario.page)}: ${plural(group.length, 'check')} side by side` : scenario.phase === 'site_first' ? `Security and site checks: ${plural(group.length, 'check')} side by side` : `Site-wide checks: ${plural(group.length, 'check')} side by side`);
					const linkSlots = publicSlots - Math.min(group.length, options.parallel);
					if (publicBatch() && scenario.phase === 'site' && linkSlots > 0
						&& group.every(item => ['history', 'persistence', 'links'].includes(item.unit))) {
						// The page queue has drained. Use idle workers during read-only
						// site checks, and join before intent review or publishing.
						// History and session checks can open their own new tabs.
						// Keep one Firefox link worker active until those tabs close.
						let available = browser.engine === 'firefox' ? 1 : linkSlots;
						const maximum = freeLinkSlots();
						const siteWork = runSideBySide(group, groupDeadline).finally(() => { available = maximum || linkSlots; });
						const [site, links] = await Promise.allSettled([siteWork,
							drainLinks(maximum || linkSlots, undefined, maximum ? () => available : undefined)]);
						if (site.status === 'rejected') throw site.reason;
						if (links.status === 'rejected') throw links.reason;
						ran += site.value;
					} else ran += await runSideBySide(group, groupDeadline);
				} else {
					await progress(scenario.phase === 'page' ? `Page ${plan.pagesStarted} · ${scenario.title}` : scenario.title);
					await runScenario(scenario, Math.min(deadline, scenario.phase === 'page' ? plan.pageDeadline : deadline, Date.now() + slice));
					ran++;
				}
				const revision = await replan(`After "${scenario.title}"${state.discoveries?.length ? ` (found ${state.discoveries.slice(-2).join(', ')})` : ''}`);
				if (revision) await activityLog.note(`Plan revised (r${revision.revision})`, `+${plural(revision.added.length, 'scenario')}: ${revision.added.slice(0, 3).map(id => plan.scenarios.find(item => item.id === id)?.title ?? id).join('; ')}`, { type: 'plan', toolName: 'qa_replan' });
				if (revision) await say(`I learned something new, so I updated the plan: +${plural(revision.added.length, 'scenario')} (${revision.added.slice(0, 3).map(id => plan.scenarios.find(item => item.id === id)?.title ?? id).join('; ')}).`, { id: `qa-replan-${revision.revision}-${state.startedAt}` });
				await flushUsage();
				await syncTodos();
				await persist({ checkpoint: true });
			}
			if (navigationReviews.size && !stopped() && !state.signedIn && Date.now() < deadline) {
				finalReview = true;
				const total = navigationJobs.reduce((n, job) => n + job.pending.length, 0);
				if (total) await progress(`Checking the remaining ${total} navigation links`);
				const maximum = freeLinkSlots();
				await drainLinks(maximum || options.parallel, undefined, maximum ? () => maximum : undefined);
				const changed = await reviewNavigationIntent({
					session, checks: navigationReviews.keys(), models, signal, deadline,
					callsLeft: settings.reasoner.maxCalls - baseModels.state.reasoner.calls,
					redact: value => redact(session.id, value)
				});
				for (const check of changed) {
					const { runId, checkId, controls, eligible, truncated } = check.navigation;
					updateNavigation(navigationReviews.get(check), navigationSnapshot({ runId, checkId, controls, eligible, truncated }));
				}
				await flushUsage();
				for (const { check } of navigationReviews.values()) {
					const conflicts = cardConflicts(check, session.id);
					if (conflicts.length) scenarioContext.run(check.id, () => addCandidates(conflicts));
					if (check.activityId && check.navigation) await activityLog.end(check.activityId, ACTIVITY_STATUS[check.state] ?? 'done', check.reason || 'Navigation verified', { outcome: check.state });
				}
				await syncTodos();
				await persist({ checkpoint: true });
			}
			const summary = planSummary(plan);
			return `${ran} scenarios run (${summary.passed} passed, ${summary.failed} with possible issues)`;
		}, added => {
			const summary = planSummary(plan);
			return `I ran ${plural(summary.passed + summary.failed + summary.inconclusive + summary.not_applicable, 'scenario')}: ${summary.passed} clean, ${summary.failed} with ${describeCandidates(added)}${summary.inconclusive ? `, ${summary.inconclusive} inconclusive` : ''}${summary.pending ? `, ${summary.pending} not reached` : ''}. Verifying everything before it goes in the report.`;
		});
	} catch (error) {
		if (error?.policyBlocked) {
			limitation('observe', error.message, true);
		} else if (!error?.expected && !stopped()) {
			console.error('[qa-engine] unexpected failure; publishing what was collected:', error);
			limitation(state.phase, `The run hit an unexpected error during "${state.phase}" and published the results collected so far: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`, true);
		}
	} finally {
		if (record) record.qaAnswer = undefined;
		if (session.pendingQuestion?.kind === 'qa_credentials') {
			session.pendingQuestion = undefined;
			try { await runStore.commit(session, 'question', { question: null }); } catch { /* best effort */ }
		}
		await browser?.close().catch(() => {});
	}

	// Triage and publish always run, even after a stop or failure.
	if (scoped && !state.pageLimitNoted && state.navigationSeen?.some(url => !pages.has(url) && !state.visited.includes(url))) {
		limitation('execute', 'The run ended with discovered pages still waiting for checks.', true);
	}
	if (stopped()) limitation(state.phase, 'Stopped by the user before the plan finished; the report covers the work completed until then.', true);
	closeOutPlan(plan, stopped() ? 'Stopped by the owner before this scenario ran.' : !loaded ? 'The target could not be loaded.' : 'The run time budget ended before this scenario ran.');
	const notRun = plan.scenarios.filter(item => item.state === 'not_executed');
	const missedActions = plan.scenarios.filter(item => item.modelGap && item.state === 'inconclusive');
	if (missedActions.length) limitation('execute', `JEV could not select an action for ${plural(missedActions.length, 'check')}. Those checks remain inconclusive. See the individual checks for the reason.`, true);
	if (notRun.length && loaded) limitation('execute', `${plural(notRun.length, 'planned scenario')} did not run (${notRun.slice(0, 4).map(item => item.title).join('; ')}${notRun.length > 4 ? '…' : ''}).`, true);
	for (const [id] of STAGES) if ((!state.phases[id] || ['pending', 'running'].includes(state.phases[id].status)) && !['triage', 'publish'].includes(id)) state.phases[id] = { status: 'skipped', detail: stopped() ? 'Stopped by user' : 'Not reached' };
	if (stopped() && session.status === 'awaiting_input') await runStore.setStatus(session, 'running', 'Publishing the results');
	state.phase = 'triage';
	state.phases.triage = { status: 'running', startedAt: Date.now() };
	await syncTodos();
	const triageActivity = randomUUID();
	try { await runStore.addActivity(session, { id: triageActivity, type: 'tool', toolName: 'qa_triage', status: 'running', label: label('triage') }); } catch { /* best effort */ }
	const blockedContext = blocked.writes || blocked.offsite ? `${blocked.writes} write requests and ${blocked.offsite} off-site navigations were blocked during testing (e.g. ${blocked.samples.slice(0, 3).map(item => `${item.method} ${item.url}`).join(', ')}).` : '';
	let result;
	let triaged = false;
	router.decide('verification');
	try {
		result = await triage({ candidates: state.candidates, models, context: { target: session.targetUrl, pages: state.coverage.pages, viewports: state.coverage.viewports, blocked: blockedContext, evidenceImage: id => evidenceBytes.get(id) }, deadline: Date.now() + 240_000, onDecision: entry => router.record(entry), threshold: models.threshold ?? 0.7, escalationBand: [models.band ?? ESCALATION_BAND[0], models.threshold ?? ESCALATION_BAND[1]] });
		state.phases.triage = { status: 'done', detail: `${result.findings.length} confirmed of ${result.stats.merged}${result.stats.escalated ? `, ${result.stats.escalated} escalated` : ''}`, startedAt: state.phases.triage.startedAt, endedAt: Date.now() };
		triaged = true;
	} catch (error) {
		console.warn('[qa-engine] triage failed, using deterministic confidence:', error);
		result = { findings: state.candidates.filter(item => item.source === 'detector' && item.confidence >= 0.7), dismissed: [], stats: { candidates: state.candidates.length, verifiedBy: [], unverified: state.candidates.length } };
		state.phases.triage = { status: 'failed', detail: 'Verification failed; deterministic confidence used' };
		limitation('triage', 'Model verification failed; findings were selected by detector confidence only.');
		triaged = true;
	}
	try { await runStore.updateActivity(session, triageActivity, { status: 'done', summary: state.phases.triage.detail }); } catch { /* best effort */ }
	// Browser proof for some candidates must not hide model outages for the rest.
	if (result.stats.modelFallback) limitation('triage', `Neither JEV nor the reasoning model was available to verify ${plural(result.stats.modelFallback, 'candidate')} (${baseModels.state.jev.lastError ?? baseModels.state.reasoner.lastError ?? 'no model configured'}). QASE used detector confidence for those candidates.`);
	if (model.graph.auth.detected && !state.signedIn) limitation('signin', `The site has sign-in; pages behind it were not tested${model.graph.auth.blockedReason ? `: ${model.graph.auth.blockedReason}` : '.'}`, true);
	if (blocked.writes && !state.allowWrites) limitation('forms', `QASE blocked ${blocked.writes} write request${blocked.writes === 1 ? '' : 's'} during interaction so no data was changed; server-side handling of submitted data was not tested.`);

	// Final scenario outcomes follow verification: a scenario fails only through a confirmed finding.
	const confirmedBy = new Map();
	for (const item of result.findings) for (const id of item.scenarioIds ?? (item.scenarioId ? [item.scenarioId] : [])) confirmedBy.set(id, (confirmedBy.get(id) ?? 0) + 1);
	for (const scenario of plan.scenarios) {
		if (scenario.unit === 'navigation' && scenario.state === 'inconclusive') applyCardReviews(scenario, result.findings, session.id);
		if (scenario.state !== 'failed') continue;
		scenario.findings = confirmedBy.get(scenario.id) ?? 0;
		if (!scenario.findings) {
			scenario.state = scoped ? 'inconclusive' : 'passed';
			const timing = result.dismissed.some(i => i.detector === 'motion.janky_animation' && i.scenarioIds?.includes(scenario.id));
			scenario.reason = timing ? 'Animation timing was flagged but verification did not confirm a defect.'
				: `${plural(scenario.candidates ?? 0, 'possible issue')} dismissed by verification.`;
		}
		else scenario.reason = `${plural(scenario.findings, 'confirmed finding')}.`;
	}
	const verifier = result.stats.verifiedBy?.map(by => ({ browser: 'Browser checks', jev: 'JEV', reasoner: 'The reasoning model' })[by]).filter(Boolean).join(' and ');
	await say(verifier && result.stats.modelFallback
		? `QASE used ${verifier} for verification and fell back to detector confidence for ${plural(result.stats.modelFallback, 'candidate')} during model unavailability. **${result.findings.length} confirmed**, ${result.dismissed.length} dismissed.`
		: verifier
		? `${verifier} checked ${plural(result.stats.merged ?? 0, 'possible issue')} (duplicates across pages and viewports merged): **${result.findings.length} confirmed** at a ${Math.round((result.stats.threshold ?? 0.7) * 100)}% threshold, ${result.dismissed.length} dismissed as false positives, test side-effects or not certain enough${result.stats.escalated ? `; ${result.stats.escalated} verdict(s) between ${Math.round((result.stats.band ?? 0.5) * 100)}% and ${Math.round((result.stats.threshold ?? 0.7) * 100)}% got the brain's second opinion` : ''}${result.stats.secondLook ? `; the brain checked ${plural(result.stats.secondLook, 'doubted visual result')} against its screenshot` : ''}.`
		: `I grouped ${plural(result.stats.merged ?? 0, 'possible issue')} and kept the ${result.findings.length} backed by high-confidence automated checks (no model was available to verify the rest).`, { id: `qa-step-triage-${state.startedAt}` });

	state.phase = 'publish';
	state.phases.publish = { status: 'running', startedAt: Date.now() };
	try {
		// The UI walker deliberately skips links owned by the navigator. Count
		// only activations with an observed destination, once per saved control.
		if (scoped) {
			const previous = state.coverage.navigationClicks ?? 0;
			const clicks = plan.scenarios.reduce((count, check) => count +
				(check.navigation?.controls?.filter(control => control.actual).length ?? 0), 0);
			state.coverage.interactions += clicks - previous;
			state.coverage.navigationClicks = clicks;
		}
		const reportFailures = baseModels.state.reasoner.failures;
		const reportSignal = AbortSignal.timeout(scoped?.standard && state.coverage.navigationClicks ? 30000 : 150000);
		// Publishing status and model guidance depend on the same completed
		// triage. Join both before persisting the final report.
		const [, refined] = await Promise.all([syncTodos(), scoped && !scoped.standard ? {} : refineWithReasoner({ models, target: session.targetUrl, findings: result.findings, checks: scoped?.standard ? plan.scenarios : undefined, coverage: state.coverage, limitations: state.limitations, signal: reportSignal }).catch(() => ({}))]);
		if (reportSignal.aborted) limitation('publish', 'AI fix guidance timed out. The report uses browser evidence and the recorded fixes.');
		if (!refined.summary && (baseModels.state.reasoner.failures > reportFailures || baseModels.temporarilyDown('reasoner'))) {
			limitation('publish', 'The reasoning model was unavailable for the report. QASE summarized the recorded checks and findings directly.');
		}
		await sayOutages();
		const published = [];
		for (const [index, item] of result.findings.entries()) {
			const fix = refined.fixes?.get(index) ?? item.fix ?? DEFAULT_FIX[item.category] ?? DEFAULT_FIX.functional;
			const finding = redact(session.id, {
				id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
				steps: item.steps, expected: item.expected || 'The page behaves correctly.', actual: item.actual,
				evidence: [item.evidence, item.viewports?.length ? `Reproduced at: ${item.viewports.join(', ')}` : '', item.urls?.length > 1 ? `Also on: ${item.urls.slice(1, 6).join(', ')}` : '', item.verification ? `Verified by ${item.verification.by} (p=${item.verification.probability}${item.verification.escalatedFrom ? `, escalated from JEV p=${item.verification.escalatedFrom.probability}${item.verification.screenshot ? ', judged on the screenshot' : ''}` : ''})${item.verification.reason ? `: ${item.verification.reason}` : ''}` : 'Not model-verified (detector confidence)'].filter(Boolean).join('\n'),
				engine: session.engine, status: 'open', statusTs: Date.now(), statusNote: '',
				selector: item.selector, viewports: item.viewports, fix, artifactId: item.artifactId, source: item.source, detector: item.detector, score: item.score, scenarioIds: item.scenarioIds
			});
			state.findingDetails[finding.id] = { selector: finding.selector, viewports: finding.viewports, fix: finding.fix, artifactId: finding.artifactId, source: finding.source, detector: finding.detector, score: finding.score };
			session.findings = [...(session.findings ?? []), finding];
			published.push(finding);
			try { await runStore.commit(session, 'finding', { finding }); } catch (error) { console.warn('[qa-engine] finding commit failed:', error?.message); }
		}
		// Capability coverage (154 categories) and the completion gate, both deterministic.
		const unitRan = { observe: Boolean(state.observation), page_audit: pages.size > 0, signin: Boolean(state.signedIn) };
		const coverageRows = scoped ? scopedCoverage(plan, published) : capabilityCoverage({ graph: model.graph, units: unitOutcomes(plan, unitRan), findings: published, dismissed: result.dismissed, signedIn: Boolean(state.signedIn), viewportsTested: state.coverage.viewportNames });
		state.capabilitySummary = { total: coverageRows.length, ...summarizeCoverage(coverageRows) };
		const selections = selectedCoverage({ selectedTests: session.selectedTests, scenarios: plan.scenarios, graph: model.graph,
			loaded, signedIn: state.signedIn, findings: published, titles: Object.fromEntries(QA_STANDARD_TESTS.map(test => [test.id, test.title])) });
		const gate = evaluateCompletion({ state, plan, graph: model.graph, coverageRows, selections, findings: published, triaged, stopped: stopped() });
		state.gate = gate;
		const report = redact(session.id, buildReport({ session, findings: published, dismissed: result.dismissed, coverage: state.coverage, limitations: state.limitations, models: baseModels, triageStats: result.stats, loaded, refined,
			runtime: { engine: session.runtimeFacts?.launchedEngineId, version: session.runtimeFacts?.browserVersion },
			adaptive: { gate, plan, graph: model.graph, selections, observation: state.observation, coverageRows, routing: router.state(), routingSummary: router.summary(), authEvents: state.authEvents, signedIn: Boolean(state.signedIn), blocked } }));
		session.report = report;
		state.status = 'done';
		state.phases.publish = { status: 'done', detail: `${published.length} findings, verdict ${report.verdict}, gate ${gate.status}`, startedAt: state.phases.publish.startedAt, endedAt: Date.now() };
		await syncTodos();
		await persist({ checkpoint: true });
		await runStore.commit(session, 'report', { report });
		await flushUsage();
		const ordered = [...published].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
		for (const finding of ordered.slice(0, 15)) await say(`**${finding.severity.toUpperCase()}** · ${finding.title}`, { kind: 'qa-finding', id: `qaf-${finding.id}` });
		if (ordered.length > 15) await say(`…and ${plural(ordered.length - 15, 'more finding')} in the Findings tab and the report.`, { id: `qa-more-${report.ts}` });
		// The completion gate and category coverage are in the report and the Results tab's technical details,
		// not posted in the conversation: people read the verdict card instead.
		await say(`${report.summary}`, { kind: 'qa-report', id: `qa-report-${report.ts}` });
		await runStore.setStatus(session, 'done');
	} catch (error) {
		console.error('[qa-engine] publish failed:', error);
		state.status = 'error';
		await persist({ checkpoint: true });
		await runStore.setStatus(session, 'error', `The report could not be saved: ${String(error?.message ?? error).slice(0, 200)}`);
	}
}
