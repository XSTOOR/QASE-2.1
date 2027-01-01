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
 *   publish   capability coverage (159 categories), completion gate, report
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
import { resolveRunBudgetMs, remainingBudgetMs as remainingBudgetOnResume, notRunIsBudgetCloseOut, budgetRemainderMessage, alreadyPublished } from '../daexec/budget.js';
import { checkRuntimeIdentity, runtimeName } from '../runRuntime.js';
import { randomUUID } from 'node:crypto';
import { createArtifactStore } from '../artifactStore.js';
import { redact } from '../secrets.js';
import { reviewFirstPages, reviewUrl } from './pageReview.js';
import { checkMobileMenu } from './detectors/mobileMenu.js';
import { createTenantContext } from '../tenancy.js';
import { createRuntimeDiagnostics } from './runtimeDiagnostics.js';
import { assignEvidenceIds, correlate as correlateEvidence } from './correlation.js';
import { createQaBrowser, primaryProfile, VIEWPORTS, openInteractionPage } from './browser.js';
export { openInteractionPage } from './browser.js';
// Phase XB2 (#23154): cross-engine execution fan-out — after the primary
// engine completes, one sub-execution per ADDITIONAL engine (real browsers,
// honest BLOCKED/FAILED reporting, additive only; default OFF).
import { createCrossBrowserFanout, resolveCrossBrowserEngines } from './crossBrowserFanout.js';
import { requestedWorkflow, workflowScenario, workflowInstructions, verifyWorkflow, workflowOutcome, savesData } from './workflow.js';
import { createQaModels, qaModelSettings } from './models.js';
import { candidate, severityRank, fingerprint, ENGINE_IDS } from './findings.js';
import { withTraceability } from './executionStatus.js';
import { classifyFinding, severityFloor } from './classify.js';
import { matchFinding, linkFinding } from './dedupe.js';
import { auditPage } from './detectors/page.js';
import { testInteractions, testHoverMenus, testReducedMotion } from './detectors/interactions.js';
import { runNavigationCheck, discoverNavigationElements } from './navigationEngine.js';
import { finishNavigation, navigationSnapshot } from './navigationTool.js';
import { runScrollingCheck, SCROLL_TYPES } from './scrollingEngine.js';
import { testIdle } from './detectors/dom.js';
import { extractDomHierarchy } from '../dom/extract.js';
import { testForms } from './detectors/forms.js';
import { auditOrigin, auditPageSecurity, probeInjection, probeRedirects, discoverAuthRoutes, setProbePolicyEnvironment } from './detectors/security.js';
import { resolveSecurityPolicy, evaluateSecurityPolicy } from './detectors/securityPolicy.js';
import { createFrontier, checkLinks, crawlablePath, normalizeUrl } from './crawl.js';
import { createCrawlLoop, createInventoryFeeder } from './crawlLoop.js';
import { explore } from './explorer.js';
import { reviewVisuals } from './visualReview.js';
import { triage } from './triage.js';
// P13-3 (#24991): DOM selection → Edge orchestration module mapping (pure).
import { domSelectionToEdgeModules, isEdgeOrchestrationEligible } from '../edgeOrchestration/domModuleMapping.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from './signin.js';
import { accountQuestion, waitForAccount } from './accountQuestion.js';
import { buildReport, refineWithReasoner } from './report.js';
import { buildDomSummary } from './dom/summary.js';
import { createAppGraph, observeFeatures } from './appGraph.js';
import { createPlan, scenariosFromGraph, scenariosByPage, proposeJourneys, authorizedSaveJourney, fallbackJourney, revisePlan, nextScenario, recoverInterrupted, closeOutPlan, unitOutcomes, planSummary, journeyCallBudget } from './planner.js';
import { plannedSaveGap } from './formOutcome.js';
import { replayDomCase } from './domCaseReplay.js';
import { capabilityCoverage, summarizeCoverage, CAPABILITY_COUNT } from './capabilities.js';
import { createRouter, createRoutedActivityFeed, ESCALATION_BAND } from './router.js';
import { scopedRequest, scopedScenarios, scopedAdapters, scopedOutcome, scopedCoverage, standardChecks, prioritizePageTools } from './scopedTools.js';
import { choosePageTool, navigationSections } from './pageTools.js';
import { applyCardReviews, cardConflicts, reviewNavigationIntent } from './navigationIntent.js';
import { planParameterProbes, interpretProbeOutcome, REFLECT_HINT } from './securityReasoning.js';
import { evaluateCompletion } from './completionGate.js';
import { selectedCoverage } from '../../public/qaSelectedCoverage.js';
import { QA_STANDARD_TESTS } from '../qaTestCatalog.js';
import { EXECUTORS } from './executors.js';
import { deriveDomEngineCoverage } from './dom/coverage.js';
import { attachSnapshotMonitor } from '../dom/snapshotBridge.js';
import { attachFunctionalMonitor } from '../functional/functionalBridge.js';
import { attachInteractionMonitor, interactionEnabled } from '../interaction/bridge.js';
import { runDomInspection } from '../dom/engine.js';
import { resolveInspectionMode } from '../dom/inspectionFlags.js';
import { attachDynamicMonitor, dynamicEnabled } from '../dynamic/dynamicBridge.js';
import { attachLayoutMonitor, layoutEnabled } from '../layout/layoutBridge.js';
import { attachRuntimeMonitor, runtimeEnabled } from '../runtime/runtimeBridge.js';
import { createNetworkRuntimeEngine } from '../networkRuntime/executionEngine.js';
import { runEdgeDynSuite } from '../edgeDyn/runner.js';
import { resolveEdgeDynRunOptions } from '../edgeDyn/runner.js';
import { EDGE_DYN_OPTION_BOUNDS } from '../edgeDyn/runner.js';
import { startDynamicFixture } from '../dynamic/fixtures.js';
import { attachAccessibilityMonitor, accessibilityEnabled } from '../accessibility/accessibilityBridge.js';
import { attachDomIntelligenceMonitor, domModuleCoverageFrom } from '../domIntelligence/domIntelligenceBridge.js';
import { clearBlockingDialogs, dismissOverlays } from './overlays.js';
// Phase 12 #24962: Edge candidate channels — networkRuntime issues harvested
// into QA candidates for the bug-detection spine (pure helper, fail-soft use).
import { harvestEdgeChannels } from './bugDetection/edgeChannels.js';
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
// Phase 4 (#25127): session-stashed a11y scan cap — the local-mode a11y-analysis
// route reads session.a11yScans; bounded so a pathological scan count can't grow
// the persisted session unboundedly (same shape as domInspections' 100 cap).
const MAX_SESSION_A11Y_SCANS = 100;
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
export async function runPublicPage({ group, slots, deadline, stopped, run, select, drain, prepareDocument, queuedLinks, firefox = false, chromium = false, priorities = [] }) {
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
			const handoff = (firefox || chromium) && !prepared && !first.sideEffects && first.profile === 'primary'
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
const safePathnameOf = url => { try { return new URL(url).pathname; } catch { return url; } };
const LOGIN_PATH = /\/(log-?in|sign-?in|auth\/login|session\/new)(\/|$|\?)/i;

// Phase 2.3 (#24825): friendly label for a scope id — shared with the
// launcher's coverage panel (public/qaScopeCatalog.js). Falls back to the id.
const SCOPE_FRIENDLY = new Map([
	['navigation', 'Navigation & Links'],
	['forms', 'Forms & Validation'],
	['functional', 'Functional Journeys'],
	['responsiveness', 'Responsive Layout'],
	['accessibility', 'Accessibility'],
	['performance', 'Performance & Loading'],
	['security', 'Security'],
	['links', 'Links & Navigation'],
	['content', 'Content Quality'],
	['dom-intelligence', 'DOM Intelligence'],
	['dom-accessibility', 'DOM Accessibility'],
	['network-runtime', 'Network & Runtime'],
	['edge-dynamic', 'Edge Dynamic'],
	['backend-db', 'Backend & Database'],
	['ui-consistency', 'UI Consistency']
]);
const scopeFriendly = id => SCOPE_FRIENDLY.get(id) ?? String(id).replace(/-/g, ' ');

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

/**
 * Phase 05.1 — snapshot trigger policy. Default keeps the Phase 4 trigger
 * set exactly (['initial','after-navigation','after-action','checkpoint'])
 * so existing runs are unchanged. QASE_QA_SNAPSHOT_TRIGGERS adds opt-in
 * Phase 05 checkpoints (comma-separated; unknown names are ignored, never
 * silently enabling something the user did not ask for).
 */
export function snapshotTriggerPolicy(env = process.env) {
	const defaults = ['initial', 'after-navigation', 'after-action', 'checkpoint'];
	const extra = String(env.QASE_QA_SNAPSHOT_TRIGGERS ?? '').split(',').map(t => t.trim()).filter(Boolean);
	if (!extra.length) return defaults;
	const allowed = new Set([...defaults, 'before-action', 'form-submit', 'readiness', 'dynamic-wait', 'spa-route', 'end-of-run']);
	return [...new Set([...defaults, ...extra.filter(t => allowed.has(t))])];
}

export function engineOptions(env = process.env) {
	return {
	// DAE F13 (#24691): min clamp lowered 25 → 5 so the 5–7 minute execution
	// target is representable via env. NIHARIKA Phase 6.3 default is 15
	// minutes; below 5 minutes an honest run cannot complete its stages.
	budgetMs: Math.max(5, positive(env.QASE_QA_MAX_MINUTES, 15, 120)) * 60_000,
		maxPages: positive(env.QASE_QA_MAX_PAGES, 12, 60),
		secondaryPages: positive(env.QASE_QA_VIEWPORT_PAGES, 5, 30),
		interactionPages: positive(env.QASE_QA_INTERACTION_PAGES, 4, 20),
		triggersPerPage: positive(env.QASE_QA_TRIGGERS_PER_PAGE, 8, 30),
		// Navigation Testing Engine (#24509): how many key pages get their
		// header/nav links click-validated, and the per-page link cap.
		navigationPages: positive(env.QASE_QA_NAVIGATION_PAGES, 2, 10),
		navigationLinkLimit: positive(env.QASE_QA_NAVIGATION_LINKS_PER_PAGE, 6, 30),
		// Phase 2 (#24532): scrolling checks per run (0 disables the unit —
		// legacy timing-sensitive integration runs stay unaffected).
		scrollingChecksPerPage: (value => { const n = Number(value); return Number.isFinite(n) && n >= 0 ? Math.min(10, Math.floor(n)) : 1; })(env.QASE_QA_SCROLLING_PAGES),
		// Phase 5 (#24596): RCA reproduction workflow — opt-in; OFF by default
		// so default runs never spend the extra reproductions.
		rcaEnabled: env.QASE_QA_RCA_ENABLED === 'true',
		// Phase 6 (#24601): runtime verification matrix — opt-in; OFF by
		// default so default runs never spend the real per-engine launches.
		runtimeVerificationEnabled: env.QASE_QA_RUNTIME_VERIFICATION === 'true',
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
		askForCredentials: env.QASE_QA_ASK_CREDENTIALS !== 'false',
		// DOM Snapshot & Change Detection Engine (Phase 4): opt-in, default OFF.
		// When true the snapshot monitor observes the run (read-only) without
		// altering any workflow, outcome, or finding.
		domSnapshots: env.QASE_QA_DOM_SNAPSHOTS === 'true',
		// DOM Functional & Interaction Testing Engine (Phase 7): opt-in,
		// default OFF. Same contract as domSnapshots — additive observation
		// of the run; never alters workflows, outcomes, or findings.
		functionalTests: env.QASE_QA_FUNCTIONAL_TESTS === 'true',
		// DOM Inspection (Phase 03, #22430): 'standalone' | 'consumer' | 'off'.
		inspectionMode: resolveInspectionMode(env, 'qa'),
		// Phase 07.A: scope selection for the accessibility sweep. undefined
		// (default) keeps the Phase 6 behavior (scenario always planned);
		// an array gates it — see planner.js scenariosFromGraph.
		scopeSelection: undefined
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
		pageReview: redact(session.id, state.pageReview),
		domCaseExecution: state.domCaseExecution,
		formOutcomes: plan.scenarios.flatMap(item => item.formOutcomes ?? []),
		candidates: state.candidates?.length ?? 0, startedAt: state.startedAt, updatedAt: state.updatedAt,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall || state.coverage?.loginForm || state.graph?.auth?.detected),
		plan: {
			summary: planSummary(plan),
			revisions: (plan.revisions ?? []).slice(-12).map(item => ({ revision: item.revision, trigger: item.trigger, added: item.added.length, ts: item.ts })),
			scenarios: (plan.scenarios ?? []).slice(0, 120).map(item => ({ id: item.id, unit: item.unit, title: item.title, state: item.state, reason: item.reason, ...(item.saveTarget ? { saveTarget: item.saveTarget, sideEffects: true } : {}), priority: item.priority, origin: item.origin, revision: item.revision, findings: item.findings ?? 0, candidates: item.candidates ?? 0 }))
		},
		graph: state.graph ? { pages: Object.keys(state.graph.pages ?? {}).length, protected: Object.values(state.graph.pages ?? {}).filter(page => page.auth === 'protected').length, features: Object.fromEntries(Object.entries(state.graph.features ?? {}).filter(([, n]) => n > 0)), roles: state.graph.roles, auth: state.graph.auth ? { detected: state.graph.auth.detected, signedIn: state.graph.auth.signedIn, identifierStep: state.graph.auth.identifierStep, reauthentications: state.graph.auth.reauthentications ?? 0, blockedReason: state.graph.auth.blockedReason } : undefined } : undefined,
		capabilities: state.capabilitySummary, gate: state.gate ? { status: state.gate.status, failed: state.gate.failed } : undefined,
		routing: state.routing ? { decisions: state.routing.decisions?.length ?? 0, tokens: state.routing.tokens } : undefined,
		// DOM Intelligence (Phase 12, #22038): bounded projection of the
		// orchestrator stash — per-module statuses only; absent when all
		// module flags are OFF (no new UI components; the run view renders
		// this as data, additive only).
		// Phase 13.2: the projection carries the full per-module record the
		// orchestrator stashes (checks, findings count, reason) so the live
		// workspace module card renders ACTUAL counts — statuses stream
		// incrementally via runStore.commit during the run, and the complete
		// record lands at finish(). No invented fields: whatever the
		// orchestrator did not report stays null.
		domIntelligence: session.domIntelligence ? {
			status: session.domIntelligence.status,
			executionId: session.domIntelligence.executionId,
			findings: session.domIntelligence.findings ?? undefined,
			modules: (session.domIntelligence.modules ?? []).map(m => ({
				id: m.id,
				status: m.status,
				findings: m.findings,
				checks: m.checks ?? null,
				reason: m.reason ?? null
			}))
		} : undefined,
		// Navigation Testing Engine (#24509): the Check-ID-stamped navigation
		// check records (checkId, label, status, expected/actual destination,
		// observed heading, screenshot name) — additive; absent on runs
		// without navigation_checks so the legacy shape is unchanged.
		navigationChecks: state.navigationChecks,
		// Phase 2 (#24532): scrolling checks carry the same per-check truth —
		// additive; absent on runs without scrolling_checks.
		scrollingChecks: state.scrollingChecks ?? undefined,
		// Phase 5 (#24596): RCA records (rcaId + checkId traceability, stage
		// outcomes, retest verdict, evidence refs) — additive; absent on runs
		// without rca_checks.
		rcaRecords: state.rcaRecords ?? undefined,
		// Phase 6 (#24601): the runtime verification matrix (real per-engine
		// probe records) — additive; absent on runs without the opt-in unit.
		runtimeVerification: state.runtimeVerification ?? undefined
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
		coverage: { pages: 0, viewports: [], viewportNames: [], interactions: 0, hoverMenus: 0, forms: 0, securityChecks: 0, injectionUrls: 0, linksChecked: 0, exploration: 0, visualReviews: 0, scenarios: 0, engines: [] }
	};
}

/**
 * Runs (or resumes) one QA engine run to completion.
 * record: the live record (controller, running flags, bridge shim for frames).
 */
export async function runQaEngine({ session, runStore, record, signal, fetchImpl: probeFetch = fetch, modelFetch = fetch, env = process.env, settings = qaModelSettings(env), artifactStore = createArtifactStore(),
	// Phase 11 B / Phase 12 T8: cross-run hooks. They ride `options` (the
	// callers pass them top-level; without this merge the destructure silently
	// dropped them, which disabled cross-run dedupe AND bug filing).
	priorFindings = null, priorBugs = null, fileDomFindings = null,
	// UCB-10 (#24469): optional tenant-scoped test-case service, for stamping
	// the run's execution outcome back on the executed case record
	// (stampCaseExecution — best-effort, never fails a run).
	testCases = null,
	// #24925: regression-mode baseline loader for the Network & Runtime
	// engine (async runId => session). Owner-scoped by the caller; absent →
	// regression mode records an honest 'no baseline' limitation.
	loadRun = null,
	// Phase 05.5: optional postgres DOM-snapshot repository (persistDomSnapshot
	// / persistDomDiff). Null in local mode — the monitor falls back to
	// runStore.commit, exactly the Phase 4 behavior.
	repository = null,
	// DAE F5 (#24624): optional page-inventory repository (upsertDiscovered /
	// markStatus). Best-effort feeding during the crawl — write failures
	// become honest limitations, never run failures. Null in local mode.
	pageInventoryRepository = null,
	// DAE Part 17 (#24689): optional plan-version repository. Every plan
	// snapshot (initial plan + each recorded revision) is persisted as an
	// immutable versioned row — best-effort, never a run failure. Null in
	// local mode (the hook is inert).
	planVersionRepository = null,
	// DAE Part 14 dynamic layer (#24852): optional tool registry for the
	// model-recommended follow-up tool discovery pass. Null (default) → the
	// engine builds one from createToolRegistry + createToolResolvers with
	// the run's own artifactStore/env/session, so page/site tools resolve.
	// The pass itself is env-gated (QASE_QA_TOOL_DISCOVERY, default OFF).
	toolRegistry = null,
	// P13-3 (#24991): the Prompt A Edge orchestration service handle
	// (services.edgeOrchestrator, wired in app.js). Null (default) → the
	// orchestration cycle is inert; the rest of the run is unchanged.
	// Injected top-level exactly like testCases/priorBugs above.
	edgeOrchestrator = null }) {
	// #23846 / Prompt C RCA-003: the DOM modules' persistence contract
	// (runDomInspection, server/dom/engine.js) requires session.projectId;
	// QA and matrix sessions never carried one, so the functional module
	// failed on every run with DOM_INSPECTION_NO_SESSION. Stamp the run's
	// tenant project — the same precedent the engine already uses for
	// runtimeDiagnostics and domCaseEvidence below. Never overrides a
	// caller-supplied value.
	session.projectId ??= createTenantContext(env).projectId;
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	const options = engineOptions(env);
	// DAE F13 (#24691): per-run budget override — the shared daexec/budget.js
	// helper. session.executionBudgetMs (set by the unified execution
	// controller) wins over env; garbage falls back; standalone runs keep the
	// env default exactly.
	options.budgetMs = resolveRunBudgetMs(options.budgetMs, session);
	options.priorFindings = priorFindings ?? undefined;
	options.priorBugs = priorBugs ?? undefined;
	options.fileDomFindings = fileDomFindings ?? undefined;
	options.loadRun = loadRun ?? undefined;
	// T7: DOM Engine validated QASE_DOM_* knobs read from the same env the
	// engine was configured with — no second source of truth.
	options.env = env;
	// T7: QASE_DOM_MAX_ARTIFACTS — the DOM engine's own JSON-record budget
	// (validated in flags.js, default 20) on top of the shared run cap,
	// tracked inside saveArtifact for dom-engine-* files.
	const domFlags = import('./dom/flags.js').then(module => module.resolveDomFlags(env).flags);
	let domArtifactsUsed = 0;
	// Phase 12 DOM Engine coverage derivation (T5): the run's scopeSelection
	// (existing Coverage panel values, whitelisted server-side) selects which
	// DOM modules run; session.domEngine === true is an explicit override.
	// Without matching coverage the planner never creates a dom_engine
	// scenario and the run is byte-identical to pre-Phase-12.
	const domCoverage = deriveDomEngineCoverage(session.scopeSelection, { override: session.domEngine === true });
	options.domEngine = domCoverage.enabled;
	// Phase 07.A: planner scope gating for the accessibility sweep reads the
	// same whitelisted scopeSelection (undefined → full sweep, array → gate).
	options.scopeSelection = session.scopeSelection;
	// Phase 07.A: whether the executor's accessibility scenario is in scope
	// (undefined/selected → true; explicitly excluded → false, in which case
	// the DOM Intelligence bridge becomes the scan owner when its flag is on).
	const a11yScopeGates = Array.isArray(session.scopeSelection)
		? session.scopeSelection.some(scope => scope === 'accessibility' || scope === 'dom-intelligence' || scope === 'dom-accessibility')
		: true;
	const a11yInScope = a11yScopeGates && String(env.QASE_QA_A11Y_EXECUTOR ?? 'true') !== 'false';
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
	// DAE F13 (#24691): remaining budget on resume, via the shared
	// daexec/budget.js helper. Long budgets keep the original 120s crash
	// floor byte-for-byte; short budgets (the 5–7 min class) resume with
	// their exact remaining time plus a 60s close-out allowance.
	const budgetMs = remainingBudgetOnResume(options.budgetMs, elapsedBefore);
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
	// Phase 12 T9/T10: every DOM Engine audit record the executor persisted
	// during this run (with artifact ids). buildDomSummary aggregates exactly
	// these stored records at publish time.
	const domAudits = [];

	const model = createAppGraph(state.graph);
	state.graph = model.graph;
	const plan = createPlan(state.plan);
	state.plan = plan;
	const recovered = recoverInterrupted(plan);
	const ownerWorkflow = requestedWorkflow(session);
	const onlyForms = items => items?.length === 1 && items[0] === 'forms';
	const focusedFormWorkflow = Boolean(ownerWorkflow && onlyForms(session.selectedTests) && onlyForms(session.scopeSelection));
	// Keep existing checkpoints on their original executor.
	const scoped = plan.scenarios.some(item => !item.scoped && !item.standardCheck && item.unit !== 'navigation')
		? undefined : scopedRequest(session, ownerWorkflow);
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
	const persist = async ({ checkpoint = false, required = false } = {}) => {
		state.updatedAt = Date.now();
		state.elapsedMs = elapsedBefore + (Date.now() - started) - pausedMs;
		state.routing = router?.state();
		try { await runStore.commit(session, 'hybrid.state', { hybrid: publicQaState(session), ...(checkpoint ? { checkpoint: true } : {}) }); }
		catch (error) {
			if (state.runtimeDiagnostics && !state.runtimeDiagnostics.issues.includes('Checkpoint storage failed')) state.runtimeDiagnostics.issues.push('Checkpoint storage failed');
			if (required) throw Object.assign(new Error('Could not save the page review checkpoint', { cause: error }), { pageCheckpointFailed: true });
			console.warn('[qa-engine] checkpoint failed:', error?.message);
		}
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
	/**
	 * Phase 2.3 (#24825): pass-through for the structured activity fields the
	 * Activity feed displays (check id, current URL, expected/actual, observed
	 * heading, page section, execution status label, selection and routing
	 * payloads). Whitelist — only these ride on the activity record; anything
	 * else in `extra` is ignored exactly as before.
	 */
	const ACTIVITY_META_FIELDS = ['checkId', 'currentUrl', 'expected', 'actual', 'observedHeading', 'pageSection', 'statusLabel', 'selection', 'routing'];
	const structuredFieldsOf = extra => Object.fromEntries(ACTIVITY_META_FIELDS.filter(key => extra[key] !== undefined && extra[key] !== null).map(key => [key, extra[key]]));
	const activityLog = {
		async start(label, extra = {}) {
			const id = randomUUID();
			try { await runStore.addActivity(session, { id, type: extra.type ?? 'tool', toolName: extra.toolName ?? 'qa_scenario', status: 'running', label: redact(session.id, String(label).slice(0, 200)), runId: session.id, scenarioId: extra.scenarioId, category: extra.category, ...structuredFieldsOf(extra), ts: Date.now() }); } catch { /* feed is best effort */ }
			return id;
		},
		async end(id, status, summary, extra = {}) {
			try { await runStore.updateActivity(session, id, { status, summary: redact(session.id, String(summary ?? '').slice(0, 300)), endedAt: Date.now(), ...structuredFieldsOf(extra) }); } catch { /* best effort */ }
		},
		async note(label, summary, extra = {}) {
			try { await runStore.addActivity(session, { id: randomUUID(), type: extra.type ?? 'note', toolName: extra.toolName ?? 'qa_note', status: extra.status ?? 'done', label: redact(session.id, String(label).slice(0, 200)), summary: redact(session.id, String(summary ?? '').slice(0, 300)), runId: session.id, scenarioId: extra.scenarioId, category: extra.category, ...structuredFieldsOf(extra), ts: Date.now() }); } catch { /* best effort */ }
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
	// JSON artifacts (Phase 6 accessibility audit records): same store and
	// caps, honest type so the report can distinguish them from screenshots.
	const saveArtifact = async (text, fileName, label) => {
		// QASE_DOM_MAX_ARTIFACTS (T7): the DOM engine's own JSON-record
		// budget on top of the shared run cap — tracked via domArtifactsUsed.
		if (!text || artifacts >= options.maxArtifacts) return undefined;
		if (/^dom-engine-/.test(String(fileName))) {
			const flags = await domFlags;
			if (domArtifactsUsed >= flags.maxArtifacts) return undefined;
			domArtifactsUsed++;
		}
		try {
			artifacts++;
			return artifactStore.save(session, { type: 'document', fileName, bytes: Buffer.from(text, 'utf8'), label: String(label).slice(0, 200) }).artifactId;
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
	// Phase 6.3 (#24941): a navigation scoped run with no JEV falls back to the
	// deterministic NAV-### pipeline (the scheduling loop routes those checks
	// through units.navigation_checks). The fallback needs a full up-front crawl
	// (see the discover stage) so the destination-inference has the whole graph.
	const navFallback = Boolean(!scoped?.standard && scoped?.tools.includes('navigation') && !scoped.navigation.label
		&& !(baseModels.jevActionsAvailable?.() ?? false));
	// Phase 2.3 (#24825): routing decisions (which model — JEV or the reasoner
	// — serves each task) surface as Activity feed records, additive and
	// best-effort. The router itself is untouched; only the engine's explicit
	// decide() calls get the activity mirror.
	const routedRouter = createRoutedActivityFeed(router, decision => {
		if (['verification', 'action', 'planning'].includes(decision.task)) {
			const by = decision.model === 'jev' ? 'JEV' : decision.model === 'reasoner' ? 'the reasoning model' : decision.model === 'deterministic' ? 'deterministic rules' : decision.model;
			void activityLog.note(`${by} selected for ${decision.task}`, decision.reason ?? '', {
				type: 'routing', toolName: 'qa_router', status: decision.fallback ? 'blocked' : 'done',
				runId: session.id, routing: { task: decision.task, model: decision.model, fallback: Boolean(decision.fallback) }
			});
		}
	});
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
		// DAE F13 (#24691) round-4: a marker consumed by a continuation slice
		// no longer counts for dedupe — a relaunch that truncates AGAIN with
		// the same message gets a FRESH (live) marker, so the continuation
		// detector sees the new truncation instead of silently exiting.
		if (!state.limitations.some(item => item.message === message && !item.consumedByContinuation)) state.limitations.push({ phase: stage, message: String(message).slice(0, 500), affectsCoverage });
	};
	// Checks of one page run side by side; each finding is attributed to the
	// check that produced it through the async context, not a shared "current" variable.
	// (Upstream Dec-16 semantics — Phase 2.3 merge keeps HEAD's enrichment
	// funnel on top of it; currentScenario retained for the diagnostics
	// context compatibility.)
	let currentScenario;
	const scenarioContext = new AsyncLocalStorage();
	/**
	 * Phase XB1 (#23153): every QA-detector candidate flows through here, so
	 * this single funnel stamps the engine dimension (the actually-launched
	 * engine from the live browser handle) and the real page context (title +
	 * path of the page being audited). Additive: nothing is set when the fact
	 * is unknown — the legacy candidate shape is preserved exactly. When the
	 * funnel ADDS an engine, the fingerprint is recomputed so the engine
	 * participates in dedupe exactly as it does for engine-tagged candidates
	 * from the other engines (reviewer round-2 WARN). Producers that supplied
	 * their own fingerprint keep it untouched. Scenario attribution uses the
	 * async scenarioContext (upstream Dec-16), falling back to currentScenario.
	 */
	const addCandidates = items => {
		for (const item of items ?? []) {
			if (state.candidates.length >= 1500) break;
			const scenarioId = scenarioContext.getStore() ?? currentScenario;
			const enriched = { ...item };
			let addedEngine = false;
			try {
				if (!enriched.engine && browser?.engine) { enriched.engine = browser.engine; addedEngine = true; }
				if (enriched.engine || !enriched.data?.engine) {
					enriched.data = { ...(enriched.data ?? {}) };
					if (!enriched.data.pageTitle && lastPageContext.title) enriched.data.pageTitle = lastPageContext.title;
					if (!enriched.data.pagePath && lastPageContext.path) enriched.data.pagePath = lastPageContext.path;
				}
				if (addedEngine) enriched.fingerprint = fingerprint(enriched);
			} catch { /* enrichment is best effort; the candidate is unaffected */ }
			state.candidates.push(redact(session.id, scenarioId ? { ...enriched, scenarioId } : enriched));
		}
	};

	const diagnostics = createRuntimeDiagnostics({ session, projectId: createTenantContext(env).projectId, rawConfig: env.QASE_QA_RUNTIME_DIAGNOSTICS, history: state.runtimeDiagnostics,
		context: () => ({ scenarioId: currentScenario, stepId: currentScenario ? plan.scenarios.find(s => s.id === currentScenario)?.activityId : currentActivity }),
		onCandidate: item => { if (state.candidates.length < 1500) state.candidates.push(redact(session.id, item)); }
	});
	state.runtimeDiagnostics = diagnostics.state;
	state.domCaseEvidence ??= { pages: [], gaps: [], projectId:createTenantContext(env).projectId };
	const casePaths = String(env.QASE_AUTOGEN_PUBLIC_PATHS ?? '').split(',').map(p => p.trim()).filter(p => /^\/[\w./-]+$/.test(p));
	async function inspectFeatures(page) {
		const evidence = state.domCaseEvidence;
		const enabled = !/^(false|off|0|no)$/i.test(env.QASE_AUTOGEN_TESTCASES ?? '');
		const collect = enabled && (evidence.pages.length < 8 || evidence.pages.some(p => p.url === page.url()));
		const data = await observeFeatures(page, collect ? casePaths : undefined);
		const snapshot = data.caseInspection;
		delete data.caseInspection;
		if (snapshot?.url) {
			const index = evidence.pages.findIndex(p => p.url === snapshot.url);
			const pages = evidence.pages.filter((_,i) => i !== index);
			if (Buffer.byteLength(JSON.stringify([...pages,snapshot])) <= 512_000) {
				if (index < 0) evidence.pages.push(snapshot);
				else evidence.pages[index] = snapshot;
			} else if (!evidence.gaps.includes('DOM evidence storage limit reached.')) evidence.gaps.push('DOM evidence storage limit reached.');
		}
		const gap = snapshot?.unavailable || (!collect && enabled ? 'Page collection limit reached.' : null);
		if (gap && !evidence.gaps.includes(gap)) evidence.gaps.push(gap);
		return data;
	}

	let browser;
	// UCB-07 (#24466): the primary engine's LAB vitals (null until the
	// pre-close collection below runs — outer scope so the post-fan-out
	// report section can read it).
	let primaryVitals = null;
	// UCB-08 (#24467) / UCB-09 (#24468): engine-scope cycle gates — the
	// backend & database validation cycle (env flag AND scope selection;
	// the module re-checks the authorized-test-DB gate) and the OWASP ZAP
	// cycle (env-configured endpoint only; the module refuses honestly and
	// gates active scans on BOTH QASE_ZAP_ACTIVE and run
	// securityAuthorization).
	const backendRunWanted = env.QASE_BACKEND_VALIDATION === 'true'
		&& Array.isArray(session.scopeSelection)
		&& session.scopeSelection.includes('backend-db');
	const zapWanted = String(env.QASE_ZAP_URL ?? '').trim() !== '';
	let fetchImpl = probeFetch;
	// Phase 14 S1 (#22766): the server-side security probes now gate every
	// fetch through the browser-safety policy (SSRF fail-closed). The QA
	// engine runs probes with THIS run's env so QASE_BROWSER_ALLOWED_PRIVATE_HOSTS
	// allowances (authorized internal targets) apply identically.
	setProbePolicyEnvironment(env);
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
	// DAE F9 (#24685): run-scoped evidence fingerprints for visual review —
	// unchanged shots are never re-analyzed within one run.
	const analyzedShotFingerprints = new Set();
	// DAE F9: engine + execution identity stamp every shot so the vision
	// payload grouping can apply the same-family/same-viewport guard.
	const shotIdentity = () => ({
		engine: ENGINE_IDS.includes(browser?.engine) ? browser.engine : session.runtimeFacts?.launchedEngineId,
		executionId: session.id
	});
	let filmstrips = [];
	const links = new Map(Object.entries(state.links ?? {}));
	let mainResponse;
	let entryPage;
	let cookies = [];
	let loaded = Boolean(state.loaded);
	const host = (() => { try { return new URL(session.targetUrl).host; } catch { return session.targetUrl; } })();
	const origin = (() => { try { return new URL(session.targetUrl).origin; } catch { return ''; } })();
	// DAE F5 (#24624): the crawl loop's inventory feed target (best-effort).
	const pageInventoryFeedRepository = pageInventoryRepository;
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
	/** Phase 11 (#21820): harvest this page's log when it closes, so the
	 * evidence registry sees the FINAL state (late console errors included).
	 * Phase XB1 (#23153): also records the page context (title + path) of the
	 * last-opened page so findings carry real page context. */
	const lastPageContext = { title: undefined, path: undefined };
	async function openPage(url, opts = {}) {
		const { page, log } = await openPageRaw(url, { ...opts, onLogClose: collectEvidenceLog });
		// XB1: real page title/path from the live page — best effort, never blocking.
		try {
			lastPageContext.path = pathOf(page.url()) || pathOf(url);
			lastPageContext.title = await page.title().catch(() => undefined);
		} catch { /* best effort only */ }
		return { page, log };
	}

	/**
	 * Phase 11 (#21820): central page-log registry. Every openPage() call
	 * registers its (redacted, id-stamped) signals here before the log object
	 * goes out of scope, so correlate() at publish time can still see the
	 * run's network, console and error signals. Bounded at 40 logs; adds at
	 * most O(events) work per page. Fail-soft everywhere.
	 */
	const evidenceLogs = [];
	function collectEvidenceLog(log) {
		try {
			if (!log || typeof log !== 'object') return;
			if (evidenceLogs.length >= 40) return;
			const signals = assignEvidenceIds({ pageLog: log });
			if (!signals.length) return;
			// Ids are per-page; namespace them per page so the flat list never
			// collides (net-1 on /about ≠ net-1 on /contact).
			const pageTag = `p${evidenceLogs.length + 1}`;
			evidenceLogs.push(signals.map(signal => ({ ...signal, id: `${pageTag}-${signal.id}` })));
		} catch { /* evidence collection is best effort */ }
	}

	/** Phase 11 (#21820): flat deduplicated signal list for correlate(). */
	function evidenceSignals() {
		const seen = new Set();
		const out = [];
		for (const signals of evidenceLogs) for (const signal of signals) {
			if (seen.has(signal.id)) continue;
			seen.add(signal.id);
			out.push(signal);
		}
		return out;
	}

	/** Opens a page, re-authenticating once when a signed-in page bounces to sign-in. */
	async function openPageRaw(url, { profile = primary, anonymous, colorScheme, reducedMotion, isolated, interaction, noReauth, quietMs, onLogClose, dialogCheckId, navigationOptions } = {}) {
		let { page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated, interaction, onLogClose });
		if (url && url !== 'about:blank') {
			try {
				await browser.goto(page, url, log, { quietMs, ...navigationOptions });
			} catch (error) {
				await page.close().catch(() => {});
				throw error;
			}
		}
		if (state.signedIn && !anonymous && !noReauth && url && url !== 'about:blank' && !isLoginUrl(url) && await isSignInPage(page)) {
			await page.close().catch(() => {});
			const again = await reauthenticate(url);
			({ page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated, onLogClose }));
			await browser.goto(page, url, log, quietMs ? { quietMs } : undefined);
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
		// DOM snapshot navigation checkpoint (Phase 4, read-only observation).
		if (snapshotBridge && url && url !== 'about:blank' && !page.isClosed()) {
			await snapshotBridge.captureAfterNavigation({ page, url }).catch(() => {});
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
				if (status >= 500 && !log.mainResponse?.statusContract) addCandidates([candidate({ detector: 'page.http_error_page', category: 'functional', severity: 'critical', confidence: 0.95, title: `Page returns HTTP ${status}`, url: finalUrl, viewport: primary.name,
					actual: `${finalUrl} responded with HTTP ${status}.`, expected: 'The page loads successfully.', steps: [`Open ${finalUrl}`], fix: 'Fix the server error for this route and serve a helpful error page.', data: { key: String(status) } })]);
				const features = await inspectFeatures(page);
				model.addPage(finalUrl, { status, title: features.title, heading: features.heading, discoveredBy, depth, audited: true, features: { restricted: [401, 403].includes(status) ? 1 : features.restricted } });
				return 'skip';
			}
			if (log.dialog) {
				dialogProofs.set(finalUrl, log.dialog);
				light = true;
			}
			const result = light
				? { candidates: [], metrics: await page.evaluate(() => ({ title: document.title, forms: document.forms.length, controls: document.querySelectorAll('button, input, select, textarea, [role=button]').length, links: [...document.querySelectorAll('a[href]')].slice(0, 400).map(anchor => ({ href: anchor.href, text: (anchor.innerText || anchor.getAttribute('aria-label') || '').trim().slice(0, 80) })) })).catch(() => ({ links: [] })) }
				: await auditPage(page, { url: finalUrl, viewport: primary.name, touch: primary.hasTouch, log, save, pageExpectations: diagnostics.pageExpectations });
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
			const features = await inspectFeatures(page);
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
				if (shot && shots.length < options.visualShots) {
					// DAE F9 (#24685): every shot carries its engine/execution
					// identity and — best-effort — a DOM reasoning context
					// (bounded element excerpt) captured from the SAME page the
					// screenshot shows. Extraction failure degrades honestly to
					// the screenshot-only payload (visualReview handles absent
					// domContext identically to legacy shots).
					const domContext = await extractDomHierarchy(page, { limit: 400 }).then(hierarchy => ({
						title: features.title,
						counts: hierarchy?.counts,
						elements: (hierarchy?.records ?? []).slice(0, 80)
					})).catch(() => null);
					shots.push({ url: finalUrl, viewport: primary.label, bytes: shot, ...shotIdentity(), ...(domContext ? { domContext } : {}) });
				}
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
		// DAE F5 (#24624): continuous crawl-and-test loop — priority-ordered
		// dequeuing (Part 21 order), bounded retry of retryable failures, and
		// persistent page-inventory feeding (F1). Env-gated with a default-ON
		// A/B switch; when off the original FIFO frontier behavior is exact
		// (NIHARIKA order='page' → light audits, limits checked before dequeue).
		const priorityLoopActive = !/^(false|off|0|no)$/i.test(env.QASE_QA_CRAWL_PRIORITY ?? '');
		let loopResult;
		if (priorityLoopActive) {
			const feeder = createInventoryFeeder(pageInventoryFeedRepository, {
				runId: session.id,
				siteOriginOf: () => origin || null,
				onWarning: message => { if (!state.limitations.some(item => item.message === message)) state.limitations.push({ phase: 'discover', message: `Page inventory write issue: ${message}`, affectsCoverage: false }); }
			});
			const attempted = new Set();
			const loop = createCrawlLoop({
				maxPages,
				deadline,
				stopped,
				auditedCount: () => pages.size,
				audit: async url => {
					attempted.add(url);
					await progress(`Mapping ${pathOf(url)}`);
					// /items/123 and /items/456 are one screen: audit a route template once.
					if (!starts.includes(url) && model.hasTemplate(url) && !model.page(url)) return 'skip';
					if (state.visited.includes(url) && pages.has(url)) return 'skip';
					const outcome = await auditInto(url, { discoveredBy, depth: depthOf.get(url) ?? 0, frontier, anonymous, light: options.order === 'page' });
					await persist();
					return outcome;
				},
				onDiscovery: feeder.onDiscovery,
				onAudited: feeder.onAudited
			});
			// Prime the loop with the frontier's known starts (priority-sorted).
			// Scope guard identical to the frontier's (inScope + crawlablePath)
			// so a frontier-rejected start is never audited in loop mode either.
			for (const url of starts) {
				const pathname = safePathnameOf(url);
				if (browser.inScope(url) && crawlablePath(pathname, url)) loop.enqueue(url, { discovered: false });
			}
			// DAE F5 (reviewer WARN 4): the entry/start pages ARE discovered
			// pages — feed them to the inventory too (idempotent upsert; the
			// previous wiring only recorded mid-crawl link discoveries, leaving
			// the target page without an inventory row).
			for (const url of starts) { try { feeder.onDiscovery?.(url); } catch { /* best-effort */ } }
			// New links discovered mid-audit enqueue directly into the loop
			// (and the frontier for pattern-collapse bookkeeping).
			const originalAdd = frontier.add.bind(frontier);
			frontier.add = (href, from) => {
				const added = originalAdd(href, from);
				if (added) {
					const normalized = normalizeUrl(href, from ?? starts[0]);
					if (normalized) loop.enqueue(normalized, { discovered: true });
				}
				return added;
			};
			loopResult = await loop.run();
			// Enqueued links are still pending when page-by-page discovery stops.
			// Only an actual audit attempt can consume a later page's turn.
			for (const url of attempted) if (!state.visited.includes(url)) state.visited.push(url);
			// The first page is a handoff to openNextPage, which enforces the
			// actual run limit. Navigation fallback instead crawls all pages here.
			const deferred = options.order === 'page' && !(navFallback && !state.signedIn);
			if (!deferred && loopResult.stoppedBy === 'maxPages' && loopResult.remaining > 0) {
				limitation('discover', `Crawl priority loop stopped at the page budget with ${loopResult.remaining} discovered page(s) not yet audited.`, true);
			} else if (loopResult.stoppedBy === 'deadline' && loopResult.remaining > 0) {
				limitation('discover', `Crawl priority loop stopped at the time budget with ${loopResult.remaining} discovered page(s) not yet audited.`, true);
			}
			if (loopResult.retried > 0) {
				try { await activityLog.note(`Crawl retried ${loopResult.retried} retryable page failure(s) (bounded to 1 attempt each)`, '', { type: 'discovery', toolName: 'qa_discover' }); } catch { /* best-effort */ }
			}
			// DAE F5 (#24624): honest budget metric — the loop's own audits are
			// the budgeted unit (the graph counts discovered nodes; journey and
			// viewport stages re-audit pages by design, outside crawl budget).
			// Cumulative across crawl passes (public + signed-in), never reset.
			state.coverage.crawlLoopAudited = (state.coverage.crawlLoopAudited ?? 0) + loopResult.audited;
		} else {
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
		}
		noteViewport(primary);
		if (options.order !== 'page' && frontier.size > pages.size && pages.size >= maxPages) limitation('discover', `Mapped the first ${pages.size} pages (limit QASE_QA_MAX_PAGES=${options.maxPages}); ${frontier.size - pages.size} more discovered pages were not audited.`, true);
		return priorityLoopActive ? (loopResult?.audited ?? 0) : audited;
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
		if (focusedFormWorkflow) return;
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
		if (scoped || focusedFormWorkflow) return;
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
		if (focusedFormWorkflow) return undefined;
		if (!scoped && plan.scenarios.length >= options.maxScenarios) return undefined;
		// Scoped tools re-derive all visited pages. Old checks must not consume
		// the remaining slots before the new page reaches revisePlan.
		const known = scoped && new Set(plan.scenarios.map(item => item.id));
		const available = deriveScenarios().filter(item => !known?.has(item.id));
		const derived = available.slice(0, Math.max(0, options.maxScenarios - plan.scenarios.length));
		if (scoped && derived.length < available.length) limitation('plan', 'The check limit left some discovered checks outside the plan.', true);
		const revision = revisePlan(plan, derived, { trigger });
		if (revision) await savePlanSnapshot(trigger);
		if (revision) router.record({ task: 'planning', model: 'deterministic', reason: `Plan revision ${revision.revision}: ${trigger}`, outcome: `+${revision.added.length} scenario(s)` });
		return revision;
	};

	/**
	 * DAE Part 17 (#24689): persist the current plan as an immutable versioned
	 * snapshot (new version per call for the same run). Best-effort: a store
	 * failure becomes an honest limitation, never a run failure. Inert without
	 * the postgres repository (local mode).
	 */
	const savePlanSnapshot = async trigger => {
		if (!planVersionRepository) return undefined;
		let origin;
		try { origin = new URL(session.targetUrl).origin; } catch { return undefined; }
		try {
			return await planVersionRepository.savePlanVersion({
				siteOrigin: origin,
				sourceRunId: String(session.id ?? '').slice(0, 80) || 'unknown-run',
				runMode: 'qa',
				revision: plan.revisions.length,
				trigger,
				plan: { scenarios: plan.scenarios, revisions: plan.revisions, createdAt: plan.createdAt },
				planSummary: planSummary(plan)
			});
		} catch (error) {
			limitation('plan', `The versioned AI test plan store rejected this snapshot (${error?.message ?? 'storage error'}); the plan is still in the run state.`);
			return undefined;
		}
	};

	// ---- Scenario units -------------------------------------------------------------------
	let exploreSummaries = [];
	// What the per-page UI walks already clicked (shared sidebar/header) and reported.
	const uiMemory = {};
	const visitedLinks = new Set();
	const navigationJobs = [];
	const navigationReviews = new Map();
	// Phase 6.3 (#24941): run-scoped NAV-### sequence counter — unique check
	// ids across every navigation_checks invocation in the run (per page when
	// JEV is unavailable and each scoped page scenario runs the unit).
	let navCheckSeq = 0;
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
		publicBatch: Boolean(publicBatch() && !state.allowWrites),
		browser, profile: primary, open: (url, opts) => openPage(url, opts), fetchImpl, deadline, save, model, signedIn: Boolean(state.signedIn),
		isSignInPage, isLoginUrl, origin, start: session.targetUrl, signedInUrl: state.signedInUrl,
		reauthenticate: url => reauthenticate(url),
		// Phase 6 accessibility engine: scans persist per project/run/page/step
		// (Req 11) so findings associate with the QA run that produced them.
		// projectId: the Drytis-integration run creation records it on the
		// integration state (drytisIntegrationApi.js:879); standalone runs
		// have no project id — honestly empty, never invented.
		a11yProjectId: session.drytisIntegration?.project?.id ?? '',
		a11yRunId: session.id,
		// Phase 07.B: postgres scan persistence handle (migration 053). Null
		// in local mode — the executor keeps the JSON-artifact path and the
		// report says so honestly (no faked cross-run comparison data).
		a11yRepository: repository,
		saveArtifact,
		// Phase 12 unified DOM Engine: coverage-derived module set (T5).
		// domCoverage.modules is the derived id list (strings only — no
		// dynamic import here; the executor resolves ids to registry
		// descriptors via domModulesFor). Runs without matching coverage
		// never plan the dom_engine scenario (default off, byte-identical).
		domEngine: domCoverage.enabled,
		domCoverage: { moduleIds: domCoverage.modules },
		domCoverageReasons: domCoverage.reasons,
		// Phase 12 T9/T10: the executor reports every persisted DOM audit
		// record (with its artifact id) so publish can build ONE summary from
		// the stored records — counts never recomputed ad hoc. Absent hook →
		// the executor's own persistence path is unchanged.
			onDomAudit: (record, artifactId) => domAudits.push({ record, artifactId }),
			// Phase 4 (#25127): the executor reports every performed a11y scan
			// so local-mode runs surface them via the a11y-analysis API route
			// (postgres runs additionally persist rows via a11yRepository).
			// Payload projects through publicA11yScan's field reads — the
			// session activity feed is the local-mode store of record.
			// Phase 4 (#25127, review fix): the local store's commit() never
			// writes session.activities (only the run bus + persistence) — the
			// API route reads session state, so the scan is ALSO stashed on a
			// bounded session key (latest MAX kept, oldest dropped). The
			// commit remains for the bus/SSE + postgres path; a rejected
			// promise is caught so best-effort never becomes an unhandled
			// rejection.
			onA11yScan: (scan) => {
				try {
					if (!Array.isArray(session.a11yScans)) session.a11yScans = [];
					session.a11yScans.push(scan);
					if (session.a11yScans.length > MAX_SESSION_A11Y_SCANS) {
						session.a11yScans.splice(0, session.a11yScans.length - MAX_SESSION_A11Y_SCANS);
					}
					void runStore.commit(session, 'accessibility-analysis', scan).catch(() => {});
				} catch { /* best effort */ }
			},
		// T7: the executor reads validated QASE_DOM_* knobs from the run env.
		env: options.env,
		// T6 live progress: DOM Engine module lifecycle events ride the
		// EXISTING activityLog.note channel (runStore.addActivity → SSE) —
		// no new bus. Real events only: the orchestrator emits at actual
		// transitions. Label carries the module, state and page path; the
		// reason (when the module did not complete) rides the summary.
		domModuleEvent: (moduleId, state, extra = {}) => {
			void activityLog.note(`DOM Engine · ${moduleId} ${String(state).replace(/_/g, ' ')}`,
				extra.reason ? `on ${pathOf(extra.url ?? session.targetUrl)}: ${String(extra.reason).slice(0, 200)}` : pathOf(extra.url ?? session.targetUrl),
				{ type: 'tool', toolName: 'qa_dom_engine', scenarioId: extra.scenarioId ?? currentScenario, category: 'dom',
					status: state === 'failed' ? 'failed' : state === 'skipped' ? 'blocked' : state === 'cancelled' ? 'cancelled' : 'done' });
		},
		// The engine owns run-level cancellation (stopped() = signal.aborted);
		// the DOM orchestrator needs the SAME signal so modules can be marked
		// cancelled mid-run rather than reporting success after an abort.
		signal,
		observedEntryUrl: state.observation?.url,
	});
	/** Phase 11 (#21820): register an executed interaction (trigger id,
	 *  selector, timestamp) as a correlation signal. Bounded, best effort. */
	const interactionSignals = [];
	function collectInteraction(interaction) {
		if (!interaction || interactionSignals.length >= 200) return;
		const stamped = assignEvidenceIds({ interactions: [interaction] })[0];
		if (stamped) interactionSignals.push({ ...stamped, id: `i${interactionSignals.length + 1}-${stamped.id}` });
	}

	// #23845 / Prompt C RCA-002: the effective snapshot-trigger set is ONE
	// function-scoped const shared by the explore executor's onStep callback
	// (~1095 form-submit seam), the observe readiness seam (~1380) and the
	// units context — the previous bindings (a try-block-scoped const, then
	// a units-only property) left the bare-identifier uses raising a
	// ReferenceError ("effectiveSnapshotTriggers is not defined") which
	// failed the observe stage ("The site could not be loaded") on every
	// snapshot-enabled run.
	const effectiveSnapshotTriggers = new Set(snapshotTriggerPolicy(env));

	// A layout/scroll pair shares only the currently open document. A changed
	// document, profile, or page size leaves the next check pending for replanning.
	async function documentState(page) {
		return page.evaluate(() => JSON.stringify([performance.timeOrigin, location.href, innerWidth, innerHeight,
			devicePixelRatio, scrollX, scrollY, document.scrollingElement?.scrollHeight, document.scrollingElement?.scrollWidth]))
			.catch(() => undefined);
	}
	function reserveEntryDialog(scenario) {
		return scenario.unit === 'interactions' && scenario.pageRank === 0 && !env.QASE_QA_TRIGGERS_PER_PAGE
			&& Boolean(publicBatch()) && !state.allowWrites && browser.engine === 'chromium';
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
							parallelLinks: publicBatch() && ['firefox', 'chromium'].includes(browser.engine) && !state.allowWrites,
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
					const audit = await auditPage(page, { url, viewport: profile.name, touch: profile.hasTouch, log, save, pageExpectations: diagnostics.pageExpectations });
						addCandidates(audit.candidates);
						inconclusive ??= audit.visualGap;
						tested++;
						await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await browser.hideCursor(page);
						const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
						if (shot && shots.length < options.visualShots + 4 && profile.isMobile) {
							const domContext = await extractDomHierarchy(page, { limit: 400 }).then(hierarchy => ({
								title: log?.title,
								counts: hierarchy?.counts,
								elements: (hierarchy?.records ?? []).slice(0, 80)
							})).catch(() => null);
							shots.push({ url, viewport: profile.label, bytes: shot, ...shotIdentity(), ...(domContext ? { domContext } : {}) });
						}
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
					const isolated = Boolean(publicBatch());
					const interaction = isolated && !state.allowWrites;
					const launch = navigationOptions => openPage(url, { profile, isolated, interaction, navigationOptions });
					const { page, log } = interaction && browser.engine === 'chromium'
						? await openInteractionPage(launch, deadline, stopped, evidence)
						: await launch();
					browser.setActivePage(page);
					try {
						const reload = async () => { await browser.goto(page, url, log, { quietMs: 800 }).catch(() => {}); };
						const seen = options.order === 'page' ? (testedControls[profile.name] ??= new Set()) : undefined;
						// A loader that never finishes does so in every viewport: check it once per page.
						const loaders = !(state.loadersChecked ??= new Set()).has(url);
						state.loadersChecked.add(url);
						const openPeer = publicBatch() && publicSlots === 6 ? async () => {
							const other = await openPage(url, { profile, isolated: true, interaction: !state.allowWrites });
							if (other.page.url() !== url || other.log.mainResponse?.status >= 400 || await isSignInPage(other.page).catch(() => true)) {
								await other.page.close().catch(() => {});
								return;
							}
							return { page: other.page, reload: () => browser.goto(other.page, url, other.log, { quietMs: 800 }) };
						} : undefined;
						// A late dialog on the entry page must not displace a normal
						// control. Respect any explicit operator cap.
						const reserveDialog = reserveEntryDialog(scenario);
						const result = await testInteractions(page, { url, viewport: profile.name, browser, reload, save, limit: options.triggersPerPage, reserveDialog, deadline, seen, loaders, openPeer, onInteraction: collectInteraction,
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
					if (result.requiredChecks?.length) {
						const checks = state.pageReview.formValidation ??= [];
						for (const check of result.requiredChecks) {
							const existing = checks.findIndex(item => item.path === check.path && item.form === check.form);
							if (existing >= 0) checks[existing] = check;
							else if (checks.length < 40) checks.push(check);
						}
					}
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
			const originFindings = await auditOrigin({ targetUrl: session.targetUrl, mainResponse, cookies, fetchImpl, deadline });
			addCandidates(originFindings);
			// DAE F6 (#24625): deterministic policy evaluation (Permissions-Policy,
			// HSTS floor, malformed-header variants) — zero LLM calls, driven by
			// the SAME origin observation auditOrigin already collected. Deduped
			// against auditOrigin's own findings via their data.key set.
			const { policy, warnings } = resolveSecurityPolicy(env);
			for (const warning of warnings) limitation('security', `Security policy config: ${warning}`, false);
			addCandidates(evaluateSecurityPolicy({
				url: session.targetUrl,
				headers: mainResponse?.headers ?? {},
				https: String(session.targetUrl).startsWith('https:')
			}, { policy, existingKeys: new Set(originFindings.map(finding => finding?.data?.key).filter(Boolean)) }));
			state.coverage.securityChecks += 24;
			return { tested: 24, evidence: ['Headers, cookies, CORS, transport, 13 exposed-file probes, security.txt and policy evaluation (Permissions-Policy, HSTS floor) checked.'] };
		},
		async injection(scenario, deadline) {
			// DAE F10 (#24687): the ACTIVE security tier. Back-compat rule:
			// a session WITHOUT securityTierGrants (local mode, old clients,
			// pre-migration deployments) keeps the LEGACY behavior — injection
			// runs under the classic securityAuthorization gate exactly as
			// before. When tiers ARE resolved (admission consulted the grant
			// store), the stricter rule applies: crafted-input probes require
			// an explicit ACTIVE tier grant (migration 077, never
			// auto-granted) and skip HONESTLY without it — recorded, never
			// silent.
			if (session.securityTierGrants !== undefined && session.securityTierGrants.active !== true) {
				state.coverage.securityTierSkipped = (state.coverage.securityTierSkipped ?? 0) + 1;
				limitation('security', 'Injection probes skipped: the ACTIVE security tier is not granted (classic securityAuthorization covers passive observation only).', false);
				return { tested: 0, evidence: ['Injection probes skipped — ACTIVE security tier not granted for this run.'], inconclusive: 'Active-tier security grant required for crafted-input probes.' };
			}
			let tested = 0;
			// DAE batch-3 (#24851): the parameter list is TRIAGED before the
			// deterministic probes run — by the reasoner when available,
			// otherwise deterministic risk heuristics. The plan is DATA:
			// probeInjection still only ever sends its own allowlisted
			// harmless payloads (tier gates above are unchanged).
			const coverageNotes = [];
			const reasonerPlan = await planParameterProbes({
				params: scenario.targets.flatMap(url => (pages.get(url)?.params ?? []).map(name => ({ name, source: REFLECT_HINT.test(name) ? 'reflected' : 'query', context: pathOf(url) }))),
				budget: 14,
				router: router.models?.reasonerAvailable?.() ? router : null
			}).catch(() => null);
			if (reasonerPlan?.note) coverageNotes.push(reasonerPlan.note);
			const rankedParamNames = reasonerPlan?.planned?.length ? reasonerPlan.planned.map(entry => entry.name) : null;
			if (reasonerPlan?.mode === 'reasoned' && reasonerPlan.rejected?.length) coverageNotes.push(`Reasoner plan entries refused by the payload allowlist: ${reasonerPlan.rejected.length} (destructive/unknown shapes never executed).`);
			for (const url of scenario.targets) {
				if (Date.now() >= deadline || stopped()) break;
				await progress(`Probing ${pathOf(url)} for injection`);
				// Heuristic/ranked ordering of THIS url's params (subset of the
				// run-level plan when it exists).
				const urlParams = pages.get(url)?.params ?? [];
				const orderedParams = rankedParamNames
					? [...urlParams].sort((a, b) => {
						const rankOf = name => { const index = rankedParamNames.indexOf(name); return index === -1 ? rankedParamNames.length : index; };
						return rankOf(a) - rankOf(b);
					})
					: urlParams;
				const probed = await probeInjection({ browser, profile: primary, url, params: orderedParams, fetchImpl, deadline });
			// DAE batch-3 (#24851): the script-block XSS indicator is the
			// borderline case (the marker sits in a script block — a real
			// breakout or a coincidence). It gets a reasoned second opinion,
			// expressed through the EXISTING triage pipeline: a verification
			// verdict, exactly as the reasoner escalations in triage.js do.
			// Severity and evidence are untouched; no reasoner → no
			// verification, deterministic confidence stands.
			const candidates = [];
			for (const item of probed) {
				const isBorderline = item.data?.key?.startsWith('xss_script:');
				if (!isBorderline) { candidates.push(item); continue; }
				const interpreted = await interpretProbeOutcome({ outcome: { verdict: 'inconclusive', borderline: true, title: item.title, severity: item.severity, evidence: item.actual, url }, router: router.models?.reasonerAvailable?.() ? router : null }).catch(() => null);
				if (!interpreted?.reasoned) { candidates.push(item); continue; }
				const probability = interpreted.verdict === 'confirm' ? 0.9 : interpreted.verdict === 'dismiss' ? 0.1 : 0.5;
				candidates.push({ ...item, verification: { probability, severity: item.severity, by: 'reasoner', reason: interpreted.reasoning ?? interpreted.note }, data: { ...item.data, reasonedVerdict: interpreted.verdict } });
				coverageNotes.push(`${item.title}: reasoner verdict ${interpreted.verdict} (${interpreted.reasoning ?? interpreted.note})`);
			}
			addCandidates(candidates);
				state.coverage.injectionUrls++;
				state.coverage.securityChecks += 4;
				tested++;
			}
			return { tested, evidence: [`Reflected/DOM XSS and SQL-error probes on ${scenario.targets.map(pathOf).join(', ')}.`, ...coverageNotes] };
		},
		async redirects(scenario, deadline) {
			// DAE F10 (#24687, reviewer WARN fix): open-redirect probes use
			// crafted redirect parameters — ACTIVE tier by playbook catalog
			// classification (open-redirect playbook). Under the tier regime
			// (securityTierGrants resolved) without an active grant they are
			// skipped honestly, exactly like injection. Sessions without tiers
			// (local mode, old clients, pre-077 deployments) keep the legacy
			// behavior under the classic gate.
			if (session.securityTierGrants !== undefined && session.securityTierGrants.active !== true) {
				state.coverage.securityTierSkipped = (state.coverage.securityTierSkipped ?? 0) + 1;
				limitation('security', 'Open-redirect probes skipped: the ACTIVE security tier is not granted (crafted redirect targets require it).', false);
				return { tested: 0, evidence: ['Open-redirect probes skipped — ACTIVE security tier not granted for this run.'], inconclusive: 'Active-tier security grant required for crafted redirect probes.' };
			}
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
			return { tested: result.checked, evidence: [`${result.checked} distinct links requested.`],
				...(result.remaining ? { inconclusive: `${result.remaining} distinct links were not requested before the time limit.` } : {}) };
		},
		/**
		 * Navigation Testing Engine (#24509): destination validation after a
		 * REAL click. For the run's key pages, the header/nav links are
		 * clicked through the browser facade and the actual final URL is
		 * compared against the link's own promised href. A wrong destination
		 * becomes a navigation.destination_mismatch candidate with the
		 * Check ID (NAV-###), the observed landing heading and a real
		 * screenshot — all through the existing evidence and dedupe pipeline.
		 */
		async navigation_checks(scenario, deadline) {
			let tested = 0;
			const evidence = [];
			const profile = primary;
			// Phase 2.3 (#24826): check ids are unique per RUN, not per page —
			// a continuing counter across the scenario's target pages. Restarting
			// NAV-001 on every page made distinct checks collide (findings index,
			// evidence ownership and the activity feed keyed on the bare id).
			// Phase 6.3 (#24941): the counter lives at RUN scope, outside this
			// unit — units.navigation_checks now runs once per scoped navigation
			// scenario (per page) when JEV is unavailable, so a function-local
			// counter would restart NAV-001 for every page again.
			navCheckSeq ??= 0;
			for (const url of scenario.targets.slice(0, options.navigationPages)) {
				if (Date.now() >= deadline || stopped()) break;
				await progress(`Clicking navigation links on ${pathOf(url)} (${profile.label})`);
				const { page, log } = await openPage(url, { profile });
				browser.setActivePage(page);
				try {
					// Phase 1 (#24530): open collapsed mobile menus and dropdowns
					// BEFORE discovery so their revealed links are visible (and
					// therefore collectable + clickable) — the visible gate in
					// discovery would otherwise hide them.
					await page.evaluate(() => {
						for (const toggle of document.querySelectorAll('[aria-expanded][aria-controls], .hamburger, [data-nav-toggle], li[aria-haspopup] > button, li[aria-haspopup] > summary')) {
							try {
								if (toggle.matches('[aria-hidden="true"]')) continue;
								if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
								else if (toggle.tagName === 'SUMMARY') toggle.click();
							} catch { /* leave closed */ }
						}
					}).catch(() => {});
					await browser.settle?.(page, { quietMs: 200 }).catch(() => {});
					// Phase 1 (#24530): full DOM-based discovery of ALL nav element
					// types (header, footer, sidebar, dropdown, nested, nav buttons,
					// mobile menu), each with DOM detail, visibility/interactable
					// state and navRegion — replacing the plain link scrape.
					const linkList = await discoverNavigationElements(page, { includeMobile: true });
					// Nav labels promise destinations: a "Contact" link promises a
					// contact page, "About" an about page. A link whose landing page's
					// identity contradicts its own label is the wrong-destination
					// defect this unit exists to catch — the href landing where it
					// points is NOT enough (the fixture wires href="/about" behind
					// the label "Contact", and the user-visible failure is exactly
					// that a Contact click shows an About page).
					const inferExpectedDestination = (item, sourceUrl) => {
						try {
							if (!item.href) return '/' + String(item.label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
							const href = new URL(item.href, sourceUrl);
							// The strongest promise: the link's own label names a page the
							// site actually has. A "Contact" link with a real /contact page
							// in the graph but an /about href is a REAL wrong-destination
							// defect — the user-visible failure is that a Contact click
							// shows a different page. Only applied when the promised route
							// EXISTS (discovered in the crawl), never invented.
							const label = String(item.label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
							if (label && label !== 'home' && label !== 'lab') {
								// Phase 6.3 (#24941): the label-promised route can live at the
								// site ROOT (/contact) OR under the source page's own directory
								// (/demo/qa-lab/contact — the QA-lab mounts every fixture under
								// a prefix). Only the site-root candidate was tried before, so
								// a prefixed "Contact" link fell back to its own href and the
								// check became tautological — the seeded Contact→/about defect
								// passed. Try both candidates, in root-then-prefixed order.
								const candidates = [];
								try { candidates.push(new URL(`/${label}`, href.origin).href); } catch { /* unparsable root candidate */ }
								try { candidates.push(new URL(`${new URL(sourceUrl, href.origin).pathname.replace(/[^/]*$/, '')}${label}`, href.origin).href); } catch { /* unparsable prefixed candidate */ }
								for (const expected of candidates) {
									const hasExpected = Object.keys(model.graph.pages ?? {}).some(key => {
										try { return new URL(key, href.origin).href === expected; } catch { return false; }
									});
									if (hasExpected && expected !== href.href) return expected;
								}
							}
						} catch { /* unparsable — fall back to the href itself */ }
						return item.href;
					};
					let executed = 0;
					for (const [index, item] of linkList.slice(0, options.navigationLinkLimit).entries()) {
						if (Date.now() >= deadline || stopped()) break;
						// href-less triggers have no promised destination to compare
						// against — but they ARE exercised: a click that does nothing
						// is the non_functional defect. Expected destination is
						// derived from the label promise when possible.
						if (!item.href) {
							if (item.isMobileToggle) continue; // toggles are menu controls, not navigation promises
							const checkId = `NAV-${String(++navCheckSeq).padStart(3, '0')}`;
							// Phase 6.3 (#24941): label-promise inference, so a
							// href-less trigger's identity check uses the same honest
							// semantics (contradiction, not path difference).
							const inferredTrigger = inferExpectedDestination({ ...item, href: null }, url);
							const record = await runNavigationCheck(
								{ checkId, label: item.label, expectedDestination: inferredTrigger, selector: item.selector, element: item, engine: browser.engine, viewport: profile.name, ...(inferredTrigger ? { labelPromise: true } : {}) },
								{ browser, page, artifactStore, session }
							);
							executed++;
							tested++;
							state.navigationChecks ??= [];
							state.navigationChecks.push({
								checkId: record.checkId, label: record.label, status: record.status, outcome: record.outcome,
								expected: record.expected, actual: record.actual, observedHeading: record.observedHeading,
								browser: record.browser, browserVersion: record.browserVersion, timestamp: record.timestamp,
								finalUrl: record.actual,
								// Phase 5 (#24596): the SOURCE page the check ran on, so the RCA
								// reproduction re-runs from where the defect was observed.
								sourceUrl: url,
								...(record.element ? { dom: { tag: record.element.tag, href: record.element.href, navRegion: record.element.navRegion } } : {}),
								// Phase 2.3 (#24826): keep BOTH screenshot identifiers —
								// the ART-XXXXXXXX artifact id (what the artifacts route
								// resolves) and the human fileName. Symmetric with the
								// href branch below.
								...(record.screenshot ? { screenshot: record.screenshot.fileName, screenshotArtifactId: record.screenshot.artifactId ?? null } : {})
							});
					if (record.finding) {
							addCandidates([record.finding]);
							evidence.push(`${pathOf(url)}: "${item.label}" (${record.element?.tag}) is non-functional — no navigation, no state change; screenshot ${record.screenshot?.fileName}.`);
						}
						// Phase 2.3 (#24825): per-check structured activity —
						// navigation execution progress in the Activity feed,
						// stamped with the run + check id so the same traceability
						// spine links Activity, Plan and Results.
						await activityLog.note(`Navigation ${record.checkId} · "${item.label}"`, `${record.status} — no destination (trigger control); from ${pathOf(url)}`, {
							type: 'navigation_check', toolName: 'qa_navigation', status: record.status === 'FAILED' ? 'failed' : 'done',
							runId: session.id, scenarioId: scenario.id, checkId: record.checkId, currentUrl: url,
							expected: record.expected, actual: record.actual, observedHeading: record.observedHeading,
							// Phase 2.3 (#24825): page section = the nav region the
							// element lives in (header/nav/footer), from the structured
							// link scrape — same source as the check record's dom.navRegion.
							pageSection: record.element?.navRegion ?? null,
							statusLabel: record.status
						});
						continue;
						}
						if (!browser.inScope?.(item.href)) continue;
						const checkId = `NAV-${String(++navCheckSeq).padStart(3, '0')}`;
						// Phase 6.3 (#24941): mark the expectation INFERRED (from the
						// label's promise) — an inferred destination never fails on
						// path difference alone, only when the landing page's identity
						// contradicts the label. Explicit user-declared destinations
						// (navigationRequest "label -> /path") stay strict.
						const inferredExpected = inferExpectedDestination(item, url);
						const labelPromise = inferredExpected !== item.href;
						const record = await runNavigationCheck(
							{ checkId, label: item.label, expectedDestination: inferredExpected, selector: item.selector, element: item, engine: browser.engine, viewport: profile.name, ...(labelPromise ? { labelPromise: true } : {}) },
							{ browser, page, artifactStore, session }
						);
						executed++;
						tested++;
						state.navigationChecks ??= [];
						state.navigationChecks.push({
							checkId: record.checkId, label: record.label, status: record.status, outcome: record.outcome,
							expected: record.expected, actual: record.actual, observedHeading: record.observedHeading,
							browser: record.browser, browserVersion: record.browserVersion, timestamp: record.timestamp,
							finalUrl: record.actual,
							// Phase 5 (#24596): the SOURCE page the check ran on, so the RCA
							// reproduction re-runs from where the defect was observed.
							sourceUrl: url,
							...(record.element ? { dom: { tag: record.element.tag, href: record.element.href, navRegion: record.element.navRegion } } : {}),
							// Phase 2.3 (#24826): keep BOTH screenshot identifiers —
							// the ART-XXXXXXXX artifact id (what the artifacts route
							// /api/sessions/:id/artifacts/:artifactId resolves) and the
							// human fileName. Results evidence links use the artifactId.
							...(record.screenshot ? { screenshot: record.screenshot.fileName, screenshotArtifactId: record.screenshot.artifactId ?? null } : {})
						});
						if (record.finding) {
							addCandidates([record.finding]);
							evidence.push(`${pathOf(url)}: "${item.label}" clicked → ${record.actual} (expected ${record.expected}); screenshot ${record.screenshot?.fileName}.`);
						} else {
							evidence.push(`${pathOf(url)}: "${item.label}" clicked → ${record.actual} (as promised).`);
						}
						// Phase 2.3 (#24825): per-check structured activity —
						// navigation execution progress in the Activity feed,
						// stamped with the run + check id (the same NAV-XXX that
						// stamps the check record, the finding and the screenshot).
						await activityLog.note(`Navigation ${record.checkId} · "${item.label}"`, `${record.status} — from ${pathOf(url)} to ${pathOf(record.actual ?? '')}`, {
							type: 'navigation_check', toolName: 'qa_navigation', status: record.status === 'FAILED' ? 'failed' : 'done',
							runId: session.id, scenarioId: scenario.id, checkId: record.checkId, currentUrl: url,
							expected: record.expected, actual: record.actual, observedHeading: record.observedHeading,
							// Phase 2.3 (#24825): page section = the nav region the
							// element lives in (header/nav/footer), from the structured
							// link scrape — same source as the check record's dom.navRegion.
							pageSection: record.element?.navRegion ?? null,
							statusLabel: record.status
						});
						// Return to the source page so the next link is clicked from the
						// same navigation context (a wrong destination changes the URL).
						if (page.url() !== url && !page.isClosed()) await browser.goto(page, url, log, { quietMs: 400 }).catch(() => {});
					}
					if (!executed) evidence.push(`${pathOf(url)}: no clickable header/nav links found.`);
				} finally {
					await page.close().catch(() => {});
				}
			}
			state.coverage.navigationChecks = tested;
			return {
				tested,
				evidence,
				notApplicable: tested ? undefined : 'No header or nav links were found on the target pages.'
			};
		},
		// Phase 2 (#24532): DOM-based scrolling checks — real scroll execution
		// through the facade on the primary targets, per-check SCR-### ids.
		async scrolling_checks(scenario, deadline) {
			if (options.scrollingChecksPerPage <= 0) {
				return { tested: 0, evidence: [], notApplicable: 'Scrolling checks are disabled (QASE_QA_SCROLLING_PAGES=0).' };
			}
			let tested = 0;
			const evidence = [];
			const profile = primary;
			const scrollTypes = [SCROLL_TYPES.VERTICAL, SCROLL_TYPES.HORIZONTAL, SCROLL_TYPES.NESTED_CONTAINER, SCROLL_TYPES.STICKY_HEADER, SCROLL_TYPES.INFINITE_SCROLL, SCROLL_TYPES.BACK_TO_TOP];
			for (const url of scenario.targets.slice(0, options.scrollingChecksPerPage)) {
				if (Date.now() >= deadline || stopped()) break;
				await progress(`Running scrolling checks on ${pathOf(url)} (${profile.label})`);
				let executed = 0;
				for (const [index, type] of scrollTypes.entries()) {
					if (Date.now() >= deadline || stopped()) break;
					const checkId = `SCR-${String(index + 1).padStart(3, '0')}`;
					const { page, log } = await openPage(url, { profile });
					browser.setActivePage(page);
					try {
						const record = await runScrollingCheck(
							{ checkId, type, engine: browser.engine, viewport: profile.name },
							{ browser, page, artifactStore, session }
						);
						executed++;
						tested++;
						state.scrollingChecks ??= [];
						state.scrollingChecks.push({
							checkId: record.checkId, type: record.type, status: record.status, outcome: record.outcome,
							initialPosition: record.initialPosition, finalPosition: record.finalPosition,
							affectedElement: record.affectedElement,
							browser: record.browser, browserVersion: record.browserVersion, timestamp: record.timestamp,
							// Phase 5 (#24596): the SOURCE page the check ran on, so the RCA
							// reproduction re-runs from where the defect was observed.
							sourceUrl: url,
							...(record.screenshot ? { screenshot: record.screenshot.fileName } : {})
						});
						if (record.finding) {
							addCandidates([record.finding]);
							evidence.push(`${pathOf(url)}: ${record.finding.detector} — ${record.observedDetail ?? record.detail}; screenshot ${record.screenshot?.fileName}.`);
						}
					} finally {
						await page.close().catch(() => {});
					}
				}
				if (!executed) evidence.push(`${pathOf(url)}: no scrolling checks executed.`);
			}
			state.coverage.scrollingChecks = tested;
			return {
				tested,
				evidence,
				notApplicable: tested ? undefined : 'No scrollable pages were found on the targets.'
			};
		},
		// Phase 5 (#24596): RCA reproduction workflow — re-runs FAILED
		// navigation/scrolling checks as structured reproduce → inspect →
		// diagnose records (fix descriptor is NOT auto-generated: the engine
		// reproduces and diagnoses; fixing is a human input). Opt-in unit.
		async rca_checks(scenario, deadline) {
			if (!options.rcaEnabled) {
				return { tested: 0, evidence: [], notApplicable: 'RCA workflow is disabled (QASE_QA_RCA_ENABLED is not "true").' };
			}
			const { runRcaWorkflow, storeRcaRecord, rcaFinding } = await import('./rcaEngine.js');
			const navigationFindings = state.navigationChecks?.filter(item => item.status === 'FAILED') ?? [];
			const scrollingFindings = state.scrollingChecks?.filter(item => item.status === 'FAILED') ?? [];
			if (!navigationFindings.length && !scrollingFindings.length) {
				return { tested: 0, evidence: [], notApplicable: 'No failed navigation or scrolling checks to reproduce (nothing to RCA).' };
			}
			let tested = 0;
			const evidence = [];
			state.rcaRecords ??= [];
			const runOne = async ({ checkId, module, url, target }) => {
				if (Date.now() >= deadline || stopped()) return;
				await progress(`Reproducing ${checkId} (${module}) on ${pathOf(url)} for RCA`);
				const { page, log } = await openPage(url, { profile: primary });
				browser.setActivePage(page);
				try {
					const finding = target.finding ?? { id: `f-${checkId}`, severity: target.severity ?? 'high', detector: target.detector ?? `${module}.defect`, checkId };
					const check = { ...target, checkId, module, url, engine: browser.engine, viewport: primary.name };
					const rca = await runRcaWorkflow({ finding, check, deps: { browser, page, log }, fix: null, artifactStore, session });
					storeRcaRecord(null, state.rcaRecords, rca);
					tested++;
					const rcaCandidate = rcaFinding(rca, { url });
					if (rcaCandidate) addCandidates([rcaCandidate]);
					evidence.push(`${pathOf(url)}: RCA ${rca.rcaId} for ${checkId} — ${rca.reproduction?.status === 'FAILED' ? `defect CONFIRMED (${rca.rootCause?.category})` : 'not reproduced'}; retest ${rca.retestResult}${rca.beforeEvidence?.artifactId ? `; evidence ${rca.beforeEvidence.fileName}` : ''}.`);
				} finally {
					await page.close().catch(() => {});
				}
			};
			// Navigation failures: re-run from the source page (the check
			// record's sourceUrl; fall back to the scenario's first target).
			for (const item of navigationFindings.slice(0, 6)) {
				const sourceUrl = item.sourceUrl ?? scenario.targets[0];
				await runOne({ checkId: item.checkId, module: 'navigation', url: sourceUrl, target: { label: item.label, expectedDestination: item.expected, selector: item.selector ?? null, severity: 'high', detector: 'navigation.destination_mismatch' } });
			}
			for (const item of scrollingFindings.slice(0, 6)) {
				const sourceUrl = item.sourceUrl ?? scenario.targets[0];
				await runOne({ checkId: item.checkId, module: 'scrolling', url: sourceUrl, target: { type: item.type, selector: item.affectedElement ?? null, severity: 'high', detector: `scrolling.${item.outcome}` } });
			}
			state.coverage.rcaChecks = tested;
			return {
				tested,
				evidence,
				notApplicable: tested ? undefined : 'No failed checks could be reproduced.'
			};
		},
		// Phase 6 (#24601): runtime verification matrix — REAL per-engine
		// launches (launch/session/navigation/DOM/screenshot probes); every
		// status is an actual outcome, untested engines are BLOCKED. Opt-in
		// (QASE_QA_RUNTIME_VERIFICATION) so default runs never spend the
		// extra browser launches.
		async runtime_verification_checks(scenario, deadline) {
			if (!options.runtimeVerificationEnabled) {
				return { tested: 0, evidence: [], notApplicable: 'Runtime verification is disabled (QASE_QA_RUNTIME_VERIFICATION is not "true").' };
			}
			const { verifyRuntime } = await import('./runtimeVerification.js');
			// The run's fan-out engines (or the default matrix) — the primary
			// engine leads. Safari always rides along so its row is present
			// (honest BLOCKED unless a real SafariDriver is configured).
			const crossBrowserFanout = createCrossBrowserFanout({ session, env });
			const requested = Array.from(new Set([
				browser.engine,
				...crossBrowserFanout.engines,
				'safari'
			].filter(Boolean)));
			const result = await verifyRuntime({ engines: requested, env });
			state.runtimeVerification = result;
			const evidence = [];
			for (const record of result.engines) {
				const summary = record.launchStatus === 'passed'
					? `verified (${record.browserVersion ?? 'version unknown'})`
					: `${record.launchStatus}${record.reason ? ` — ${String(record.reason).split('\n')[0].slice(0, 160)}` : ''}`;
				evidence.push(`${record.browserName}: ${summary}.`);
			}
			const tested = result.engines.length;
			state.coverage.runtimeVerification = result.summary.passed;
			return { tested, evidence };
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
			const pendingJourneys = plan.scenarios.filter(item => item.unit === 'explore' && item.state === 'pending').length + 1;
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
				return { tested: 0, inconclusive: `No exploration calls remain (${left} remaining, ${reserve} reserved for later stages).` };
			}
			const choice = jevDrives ? { model: 'jev' } : routedRouter.decide('exploration');
			if (choice.model !== 'reasoner' && !jevDrives) {
				limitation('execute', baseModels.state.reasoner.enabled ? `AI journey "${scenario.goal}" was not run (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'unknown'}).` : 'AI journeys were skipped: no reasoning model is configured.');
				return { tested: 0, inconclusive: 'The reasoning model was unavailable for this journey.' };
			}
			const startUrl = scenario.start ? new URL(scenario.start, state.signedInUrl ?? session.targetUrl).href : state.signedInUrl ?? session.targetUrl;
			const { allocation } = journeyCallBudget(settings.reasoner.maxCalls, baseModels.state.reasoner.calls, pendingJourneys);
			const callLimit = baseModels.state.reasoner.calls + Math.min(allocation, Math.max(0, left - reserve));
			// Limit the reasoning calls shared by exploration and JEV screen review.
			// JEV can still act when the journey's reasoning allocation runs out.
			const journeyModels = {
				...models,
				reasonerAvailable: () => baseModels.state.reasoner.calls < callLimit && models.reasonerAvailable(),
				chat: (messages, opts) => models.chat(messages, { ...opts, callLimit }),
				json: (messages, opts) => models.json(messages, { ...opts, callLimit })
			};
			const jevLeft = settings.jev.maxCalls - (settings.jev.triageReserve ?? 0) - baseModels.state.jev.calls;
			// The owner's own workflow gets the full step budget: it is what they asked to see working.
			const stepBudget = scenario.workflow ? options.exploreSteps : Math.max(8, Math.min(scenario.pageJourney ? options.pageJourneySteps : options.exploreSteps, Math.floor((jevDrives ? jevLeft : left - reserve) / pendingJourneys)));
			const writesBefore = blocked.writes;
			const result = await explore({ browser, profile: primary, startUrl: browser.inScope(startUrl) ? startUrl : session.targetUrl, models: journeyModels, knownIssues: state.candidates.map(item => item.title).slice(0, 40), maxSteps: stepBudget, observeForms: state.allowWrites === true, deadline, signal,
				blockedWrites: () => blocked.writes, save, saveTarget: state.allowWrites === true ? scenario.saveTarget : undefined, signedIn: Boolean(state.signedIn), pages: pageList().map(pathOf), goal: scenario.workflow ? workflowInstructions(scenario.goal, { allowWrites: state.allowWrites === true }) : scenario.goal,
				exercised, untested: untestedAreas(scenario.pageJourney ? scenario.page : undefined),
				focus: session.testCaseSnapshot?.title ?? session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500),
									// Phase 05.1: BEFORE acting steps execute, the snapshot
					// bridge captures the pre-interaction state.
					beforeStep: beforeStep => {
						if (snapshotBridge) void snapshotBridge.captureBeforeStep(beforeStep).catch(() => {});
					},
onStep: step => {
					state.coverage.exploration = (state.coverage.exploration ?? 0) + 1;
					// Who did it: JEV (an action), the brain (a screen review) or the reasoner explorer.
					const actor = step.by === 'jev' ? 'JEV' : step.by === 'brain' ? 'Brain' : 'AI tester';
					if (snapshotBridge) void snapshotBridge.captureAfterStep(step).catch(() => {});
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
			if (result.summary.formOutcomes?.length) scenario.formOutcomes = redact(session.id, result.summary.formOutcomes);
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
			const choice = routedRouter.decide('vision');
			if (choice.model !== 'reasoner' || !baseModels.visionAvailable()) {
				if (baseModels.state.reasoner.enabled) limitation('execute', `AI visual review was unavailable (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'budget reached'}).`);
				return { tested: 0, inconclusive: baseModels.state.reasoner.enabled ? 'The reasoning model was unavailable for visual review.' : 'No reasoning model is configured, so screenshots were not reviewed.' };
			}
			await progress(`Reviewing ${plural(shots.length, 'screenshot')} and ${plural(filmstrips.length, 'animation filmstrip')}`);
			const result = await reviewVisuals({ models, shots, filmstrips, save, signal, deadline, maxCalls: options.visualShots + 4, known: state.candidates.map(item => item.title), analyzedFingerprints: analyzedShotFingerprints });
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
		try {
			await persist({ checkpoint: true, required: Boolean(scenario.saveTarget) });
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
			const extraDialog = reserveEntryDialog(scenario);
			scenario.evidence = scenarioEvidence(scenario.unit, result.evidence, options.triggersPerPage + Number(extraDialog), text => redact(session.id, text));
			const added = addedSoFar();
			scenario.candidates = added;
			scenario.evidenceGap = result.inconclusive || undefined;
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

	// DOM snapshot monitor (Phase 4): opt-in only; captures are read-only
	// observations and never change run outcomes. Null when disabled.
	// Declared before the try so the finally teardown is safe on every path.
	let snapshotBridge = null;
		// Functional interaction monitor (Phase 7): opt-in only; runs a full
		// functional cycle against the run's pages after discovery. Same
		// fire-and-guarded contract as the snapshot monitor.
		let functionalBridge = null;
		// Unified DOM interaction monitor (#25103 Phase 2): opt-in only; runs
		// one unified interaction cycle (inventory → canonical steps → real
		// actor) after the functional cycle. Fire-and-guarded, observation-only.
		let interactionBridge = null;
		// Dynamic DOM/SPA/Animation monitor (Phase 8): opt-in only, default
		// OFF. One passive dynamic cycle per run — additive observations and
		// defect candidates only; never changes run outcomes.
		let dynamicBridge = null;
		// Runtime diagnostics monitor (DOM Intelligence Phase 9): opt-in only,
		// default OFF. Passive harvest of console/network/page errors into
		// honest, masked diagnostics — observation-only, never changes outcomes.
		// Layout analysis monitor (DOM Intelligence Phase 5): opt-in only,
		// default OFF. Read-only CSS/layout defect analysis — never changes
		// run outcomes.
		let layoutBridge = null;
		// Runtime diagnostics monitor (DOM Intelligence Phase 9): opt-in only,
		// default OFF. Passive network/console diagnostics — never changes run
		// outcomes. Declared here so the finally-block teardown below can never
		// hit an undeclared reference.
		let runtimeBridge = null;
		// PHASE 10N (#24354): Edge Network & Runtime execution engine —
		// attached when the env flag is on AND the run selected the
		// network-runtime scope; its cycle runs in the finally block. Declared
		// here for the same never-undeclared teardown guarantee.
		let networkRuntimeEngine = null;
		// PHASE 09 (#24367): Edge Dynamic DOM & Animation execution — the
		// per-subcategory suite runs when the run selected the Edge
		// category (edgeDynSelection). NOT gated by QASE_QA_DYNAMIC_TESTS:
		// the user's explicit category selection auto-enables dynamic
		// monitoring for this run (approved default). The suite REUSES the
		// existing dynamic engine (runDynamicTests) per fixture route; this
		// runner only selects routes and reports per-subcategory progress.
		let edgeDynRun = null;
		// Accessibility analysis monitor (DOM Intelligence Phase 6): opt-in
		// only, default OFF. axe-core + custom WCAG checks — never changes
		// run outcomes.
		let a11yBridge = null;
		// DOM Intelligence central orchestrator (Phase 12, #22038): wraps the
		// per-phase bridges above in one governed execution — statuses,
		// timing, event bus, aggregate for the report section. Additive only:
		// a no-op object when no module flag is enabled.
		let domIntel = null;
	// Push-SQA DOM case generation: writes are additionally gated to the
	// reviewed case's origin when the case requires write access.
	const writeOrigins = String(env.QASE_DOM_CASE_WRITE_ORIGINS ?? '').split(',').map(s => s.trim());
	const reviewedCase = session.testCaseSnapshot?.generation ? session.testCaseSnapshot : undefined;
	const allowWrites = state.allowWrites === true && (!reviewedCase || !reviewedCase.generation.requiresWrite || writeOrigins.includes(new URL(reviewedCase.sourceUrl).origin));
	// PHASE 09 (#24367): when the Edge Dynamic DOM category is selected, the
	// run's browser needs to reach QASE's own fixture server BEFORE the suite
	// cycle runs — the bridge's route handler and the browser policy are
	// constructed at browser creation, so the fixture origin must be known
	// here. Run-scoped trust: exact origin (127.0.0.1 + this port only),
	// server closed in the finally block, never an operator-wide allowance.
	let edgeDynFixture = null;
	const edgeDynWanted = Array.isArray(session.scopeSelection) && session.scopeSelection.includes('edge-dynamic');
	if (edgeDynWanted) {
		try {
			edgeDynFixture = await startDynamicFixture();
		} catch (error) {
			console.warn('[qa-engine] edge dynamic fixture server failed to start:', error?.message);
			edgeDynFixture = null;
		}
	}
	try {
		await runStore.setStatus(session, 'running', 'Testing the site');
		// #24398/#24401: the browser LAUNCH is the first navigation milestone —
		// a launch failure (missing WebKit libs, no display, engine unavailable)
		// is classified and recorded with the SAME structured diagnostics as
		// navigation failures, so a blocked report carries the real cause
		// instead of "observe: Not reached" + the generic sentence.
		const { narrationFor, terminalStateForCategory, executionHostLabel } = await import('./loadExecutionStates.js');
		const { classifyNavigationError, buildNavigationDiagnostics } = await import('./navigationDiagnostics.js');
		try { await progress(narrationFor('INITIALIZING')); } catch { /* best effort */ }
		const hostLabel = executionHostLabel({ engineId: session.engine, remoteWebDriverUrl: env.QASE_SAFARI_WEBDRIVER_URL, safariEnabled: env.QASE_SAFARI_ENABLED === 'true' });
		try {
			browser = await createQaBrowser({
				session, allowWrites: !scoped && allowWrites, env,
				diagnostics,			runId: session.id,
				limitPageLoads: publicBatch,
				onScreenMismatch: ({ viewport, screen }) => limitation('observe',
					`The browser reported a ${screen.width}×${screen.height} screen for the ${viewport.width}×${viewport.height} emulated viewport. Checks that depend on screen dimensions may differ on the selected device.`),
				// PHASE 09 (#24367): QASE's own fixture origin — run-scoped trusted
				// origin for this run's browser (see comment above).
				...(edgeDynFixture ? { trustedOrigins: [edgeDynFixture.url] } : {}),
				// DOM Engine (Phase 2, #21554): CDP events land in the ops console with
				// run/session correlation; the run feed stays for real work only.
				logger: { info: (event, fields) => console.info(JSON.stringify({ event, run: session.id, ...fields })) },
				publishFrame: frame => { try { runStore.publish?.(session, 'frame', { frame }); } catch { /* live view is best effort */ } },
				onBlocked: event => {
					if (event.kind === 'write_blocked') blocked.writes++;
					else blocked.offsite++;
					if (blocked.samples.length < 20) blocked.samples.push(event);
				}
			});
		} catch (launchError) {
			const category = classifyNavigationError(launchError);
			const launchFailure = buildNavigationDiagnostics({
				targetUrl: session.targetUrl,
				browser: session.browser,
				engine: session.engine,
				executionHost: hostLabel.host,
				executionHostReal: hostLabel.real,
				attemptCount: 0,
				category,
				originalError: String(launchError.message ?? launchError).slice(0, 2000),
				stage: 'Browser launch',
				navigationTimeoutMs: 30000
			});
			state.navigationFailure = launchFailure;
			try { await progress(narrationFor(terminalStateForCategory(category))); } catch { /* best effort */ }
			// Same contract as a navigation failure: expected, blocked report with
			// the structured record — never an unclassified crash.
			throw Object.assign(new Error(`The browser engine could not be launched (${category}): ${String(launchError.message ?? launchError).split('\n')[0]}`), { expected: true });
		}
		if (record) {
			record.bridge = { getLastFrame: () => browser?.getLastFrame(), stopFrames: () => browser?.stopFrames() };
			// DOM Intelligence Phase 10: the live record exposes the browser
			// bridge so approved-scenario execution can reuse THIS run's
			// browser instead of launching another.
			record.browser = browser;
		}
		fetchImpl = browser.guardedFetch(fetchImpl);
		snapshotBridge = attachSnapshotMonitor({
			enabled: options.domSnapshots === true,
			session, runStore, browser, env,
			// Phase 05.5: postgres persistence handle (null in local mode).
			repository,
			// Phase 05.1: the trigger catalogue is policy-driven; the QA engine
			// keeps the Phase 4 defaults unless the run config opts into the
			// Phase 05 checkpoints (QASE_QA_SNAPSHOT_TRIGGERS, comma-separated).
			policy: { captureTriggers: snapshotTriggerPolicy(env) },
		});
		// #23845 / RCA-002: the trigger set is bound once at function scope
		// (see the units object above) — no block-scoped duplicate here.
		// Central orchestrator (Phase 12): tracks every enabled module —
		// including snapshot, which keeps its own bridge object — and
		// produces the session.domIntelligence aggregate. Null (no-op) when
		// nothing is enabled; engines are byte-identical when all flags OFF.
		domIntel = attachDomIntelligenceMonitor({ mode: 'qa', session, runStore, browser, env, artifactStore, options: { domModuleCoverage: domModuleCoverageFrom(session) } });
		if (domIntel) {
			await domIntel.init().catch(() => {});
			// Snapshot bridge is tracked through the orchestrator so its
			// module status/timing joins the aggregate.
			if (snapshotBridge) domIntel.moduleHook('snapshot', snapshotBridge);
		}
		functionalBridge = attachFunctionalMonitor({
			enabled: options.functionalTests === true,
			session, runStore, browser, env, artifactStore,
			options: { maxScenarios: positive(env.QASE_QA_FUNCTIONAL_MAX_SCENARIOS, 40, 300) },
		});
		// #25103 (Phase 2): unified DOM Interaction Testing — same bridge
		// contract as functional; opt-in via QASE_QA_INTERACTION_TESTS=true.
		// Fire-and-guarded, observation-only; runs on its own dedicated page.
		interactionBridge = attachInteractionMonitor({
			enabled: interactionEnabled(env, 'qa'),
			session, runStore, browser, env, artifactStore, repository,
			mode: 'qa',
		});
		dynamicBridge = attachDynamicMonitor({
			enabled: dynamicEnabled(env, 'qa'),
			session, runStore, browser, env, repository, artifactStore,
		});
		layoutBridge = attachLayoutMonitor({
			enabled: layoutEnabled(env, 'qa'),
			session, runStore, browser, env, artifactStore,
		});
		runtimeBridge = attachRuntimeMonitor({
			enabled: runtimeEnabled(env, 'qa'),
			session, runStore, browser, env,
			// Phase 10 Safari SFN4 (#23332): persist diagnostic records +
			// Layer-1 in-page monitor (Safari/WebKit-compatible provider).
			repository,
		});
		// PHASE 10N (#24354): Edge Network & Runtime execution engine —
		// gated by QASE_NETWORK_RUNTIME_VALIDATION (default OFF) AND the
		// run's network-runtime scope selection. Uses THIS run's browser
		// (Edge session via the same createQaBrowser), QA diagnostics and
		// repository; the 28-step cycle runs in the finally block.
		if (env.QASE_NETWORK_RUNTIME_VALIDATION === 'true' && Array.isArray(session.scopeSelection) && session.scopeSelection.includes('network-runtime')) {
			networkRuntimeEngine = createNetworkRuntimeEngine({
				session, repository, env, browser,
				subcategorySelection: session.networkRuntimeSelection,
				// UCB-10 (#24469): explicit per-run API expectations (validated
				// at admission + in the store). Step 24.5 validates exactly
				// these; without them it runs the derived JSON-validity
				// baseline. undefined = no explicit expectations.
				apiExpectations: Array.isArray(session.apiExpectations) ? session.apiExpectations : undefined,
				// #24513 P2: per-run options (launcher → admission → store)
				// — clamped values layer over env defaults inside the engine.
				runLevelOptions: session.networkRuntimeRunOptions ?? undefined,
				// #24513 P2: per-run execution mode from the launcher options
				// (runtime-only / individual-request / full-scan default).
				mode: session.networkRuntimeRunOptions?.mode,
				requestUrl: session.networkRuntimeRunOptions?.requestUrl,
				// #24925: regression mode — the baseline run id (validated at
				// admission) plus a loadRun hook into the run store so the
				// engine can read the baseline's networkRuntime report.
				baselineRunId: session.networkRuntimeRunOptions?.mode === 'regression' ? session.networkRuntimeRunOptions?.baselineRunId : undefined,
				loadRun: options.loadRun ?? null,
			});
		}
		// PHASE 09 (#24367): Edge Dynamic DOM & Animation suite. Selection-driven:
		// any non-empty subcategory selection (or the 'edge-dynamic' scope
		// category with no narrowing → full scan) schedules the suite. The
		// environment gate ran at API admission (Edge-only), and the suite
		// itself records the brand from the REAL browser launch — never
		// assumes Edge. Runs in the finally block next to the network cycle.
		if (Array.isArray(session.scopeSelection) && session.scopeSelection.includes('edge-dynamic')) {
			const edgeDynSelection = Array.isArray(session.edgeDynSelection) && session.edgeDynSelection.length
				? session.edgeDynSelection
				: undefined; // no narrowing → full scan (all 20 subcategories)
			// Run-level options: clamped to the dynamic engine's own bounds —
			// user values outside the clamp degrade honestly, never crash.
			const { engineOptions, clamped } = resolveEdgeDynRunOptions(session.edgeDynRunOptions ?? {});
			edgeDynRun = {
				subcategoryIds: edgeDynSelection,
				engineOptions,
				clamped
			};
		}
		a11yBridge = attachAccessibilityMonitor({
			enabled: accessibilityEnabled(env, 'qa'),
			session, runStore, browser, env, artifactStore,
			// Phase 07.A: the QA executor's accessibility scenario owns scanning
			// whenever it can run (scope gating may skip it; env can force the
			// executor off, in which case the bridge scans instead).
			options: { executorPathActive: a11yInScope !== false },
		});
		{
			// #24398: the browser-safety gate runs BEFORE observe; a DNS failure or
			// private-network block here is the run's navigation failure and must
			// land in the same diagnostics taxonomy (not silently as policy text).
			const policyDecision = await browser.policyAllowsDetailed?.(session.targetUrl, true).catch(() => null) ?? null;
			const policyCode = String(policyDecision?.code ?? '');
			const isPolicyNavigationBlock = policyDecision?.allowed === false && /DNS/i.test(policyCode)
				? policyCode
				: null;
			if (isPolicyNavigationBlock) {
				const { buildNavigationDiagnostics } = await import('./navigationDiagnostics.js');
				state.navigationFailure = buildNavigationDiagnostics({
					targetUrl: session.targetUrl,
					browser: session.browser,
					browserVersion: browser?.version,
					engine: browser?.engine,
					executionHost: 'the QASE host',
					attemptCount: 1,
					category: 'dns_failure',
					originalError: policyDecision.reason,
					stage: 'Browser safety policy',
					httpStatus: undefined
				});
				state.navigationFailure.attempts = [{ attempt: 1, category: policyDecision.code, message: String(policyDecision.reason).slice(0, 300), ts: Date.now() }];
			}
		}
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
		if (reviewedCase) {
			const g = reviewedCase.generation;
			let result = state.domCaseExecution;
			if (result?.status === 'running') result = {status:'inconclusive', detail:'Execution was interrupted. The previous action was not repeated.'};
			if (!result) {
				state.domCaseExecution = {status:'running',caseNumber:reviewedCase.caseNumber,version:g.version};
				await persist({checkpoint:true, required:true});
				try {
					if (new URL(session.targetUrl).href !== reviewedCase.sourceUrl) {
						result = {status:'inconclusive',detail:'The run target differs from the reviewed source URL.'};
					} else {
						const {page, log} = await browser.openPage(primary);
						await browser.goto(page, reviewedCase.sourceUrl, log);
						result = await browser.interact(() => replayDomCase({page,record:reviewedCase,allowWrites:state.allowWrites,
							writeOrigins,allowedPaths:casePaths,save}));
					}
				} catch {
					result = {status:'inconclusive',detail:'The browser could not complete the reviewed action.'};
				}
			}
			state.domCaseExecution = {...result,caseNumber:reviewedCase.caseNumber,version:g.version,snapshotId:g.snapshotId,sourceRunId:reviewedCase.sourceRunId};
			await diagnostics.flush();
			const failed = result.status === 'failed';
			const summary = reviewedCase.caseNumber + ' · ' + reviewedCase.title + ' · ' + result.status + '. ' + result.detail;
			if (failed && !session.findings?.some(f => f.detector === 'reviewed_case')) {
				const finding = {id:randomUUID(),ts:Date.now(),title:reviewedCase.title,severity:'medium',category:'functional',url:reviewedCase.sourceUrl,
					steps:reviewedCase.steps,expected:reviewedCase.expected,actual:result.detail,evidence:g.snapshotId,status:'open',detector:'reviewed_case',selector:g.element.css};
				session.findings = [...(session.findings ?? []), finding];
				await runStore.commit(session,'finding',{finding});
			}
			const complete = ['passed','failed'].includes(result.status);
			const report = {ts:Date.now(),verdict:failed ? 'fail' : complete ? 'pass' : 'partial',summary,targetUrl:reviewedCase.sourceUrl,
				covered:complete ? [reviewedCase.title] : [],notCovered:complete ? [] : [result.detail],recommendations:[],findings:session.findings?.length ?? 0,
				qaEngine:{version:2,domCaseExecution:state.domCaseExecution,runtimeDiagnostics:diagnostics.snapshot()}};
			session.report = report;
			state.status = 'done';
			// UCB-10 (#24469): stamp the run's outcome back on the executed case
			// (11-field traceability block, fingerprint-deduped, best-effort —
			// never fails the run). Also persisted on the session so the report
			// surface can show it.
			if (testCases?.recordExecution && reviewedCase.caseNumber) {
				const { executionStatusOf, buildCaseExecutionRecord, stampCaseExecution } = await import('./testCaseExecution.js');
				const status = executionStatusOf(result, { stopped: signal?.aborted === true });
				const record = buildCaseExecutionRecord({
					caseNumber: reviewedCase.caseNumber,
					session,
					status,
					result,
					report,
					findingsCount: session.findings?.length ?? 0,
					// Navigation Testing Engine (#24509): replayed navigation cases
					// carry their Check ID on the execution record.
					checkId: session.navigationCheckId ?? null,
				});
				const stamped = await stampCaseExecution(testCases, reviewedCase.caseNumber, record);
				session.caseExecution = stamped ? record : (session.caseExecution ?? null);
			}
			await persist({checkpoint:true,required:true});
			await runStore.commit(session,'report',{report});
			await say(summary,{kind:'qa-report',id:'qa-case-' + session.id});
			await runStore.setStatus(session,'done');
			return;
		}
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

		// Phase 2.3 (#24825): one structured selection record so the Activity
		// feed can display what this run actually tests — the launcher's tool
		// (check catalog) selection, the scope selection, and the entry URL.
		// Additive and best effort; a run without selections records the
		// honest "full sweep" line. Legacy activities are untouched.
		{
			const { QA_STANDARD_TESTS } = await import('../qaTestCatalog.js');
			const testLabels = (session.selectedTests ?? []).map(id => QA_STANDARD_TESTS.find(test => test.id === id)?.title ?? id);
			const scopeLabels = (options.scopeSelection ?? []).map(id => scopeFriendly(id));
			const tools = testLabels.length ? testLabels.join(', ') : 'Full check catalog';
			const scopes = scopeLabels.length ? scopeLabels.join(', ') : 'Full testing scope';
			await activityLog.note(`Run setup · ${tools}`, `Scope: ${scopes} · Target: ${session.targetUrl}`, {
				type: 'selection', toolName: 'qa_selection', status: 'done', runId: session.id,
				selection: { selectedTests: [...(session.selectedTests ?? [])], scopeSelection: [...(options.scopeSelection ?? [])], targetUrl: session.targetUrl }
			});
		}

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
			// #24401 Phase 5: explicit execution-state ladder — the live activity
			// feed shows WHERE the run is (INITIALIZING → CONNECTING → NAVIGATING
			// → WAITING FOR PAGE → VERIFYING DOM → READY FOR INSPECTION →
			// INSPECTING) instead of a generic "running". Best effort — never
			// affects the run itself.
			const { narrationFor, terminalStateForCategory, executionHostLabel } = await import('./loadExecutionStates.js');
			const loadState = async s => { try { await progress(narrationFor(s)); } catch { /* best effort */ } };
			const hostLabel = executionHostLabel({ engineId: browser?.engine ?? session.engine, remoteWebDriverUrl: env.QASE_SAFARI_WEBDRIVER_URL, safariEnabled: env.QASE_SAFARI_ENABLED === 'true' });
			await loadState('INITIALIZING');
			// #24398: retry only TRANSIENT navigation failures (navigation_timeout,
			// browser_disconnected, dns_failure); permanent categories (ssl_certificate,
			// browser_launch, display_unavailable, http 5xx) stop after the first
			// attempt with the original error preserved. Replaces the blind 3x loop.
			let transientRetriesLeft = 3; // bounded: 1 initial + up to 3 transient retries
			const navigationAttempts = [];
			const { isTransientCategory, classifyNavigationError } = await import('./navigationDiagnostics.js');
			const logNavigationFailureOf = error => {
				// the browser-layer goto already classified into log.navigationFailure
				// (grabbed via openPage's log when available); engine-level
				// classification covers errors that never reach goto (launch).
				try { return classifyNavigationError(error); } catch { return 'unknown'; }
			};
			let attempt = 0;
			let lastError;
			while (attempt++ <= transientRetriesLeft && !stopped()) {
				try {
				await loadState(attempt > 1 ? 'NAVIGATING' : 'CONNECTING');
				const { page, log } = await openPage(session.targetUrl, { noReauth: true });
				// DOM snapshot baseline (Phase 4): captured once at run start, read-only.
				if (snapshotBridge) await snapshotBridge.captureInitial({ page }).catch(() => {});
				// Phase 05.1: readiness checkpoint — captured after the page's
				// settle condition (bounded MutationObserver quiet window) when
				// the run opted into it; fire-and-guarded, never blocks observe.
				if (snapshotBridge && effectiveSnapshotTriggers.has('readiness')) await snapshotBridge.captureReadiness({ page }).catch(() => {});
				if (domIntel) {
					// The snapshot module has no engine-level report object —
					// the bridge's stats are the honest outcome record.
					const snapshotStats = snapshotBridge?.stats?.();
					const captured = snapshotStats?.monitor?.captured ?? 0;
					await domIntel.phaseCompleted('snapshot', { status: captured > 0 ? 'completed' : 'skipped', summary: {}, findings: [], stats: snapshotStats }).catch(() => {});
				}
				mainResponse = log.mainResponse;
					// #24401: ladder milestones around the actual work.
					await loadState('WAITING FOR PAGE');
					await loadState('VERIFYING DOM');
					if (log.domAccessibility?.accessible) await loadState('READY FOR INSPECTION');
					await loadState('INSPECTING');
					cookies = await page.context().cookies();
					const finalUrl = normalizeUrl(page.url(), session.targetUrl) ?? session.targetUrl;
					const features = await inspectFeatures(page);
					const auth = await detectAuth(page);
					const passwordWall = await hasLoginForm(page);
					const aria = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '');
					const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
					const artifactId = await save(shot, `First look at ${pathOf(finalUrl)}`);
					state.loadMs = await page.evaluate(() => Math.round(performance.getEntriesByType('navigation')[0]?.loadEventEnd || 0)).catch(() => 0);
					state.loginWall = passwordWall || auth.identifierStep;
					// reviewFirstPages closes the entry page after inspecting its links.
					// A "Log in" link is only a sign-in when it leads to a real sign-in form on this site:
					// follow it before asking for an account (a link to another product's login is not this site's).
					const signIn = state.loginWall ? { url: finalUrl, form: true } : (!scoped || scoped.standard) && auth.loginLinks.length ? await confirmSignIn(auth.loginLinks, finalUrl) : undefined;
					state.signInCheck = signIn;
					if (state.loginWall) state.loginUrl = finalUrl;
					else if (signIn?.form) state.loginUrl = signIn.url;
					model.setAuth({ detected: Boolean(state.loginWall || signIn?.form || auth.sso.length || session.qaAuth?.authorized), passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: signIn?.form ? auth.loginLinks : [], sso: auth.sso, challenge: auth.challenge, loginUrl: state.loginUrl });
					model.addPage(finalUrl, { status: mainResponse?.status, title: features.title, heading: features.heading, features, login: state.loginWall, discoveredBy: 'observe', depth: 0, audited: false, auth: 'public' });
					state.observation = {
						at: Date.now(), url: reviewUrl(page.url()) ?? finalUrl, status: mainResponse?.status, title: features.title, heading: features.heading,
						features: Object.fromEntries(Object.entries(features).filter(([key, value]) => typeof value === 'number' && value > 0 && !['links', 'controls', 'headings'].includes(key))),
						links: features.links, controls: features.controls, auth: { passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: auth.loginLinks.map(pathOf), sso: auth.sso, challenge: auth.challenge },
						ariaLines: aria ? aria.split('\n').length : 0, ariaExcerpt: aria ? redact(session.id, aria.slice(0, 1200)) : undefined,
						console: log.console.length, pageErrors: log.pageErrors.length, failedRequests: log.failedRequests.length, requests: log.responses.length, screenshot: artifactId
					};
					loaded = Boolean(mainResponse) && mainResponse.status < 500;
					// #24399: DOM-accessibility gate — safe continue. When no main
					// response was captured (response race, non-HTML navigation) but
					// the document committed and the DOM is accessible (milestones
					// 3+4 from the bounded ladder), the run continues and records an
					// honest limitation instead of failing on a technicality. HTTP
					// 5xx and SSL/DNS/timeout failures are NOT rescued — those are
					// real navigation failures and take their category.
					if (!loaded) {
						const domAccess = log.domAccessibility;
						state.domAccessibility = domAccess;
						if (domAccess?.accessible && !mainResponse) {
							loaded = true;
							limitation('observe', 'The page loaded without a captured main response, but the DOM was accessible (readyState ' + (domAccess.readiness ?? 'unknown') + '), so the run continued with DOM inspection.', true);
						}
					}
					if (loaded) entryPage = page;
					else await page.close();
					await loadState('COMPLETED');
					break;
				} catch (error) {
				lastError = error;
				// #24401: terminal state for the failure, named by category.
				await loadState(terminalStateForCategory(logNavigationFailureOf(error)));
				// #24398: record the attempt with its category; retry only transient.
				const category = logNavigationFailureOf(error);
				navigationAttempts.push({ attempt, category, message: String(error?.message ?? error).split('\n')[0].slice(0, 300), ts: Date.now() });
				if (isTransientCategory(category)) { await new Promise(resolve => setTimeout(resolve, 2000 * attempt)); continue; }
				break; // permanent failure — original error preserved, no retry
			}
			}
			state.loaded = loaded;
			// #24398: assemble the structured navigation diagnostics from actual
			// execution data so report.js renders the real failure (category,
			// original error verbatim, retry count, final URL, readiness, host).
			if (!loaded) {
				const { buildNavigationDiagnostics } = await import('./navigationDiagnostics.js');
				const category = navigationAttempts.at(-1)?.category;
				state.navigationFailure = buildNavigationDiagnostics({
					targetUrl: session.targetUrl,
					browser: session.browser,
					browserVersion: typeof browser?.version === 'function' ? browser.version() : browser?.version ?? session.runtimeFacts?.browserVersion,
					engine: browser?.engine ?? session.runtimeFacts?.launchedEngineId,
					// #24401: honest execution-host label — the QASE host
					// (WebKit engine-equivalent) vs a remote Safari WebDriver
					// host when real Safari is configured. Never claimed as
					// real Safari when it is not.
					executionHost: hostLabel.host,
					executionHostReal: hostLabel.real,
					attemptCount: navigationAttempts.length || Math.max(0, attempt - 1),
					category: category ?? (mainResponse ? 'http_error_status' : 'unknown'),
					originalError: lastError ? String(lastError.message).slice(0, 2000) : (mainResponse ? `HTTP ${mainResponse.status}` : undefined),
					stage: 'Navigation',
					navigationTimeoutMs: 30000,
					httpStatus: mainResponse?.status
				});
				state.navigationFailure.attempts = navigationAttempts;
				throw Object.assign(new Error(lastError ? `The site could not be loaded (${state.navigationFailure.category}): ${String(lastError.message).split('\n')[0]}` : `The site responded with HTTP ${mainResponse?.status}.`), { expected: true });
			}
			if (!mainResponse) return 'DOM accessible, HTTP response unavailable';
			state.mainResponse = { status: mainResponse.status, headers: mainResponse.headers };
			return `HTTP ${mainResponse.status}`;
		}, () => {
			const obs = state.observation ?? {};
			const seen = Object.keys(obs.features ?? {}).filter(key => !['external_links', 'third_party', 'navigation'].includes(key));
			const auth = obs.auth ?? {};
			return `It's up (${obs.status == null ? 'HTTP status unavailable' : 'HTTP ' + obs.status}${state.loadMs ? `, ${(state.loadMs / 1000).toFixed(1)} s` : ''}): "${obs.heading || obs.title || pathOf(obs.url)}" with ${plural(obs.controls ?? 0, 'control')}${seen.length ? ` and ${seen.join(', ')}` : ''}. ${auth.passwordForm ? 'The start page is a sign-in screen.' : auth.identifierStep ? 'The start page asks for a username first (two-step sign-in).' : signInSentence(state.signInCheck, auth)}`;
		});
		mainResponse ??= state.mainResponse;
		if (!loaded) throw Object.assign(new Error('target_unreachable'), { expected: true });
		if (state.observation && (!state.phases.discover || state.pageReview)) {
			await reviewFirstPages({
				state, browser, observation: state.observation, entryPage, save, stopped,
				reopen: async () => (await openPage(session.targetUrl, { anonymous: true, noReauth: true })).page,
				allowNext: !scoped && options.maxPages > 1 && !state.loginWall && !session.qaAuth?.authorized && Date.now() < stageDeadline('discover'),
				checkpoint: () => persist({ checkpoint: true, required: true })
			});
			const review = state.pageReview;
			if (review.mobileMenu?.status === 'running') {
				Object.assign(review.mobileMenu, { status: 'inconclusive', detail: 'Run interrupted during the menu check. The action was not replayed.' });
				await persist({ checkpoint: true, required: true });
			} else if (!review.mobileMenu && !stopped() && !state.loginWall && !session.qaAuth?.authorized && browser.inScope(state.observation.url) && state.observation.status >= 200 && state.observation.status < 400 && Date.now() < budgetEnd()) {
				const mobileWanted = !scoped || (session.scopeSelection ?? []).includes('mobile-layout') || session.scopeSelection?.includes('responsive');
				if (!mobileWanted) {
					review.mobileMenu = { name: 'Mobile navigation menu', status: 'not_applicable', detail: 'Skipped: mobile layout is not in the selected scope for this run.', viewport: VIEWPORTS.mobile.label };
					await persist({ checkpoint: true, required: true });
				} else {
				const profile = primary.isMobile ? primary : VIEWPORTS.mobile;
				review.mobileMenu = { name: 'Mobile navigation menu', status: 'running', viewport: profile.label };
				await persist({ checkpoint: true, required: true });
				let menuPage;
				try {
					const opened = await openPage(state.observation.url, { profile, anonymous: true, isolated: true, noReauth: true });
					menuPage = opened.page;
					const sameEntry = reviewUrl(menuPage.url()) === reviewUrl(state.observation.url);
					const ok = opened.log.mainResponse?.status >= 200 && opened.log.mainResponse.status < 400;
					const result = sameEntry && ok ? await checkMobileMenu(menuPage, { browser, save, stopped })
						: { status: 'inconclusive', detail: 'The mobile viewport could not load the same entry page.' };
					Object.assign(review.mobileMenu, result);
					if (result.status === 'failed') addCandidates([candidate({
						detector: 'navigation.mobile_menu', category: 'navigation', title: 'Mobile menu does not open or close its navigation links',
						url: state.observation.url, viewport: profile.label, expected: result.expected, actual: result.detail,
						steps: ['Open the entry page in the mobile viewport', 'Open “' + result.control + '” and check its links', 'If links appeared, close the menu and check them again'],
						confidence: 0.9, artifactId: result.evidence.at(-1)?.artifactId
					})]);
				} catch {
					Object.assign(review.mobileMenu, { status: 'inconclusive', detail: 'The browser could not open the mobile menu check.' });
				} finally { await menuPage?.close().catch(() => {}); }
				await persist({ checkpoint: true, required: true });
				}
			}
		} else await entryPage?.close();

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
			// Phase 6.3 (#24941): exception — when a navigation-only scoped run has
			// no JEV, the NAV-### fallback pipeline needs the COMPLETE graph up
			// front: inferExpectedDestination promises a destination only when the
			// promised route already exists in the graph, so a Contact→/about
			// wrong-destination defect is only caught once /contact has been
			// discovered. Crawl everything now (same as the non-page order).
			const navFallbackCrawl = navFallback && !state.signedIn;
			const firstPages = options.order === 'page' && !navFallbackCrawl ? 1 : state.signedIn ? Math.ceil(options.maxPages / 2) : options.maxPages;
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

		// DOM Inspection standalone pass (Phase 03, #22430): QASE_QA_DOM_INSPECTION=true
		// runs one inspection on the start page even when no consumer (functional
		// tests) is enabled, so the dom-scenarios API and reporting have records.
		// Opt-in, default inherit; never alters the run's outcomes or findings.
		if (options.inspectionMode === 'standalone' && !stopped()) {
			const inspectionTarget = state.signedInUrl ?? session.targetUrl;
			let inspectionPage;
			try {
				inspectionPage = await openPage(inspectionTarget, { noReauth: true });
				const inspectionResult = await runDomInspection({ session, runStore, bridge: browser, page: inspectionPage.page, url: inspectionTarget, env, signal }).catch(() => null);
				if (inspectionResult && domIntel) await domIntel.phaseCompleted('inspection', inspectionResult).catch(() => {});
				if (inspectionResult) await activityLog.note('DOM inspection cycle completed', `${inspectionResult.elements?.length ?? 0} elements inspected; status ${inspectionResult.status?.inspectionStatus ?? 'unknown'}.`, { type: 'dom', toolName: 'qa_dom_inspection' }).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] standalone DOM inspection failed:', error?.message);
			} finally {
				await inspectionPage?.page?.close().catch(() => {});
			}
		}

		// Functional interaction cycle (Phase 7): opt-in only. Runs after
		// discovery on the start URL (or signed-in URL). Fire-and-guarded —
		// the report it produces is observation-only and never changes this
		// run's outcomes or findings.
		if (functionalBridge && !stopped()) {
			const functionalTarget = state.signedInUrl ?? session.targetUrl;
			let functionalPage;
			try {
				functionalPage = await openPage(functionalTarget, { noReauth: true });
				const functionalReport = await functionalBridge.captureFunctional({ page: functionalPage.page, url: functionalTarget }).catch(() => null);
				const functionalStats = functionalBridge.stats();
				if (functionalStats.steps > 0) {
					await activityLog.note('Functional interaction cycle completed', `${functionalStats.steps} interaction steps executed; ${functionalStats.findings} verified-defect candidates.`, { type: 'functional', toolName: 'qa_functional' });
				}
				if (domIntel) await domIntel.phaseCompleted('functional', functionalReport).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] functional cycle failed:', error?.message);
			} finally {
				await functionalPage?.page?.close().catch(() => {});
			}
		}

		// Unified DOM interaction cycle (#25103 Phase 2): opt-in only. Runs
		// after the functional cycle on the start URL (or signed-in URL) with
		// its own dedicated page. Fire-and-guarded — observation-only.
		if (interactionBridge && !stopped()) {
			const interactionTarget = state.signedInUrl ?? session.targetUrl;
			let interactionPage;
			try {
				interactionPage = await openPage(interactionTarget, { noReauth: true });
				const interactionReport = await interactionBridge.captureInteraction({ page: interactionPage.page, url: interactionTarget }).catch(() => null);
				const interactionStats = interactionBridge.stats();
				if (interactionStats.steps > 0) {
					await activityLog.note('DOM interaction cycle completed', `${interactionStats.steps} interaction steps executed; ${interactionStats.refused} refused by guards.`, { type: 'interaction', toolName: 'qa_interaction' });
				}
				// #25136 Phase 3: stash the raw cycle report the same way the
				// network-runtime/dynamic cycles do — the report surfaces (md/
				// html/UI steps timeline) render from this stash. Honest
				// failure committed like a report so the surface shows the
				// cycle's outcome instead of a silent skip.
				if (interactionReport) {
					session.domIntelPhaseReports ??= {};
					session.domIntelPhaseReports.interaction = session.domIntelPhaseReports.interaction ?? [];
					session.domIntelPhaseReports.interaction.push(interactionReport);
					try { void runStore.commit(session, 'interaction-report', { report: interactionReport }).catch(() => {}); } catch { /* best effort */ }
				}
				if (domIntel) await domIntel.phaseCompleted('interaction', interactionReport).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] interaction cycle failed:', error?.message);
			} finally {
				await interactionPage?.page?.close().catch(() => {});
			}
		}

		// Dynamic DOM/SPA/animation cycle (Phase 8): opt-in only. One passive
		// monitoring cycle on the start page after discovery. Fire-and-guarded —
		// the report it produces is observation-only and never changes this
		// run's outcomes.
		if (dynamicBridge && !stopped()) {
			const dynamicTarget = state.signedInUrl ?? session.targetUrl;
			let dynamicPage;
			try {
				dynamicPage = await openPage(dynamicTarget, { noReauth: true });
				const dynamicReport = await dynamicBridge.captureDynamic({ page: dynamicPage.page, url: dynamicTarget }).catch(() => null);
				const dynamicStats = dynamicBridge.stats();
				if (dynamicStats.cycles > 0) {
					await activityLog.note('Dynamic interaction cycle completed', `${dynamicStats.cycles} dynamic cycle(s); ${dynamicStats.findings} verified-defect candidates.`, { type: 'dynamic', toolName: 'qa_dynamic' });
				}
				if (domIntel) await domIntel.phaseCompleted('dynamic', dynamicReport).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] dynamic cycle failed:', error?.message);
			} finally {
				await dynamicPage?.page?.close().catch(() => {});
			}
		}

		if (scoped && !pageFrontier) {
			pageFrontier = createFrontier({ start: session.targetUrl, inScope: browser.inScope, maxPages: options.maxPages });
			pageFrontier.restore(state.visited);
			for (const url of state.navigationSeen ?? []) pageFrontier.add(url);
		}
		// Stage D. Plan from observation: graph × capability registry, plus reasoner journeys.
		await stage('plan', async deadline => {
			if (plan.scenarios.length) return `${plan.scenarios.length} scenarios (resumed plan)`;
			if (focusedFormWorkflow) {
				plan.scenarios.push({ ...workflowScenario(ownerWorkflow),
					...(state.signedIn && state.signedInUrl ? { start: state.signedInUrl } : {}) });
				await savePlanSnapshot('Requested Forms workflow');
				return 'One requested Forms workflow';
			}
			const derived = deriveScenarios();
			const choice = routedRouter.decide('planning');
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
			let journeys = [];
			const saveJourney = authorizedSaveJourney(model, state.allowWrites);
			if (saveJourney) journeys.push(saveJourney);
			// Page by page, only the first page is known now: journeys across pages are
			// planned once every page has been tested (planCrossPageJourneys).
			if (choice.model === 'reasoner' && options.order !== 'page') {
				const proposal = await proposeJourneys({ models, model, focus: session.testCaseSnapshot?.title ?? session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500), signal, max: options.journeys, reservedSave: saveJourney?.saveTarget });
				journeys = [...journeys.filter(j => j.origin === 'save'), ...proposal.journeys.map(item => ({ ...item, origin: 'reasoner', ...(options.order === 'page' ? { phase: 'site' } : {}) }))];
			}
			if (!journeys.length && baseModels.reasonerAvailable() && options.order !== 'page') journeys = [{ ...fallbackJourney(model), origin: 'deterministic' }];
			if (!journeys.length && !(options.order === 'page' && baseModels.reasonerAvailable())) {
				router.record({ task: 'planning', model: 'deterministic', reason: 'No reasoning model: journeys were not planned; every other scenario comes from the graph.', fallback: true });
				limitation('plan', baseModels.state.reasoner.enabled ? `AI exploratory testing was unavailable (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'no response'}); user journeys were not planned.` : 'AI exploratory testing was skipped: no reasoning model is configured, so user journeys were not planned.');
			}
			revisePlan(plan, derived.slice(0, options.maxScenarios), { trigger: `Initial plan from observing ${plural(model.stats().pages, 'page')}`, journeys });
			// The owner's own workflow ("What should work?") runs before every other check.
			const workflow = ownerWorkflow;
			if (workflow && !plan.scenarios.some(item => item.workflow)) {
				plan.scenarios.unshift({ ...workflowScenario(workflow), ...(state.signedIn && state.signedInUrl ? { start: state.signedInUrl } : {}) });
				if (savesData(workflow) && !state.allowWrites) limitation('plan', 'Your workflow saves data, but "Allow test data writes" is off: QASE follows it up to the final save and cannot confirm that saving works.');
			}
			await savePlanSnapshot(`Initial plan from observing ${plural(model.stats().pages, 'page')}`);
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
			// A fourth Firefox worker can use an idle slot when checks finish.
			// The page scheduler, load semaphore and slow-host backoff still apply.
			const freeLinkSlots = () => publicBatch() && !state.allowWrites ? Math.min(browser.engine === 'firefox' ? 4 : 5, publicSlots) : 0;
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
				if (focusedFormWorkflow && !scenario.workflow) {
					scenario.state = 'not_executed';
					scenario.reason = 'Outside the requested Forms workflow.';
					continue;
				}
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
				if (scoped && !scoped.standard && !scenario.standardCheck && scenario.unit === 'navigation'
					&& !baseModels.jevActionsAvailable?.()) {
					// Phase 6.3 (#24941): JEV unavailable for this run — the scoped
					// navigation check cannot be selected through the model, so it
					// runs through the deterministic NAV-### pipeline instead
					// (units.navigation_checks). That pipeline IS the executor in
					// this configuration, and it stamps the same traceability spine
					// (state.navigationChecks records + 'navigation_check'
					// activities + checkId-bearing findings) that Activity, Plan
					// and Results render. Never surfaced as "JEV selected" — the
					// activity feed shows qa_navigation as the actual tool.
					// When JEV IS available, the scoped path above (choosePageTool)
					// remains the executor — unchanged.
					ran += await runScenario(scenario, Math.min(deadline, plan.pageDeadline, Date.now() + slice), () => units.navigation_checks(scenario, Math.min(deadline, plan.pageDeadline, Date.now() + slice)));
				} else if (publicBatch() && scenario.phase === 'page' && scenario.scoped) {
					const checks = plan.scenarios.filter(item => item.state === 'pending' && item.phase === 'page'
						&& item.page === scenario.page && (item.scoped || item.standardCheck));
					ran += await runPublicPage({ group: checks, slots: publicSlots, deadline: Math.min(deadline, plan.pageDeadline),
						firefox: browser.engine === 'firefox',
						chromium: browser.engine === 'chromium' && !state.allowWrites,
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
				// #24398: when the navigation-diagnostics record exists (DNS
				// resolution failure etc.), the limitation text carries the
				// category and original error instead of the generic policy line.
				if (state.navigationFailure?.category) limitation('observe', `${error.message} Navigation failure classified as ${state.navigationFailure.category}: ${state.navigationFailure.originalError ? String(state.navigationFailure.originalError).split('\n')[0].slice(0, 200) : 'the target could not be resolved.'} ${state.navigationFailure.recommendedAction ?? ''}`.slice(0, 500), true);
				else limitation('observe', error.message, true);
			} else if (!error?.expected && !stopped()) {
			console.error('[qa-engine] unexpected failure; publishing what was collected:', error);
			limitation(state.phase, `The run hit an unexpected error during "${state.phase}" and published the results collected so far: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`, true);
		}
	} finally {
		if (record) record.qaAnswer = undefined;
		// Runtime diagnostics cycle (DOM Intelligence Phase 9): opt-in only.
		// Passive harvest of console errors / failed requests / page errors
		// collected during the run's browsing, correlated and classified
		// honestly. Fire-and-guarded — never changes this run's outcomes.
		if (runtimeBridge && !stopped()) {
			const runtimeTarget = state.signedInUrl ?? session.targetUrl;
			let runtimePage;
			try {
				runtimePage = await openPage(runtimeTarget, { noReauth: true });
				await runtimePage.page.waitForTimeout(1200).catch(() => {});
				const report = await runtimeBridge.captureRuntime({ page: runtimePage.page, log: runtimePage.log }).catch(() => null);
				const stats = runtimeBridge.stats();
				if (stats.cycles > 0 && report) {
					await activityLog.note('Runtime diagnostics cycle completed', `${report.summary.diagnostics ?? 0} diagnostic record(s); ${report.summary.informational ?? 0} informational; ${report.summary.findings ?? 0} finding candidate(s).`, { type: 'runtime', toolName: 'qa_runtime' });
				}
				if (domIntel) await domIntel.phaseCompleted('runtime', report).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] runtime diagnostics cycle failed:', error?.message);
			} finally {
				await runtimePage?.page?.close().catch(() => {});
			}
		}

		// PHASE 10N (#24354): Microsoft Edge Network & Runtime Validation
		// cycle — the 28-step execution engine over a REAL Edge page. Opt-in
		// only (QASE_NETWORK_RUNTIME_VALIDATION, default OFF); runs only when
		// the run selected the network-runtime scope; fire-and-guarded so it
		// never changes this run's outcomes. #24926: the cycle launches its
		// OWN dedicated Edge browser (engineOverride 'edge', the canonical
		// cross-browser fan-out pattern) so monitoring runs on an actual
		// Microsoft Edge session regardless of the run's primary engine —
		// Chrome/Safari primary paths are untouched. Honest failure: when no
		// branded Edge binary exists on the host, the cycle records an
		// 'engine-unavailable' failed report, NEVER a silent Chromium
		// relabel (ucb04 R3 contract). QA diagnostics (masking), the CDP
		// surface and persistence are reused; no duplicate listeners (the
		// engine's own providers are detached in its verified teardown step).
		if (networkRuntimeEngine && !stopped()) {
			const networkTarget = state.signedInUrl ?? session.targetUrl;
			let networkBrowser;
			let networkPage;
			// #24926: honest-failure stub — committed like a report so the
			// dashboard shows the cycle's outcome instead of a silent skip.
			const unavailableReport = reason => {
				const report = {
					status: 'failed',
					failureKind: 'engine-unavailable',
					reason: String(reason).slice(0, 300),
					steps: [{ id: 1, name: 'launch Edge browser', status: 'failed', detail: String(reason).slice(0, 300) }],
					records: [], issues: [], summary: { diagnostics: 0, informational: 0, findings: 0 },
					runAt: new Date().toISOString(),
				};
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.networkRuntime = session.domIntelPhaseReports.networkRuntime ?? [];
				session.domIntelPhaseReports.networkRuntime.push(report);
				try { void runStore.commit(session, 'network-runtime-report', { report }).catch(() => {}); } catch { /* best effort */ }
				console.warn('[qa-engine] network & runtime cycle: Edge engine unavailable —', reason);
				progress('Network & Runtime · Edge engine unavailable (honest failure, no Chromium relabel)');
			};
			try {
				// #24926: dedicated Edge browser for the cycle — the run's own
				// engine (chromium/firefox/webkit) stays primary for everything
				// else. createQaBrowser + engineOverride 'edge' resolves the
				// branded binary from the local browser registry and throws
				// ENGINE_UNAVAILABLE when it is absent (honest, actionable).
				try {
					networkBrowser = await createQaBrowser({
						session: { ...session, engine: 'edge', engineOverride: 'edge' },
						env, runId: session.id, allowWrites: false,
					});
				} catch (error) {
					unavailableReport(error?.code === 'ENGINE_UNAVAILABLE'
						? error?.message
						: `The Microsoft Edge browser could not be launched for the Network & Runtime cycle: ${String(error?.message ?? error)}`);
					networkBrowser = null;
				}
				if (networkBrowser) {
					const opened = await networkBrowser.openPage({});
					networkPage = opened;
					await networkBrowser.goto(networkPage.page, networkTarget, networkPage.log).catch(() => {});
					const report = await networkRuntimeEngine.execute({
						page: networkPage.page,
						log: networkPage.log,
						// CDP for THIS dedicated page via its own context (not the
						// browser bridge's WeakMap cache — the engine detaches the
						// session in its verified teardown step 27). Edge is
						// Chromium-family so the CDP surface works unchanged.
						chromeSession: () => networkPage.page.context().newCDPSession(networkPage.page),
						diagnostics,
						session,
						runStore,
						signal: { get aborted() { return stopped(); } },
						// #24924: correlation signals — the run's recorded
						// interactions (evidence-id stamped) and the DOM findings
						// published so far flow into the networkRuntime correlation
						// pass; the engine links related findings instead of filing
						// duplicates, and degrades honestly to error↔response
						// correlation when nothing was recorded.
						interactions: interactionSignals,
						domFindings: (session.findings ?? []).map(finding => ({
							id: finding.id, url: finding.url, category: finding.category, title: finding.title,
						})),
						onProgress: progressDetail => { void progress(`Network & Runtime · ${progressDetail.name}`); },
					}).catch(error => ({ status: 'failed', error: String(error?.message ?? error), steps: [] }));
					if (report?.status && report.status !== 'invalid') {
						await activityLog.note('Network & Runtime validation cycle completed', `${report.records?.length ?? 0} diagnostic record(s); ${report.summary?.findings ?? 0} finding candidate(s); ${report.steps?.filter(s => s.status === 'completed').length ?? 0}/${report.steps?.length ?? 28} steps completed.`, { type: 'network-runtime', toolName: 'qa_network_runtime' });
					}
				// Stash for the dashboard (ticket #24360) — same pattern the
				// runtime cycle uses for domIntelPhaseReports.
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.networkRuntime = session.domIntelPhaseReports.networkRuntime ?? [];
				if (report?.steps?.length) session.domIntelPhaseReports.networkRuntime.push(report);
				try { await runStore.commit(session, 'network-runtime-report', { report }); } catch { /* best effort */ }
				// Phase 12 #24962: harvest the cycle's classified issues into
				// QA candidates on the session so the bug-detection spine
				// (report-event listener) collects them as a real channel.
				// Additive + fail-soft: a harvest failure never touches the
				// run's own outcomes.
				try {
					const channels = harvestEdgeChannels(session, { runId: session.id });
					if (Object.keys(channels).length) {
						session.domIntelPhaseReports = { ...session.domIntelPhaseReports, ...channels };
					}
				} catch { /* channel harvest is best-effort, never run-altering */ }
			}
			} catch (error) {
				console.warn('[qa-engine] network & runtime validation cycle failed:', error?.message);
			} finally {
				await networkPage?.page?.close().catch(() => {});
				await networkBrowser?.close?.().catch(() => {});
			}
		}

		// PHASE 09 (#24367): Edge Dynamic DOM & Animation execution cycle —
		// one suite run over the selected subcategories. The suite reuses
		// this run's browser (an Edge session when the run selected the Edge
		// category — branded binary or honest fallback, both recorded), the
		// dynamic engine (runDynamicTests per fixture route) and the
		// activity-log → SSE channel for per-subcategory progress. The report
		// is stashed for the dashboard (#24368) and never changes this run's
		// outcomes — same contract as the other observation cycles.
		if (edgeDynRun && !stopped()) {
			try {
				const edgeDynReport = await runEdgeDynSuite({
					session,
					openPage,
					subcategoryIds: edgeDynRun.subcategoryIds,
					browser,
					runLevelOptions: session.edgeDynRunOptions ?? null,
					fixture: edgeDynFixture,
					repository,
					artifactStore,
					env,
					runStore,
					signal: { get aborted() { return stopped(); } },
					onProgress: (subcategoryId, state, detail) => {
						// Per-subcategory live progress rides the existing
						// activityLog.note channel (runStore.addActivity →
						// SSE). Real transitions only, bounded detail.
						void activityLog.note(`Edge Dynamic DOM · ${String(subcategoryId).replace(/-/g, ' ')} ${state}`,
							String(detail ?? '').slice(0, 200),
							{ type: 'edge-dynamic', toolName: 'qa_edge_dynamic', status: state === 'completed' ? 'done' : state === 'failed' ? 'failed' : 'running' });
					}
				}).catch(error => ({ status: 'failed', error: String(error?.message ?? error), subcategories: [], summary: null }));
				const summary = edgeDynReport?.summary;
				if (summary) {
					await activityLog.note('Edge Dynamic DOM & Animation cycle completed',
						`${summary.completed}/${summary.subcategories} subcategory(ies) completed; ${summary.notSupported ?? 0} not supported; ${summary.findings ?? 0} finding(s); ${summary.falsePositiveRisks ?? 0} expected-clean warning(s).`,
						{ type: 'edge-dynamic', toolName: 'qa_edge_dynamic', status: 'done' });
				}
				// Stash for the dashboard (#24368) + report extension
				// (#24369) — same pattern the network runtime cycle uses.
				// The browser brand in this report is derived from the REAL
				// launch (runContext, Phase 09 #24365) — never assumed Edge.
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.edgeDynamic = session.domIntelPhaseReports.edgeDynamic ?? [];
				session.domIntelPhaseReports.edgeDynamic.push(edgeDynReport);
				try { await runStore.commit(session, 'edge-dynamic-report', { report: edgeDynReport }); } catch { /* best effort */ }
			} catch (error) {
				console.warn('[qa-engine] edge dynamic DOM cycle failed:', error?.message);
			}
		}

		// P13-3 (#24991): Edge central-orchestration cycle — the QA-run path
		// drives the Prompt A engine (the ONE orchestrator service instance
		// from app.js — never a second controller). Armed only when the
		// session pins branded Edge (engine/engineOverride 'edge', i.e. the
		// cross-browser fan-out sub-executions; Chrome/Safari/Firefox runs
		// never enter) AND the handle was injected. Fire-and-guarded: the
		// cycle records its outcome honestly on the session and never
		// changes this run's own outcomes.
		if (edgeOrchestrator && typeof edgeOrchestrator.start === 'function'
			&& env.QASE_EDGE_ORCH_FROM_RUN !== 'false'
			&& isEdgeOrchestrationEligible(session) && !stopped()) {
			try {
				// §15.4: map the run's DOM module selection to EDGE ids with
				// dependency auto-include (planner validates the same graph —
				// missing deps are REJECTED, never silently dropped).
				const mapped = domSelectionToEdgeModules(session.domModuleSelection);
				// A selection that maps to NOTHING (all ids unknown) is an
				// honest empty plan — record it and DO NOT start a 0-module
				// execution. No selection at all = full sweep (engine
				// default); a non-empty mapping = selective execution.
				const startRequest = {
					runId: session.id,
					targetUrl: session.targetUrl,
					mode: 'hybrid',
					requestedBy: session.ownerUserId ?? 'qa-engine',
					// P13-3 (spec step 4): the run's P13-2 channel pin rides
					// the orchestration launch (service → controller →
					// session → createQaBrowser browserChannel resolution).
					...(session.browserChannel ? { browserChannel: session.browserChannel } : {}),
					...(mapped.modules ? { modules: mapped.modules } : {}),
				};
				let orchResult = null;
				if (Array.isArray(mapped.modules) && mapped.modules.length === 0) {
					// Honest empty plan: every selected DOM id was unknown.
					// Recorded, skipped — no 0-module execution started.
					orchResult = { status: 400, error: `no Edge orchestration modules map to the DOM selection (${mapped.dropped.join(', ')}) — nothing to orchestrate` };
				} else {
					try {
						orchResult = await edgeOrchestrator.start(startRequest);
					} catch (error) {
						orchResult = { status: 500, error: String(error?.message ?? error) };
					}
				}
				// Honest outcome record — every branch is recorded, none
				// silently swallowed. 409 duplicate = "already active" (the
				// engine's own duplicate guard — no second controller).
				const orchRecord = {
					cycle: 'edge-orchestration',
					runId: session.id,
					startedAt: new Date().toISOString(),
					requestedModules: mapped.modules ?? 'full-sweep',
					autoIncluded: mapped.autoIncluded,
					droppedDomModules: mapped.dropped,
					result: orchResult?.status === 202
						? { status: 'started', executionId: orchResult.executionId }
						: (orchResult?.status === 409
							? { status: 'duplicate', note: orchResult.error ?? 'an orchestration is already active for this run', activeExecutionId: orchResult.activeExecutionId }
							: (orchResult?.status === 400
								? { status: 'rejected', note: orchResult.error ?? 'module selection rejected by the planner' }
								: (orchResult?.status === 503
									? { status: 'engine-unavailable', note: orchResult.error ?? 'the Edge orchestration engine is unavailable' }
									: { status: 'failed', note: orchResult?.error ?? 'unknown orchestration start failure' }))),
				};
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.edgeOrchestration = session.domIntelPhaseReports.edgeOrchestration ?? [];
				session.domIntelPhaseReports.edgeOrchestration.push(orchRecord);
				try { await runStore.commit(session, 'edge-orchestration-report', { record: orchRecord }); } catch { /* best effort */ }
				const stateNote = orchRecord.result.status === 'started'
					? `orchestration ${orchRecord.result.executionId} started (${Array.isArray(orchRecord.requestedModules) ? `${orchRecord.requestedModules.length} module(s)` : 'full sweep'}${orchRecord.autoIncluded.length ? `; deps auto-included: ${orchRecord.autoIncluded.join(', ')}` : ''})`
					: `orchestration not started (${orchRecord.result.status}: ${orchRecord.result.note ?? ''})`;
				await activityLog.note('Edge orchestration cycle', stateNote, { type: 'edge-orchestration', toolName: 'qa_edge_orchestration', status: orchRecord.result.status === 'started' ? 'done' : 'failed' });
				progress(`Edge Orchestration · ${stateNote}`);
			} catch (error) {
				console.warn('[qa-engine] edge orchestration cycle failed:', error?.message);
			}
		}

		// UCB-08 (#24467): Backend & Database validation cycle — env-gated
		// (QASE_BACKEND_VALIDATION) and additionally authorized against an
		// explicit TEST database (production hard-refused inside the
		// module). Read-only checks only; failure candidates flow through
		// the SAME funnel as every other detector (addCandidates → triage →
		// classify → capability coverage) — no second issue pipeline. The
		// connection config comes exclusively from backend env keys.
		if (backendRunWanted && !stopped()) {
			try {
				const { runBackendValidation } = await import('./backendValidation.js');
				const { report: backendReport, candidates: backendCandidates } = await runBackendValidation({
					session,
					env,
					subcategorySelection: session.backendDbSelection,
					logger: console
				});
				// Honest unit state: only mark the unit EXECUTED when the
				// validation actually ran its checks. A gate refusal
				// ('refused') or a connect-time failure ('failed') is a
				// Blocked/failed outcome, NOT a passed capability row —
				// capabilityCoverage would otherwise flip backend_schema and
				// backend_integrity to 'passed' off a run that never queried
				// the database (UCB-08 review WARN).
				const ranChecks = Array.isArray(backendReport.checks)
					&& backendReport.checks.some(check => check.id !== 'connectivity' || check.status === 'passed');
				state.backendDbRan = backendReport.status === 'completed' || (backendReport.status === 'failed' && ranChecks);
				if (!state.backendDbRan) {
					state.backendDbBlocked = backendReport.status === 'refused'
						? (backendReport.notes?.[0] ?? 'Backend validation was refused by the safety gate.')
						: (backendReport.checks?.find(check => check.status === 'failed')?.detail ?? 'Backend database validation failed.');
				}
				await activityLog.note('Backend & Database validation cycle completed',
					`${backendReport.status}; ${backendReport.checks?.length ?? 0} check(s) run; ${backendCandidates.length} candidate(s).`,
					{ type: 'backend', toolName: 'qa_backend_db', status: backendReport.status === 'completed' ? 'done' : 'failed' });
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.backendDb = session.domIntelPhaseReports.backendDb ?? [];
				session.domIntelPhaseReports.backendDb.push(backendReport);
				try { await runStore.commit(session, 'backend-db-report', { report: backendReport }); } catch { /* best effort */ }
				if (backendCandidates.length) addCandidates(backendCandidates);
			} catch (error) {
				console.warn('[qa-engine] backend validation cycle failed:', error?.message);
			}
		}

		// UCB-09 (#24468): OWASP ZAP integration cycle — runs whenever a ZAP
		// daemon is configured (QASE_ZAP_URL). Passive baseline (spider +
		// alert harvest) by default; active scan only with BOTH the env gate
		// and this run's confirmed securityAuthorization. Unconfigured →
		// honest 'not-configured' report; the zap_passive capability row
		// stays unsupported. Never simulated.
		if (zapWanted && !stopped()) {
			try {
				const { runZapScan } = await import('./zapIntegration.js');
				const { report: zapReport, candidates: zapCandidates } = await runZapScan({
					session,
					env,
					logger: console
				});
				// Honest unit state: the unit only ran when a scan was
				// actually attempted against a reachable daemon (spider
				// accepted). Refusals/unreachable/failed runs surface as
				// notes/limitations, never as a passed capability row.
				const attempted = zapReport.status === 'completed' || zapReport.status === 'failed';
				state.zapRan = attempted;
				if (!attempted && zapReport.status !== 'not-configured') {
					state.zapBlocked = zapReport.notes?.[0] ?? `ZAP scan status: ${zapReport.status}.`;
				}
				await activityLog.note('OWASP ZAP cycle completed',
					`${zapReport.status} (${zapReport.mode}); ${zapReport.checks?.length ?? 0} check(s); ${zapCandidates.length} candidate(s).`,
					{ type: 'security', toolName: 'qa_zap', status: zapReport.status === 'completed' ? 'done' : 'failed' });
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.zap = session.domIntelPhaseReports.zap ?? [];
				session.domIntelPhaseReports.zap.push(zapReport);
				try { await runStore.commit(session, 'zap-report', { report: zapReport }); } catch { /* best effort */ }
				if (zapCandidates.length) addCandidates(zapCandidates);
			} catch (error) {
				console.warn('[qa-engine] ZAP cycle failed:', error?.message);
			}
		}

		// UIC-12 (#24554): Cross-Page UI Consistency cycle — gated by
		// QASE_UI_CONSISTENCY_VALIDATION (default OFF, admission already
		// 422-refused the scope selection otherwise) AND the run's
		// cross-page-consistency scope selection. Runs over THIS run's
		// already-mapped pages (state.pages) using the run's own browser +
		// openPage factory; fire-and-guarded — never changes this run's
		// outcomes; candidates flow through the SAME addCandidates funnel.
		if (env.QASE_UI_CONSISTENCY_VALIDATION === 'true'
			&& Array.isArray(session.scopeSelection)
			&& session.scopeSelection.includes('cross-page-consistency')
			&& !stopped()) {
			try {
				const { runUiConsistencyCycle } = await import('./uiConsistency/runner.js');
				const mappedPages = state.pages
					? Object.keys(state.pages).filter(url => typeof url === 'string' && url.startsWith('http'))
					: [];
				const uicReport = await runUiConsistencyCycle({
					session,
					openPage,
					pages: mappedPages,
					browser,
					artifactStore,
					runStore,
					env,
					signal: { get aborted() { return stopped(); } },
					onProgress: detail => { void progress(`Cross-Page Consistency · ${String(detail).replace(/^Cross-Page Consistency · /, '')}`); }
				}).catch(error => ({ status: 'failed', error: String(error?.message ?? error), steps: [], subcategories: [], summary: null, candidates: [] }));
				if (uicReport?.status && uicReport.status !== 'refused') {
					await activityLog.note('Cross-Page UI Consistency cycle completed',
						`${uicReport.status}; ${uicReport.summary?.subcategories ?? 0} subcategory verdict(s) (${uicReport.summary?.completed ?? 0} completed, ${uicReport.summary?.inconclusive ?? 0} inconclusive, ${uicReport.summary?.skipped ?? 0} skipped); ${uicReport.candidates?.length ?? 0} candidate(s), ${uicReport.summary?.findings ?? 0} defect(s); ${uicReport.summary?.pagesConsidered ?? 0} page(s).`,
						{ type: 'cross-page-consistency', toolName: 'qa_ui_consistency', status: uicReport.status === 'completed' ? 'done' : 'failed' });
				} else if (uicReport?.status === 'refused') {
					await activityLog.note('Cross-Page UI Consistency cycle refused',
						String(uicReport.reason ?? '').slice(0, 300),
						{ type: 'cross-page-consistency', toolName: 'qa_ui_consistency', status: 'inconclusive' });
				}
				// Stash for the dashboard (UIC-12 UI) — same pattern as the
				// network-runtime and edge-dynamic cycles.
				session.domIntelPhaseReports ??= {};
				session.domIntelPhaseReports.uiConsistency = session.domIntelPhaseReports.uiConsistency ?? [];
				if (uicReport?.steps?.length) session.domIntelPhaseReports.uiConsistency.push(uicReport);
				try { await runStore.commit(session, 'ui-consistency-report', { report: uicReport }); } catch { /* best effort */ }
				// Defect + informational candidates flow through the SAME
				// funnel as every other detector (mergeCandidates already ran
				// inside the runner; the funnel's addCandidates enriches with
				// engine/page context and dedupe/triage handles the rest).
				if (Array.isArray(uicReport?.candidates) && uicReport.candidates.length) {
					addCandidates(uicReport.candidates);
				}
			} catch (error) {
				console.warn('[qa-engine] cross-page UI consistency cycle failed:', error?.message);
			}
		}

		// Layout analysis cycle (DOM Intelligence Phase 5): opt-in only,
		// read-only. Fire-and-guarded — never changes this run's outcomes.
		if (layoutBridge && !stopped()) {
			const layoutTarget = state.signedInUrl ?? session.targetUrl;
			let layoutPage;
			try {
				layoutPage = await openPage(layoutTarget, { noReauth: true });
				await layoutPage.page.waitForTimeout(600).catch(() => {});
				const layoutReport = await layoutBridge.captureLayout({ page: layoutPage.page, url: layoutTarget }).catch(() => null);
				const layoutStats = layoutBridge.stats();
				if (layoutStats.cycles > 0 && layoutReport) {
					await activityLog.note('Layout analysis cycle completed', `${layoutStats.cycles} layout cycle(s); ${layoutStats.findings} layout defect candidate(s) at ${layoutReport.summary?.elements ?? 0} element(s).`, { type: 'layout', toolName: 'qa_layout' });
				}
				if (domIntel) await domIntel.phaseCompleted('layout', layoutReport).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] layout cycle failed:', error?.message);
			} finally {
				await layoutPage?.page?.close().catch(() => {});
			}
		}

		// Accessibility analysis cycle (DOM Intelligence Phase 6): opt-in
		// only. axe-core + custom WCAG checks on the run's start page.
		// Fire-and-guarded — never changes this run's outcomes.
		if (a11yBridge && !stopped()) {
			const a11yTarget = state.signedInUrl ?? session.targetUrl;
			let a11yPage;
			try {
				a11yPage = await openPage(a11yTarget, { noReauth: true });
				await a11yPage.page.waitForTimeout(400).catch(() => {});
				const a11yReport = await a11yBridge.captureAccessibility({ page: a11yPage.page, url: a11yTarget }).catch(() => null);
				const a11yStats = a11yBridge.stats();
				if (a11yStats.cycles > 0 && a11yReport) {
					await activityLog.note('Accessibility analysis cycle completed', `${a11yReport.findings?.length ?? 0} accessibility finding(s); axe ${a11yReport.axeVersion ?? 'not run'}; criteria: ${Object.keys(a11yReport.criteria ?? {}).slice(0, 5).join(', ') || 'none'}.`, { type: 'accessibility', toolName: 'qa_a11y' });
				}
				if (domIntel) await domIntel.phaseCompleted('accessibility', a11yReport).catch(() => {});
			} catch (error) {
				console.warn('[qa-engine] a11y cycle failed:', error?.message);
			} finally {
				await a11yPage?.page?.close().catch(() => {});
			}
		}


		if (session.pendingQuestion?.kind === 'qa_credentials') {
			session.pendingQuestion = undefined;
			try { await runStore.commit(session, 'question', { question: null }); } catch { /* best effort */ }
		}
		// DOM Intelligence Phase 11: stash the phase reports on the session
		// BEFORE the bridges are disposed — the bug-detection listener reads
		// them from the 'report' event later. Bounded, best-effort.
		try {
			// PHASE 09 (#24367): MERGE, never overwrite — the network-runtime
			// and edge-dynamic cycles already stashed their reports in these
			// slots during the finally block. The bridge readings only fill
			// the bridge-owned slots.
			session.domIntelPhaseReports = {
				...session.domIntelPhaseReports,
				functional: functionalBridge?.reports?.() ?? [],
				dynamic: dynamicBridge?.cycles?.() ?? [],
				runtime: runtimeBridge?.cycles?.() ?? [],
				layout: layoutBridge?.reports?.() ?? [],
				a11y: a11yBridge?.reports?.() ?? [],
			};
		} catch { /* stashing is best-effort; detection runs with what exists */ }
		// Central orchestrator finish (Phase 12): aggregate all tracked
		// modules, stash session.domIntelligence for the report section and
		// the bug-detection listener. Never blocks the run.
		if (domIntel) await domIntel.finish({ cancelled: stopped() }).catch(() => {});
		// Phase 13.4 (migration 057): persist the per-module DOM analytics
		// summary from the ORCHESTRATOR's stored aggregate — bounded counts
		// only, never recomputed, never invented. Best-effort: a persistence
		// failure never fails the run; the session record carries the same
		// data for the report either way.
		if (repository?.persistDomAnalyticsSummary && session.domIntelligence?.modules?.length) {
			try {
				await repository.persistDomAnalyticsSummary({
					runId: session.id,
					modules: session.domIntelligence.modules.map(m => ({
						moduleId: m.id,
						status: m.status,
						checks: m.checks ?? {},
						findings: m.findings ?? 0,
						evidence: 0,
						errors: 0,
						durationMs: 0
					}))
				});
			} catch (error) {
				console.warn('[qa-engine] DOM analytics persistence failed:', error?.message);
			}
		}
		// UCB-07 (#24466): the PRIMARY engine's LAB vitals — collected while
		// the primary browser is still open (one extra isolated page, same
		// Phase 10N collector, own dispose). Runs only when the cross-browser
		// fan-out is enabled (the comparison needs ≥2 engines); failure is
		// soft (null vitals → honest absence, never a run error).
		// (the collection below re-uses the Phase 10N collector; outer-scope
		// `primaryVitals` declared at the top of runQaEngine).
		primaryVitals = null;
		if (env.QASE_CROSS_BROWSER === 'true') {
			try {
				const { installWebVitalsCollector, readWebVitals, disposeWebVitalsCollector } = await import('../networkRuntime/webVitals.js');
				const vitalsPage = await browser.openPage(primaryProfile(session), { isolated: true }).catch(error => { console.warn('[ucb07] primary vitals openPage failed:', error?.message); return null; });
				if (vitalsPage?.page) {
					try {
						const installed = await installWebVitalsCollector(vitalsPage.page).catch(error => { console.warn('[ucb07] install failed:', error?.message); return null; });
						await browser.goto(vitalsPage.page, session.targetUrl, vitalsPage.log ?? {}, { timeoutMs: 30000 }).catch(() => {});
						if (installed?.installed === true) primaryVitals = await readWebVitals(vitalsPage.page).catch(error => { console.warn('[ucb07] read failed:', error?.message); return null; });
					} finally {
						await disposeWebVitalsCollector(vitalsPage.page).catch(() => {});
						await vitalsPage.page.close().catch(() => {});
					}
				}
			} catch { primaryVitals = null; }
		}
		await snapshotBridge?.dispose().catch(() => {});
		await functionalBridge?.dispose().catch(() => {});
		await dynamicBridge?.dispose().catch(() => {});
		await runtimeBridge?.dispose().catch(() => {});
		await layoutBridge?.dispose().catch(() => {});
		await a11yBridge?.dispose().catch(() => {});
		await browser?.close().catch(() => {});
		// PHASE 09 (#24367): the fixture server this run owns. Closed AFTER
		// the browser so no in-flight fixture request is orphaned mid-page.
		await edgeDynFixture?.close?.().catch(() => {});
	}

	await diagnostics.flush();
	state.runtimeDiagnostics = diagnostics.snapshot();
	if (state.runtimeDiagnostics.status !== 'Completed') limitation('observe', 'Runtime diagnostics: ' + state.runtimeDiagnostics.status + '. ' + (state.runtimeDiagnostics.reason || state.runtimeDiagnostics.issues.join('. ') || (state.runtimeDiagnostics.dropped ? 'Event retention limit reached.' : state.runtimeDiagnostics.unobservedContracts?.length ? 'Some configured contracts were not exercised.' : 'No browser page was observed.')), true);

	// Triage and publish always run, even after a stop or failure.
	if (scoped && !state.pageLimitNoted && state.navigationSeen?.some(url => !pages.has(url) && !state.visited.includes(url))) {
		limitation('execute', 'The run ended with discovered pages still waiting for checks.', true);
	}
	if (stopped()) limitation(state.phase, 'Stopped by the user before the plan finished; the report covers the work completed until then.', true);
	closeOutPlan(plan, stopped() ? 'Stopped by the owner before this scenario ran.' : !loaded ? 'The target could not be loaded.' : 'The run time budget ended before this scenario ran.');
	for (const scenario of plan.scenarios) {
		const gap = plannedSaveGap(scenario);
		if (!gap) continue;
		scenario.evidenceGap = gap;
		if (scenario.state === 'passed') { scenario.state = 'inconclusive'; scenario.reason = gap; }
		limitation('forms', gap, true);
	}
	const notRun = plan.scenarios.filter(item => item.state === 'not_executed');
	const missedActions = plan.scenarios.filter(item => item.modelGap && item.state === 'inconclusive');
	if (missedActions.length) limitation('execute', `JEV could not select an action for ${plural(missedActions.length, 'check')}. Those checks remain inconclusive. See the individual checks for the reason.`, true);
	if (notRun.length && loaded) {
		limitation('execute', `${plural(notRun.length, 'planned scenario')} did not run (${notRun.slice(0, 4).map(item => item.title).join('; ')}${notRun.length > 4 ? '…' : ''}).`, true);
		// DAE F13 (#24691): when the not-run remainder is the budget close-out
		// (scenarios carry the time-budget reason), say so explicitly — the
		// unified controller's truncation detector (sessionTruncatedByBudget)
		// matches TIME-budget limitations only, and without this marker the
		// most common real truncation (mid-execute exhaustion) was invisible
		// to the continuation loop.
		if (notRunIsBudgetCloseOut(notRun)) {
			const message = budgetRemainderMessage(notRun.length);
			if (message) limitation('execute', message, true);
		}
	}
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
	routedRouter.decide('verification');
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
			scenario.state = scenario.evidenceGap ? 'inconclusive' : (scoped ? 'inconclusive' : 'passed');
			const timing = result.dismissed.some(i => i.detector === 'motion.janky_animation' && i.scenarioIds?.includes(scenario.id));
			scenario.reason = scenario.evidenceGap
				|| (timing ? 'Animation timing was flagged but verification did not confirm a defect.'
				: `${plural(scenario.candidates ?? 0, 'possible issue')} dismissed by verification.`);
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
		if (browser?.assetStats && publicBatch() && !state.allowWrites && browser.engine === 'chromium') {
			state.coverage.staticAssets = browser.assetStats();
		}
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
		// Phase 11 B (#21821): prior findings/bugs for cross-run duplicate
		// detection. The engine's runStore has no cross-run view, so dedupe is
		// skipped here unless the caller provides a lookup (app.js does).
		const priorFindings = options.priorFindings ? await options.priorFindings().catch(() => []) : [];
		const priorBugs = options.priorBugs ? await options.priorBugs().catch(() => []) : [];
		const priorByFingerprint = new Map(priorFindings.filter(row => row.fingerprint).map(row => [row.fingerprint, row]));
		// Phase 11 B (#21821): cross-engine evidence correlation. Runs AFTER
		// triage (only promoted findings get evidence) and BEFORE the publish
		// loop (so refs land on the stored finding). Fail-soft: a correlation
		// error never blocks the finding from being published.
		let correlations = new Map();
		try {
			const signals = [...evidenceSignals(), ...interactionSignals];
			if (signals.length) correlations = correlateEvidence({ findings: result.findings.map(item => ({ ...item, ts: item.ts ?? Date.now() })), signals, windowMs: 10_000 });
		} catch (error) { console.warn('[qa-engine] evidence correlation failed (findings publish unaffected):', error?.message); }
		// Phase 11 B (#21821): classification context from the observed run +
		// cross-run occurrence counting (same fingerprint seen in prior runs).
		const classifyContext = {
			targetReachable: state.loaded !== false,
			baseHttpStatus: state.observation?.status ?? state.mainResponse?.status,
			workflows: session.mode
		};
		const runCountFor = fingerprint => {
			if (!fingerprint) return 1;
			return priorByFingerprint.has(fingerprint) ? 2 : 1;
		};
		for (const [index, item] of result.findings.entries()) {
			// DAE F13 (#24691) round-4: continuation relaunches re-enter triage
			// over the ACCUMULATED candidate list (state.candidates survives the
			// slice), so candidates already published by the truncated slice
			// would re-verify and re-publish with FRESH UUIDs — duplicate
			// findings in the same run (reviewer round-4 FAIL). Skip anything
			// whose fingerprint is already published on this session; the
			// prior finding row (with its evidence and dedupe links) is kept,
			// never duplicated. Fingerprint-less items (legacy candidates) fall
			// back to a structural title+selector+url match.
			if (alreadyPublished(item, session.findings)) continue;
			const fix = refined.fixes?.get(index) ?? item.fix ?? DEFAULT_FIX[item.category] ?? DEFAULT_FIX.functional;
			const finding = redact(session.id, {
				id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
				steps: item.steps, expected: item.expected || 'The page behaves correctly.', actual: item.actual,
				evidence: [item.evidence, item.viewports?.length ? `Reproduced at: ${item.viewports.join(', ')}` : '', item.urls?.length > 1 ? `Also on: ${item.urls.slice(1, 6).join(', ')}` : '', item.verification ? `Verified by ${item.verification.by} (p=${item.verification.probability}${item.verification.escalatedFrom ? `, escalated from JEV p=${item.verification.escalatedFrom.probability}${item.verification.screenshot ? ', judged on the screenshot' : ''}` : ''})${item.verification.reason ? `: ${item.verification.reason}` : ''}` : 'Not model-verified (detector confidence)'].filter(Boolean).join('\n'),
				engine: session.engine, status: 'open', statusTs: Date.now(), statusNote: '',
				selector: item.selector, viewports: item.viewports, fix, artifactId: item.artifactId, source: item.source, detector: item.detector, score: item.score, scenarioIds: item.scenarioIds,
				// Phase 11 B (#21821): the candidate fingerprint is persisted so
				// cross-run dedupe can match on the structural key, not just text.
				fingerprint: item.fingerprint,
				// Phase 11 (#21820): structured evidence refs, element detail and
				// correlation, attached only when correlation actually matched.
				evidenceRefs: item.evidenceRefs, element: item.element, correlation: item.correlation,
				// Phase 12 T8: the a11y/dom candidate's classification travels
				// onto the finding (additive; used by the bug-filing gate —
				// only verified findings may file). The candidate's
				// verification verdict (triage JEV/reasoner) rides along on
				// data so the filing gate can honor the second verified path
				// (classification verified_violation OR model-verified).
				// Absent for other sources, which keeps their shape
				// byte-identical. Navigation findings additionally carry their
				// Check ID + destination diagnostics (#24509) so the SAME id is
				// searchable across test results, bug reports and evidence.
				classification: item.data?.classification,
				// Phase 2 (#24532): scrolling findings carry their Check ID and
				// scroll diagnostics the same way — the SAME SCR-### id stays
				// searchable across test results, evidence and bug reports.
				...(item.detector?.startsWith('scrolling.') && item.data?.checkId ? { data: { checkId: item.data.checkId, module: item.data.module, failureType: item.data.failureType, scrollType: item.data.scrollType, initialPosition: item.data.initialPosition, finalPosition: item.data.finalPosition, observed: item.data.observed, evidenceRefs: item.data.evidenceRefs } } : {}),
				...(item.detector === 'navigation.destination_mismatch' && item.data?.checkId ? { data: { checkId: item.data.checkId, module: item.data.module, failureType: item.data.failureType, expectedDestination: item.data.expectedDestination, actualDestination: item.data.actualDestination, observedHeading: item.data.observedHeading, comparison: item.data.comparison, evidenceRefs: item.data.evidenceRefs } } : {}),
				// Phase 2.3 (#24826): the REST of the navigation engine's
				// failure outcomes (timeout / no_navigation / non_functional /
				// unexpected_redirect / missing_destination / navigation_loop /
				// dropdown_incorrect) keep their Check ID + diagnostics + evidence
				// refs at publish, exactly like destination_mismatch — so the
				// Results tool rows for those checks resolve their ART- evidence
				// links too (the publish path no longer strips them to data: {}).
				...(item.detector?.startsWith('navigation.') && item.detector !== 'navigation.destination_mismatch' && item.data?.checkId ? { data: { checkId: item.data.checkId, module: item.data.module, failureType: item.data.failureType, expectedDestination: item.data.expectedDestination, actualDestination: item.data.actualDestination, observedHeading: item.data.observedHeading, comparison: item.data.comparison, evidenceRefs: item.data.evidenceRefs } } : {}),
				...(item.verification ? { verification: item.verification } : {}),
				...(correlations.get(item.id) ?? {})
			});
			// UCB-03 (#24462): master-prompt traceability block — additive on
			// the published finding; every field comes from the real run
			// context, absent dimensions stay null (never invented).
			// Phase 6.3 (#24941): ONE publish per finding. This block used to
			// push a withTraceability copy here AND push the plain finding
			// after classification — every finding entered `published` twice,
			// so the report said "2 findings" for one real defect and
			// Plan/Results counts could not reconcile. The traceability
			// decoration is now applied to the single published object.
			Object.assign(finding, withTraceability(finding, {
				runId: session.id,
				testCaseId: session.testCaseId,
				browser: session.runtimeFacts?.launchedEngineId ?? session.engine,
				browserVersion: session.runtimeFacts?.browserVersion,
				os: session.runtimeFacts?.platform
			}));
				// Phase 11 B (#21821): classification + cross-run dedupe. Both
				// additive and fail-soft: a throw loses the labels, never the finding.
				try {
					const viewportsSeen = new Set([item.viewport, ...(item.viewports ?? [])]).size || 1;
					const classified = classifyFinding({ ...finding, verification: item.verification }, { ...classifyContext, runCount: runCountFor(finding.fingerprint), viewports: viewportsSeen });
					if (classified.confidenceClass) finding.detection = { confidenceClass: classified.confidenceClass, severityRationale: classified.severityRationale, classifiedAt: Date.now() };					if (classified.processingStatus) finding.processingStatus = classified.processingStatus;
					const floor = severityFloor({ confidenceClass: classified.confidenceClass, workaround: classified.severityRationale?.workaround, category: finding.category });
					if (floor && severityRank(finding.severity) > severityRank(floor)) {
						finding.severity = floor;
						finding.detection.severityRationale.reason += ` Severity raised to ${floor} by the documented floor rule (verified defect, ${classified.severityRationale?.workaround ?? 'unknown'} workaround, core workflow category).`;
					}
					const match = priorFindings.length || priorBugs.length ? matchFinding(finding, { findings: priorFindings, bugs: priorBugs }) : { status: 'new', matches: [] };
					if (match.status !== 'new') {
						const best = match.matches[0];
						if (match.status === 'confirmed_duplicate') {
							const linked = linkFinding({ ...finding, runId: session.id }, { id: best.id }, best);
							Object.assign(finding, linked.patch);
							// Confirm to the original via the store's occurrence append
							// (cross-session: stored in the ORIGINAL run's record).
							try { await runStore.linkOccurrence?.(session, finding, { id: best.id, kind: best.kind, runId: best.runId }, linked.occurrence); } catch { /* link is best effort; the new row still carries dedupe info */ }
						} else {
							finding.dedupe = { status: match.status, matches: match.matches, originalId: best.id, matchedOn: best.matchedOn, matchScore: best.matchScore, linkedAt: Date.now() };
							if (match.status === 'potential_duplicate') finding.processingStatus = 'pending_review';
						}
					}
				} catch (error) { console.warn('[qa-engine] classification/dedupe failed (finding unaffected):', error?.message); }
				state.findingDetails[finding.id] = { selector: finding.selector, viewports: finding.viewports, fix: finding.fix, artifactId: finding.artifactId, source: finding.source, detector: finding.detector, score: finding.score, evidenceRefs: finding.evidenceRefs, correlation: finding.correlation, element: finding.element };
			session.findings = [...(session.findings ?? []), finding];
				published.push(finding);
				// Phase 11 B (#21821) honesty contract: a finding whose evidence
				// persistence (the 'finding' commit) failed is
				// `partially_completed`, NEVER `completed` — the in-memory row
				// exists but is not durably recorded.
				try {
					await runStore.commit(session, 'finding', { finding });
				} catch (error) {
					console.warn('[qa-engine] finding commit failed:', error?.message);
					finding.processingStatus = 'partially_completed';
				}
		}
		// Phase 12 T8: file VERIFIED DOM/a11y findings into the existing Bug
		// Tracker. Opt-in via the run's fileDomFindings hook (app.js wires it
		// from QASE_FILE_DOM_BUGS=true; default off = byte-identical runs).
		// Gating + duplicate guard + no auto-Fixed live in qa/bugFiling.js;
		// failure is soft (findings stay in the report).
		if (options.fileDomFindings) {
			try {
				const { fileFindingsToBugs } = await import('./bugFiling.js');
				// fileDomFindings is a lazy provider (async () => bugsService) —
				// resolve once; a failing provider skips filing softly.
				const bugsService = await options.fileDomFindings();
				const outcome = await fileFindingsToBugs({ findings: published, bugsService, existingBugs: priorBugs, runId: session.id, projectId: session.drytisIntegration?.project?.id ?? null });
				state.bugFiling = { filed: outcome.filed.length, linked: outcome.linked.length, skipped: outcome.skipped.length, details: outcome.skipped.slice(0, 10) };
				if (outcome.filed.length) await say(`Filed ${plural(outcome.filed.length, 'verified finding')} as ${outcome.filed.join(', ')} in the Bug Tracker${outcome.linked.length ? `; linked ${outcome.linked.length} to existing bugs` : ''}.`, { id: `qa-bugfile-${session.id}` });
			} catch (error) { console.warn('[qa-engine] bug filing failed (findings unaffected):', error?.message); state.bugFiling = { filed: 0, linked: 0, skipped: 0, error: String(error?.message ?? error).slice(0, 200) }; }
		}
		// DAE F8 (#24627): Jev frontend issue detection — the ADAPTER pass.
		// Deterministic-first: maps the run's published findings (detector,
		// layout, visual — everything the funnel already produced with REAL
		// evidence refs) into the Part-10 Jev frontend JSON shape and
		// schema-validates each row. No network, no second agent, no new
		// dedup path (the mapped rows reuse the existing fingerprint). A
		// finding without real evidence references is rejected and the
		// rejection is reported, never silently dropped. The JEV MODEL's
		// role stays in qa/router.js (classification/verification routing);
		// this pass never calls it.
		try {
			const { buildJevFrontendFindings } = await import('./jevEngine.js');
			// `published` legitimately contains both the traceability copy and
			// the enriched final row of the same finding (pre-existing publish
			// pattern); map each finding ONCE, preferring the final enriched row.
			const seenFindingIds = new Set();
			const uniqueFindings = [];
			for (const row of published) {
				const key = row?.id ?? row?.fingerprint;
				if (seenFindingIds.has(key)) continue;
				seenFindingIds.add(key);
				uniqueFindings.push(row);
			}
			const frontend = buildJevFrontendFindings(uniqueFindings, { url: session.targetUrl, capturedAt: Date.now() });
			if (frontend.candidates.length || frontend.rejections.length) {
				state.jevFrontend = {
					engineVersion: '1.0.0',
					// Considered = unique findings this pass saw; mapped +
					// rejected must always equal considered — the honest
					// accounting invariant, recorded IN the block (a drift is
					// visible in every report, not only in a test).
					considered: uniqueFindings.length,
					mapped: frontend.candidates.length,
					rejected: frontend.rejections.length,
					rejections: frontend.rejections.slice(0, 25),
					issues: frontend.candidates.map(row => ({
						finding_id: row.id,
						category: 'frontend',
						title: row.title,
						severity: row.severity,
						url: row.url,
						browser: row.data?.browser,
						viewport: row.viewport,
						element: row.element,
						expected: row.expected,
						actual: row.actual,
						evidence: { screenshot: row.artifactId, refs: row.evidenceRefs },
						recommendation: row.fix
					}))
				};
				if (state.jevFrontend.mapped + state.jevFrontend.rejected !== state.jevFrontend.considered) {
					state.jevFrontend.accountingDrift = true;
					console.warn('[qa-engine] jev frontend accounting drift:', JSON.stringify({ mapped: state.jevFrontend.mapped, rejected: state.jevFrontend.rejected, considered: state.jevFrontend.considered }));
				}
			}
		} catch (error) { console.warn('[qa-engine] jev frontend pass failed (findings unaffected):', error?.message); state.jevFrontend = { engineVersion: '1.0.0', error: String(error?.message ?? error).slice(0, 200) }; }
		// DAE Part 14 dynamic layer (#24852): model-recommended follow-up
		// tool discovery behind the registry. Env-gated (QASE_QA_TOOL_DISCOVERY,
		// default OFF — audit constraint 3). The reasoner reviews the run
		// summary and proposes follow-up checks; EVERY recommendation is
		// dispatched only through registry.selectAndExecute, so
		// permission/scope/operation/schema/limit validation happens in the
		// REGISTRY — untrusted model output is never executed directly.
		// Best-effort: a discovery failure never fails the run. The browser
		// is already closed at this point, so no live page is provided —
		// page-scoped recommendations are honestly rejected by the registry's
		// scope validation (SCOPE_MISMATCH), and site-scoped tools (headers,
		// ZAP, DB validation) still run.
		try {
			const { runToolDiscoveryPass } = await import('./toolDiscovery.js');
			const { createToolResolvers } = await import('./toolResolvers.js');
			const { createToolRegistry } = await import('./toolRegistry.js');
			let registry = toolRegistry;
			if (!registry) {
				try {
					const { resolvers, availability } = createToolResolvers({ artifactStore, env, session });
					registry = createToolRegistry({ resolvers, availability, env });
				} catch (registryError) {
					console.warn('[qa-engine] tool registry build failed (discovery skipped):', registryError?.message);
				}
			}
			if (registry) {
				const discovery = await runToolDiscoveryPass({
					registry,
					models,
					env,
					targetUrl: session.targetUrl,
					page: null,
					permissions: ['browser.session', 'page.read', 'page.write', 'evidence.write', 'network.fetch', 'cdp.session', 'network.scan'],
					session,
					signal,
					logger: console
				});
				if (discovery.enabled) {
					state.toolDiscovery = discovery;
					// Per-dispatch activity rows (spec: activity-log each
					// dispatch) — every dispatched outcome AND every rejection
					// lands as its own activity row keyed to the tool.
					for (const row of discovery.results ?? []) {
						await activityLog.note(`Tool discovery: ${row.toolId} ${row.operation} → ${row.status}`, row.reason ?? '', { toolName: `qa_tool_${row.toolId}`, status: row.status === 'ok' ? 'done' : 'failed' });
					}
					for (const item of discovery.rejected) {
						await activityLog.note(`Tool discovery: ${item.toolId} rejected (${item.code})`, item.reason, { toolName: `qa_tool_${item.toolId}`, status: 'blocked' });
					}
					if (discovery.dispatched || discovery.rejected.length) {
						await say(`Tool discovery: ${discovery.dispatched} dispatched (${discovery.ok} ok, ${discovery.failed} failed), ${discovery.rejected.length} rejected by validation.`, { id: `qa-tooldiscovery-${session.id}` });
					}
				}
			}
		} catch (error) { console.warn('[qa-engine] tool discovery pass failed (findings unaffected):', error?.message); state.toolDiscovery = { version: '1.0.0', enabled: true, error: String(error?.message ?? error).slice(0, 200) }; }
		// Capability coverage (155 categories) and the completion gate, both deterministic.
		const unitRan = { observe: Boolean(state.observation), page_audit: pages.size > 0, signin: Boolean(state.signedIn), backend: state.backendDbRan === true, zap: state.zapRan === true };
		// UCB-08: a refused/blocked backend cycle surfaces as an honest
		// limitation note, never a silently-skipped category.
		if (backendRunWanted && !state.backendDbRan && state.backendDbBlocked) {
			limitation('backend', `Backend & Database validation did not execute: ${state.backendDbBlocked}`, false);
		}
		// UCB-09: a refused/unreachable ZAP cycle surfaces as an honest
		// limitation note (unconfigured is normal — no note needed).
		if (zapWanted && !state.zapRan && state.zapBlocked) {
			limitation('security', `OWASP ZAP scan did not execute: ${state.zapBlocked}`, false);
		}
		// Capability coverage and the completion gate, both deterministic. A
		// scoped (navigation-only etc.) run reports its own scoped coverage
		// instead of the full registry — never a fabricated full-sweep count.
		const coverageRows = scoped
			? scopedCoverage(plan, published)
			: capabilityCoverage({ graph: model.graph, diagnostics: state.runtimeDiagnostics, units: unitOutcomes(plan, unitRan), findings: published, dismissed: result.dismissed, signedIn: Boolean(state.signedIn), viewportsTested: state.coverage.viewportNames });
		state.capabilitySummary = { total: scoped ? coverageRows.length : CAPABILITY_COUNT, ...summarizeCoverage(coverageRows) };
		const selections = selectedCoverage({ selectedTests: session.selectedTests, scenarios: plan.scenarios, graph: model.graph,
			loaded, signedIn: state.signedIn, findings: published, titles: Object.fromEntries(QA_STANDARD_TESTS.map(test => [test.id, test.title])) });
		const gate = evaluateCompletion({ state, plan, graph: model.graph, coverageRows, selections, findings: published, triaged, stopped: stopped() });
		state.gate = gate;
		const report = redact(session.id, buildReport({ session, findings: published, dismissed: result.dismissed, coverage: state.coverage, limitations: state.limitations, models: baseModels, triageStats: result.stats, loaded, refined,
			navigationFailure: state.navigationFailure,
			runtime: { engine: session.runtimeFacts?.launchedEngineId, version: session.runtimeFacts?.browserVersion },
			// Phase 12 T9/T10: ONE summary built from the STORED dom-engine
			// audit records — null (key omitted) when the DOM Engine did not
			// run, so reports without DOM coverage stay byte-identical.
			domSummary: buildDomSummary({ audits: domAudits, coverageReasons: domCoverage.reasons, moduleIds: domCoverage.modules }),
			adaptive: { gate, plan, graph: model.graph, selections, observation: state.observation, coverageRows, routing: router.state(), routingSummary: router.summary(), authEvents: state.authEvents, signedIn: Boolean(state.signedIn), blocked } }));
		session.report = report;
		// Phase 6 (#24601): the runtime verification matrix rides the report
		// — additive; the key stays absent (legacy report byte-identical)
		// when the opt-in unit did not run or produced nothing.
		if (state.runtimeVerification) {
			report.runtimeVerification = state.runtimeVerification;
		}
		// DAE F8 (#24627): the Jev frontend issues ride the report
		// additively — the key stays absent (legacy report byte-identical)
		// when no evidenced frontend findings existed.
		if (state.jevFrontend) {
			report.jevFrontend = state.jevFrontend;
		}
		// DAE Part 14 dynamic layer (#24852): tool-discovery accounting rides
		// the report additively — the key stays absent (legacy report
		// byte-identical) when the env-gated pass did not run or produced
		// nothing worth reporting.
		if (state.toolDiscovery) {
			report.toolDiscovery = state.toolDiscovery;
		}
		// UCB-07 (#24466): the PRIMARY engine's LAB vitals — one extra
		// navigation on the still-open primary browser, using the SAME Phase
		// 10N collector (own observers, own dispose). Runs only when the
		// cross-browser fan-out is enabled (the comparison needs ≥2 engines);
		// failure is soft (null vitals → honest absence, never a run error).
		// UCB-07 FIX: the collection itself moved ABOVE the browser close —
		// only the variable lives here now.
		// Phase XB2 (#23154): cross-engine fan-out runs AFTER the primary
		// report exists and BEFORE it is committed, so one report carries the
		// per-engine sub-execution rows. Additive: QASE_CROSS_BROWSER !== 'true'
		// leaves this a no-op (byte-identical single-engine runs).
		try {
			const fanout = createCrossBrowserFanout({
				session,
				env,
				// The per-engine cycle reuses the SAME QA browser layer and the
				// real DOM inspection engine the primary run used; one engine
				// at a time (sequential), fully isolated per engine.
				runCycle: async (engineId, sub) => {
					// #23844 / Prompt C RCA-001: engineOverride makes the plan
					// launch THIS engine even though the session carries an
					// environmentSnapshot (matrix runs always do) whose
					// browser maps to chromium. The snapshot is kept for
					// emulation (viewport/UA) — only the engine assignment
					// is overridden.
					const engineSession = { ...session, id: `${session.id}-${engineId}`, engine: engineId, engineOverride: engineId };
					const engineBrowser = await createQaBrowser({ session: engineSession, env, runId: engineSession.id, headless: env.QASE_HEADLESS !== 'false' });
					try {
						const { page } = await engineBrowser.openPage(primaryProfile(engineSession), {});
						// UCB-07 (#24466): per-engine LAB web vitals. The SAME
						// Phase 10N collector is reused (own observers, own
						// dispose — never duplicate listeners). Install BEFORE
						// navigation (addInitScript + buffered entries) so
						// FCP/LCP/nav-timing are captured by the real load;
						// read AFTER it; dispose in the finally below.
						let vitals = null;
						let vitalsSupport = null;
						try {
							const { installWebVitalsCollector, readWebVitals, disposeWebVitalsCollector } = await import('../networkRuntime/webVitals.js');
							const installed = await installWebVitalsCollector(page);
							if (installed?.installed === true) vitalsSupport = { support: installed.support, limitations: installed.limitations };
							await engineBrowser.goto(page, session.targetUrl, {}, { timeoutMs: 30000 }).catch(() => {});
							if (installed?.installed === true) vitals = await readWebVitals(page).catch(() => null);
							await disposeWebVitalsCollector(page).catch(() => {});
						} catch { vitals = null; }
					if (vitalsSupport && vitals === null) {
						// The collector may have missed the load (e.g. it was
						// installed after navigation); read once more, but a
						// null snapshot stays an honest null.
						try {
							const { readWebVitals } = await import('../networkRuntime/webVitals.js');
							vitals = await readWebVitals(page).catch(() => null);
						} catch { vitals = null; }
					}
					const runtimeFacts = await engineBrowser.observeRuntime(page);
					const inspection = options.inspectionMode === 'off'
						? null
						: await runDomInspection({ session: engineSession, runStore, bridge: engineBrowser, page, url: session.targetUrl, env }).catch(() => null);
					// #25103 Phase 2: the unified interaction cycle runs per
					// additional engine (same source inventory — inspection on
					// THIS engine's live DOM), read-mode never applied in QA.
					// A missing/disabled module is an honest skipped cycle;
					// failure never aborts the engine's other cycles.
					let interactionCycle = null;
					try {
						if (interactionBridge) {
							const engineInteractionReport = await interactionBridge.captureInteraction({ page, url: session.targetUrl }).catch(() => null);
							if (engineInteractionReport) {
								interactionCycle = {
									status: engineInteractionReport.status,
									stepsExecuted: engineInteractionReport.summary?.stepsExecuted ?? 0,
									passed: engineInteractionReport.summary?.passed ?? 0,
									failed: engineInteractionReport.summary?.failed ?? 0,
									refused: engineInteractionReport.summary?.refused ?? 0
								};
							}
						}
					} catch { interactionCycle = null; }
					const viewport = page.viewportSize?.();
					const devicePixelRatio = await page.evaluate(() => window.devicePixelRatio).catch(() => null);
					return {
						runtimeFacts: { launchedEngineId: engineBrowser.engine, browserVersion: engineBrowser.version, executionId: sub.executionId, sessionId: session.id, viewport, devicePixelRatio, capturedAt: runtimeFacts.capturedAt ?? Date.now() },
						cycles: inspection ? {
							inspection: { status: inspection.summary?.inspectionStatus ?? 'completed', elements: inspection.summary?.elementCount ?? 0 },
							interaction: interactionCycle ?? { status: 'skipped', reason: 'interaction bridge not attached or cycle unavailable' }
						} : {
							inspection: { status: 'skipped', elements: 0, reason: 'inspection mode off' },
							interaction: interactionCycle ?? { status: 'skipped', reason: 'interaction bridge not attached or cycle unavailable' }
						},
							// UCB-07: the engine's vitals snapshot rides the
							// sub-execution (real or honestly null).
							performanceVitals: vitals,
							candidates: []
						};
					} finally {
						await engineBrowser.close().catch(() => {});
					}
				},
				// XB1 engine dimension: candidates found by an additional
				// engine flow into the shared funnel (none in the additive
				// first cut — the inspection cycle records sub-execution
				// evidence; detector candidates arrive with XB3 gap-fill).
				onCandidates: items => addCandidates(items)
			});
			await fanout.execute(browser.engine, signal);
			if (session.crossBrowser?.subExecutions?.length) {
				report.crossBrowser = { engines: resolveCrossBrowserEngines(env), subExecutions: session.crossBrowser.subExecutions };
				state.coverage.engines = session.crossBrowser.subExecutions.map(sub => `${sub.engine} ${sub.runtimeFacts?.browserVersion ?? sub.status}`);
				// UCB-06 (#24465): the structured comparison & compatibility
				// report — classification (application-wide vs
				// browser-specific, severity preserved), engine coverage rows
				// with per-engine evidence links, and the image-comparison
				// policy (same engine family + same viewport only). Pure
				// computation over the sub-executions and engine-stamped
				// findings above; null (omitted) for single-engine runs.
				const { buildCrossBrowserComparison } = await import('./crossBrowserComparison.js');
				const comparison = buildCrossBrowserComparison({
					crossBrowserData: session.crossBrowser,
					findings: state.candidates,
					primaryEngine: browser.engine
				});
				if (comparison) report.crossBrowserComparison = comparison;
				// UCB-07 (#24466): cross-browser PERFORMANCE (lab). Built from
				// the vitals snapshots the fan-out cycles collected — every
				// value lab-labeled, engine-stamped, honest about metric
				// support. The primary engine's vitals (collected above,
				// before the browser close) join the sub-execution entries.
				// Null (< 2 engines with data) → the section is omitted
				// entirely. Inner try keeps any perf failure a limitation,
				// never a run error.
				try {
					const { buildCrossBrowserPerformance } = await import('./crossBrowserPerformance.js');
					const perfEntries = [
						...(primaryVitals ? [{ engine: browser.engine, vitals: primaryVitals }] : []),
						...session.crossBrowser.subExecutions
							.filter(sub => sub.status === 'completed')
							.map(sub => ({ engine: sub.engine, vitals: sub.performanceVitals ?? null }))
					];
					if (perfEntries.length) {
						const performance = buildCrossBrowserPerformance({ entries: perfEntries });
						if (performance) report.crossBrowserPerformance = performance;
					}
				} catch (error) {
					console.warn('[ucb07] performance section build failed:', error?.message);
				}
			}
			// UCB-04 (#24463): real-Safari dispatch — when the run asked for
			// Safari AND a remote macOS WebDriver endpoint is enabled and
			// reachable, the REAL server/safari/ inspection pipeline runs as
			// a sub-execution of this QA run (never Playwright WebKit, never
			// CDP, never simulated). No endpoint → the honest record becomes
			// a limitation note; the engine-equivalent WebKit cycles above
			// already ran and are NOT relabeled. Additive: never throws.
			try {
				const { dispatchRealSafariInspection, safariQaDispatchWanted } = await import('./safariQaDispatch.js');
				if (safariQaDispatchWanted({ session, env })) {
					const safariResult = await dispatchRealSafariInspection({ session, runStore, artifactStore, env, logger: console });
					session.safariRealDispatch = {
						requested: true,
						ok: safariResult.ok === true,
						status: safariResult.status,
						reason: safariResult.reason ?? null,
						inspectionId: safariResult.data?.inspectionId ?? null,
						documentUrl: safariResult.data?.documentUrl ?? null,
						elementCount: safariResult.data?.summary?.elementCount ?? safariResult.data?.records?.length ?? null,
						persistence: safariResult.data?.persistence ?? null,
						evidence: safariResult.data?.evidence ? { artifactId: safariResult.data.evidence.artifactId ?? null } : null
					};
					if (safariResult.ok !== true) {
						limitation('observe', `Real Safari sub-execution could not run: ${String(safariResult.reason ?? safariResult.status).slice(0, 160)}. The engine-equivalent WebKit cycles above remain the Safari-family evidence.`);
					}
					await runStore.commit(session, 'safari-real-dispatch', session.safariRealDispatch).catch(() => {});
				}
			} catch (error) {
				limitation('observe', `Real Safari dispatch failed: ${String(error?.message ?? error).slice(0, 160)}.`);
			}
		} catch (error) {
			// The fan-out is additive evidence — a fan-out failure is a
			// limitation note, never a run failure.
			limitation('observe', `Cross-browser fan-out could not complete: ${String(error?.message ?? error).slice(0, 160)}.`);
		}
		// UCB-10 (#24469): plain testCaseId-linked run (no reviewed-case replay
		// — that path stamps its own record above). Stamp the verdict on the
		// linked case, best-effort; absent testCases handle or testCaseId →
		// runs behave exactly as before.
		if (testCases?.recordExecution && session.testCaseId && !session.caseExecution) {
			try {
				const { runVerdictToStatus, buildCaseExecutionRecord, stampCaseExecution } = await import('./testCaseExecution.js');
				const record = buildCaseExecutionRecord({
					caseNumber: session.testCaseId,
					session,
					status: runVerdictToStatus(report, { findings: published.length }),
					result: null,
					report,
					findingsCount: published.length,
					// Navigation Testing Engine (#24509): when the linked case is a
					// navigation check, the SAME Check ID rides the execution record
					// so it is searchable across results, bugs and evidence.
					checkId: session.navigationCheckId ?? (published.find(f => f.detector === 'navigation.destination_mismatch')?.data?.checkId ?? null),
				});
				const stamped = await stampCaseExecution(testCases, session.testCaseId, record);
				if (stamped) session.caseExecution = record;
			} catch { /* best-effort — never fails a run */ }
		}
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
