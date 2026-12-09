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
 *   publish   capability coverage (152 categories), completion gate, report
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
import { runtimeName } from '../runRuntime.js';
import { randomUUID } from 'node:crypto';
import { createArtifactStore } from '../artifactStore.js';
import { redact } from '../secrets.js';
import { reviewFirstPages, reviewUrl } from './pageReview.js';
import { checkMobileMenu } from './detectors/mobileMenu.js';
import { createTenantContext } from '../tenancy.js';
import { createRuntimeDiagnostics } from './runtimeDiagnostics.js';
import { assignEvidenceIds, correlate as correlateEvidence } from './correlation.js';
import { createQaBrowser, interactionViewports, plannedViewports } from './browser.js';
import { createQaModels, qaModelSettings } from './models.js';
import { candidate, severityRank } from './findings.js';
import { classifyFinding, severityFloor } from './classify.js';
import { matchFinding, linkFinding } from './dedupe.js';
import { auditPage, checkExpectedContent } from './detectors/page.js';
import { testInteractions, testHoverMenus, testReducedMotion } from './detectors/interactions.js';
import { testIdle } from './detectors/dom.js';
import { testForms } from './detectors/forms.js';
import { auditOrigin, auditPageSecurity, probeInjection, probeRedirects, discoverAuthRoutes } from './detectors/security.js';
import { createFrontier, checkLinks, normalizeUrl } from './crawl.js';
import { explore } from './explorer.js';
import { reviewVisuals } from './visualReview.js';
import { triage } from './triage.js';
import { signIn, hasLoginForm, detectAuth, isSignInPage } from './signin.js';
import { qaLaunchLimits } from './launchLimits.js';
import { accountQuestion, waitForAccount } from './accountQuestion.js';
import { buildReport, refineWithReasoner, recordedJourneyActions } from './report.js';
import { buildDomSummary } from './dom/summary.js';
import { createAppGraph, observeFeatures } from './appGraph.js';
import { executionScope, scenarioInScope, createPlan, scenariosFromGraph, proposeJourneys, authorizedSaveJourney, fallbackJourney, ownerJourneyFocus, revisePlan, nextScenario, recoverInterrupted, closeOutPlan, unitOutcomes, planSummary, journeyCallBudget } from './planner.js';
import { bindPassEvidence } from '../../public/qaPassEvidence.js';
import { isRequiredCheck } from '../../public/qaRequiredCoverage.js';

import { plannedSaveGap, savedFormStep } from './formOutcome.js';
import { replayDomCase } from './domCaseReplay.js';
import { capabilityCoverage, summarizeCoverage, CAPABILITY_COUNT } from './capabilities.js';
import { createRouter, ESCALATION_BAND } from './router.js';
import { evaluateCompletion } from './completionGate.js';
import { EXECUTORS } from './executors.js';
import { deriveDomEngineCoverage } from './dom/coverage.js';
import { attachSnapshotMonitor } from '../dom/snapshotBridge.js';
import { attachFunctionalMonitor } from '../functional/functionalBridge.js';
import { attachDynamicMonitor, dynamicEnabled } from '../dynamic/dynamicBridge.js';
import { attachLayoutMonitor, layoutEnabled } from '../layout/layoutBridge.js';
import { attachRuntimeMonitor, runtimeEnabled } from '../runtime/runtimeBridge.js';
import { attachAccessibilityMonitor, accessibilityEnabled } from '../accessibility/accessibilityBridge.js';
import { dismissOverlays } from './overlays.js';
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
const STAGE_IDS = STAGES.map(([id]) => id);
const label = id => STAGES.find(([key]) => key === id)?.[1] ?? id;

const plural = (count, word, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const pathOf = url => { try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url; } };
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

export function engineOptions(env = process.env, limits = qaLaunchLimits(env, qaModelSettings(env, {}))) {
	return {
		budgetMs: limits.minutes * 60_000,
		maxPages: limits.pages,
		secondaryPages: positive(env.QASE_QA_VIEWPORT_PAGES, 5, 30),
		interactionPages: positive(env.QASE_QA_INTERACTION_PAGES, 4, 20),
		triggersPerPage: positive(env.QASE_QA_TRIGGERS_PER_PAGE, 8, 30),
		exploreSteps: positive(env.QASE_QA_EXPLORE_STEPS, 30, 120),
		journeys: limits.journeys,
		uiScreens: positive(env.QASE_QA_UI_SCREENS, 12, 40),
		visualShots: positive(env.QASE_QA_VISUAL_SHOTS, 8, 30),
		maxArtifacts: positive(env.QASE_QA_MAX_ARTIFACTS, 120, 500),
		maxScenarios: limits.scenarios,
		maxReauth: positive(env.QASE_QA_MAX_REAUTH, 3, 10),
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
		functionalTests: env.QASE_QA_FUNCTIONAL_TESTS === 'true'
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
		launchProfile: state.launchProfile, launchLimits: state.launchLimits, accessMode: state.accessMode,
		phases: STAGES.map(([id, text]) => ({ id, label: text, status: state.phases?.[id]?.status ?? 'pending', detail: state.phases?.[id]?.detail, startedAt: state.phases?.[id]?.startedAt, endedAt: state.phases?.[id]?.endedAt })),
		coverage: state.coverage, limitations: state.limitations, models: state.models,
		pageReview: redact(session.id, state.pageReview),
		domCaseExecution: state.domCaseExecution,
		formOutcomes: plan.scenarios.flatMap(item => item.formOutcomes ?? []),
		candidates: state.candidates?.length ?? 0, startedAt: state.startedAt, updatedAt: state.updatedAt,
		signedIn: Boolean(state.signedIn), awaitingCredentials: Boolean(state.awaitingCredentials), loginWall: Boolean(state.loginWall || state.coverage?.loginForm || state.graph?.auth?.detected),
		plan: {
			launch: plan.launch,
			summary: planSummary(plan),
			revisions: (plan.revisions ?? []).slice(-12).map(item => ({ revision: item.revision, trigger: item.trigger, added: item.added.length, ts: item.ts })),
			scenarios: (plan.scenarios ?? []).slice(0, 120).map(item => ({ id: item.id, unit: item.unit, title: item.title, state: item.state, reason: item.reason, ...(item.saveTarget ? { saveTarget: item.saveTarget, sideEffects: true } : {}), priority: item.priority, origin: item.origin, revision: item.revision, findings: item.findings ?? 0, candidates: item.candidates ?? 0 }))
		},
		graph: state.graph ? { pages: Object.keys(state.graph.pages ?? {}).length, protected: Object.values(state.graph.pages ?? {}).filter(page => page.auth === 'protected').length, features: Object.fromEntries(Object.entries(state.graph.features ?? {}).filter(([, n]) => n > 0)), roles: state.graph.roles, auth: state.graph.auth ? { detected: state.graph.auth.detected, signedIn: state.graph.auth.signedIn, identifierStep: state.graph.auth.identifierStep, reauthentications: state.graph.auth.reauthentications ?? 0, blockedReason: state.graph.auth.blockedReason } : undefined } : undefined,
		capabilities: state.capabilitySummary, gate: state.gate ? { status: state.gate.status, failed: state.gate.failed } : undefined,
		routing: state.routing ? { decisions: state.routing.decisions?.length ?? 0, tokens: state.routing.tokens } : undefined
	};
}

/** Run state created at launch; allowWrites/auth are the owner's choices for this run. */
export function createQaState({ allowWrites = false, auth, launchProfile = 'standard', accessMode = 'auto' } = {}) {
	return { ...initialState(), launchProfile, accessMode, allowWrites: allowWrites === true, auth: auth ? { authorized: auth.authorized === true, loginUrl: auth.loginUrl, expectedUrl: auth.expectedUrl } : undefined };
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
export async function runQaEngine({ session, runStore, record, signal, fetchImpl: probeFetch = fetch, modelFetch = fetch, env = process.env, settings = qaModelSettings(env), artifactStore = createArtifactStore(),
	// Phase 11 B / Phase 12 T8: cross-run hooks. They ride `options` (the
	// callers pass them top-level; without this merge the destructure silently
	// dropped them, which disabled cross-run dedupe AND bug filing).
	priorFindings = null, priorBugs = null, fileDomFindings = null }) {
	if (session.report) {
		await runStore.addMessage(session, { role: 'assistant', text: 'This QA run is complete. Start a new run to test the site again.' });
		return;
	}
	if (!session.targetUrl) {
		await runStore.setStatus(session, 'awaiting_input', 'Waiting for a target URL.');
		return;
	}
	const limits = qaLaunchLimits(env, settings, session.hybrid?.launchProfile);
	const options = engineOptions(env, limits);
	settings = { ...settings,
		reasoner: { ...settings.reasoner, maxCalls: limits.reasonerCalls },
		jev: { ...settings.jev, maxCalls: limits.jevCalls }
	};
	const ownerFocus = ownerJourneyFocus(session);
	const planningFocus = ownerFocus || session.messages?.find(message => message.role === 'user')?.text?.slice(0, 500);
	Object.assign(options, executionScope(session));
	const actionScope = options.selectedTests || options.scopeSelection ? {
		navigation: scenarioInScope('history', options) || scenarioInScope('links', options),
		forms: scenarioInScope('forms', options), search: scenarioInScope('search', options),
		interactions: scenarioInScope('interactions', options)
	} : undefined;
	const followUp = session.hybrid?.followUp;
	if (followUp) {
		options.maxScenarios = 1;
		options.retryScenarioId = followUp.scenario.id;
	}
	const navigationOnly = Boolean(followUp) || (options.scopeSelection
		? options.scopeSelection.includes('navigation') && options.scopeSelection.every(scope => scope === 'navigation' || scope === 'browser-compatibility')
		: options.selectedTests?.every(id => id === 'navigation' || id === 'broken_links'));
	options.priorFindings = priorFindings ?? undefined;
	options.priorBugs = priorBugs ?? undefined;
	options.fileDomFindings = fileDomFindings ?? undefined;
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
	const domCoverage = deriveDomEngineCoverage(options.scopeSelection, { override: session.domEngine === true });
	options.domEngine = domCoverage.enabled;
	session.qaExecutionMode = 'hybrid';
	if (session.hybrid?.version !== ENGINE_VERSION || session.hybrid?.architecture !== ENGINE_ARCHITECTURE) session.hybrid = { ...initialState(), launchProfile: session.hybrid?.launchProfile, accessMode: session.hybrid?.accessMode, allowWrites: session.hybrid?.allowWrites, auth: session.hybrid?.auth };
	const state = session.hybrid;
	session.qaAuth ??= state.auth;
	state.launchLimits = limits;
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
		const total = pending.reduce((sum, key) => sum + STAGE_SHARE[key], 0) || 1;
		return Date.now() + remaining * STAGE_SHARE[id] / total;
	};
	let artifacts = 0;
	// Phase 12 T9/T10: every DOM Engine audit record the executor persisted
	// during this run (with artifact ids). buildDomSummary aggregates exactly
	// these stored records at publish time.
	const domAudits = [];

	const model = createAppGraph(state.graph);
	state.graph = model.graph;
	const plan = createPlan(state.plan, session);
	state.plan = plan;
	const recovered = recoverInterrupted(plan);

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
	const save = async (bytes, text) => {
		if (!bytes || artifacts >= options.maxArtifacts) return undefined;
		try {
			artifacts++;
			return artifactStore.save(session, { type: 'screenshot', fileName: 'evidence.jpg', bytes, label: String(text).slice(0, 200) }).artifactId;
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
	const baseModels = createQaModels({ settings, state: state.models, fetchImpl: modelFetch, onUsage: entry => usage.push(entry), log: line => console.warn(`[qa-engine] ${line}`) });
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
	let currentScenario;
	const addCandidates = items => {
		for (const item of items ?? []) if (state.candidates.length < 1500) state.candidates.push(redact(session.id, currentScenario ? { ...item, scenarioId: currentScenario } : item));
	};

	const diagnostics = createRuntimeDiagnostics({ session, projectId: createTenantContext(env).projectId, rawConfig: env.QASE_QA_RUNTIME_DIAGNOSTICS, history: state.runtimeDiagnostics,
		context: () => ({ scenarioId: currentScenario, stepId: currentScenario ? plan.scenarios.find(s => s.id === currentScenario)?.activityId : currentActivity }),
		onCandidate: item => { if (state.candidates.length < 1500) state.candidates.push(redact(session.id, item)); }
	});
	state.runtimeDiagnostics = diagnostics.state;
	options.pageExpectations = diagnostics.pageExpectations;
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

	const viewportSelection = plan.launch ?? plan;
	viewportSelection.viewports ??= plannedViewports(session, scenarioInScope('viewports', options), options.scopeSelection, followUp);
	const [primary, ...secondary] = viewportSelection.viewports;
	const menuProfile = primary.isMobile || primary.deviceType === 'tablet' ? primary : secondary.find(p => p.name === 'mobile');
	const pages = new Map(state.pages ? Object.entries(state.pages) : []);
	const shots = [];
	let filmstrips = [];
	const links = new Map(Object.entries(state.links ?? {}));
	let mainResponse;
	let entryPage;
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
		if (!answer.stopped) state.accountPrompted = true;
		pausedMs += waitedMs;
		state.awaitingCredentials = false;
		if (answer.skip || answer.timeout) state.credentialsDeclined = true;
		if (answer.timeout) await say(`I didn't get an answer within ${Math.round(options.credentialWaitMs / 60000)} minutes, so I'm continuing with the public pages. Start a new run with a test account to cover the signed-in area.`);
		else if (answer.skip) await say('OK, I\'ll test the public pages only.');
		return answer;
	}

	/** Signs in with the vault credentials and verifies the session. */
	async function signInOnce() {
		const authRoutes = scenarioInScope('security_origin', options) ? await discoverAuthRoutes(origin, { fetchImpl }).catch(() => []) : [];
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

	/** Opens a page, re-authenticating once when a signed-in page bounces to sign-in. */
	async function openPage(url, opts = {}) {
		// Phase 11 (#21820): harvest this page's log when it closes, so the
		// evidence registry sees the FINAL state (late console errors included).
		const { page, log } = await openPageRaw(url, { ...opts, onLogClose: collectEvidenceLog });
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
	async function openPageRaw(url, { profile = primary, anonymous, colorScheme, reducedMotion, isolated, noReauth, quietMs, onLogClose } = {}) {
		let { page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated, onLogClose });
		if (url && url !== 'about:blank') await browser.goto(page, url, log, quietMs ? { quietMs } : undefined);
		if (state.signedIn && !anonymous && !noReauth && url && url !== 'about:blank' && !isLoginUrl(url) && await isSignInPage(page)) {
			await page.close().catch(() => {});
			const again = await reauthenticate(url);
			({ page, log } = await browser.openPage(profile, { anonymous, colorScheme, reducedMotion, isolated, onLogClose }));
			await browser.goto(page, url, log, quietMs ? { quietMs } : undefined);
			if (!again) log.sessionLost = true;
		}
		// Tours, welcome modals and consent banners block every click: clear them first.
		if (url && url !== 'about:blank' && !page.isClosed()) {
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
		if (!session.qaAuth?.authorized && (state.accessMode === 'public' ||
			(state.accessMode === 'auto' && !state.loginWall))) {
			const detail = state.accessMode === 'public' ? 'Public pages only selected at launch.' : 'Public entry accessible; sign-in was optional.';
			model.setAuth({ blockedReason: detail });
			state.phases.signin = { status: 'skipped', detail };
			return false;
		}
		const needsAsk = !session.qaAuth?.authorized && !state.credentialsDeclined && !(state.accessMode && state.accountPrompted) && options.askForCredentials && !session.matrixRunId;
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
					model.setAuth({ blockedReason: answer.stopped ? 'Stopped before a test account was given.' : answer.timeout ? 'No response to the secure account prompt before timeout.' : 'The owner chose to test public pages only.' });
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
				if (attempt === 1 || (state.accessMode && state.accountPrompted) || outcome.retry === false || !options.askForCredentials || session.matrixRunId) {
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
	async function auditInto(url, { discoveredBy, depth = 0, from, frontier, anonymous = false } = {}) {
		let page, log;
		try {
			({ page, log } = await openPage(url, { anonymous }));
		} catch (error) {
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
			// Navigation discovery needs the link graph, without a full visual/content audit.
			const result = navigationOnly ? {
				candidates: [],
				metrics: await page.evaluate(() => ({
					title: document.title,
					forms: document.forms.length,
					controls: document.querySelectorAll('button,input,select,textarea').length,
					links: Array.from(document.querySelectorAll('a[href]')).slice(0, 400)
						.map(link => ({ href: link.href, text: link.textContent.trim().slice(0, 160) }))
				}))
			} : await auditPage(page, { url: finalUrl, viewport: primary.name, touch: primary.hasTouch, log, save });
			addCandidates(result.candidates);
			if (scenarioInScope('security_origin', options)) {
				addCandidates(await auditPageSecurity(page, { url: finalUrl, viewport: primary.name, fetchImpl }).catch(() => []));
				state.coverage.securityChecks += 7;
			}
			const login = await hasLoginForm(page) || (await detectAuth(page)).identifierStep;
			if (login) { state.coverage.loginForm = true; state.loginUrl ??= finalUrl; model.setAuth({ detected: true }); }
			const features = await inspectFeatures(page);
			const added = model.addPage(finalUrl, { status, title: features.title, heading: features.heading, features, login, discoveredBy, depth, audited: true, auth: model.page(finalUrl)?.auth === 'protected' ? 'protected' : discoveredBy === 'signed-in' ? 'signed-in' : 'public' });
			if (log.websockets?.length) model.websocket(finalUrl);
			if (added.length) state.discoveries = [...(state.discoveries ?? []), ...added.map(feature => `${feature} on ${pathOf(finalUrl)}`)].slice(-40);
			await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await browser.hideCursor(page);
			const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
			if (shot && shots.length < options.visualShots) shots.push({ url: finalUrl, viewport: primary.label, bytes: shot });
			for (const link of result.metrics?.links ?? []) {
				const normalized = normalizeUrl(link.href, finalUrl);
				if (!normalized) continue;
				if (!links.has(normalized)) links.set(normalized, { text: link.text, pages: [] });
				const entry = links.get(normalized);
				if (entry.pages.length < 10 && !entry.pages.includes(finalUrl)) entry.pages.push(finalUrl);
				if (frontier?.add(normalized, finalUrl)) depthOf.set(normalized, depth + 1);
			}
			pages.set(finalUrl, { title: result.metrics?.title, forms: result.metrics?.forms ?? 0, controls: result.metrics?.controls ?? 0, params: [...new URL(finalUrl).searchParams.keys()], login, signedIn: discoveredBy === 'signed-in' });
			if (finalUrl !== url) state.visited.push(finalUrl);
			state.coverage.pages = pages.size;
			state.pages = Object.fromEntries(pages);
			state.links = Object.fromEntries([...links].slice(0, 400));
			return 'ok';
		} finally {
			await page.close().catch(() => {});
		}
	}
	const depthOf = new Map();

	/** Bounded crawl into the graph. */
	async function crawlPass(deadline, starts, { maxPages = options.maxPages, discoveredBy = 'crawl', anonymous = false } = {}) {
		const frontier = createFrontier({ start: starts[0], inScope: browser.inScope, maxPages });
		for (const url of starts.slice(1)) frontier.add(url);
		frontier.restore(state.visited);
		let url;
		let audited = 0;
		while ((url = frontier.next()) && pages.size < maxPages && Date.now() < deadline && !stopped()) {
			if (state.visited.includes(url) && pages.has(url)) continue;
			// /items/123 and /items/456 are one screen: audit a route template once.
			if (!starts.includes(url) && model.hasTemplate(url) && !model.page(url)) { state.visited.push(url); continue; }
			await progress(`Mapping ${pathOf(url)}`);
			const outcome = await auditInto(url, { discoveredBy, depth: depthOf.get(url) ?? 0, frontier, anonymous });
			state.visited.push(url);
			if (outcome === 'ok') audited++;
			await persist();
		}
		if (frontier.size > pages.size && pages.size >= maxPages) limitation('discover', `Mapped the first ${pages.size} pages (limit QASE_QA_MAX_PAGES=${options.maxPages}); ${frontier.size - pages.size} more discovered pages were not audited.`, true);
		return audited;
	}

	/** Re-derive the plan from the graph; records a revision when anything new is planned. */
	const replan = async trigger => {
		if (followUp || plan.scenarios.length >= options.maxScenarios) return undefined;
		const derived = scenariosFromGraph({ graph: model, start: session.targetUrl, signedInUrl: state.signedInUrl, signedIn: Boolean(state.signedIn), options }).slice(0, options.maxScenarios - plan.scenarios.length);
		const revision = revisePlan(plan, derived, { trigger });
		if (revision) router.record({ task: 'planning', model: 'deterministic', reason: `Plan revision ${revision.revision}: ${trigger}`, outcome: `+${revision.added.length} scenario(s)` });
		return revision;
	};

	// ---- Scenario units -------------------------------------------------------------------
	let exploreSummaries = [];
	// Labels the journeys have clicked or filled, shared across journeys, so each continues where the last stopped.
	const exercised = new Set(state.exercised ?? []);
	const untestedAreas = () => {
		const done = [...exercised].map(text => text.toLowerCase());
		const hit = label => done.some(text => text && (text.includes(label.toLowerCase()) || label.toLowerCase().includes(text)));
		const screens = Object.entries(model.graph.pages).filter(([, page]) => !page.login && (page.status ?? 200) < 400 && (!state.signedIn || page.auth !== 'public')).map(([url, page]) => ({ url, page }))
			.filter((item, index, list) => list.findIndex(other => other.page.template === item.page.template) === index)
			.filter(item => !item.page.via || !hit(item.page.via.label))
			.map(item => `screen ${pathOf(item.url)} "${item.page.heading || item.page.title || ''}"${item.page.via ? ` (click "${item.page.via.label}")` : ''}`);
		const views = model.graph.views.filter(view => !hit(view.label)).map(view => `${view.kind} "${view.label}" on ${pathOf(view.url)}${view.appeared?.length ? ` — ${view.appeared.slice(0, 5).join(', ')}` : ''}`);
		return [...views, ...screens].slice(0, 30);
	};
	const executorContext = deadline => ({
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
		signal
	});
	/** Phase 11 (#21820): register an executed interaction (trigger id,
	 *  selector, timestamp) as a correlation signal. Bounded, best effort. */
	const interactionSignals = [];
	function collectInteraction(interaction) {
		if (!interaction || interactionSignals.length >= 200) return;
		const stamped = assignEvidenceIds({ interactions: [interaction] })[0];
		if (stamped) interactionSignals.push({ ...stamped, id: `i${interactionSignals.length + 1}-${stamped.id}` });
	}

	const units = {
		async page_content(scenario, deadline) {
			const url = scenario.targets[0];
			const { page, log } = await openPage(url);
			try {
				if (log.mainResponse?.status >= 400) return { tested: 0, inconclusive: 'The expected page failed to load (HTTP ' + log.mainResponse.status + ').' };
				const timeoutMs = Math.min(scenario.expectation.timeoutMs ?? 3000, deadline - Date.now());
				if (timeoutMs <= 0) return { tested: 0, inconclusive: 'The time budget ended before the target could be inspected.' };
				const result = await checkExpectedContent(page, scenario.expectation, { viewport: primary.name, timeoutMs });
				addCandidates(result.candidates);
				return result;
			} finally { await page.close(); }
		},
		async page_audit(scenario) {
			let tested = 0;
			for (const url of scenario.targets) {
				const page = model.page(url);
				const outcome = await auditInto(url, { discoveredBy: page?.discoveredBy ?? 'explore', depth: page?.depth ?? 1 });
				if (outcome !== 'error') tested++;
				if (model.page(url)) model.page(url).audited = true;
			}
			return { tested, evidence: [`Audited ${scenario.targets.map(pathOf).join(', ')} (layout, content, accessibility, console, network, client-side security).`] };
		},
		async viewports(scenario, deadline) {
			let tested = 0;
			const evidence = [];
			for (const profile of viewportSelection.viewports) {
				for (const url of scenario.targets) {
					if (Date.now() >= deadline || stopped()) break;
					await progress(`Checking ${pathOf(url)} on ${profile.label}`);
					const { page, log } = await openPage(url, { profile });
					try {
						addCandidates((await auditPage(page, { url, viewport: profile.name, touch: profile.hasTouch, log, save })).candidates);
						tested++;
						evidence.push(pathOf(url) + ' audited on ' + profile.label);
						await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
			await browser.hideCursor(page);
						const shot = await page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => undefined);
						if (shot && shots.length < options.visualShots + 4 && profile.isMobile) shots.push({ url, viewport: profile.label, bytes: shot });
					} catch { /* one page failing is recorded by its own candidates */ }
					finally { await page.close().catch(() => {}); }
				}
			}
			return { tested, evidence, inconclusive: tested < scenario.targets.length * viewportSelection.viewports.length ? 'Some planned viewport audits did not finish.' : undefined };
		},
		async interactions(scenario, deadline) {
			let tested = 0;
			const evidence = [];
			const profiles = interactionViewports(viewportSelection.viewports);
			for (const profile of profiles) {
				for (const url of scenario.targets) {
					if (Date.now() >= deadline || stopped()) break;
					await progress(`Clicking menus and toggles on ${pathOf(url)} (${profile.label})`);
					const { page, log } = await openPage(url, { profile });
					browser.setActivePage(page);
					try {
						const reload = async () => { await browser.goto(page, url, log, { quietMs: 800 }).catch(() => {}); };
						const result = await testInteractions(page, { url, viewport: profile.name, browser, reload, save, limit: options.triggersPerPage, deadline, onInteraction: collectInteraction });
						addCandidates(result.candidates);
						state.coverage.interactions += result.tested;
						tested += result.tested;
						filmstrips.push(...result.filmstrips);
						evidence.push(`${pathOf(url)} (${profile.label}): ${result.tested} control(s) clicked, ${result.filmstrips.length} filmstrip(s).`);
					} finally { await page.close().catch(() => {}); }
				}
			}
			filmstrips = filmstrips.slice(0, 8);
			return { tested, evidence, notApplicable: tested ? undefined : 'No clickable menus, toggles or dialogs were found on this page.' };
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
		async forms(scenario) {
			let tested = 0;
			const required = [];
			for (const url of scenario.targets) {
				await progress(`Testing the form on ${pathOf(url)}`);
				const { page, log } = await openPage(url);
				browser.setActivePage(page);
				try {
					const result = await testForms(page, { url, viewport: primary.name, browser, blocked: () => blocked.writes, reload: () => browser.goto(page, url, log, { quietMs: 800 }).catch(() => {}), save });
					required.push(...result.requiredChecks);
					if (state.pageReview && result.requiredChecks.length) {
						const checks = state.pageReview.formValidation ??= [];
						for (const check of result.requiredChecks) {
							const existing = checks.findIndex(item => item.path === check.path && item.form === check.form);
							if (existing >= 0) checks[existing] = check;
							else if (checks.length < 40) checks.push(check);
						}
					}
					addCandidates(result.candidates);
					state.coverage.forms += result.tested;
					tested += result.tested;
					if (result.inventory.some(form => form.role === 'login')) state.coverage.loginForm = true;
					// Upload inputs: inspected, never used.
					const uploads = await page.evaluate(() => [...document.querySelectorAll('input[type=file]')].map(input => ({ name: input.name || input.id || 'file', accept: input.accept, label: Boolean(input.labels?.length || input.getAttribute('aria-label')) }))).catch(() => []);
					for (const upload of uploads.filter(item => !item.accept)) addCandidates([candidate({ detector: 'forms.upload_no_type_limit', category: 'forms', severity: 'low', confidence: 0.55, url, viewport: primary.name, title: `File input "${upload.name}" accepts any file type`, actual: 'The file input has no accept attribute, so users get no guidance and any file can be chosen.', expected: 'Upload inputs declare the accepted types (and the server enforces them).', steps: [`Open ${url}`, `Inspect the "${upload.name}" file input`], data: { key: `${url}|${upload.name}`, harness: 'QASE did not upload a file; server-side type checks were not tested.' } })]);
				} finally { await page.close().catch(() => {}); }
			}
			const gaps = required.filter(check => check.status === 'inconclusive').length;
			const assertions = required.filter(check => check.status === 'passed' && check.detail).map(check => ({
				capabilityId: 'required_fields', expected: 'An empty required field shows validation feedback',
				actual: `${check.path} · Form ${check.form} · ${check.detail}`, artifactId: check.artifactId
			}));
			return { tested, assertions, evidence: [`Checked ${tested} form(s) on ${scenario.targets.map(pathOf).join(', ')}.`, ...required.map(check => `${check.path} · Form ${check.form} · ${check.status}: ${check.detail}`)],
				inconclusive: gaps ? `Required-field feedback could not be verified for ${gaps} form(s).` : undefined, notApplicable: tested ? undefined : 'No testable form fields.' };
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
			// Read the active session's URL-scoped cookies only for requests to the signed-in origin.
			// checkLinks follows redirects one hop at a time, so each hop gets its own policy and cookie check.
			const context = state.signedIn ? await browser.context(primary) : null;
			const signedInFetch = context && (async (url, init) => {
				const cookies = await context.cookies(url);
				const cookie = cookies.map(item => item.name + '=' + item.value).join('; ');
				return fetchImpl(url, cookie ? {...init, headers:{...init.headers, cookie}} : init);
			});
			const result = await checkLinks({links, origin, fetchImpl, signedInFetch, isLoginUrl, deadline});
			addCandidates(result.candidates);
			state.coverage.linksChecked = result.checked;
			scenario.linkObservations = redact(session.id, result.observations);
			const unresolved = result.observations.find(item => item.outcome === 'unverified');
			return {tested:result.checked, evidence:result.observations.map(item => item.actual),
				lastStep:unresolved && {action:unresolved.method + ' link check', expected:unresolved.expected, actual:unresolved.actual},
				assertions:result.assertions, inconclusive:result.inconclusive};
		},
		async explore(scenario, deadline) {
			// Keep enough reasoning calls for visual review, verification and the report.
			const left = settings.reasoner.maxCalls - baseModels.state.reasoner.calls;
			const pendingJourneys = plan.scenarios.filter(item => item.unit === 'explore' && item.state === 'pending').length + 1;
			const { reserve, allocation } = journeyCallBudget(settings.reasoner.maxCalls, baseModels.state.reasoner.calls, pendingJourneys);
			if (baseModels.state.reasoner.enabled && !allocation) {
				limitation('execute', `AI journey "${scenario.goal}" was not run: the reasoning-model call budget is nearly used (${baseModels.state.reasoner.calls}/${settings.reasoner.maxCalls}; raise QASE_QA_REASONER_CALLS for deeper runs).`, true);
				return { tested: 0, inconclusive: `No exploration calls remain (${left} remaining, ${reserve} reserved for later stages).` };
			}
			const choice = router.decide('exploration');
			if (choice.model !== 'reasoner') {
				limitation('execute', baseModels.state.reasoner.enabled ? `AI journey "${scenario.goal}" was not run (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'unknown'}).` : 'AI journeys were skipped: no reasoning model is configured.');
				return { tested: 0, inconclusive: 'The reasoning model was unavailable for this journey.' };
			}
			const entry = state.signedInUrl ?? session.targetUrl;
			const proposed = scenario.start ? new URL(scenario.start, entry).href : entry;
			const knownStart = proposed === entry || proposed === session.targetUrl || model.page(proposed);
			const startUrl = (!actionScope || knownStart) && browser.inScope(proposed) ? proposed : entry;
			const callLimit = baseModels.state.reasoner.calls + allocation;
			const result = await explore({ browser, profile: primary, startUrl: browser.inScope(startUrl) ? startUrl : session.targetUrl, models, knownIssues: state.candidates.map(item => item.title).slice(0, 40), maxSteps: options.exploreSteps, callLimit, observeForms: state.allowWrites === true, deadline, signal,
				actionScope, blockedWrites: () => blocked.writes, save, saveTarget: state.allowWrites === true && actionScope?.forms !== false ? scenario.saveTarget : undefined, signedIn: Boolean(state.signedIn), pages: pageList().map(pathOf), goal: scenario.goal,
				exercised, untested: untestedAreas(),
				focus: planningFocus,
				onStep: step => {
					state.coverage.exploration = (state.coverage.exploration ?? 0) + 1;
					void progress(`AI tester: ${step.name}${step.args?.url ? ` ${pathOf(step.args.url)}` : ''} on ${pathOf(step.url)}`);
					// DOM snapshot after-action checkpoint (Phase 4, read-only; never blocks or fails the step).
					if (snapshotBridge) void snapshotBridge.captureAfterStep(step).catch(() => {});
					const [action, outcome] = String(step.line ?? step.name).replace(/^\d+\.\s*/, '').split(' → ');
					// The step shows what it pressed, what it expected, what happened, and its reasoning.
					const detail = [(outcome ?? '').replace(/ @ .*$/, ''), step.thought ? `Reasoning: ${step.thought}` : ''].filter(Boolean).join('\n');
					void activityLog.note(`${step.selectedBy ?? 'AI tester'} · ${action.slice(0, 180)}`, redact(session.id, detail), { type: 'agent_step', toolName: `qa_explore_${step.name}`, scenarioId: scenario.id, status: /failed|no longer exists|Refused/.test(outcome ?? '') ? 'failed' : 'done' });
				} });
			addCandidates(result.candidates);
			// Pages the journey reached that the crawl never saw join the graph (and get audited).
			for (const url of result.summary.visited ?? []) {
				const normalized = normalizeUrl(url, session.targetUrl);
				if (normalized && browser.inScope(normalized) && !model.page(normalized) && !model.hasTemplate(normalized) && !isLoginUrl(normalized)) model.addPage(normalized, { discoveredBy: 'explore', audited: false, depth: 1, auth: state.signedIn ? 'signed-in' : 'public' });
			}
			exploreSummaries.push(result.summary.summary);
			// The step-by-step trail is kept so a run can be reviewed (and the agent improved) afterwards.
			scenario.trail = (result.summary.trail ?? []).slice(-60).map(step => redact(session.id, step));
			if (result.summary.skippedActions?.length) scenario.skippedActions = result.summary.skippedActions;
			if (result.summary.fieldInspections?.length) {
				scenario.fieldInspections = redact(session.id, result.summary.fieldInspections);
				if (result.summary.initialViewVerified !== undefined) scenario.initialViewVerified = result.summary.initialViewVerified;
			}
			if (result.summary.formOutcomes?.length) scenario.formOutcomes = redact(session.id, result.summary.formOutcomes);
			const lastStep = savedFormStep(scenario);
			if (lastStep) {
				const gap = plannedSaveGap(scenario);
				return {tested:result.summary.steps, lastStep, evidence:[lastStep.actual], inconclusive:gap,
					assertions:gap ? [] : [{capabilityId:'create_records', ...lastStep}]};
			}
			state.exercised = [...exercised].filter(Boolean).slice(-300);
			state.coverage.explorationSummary = exploreSummaries.filter(Boolean).join(' ').slice(0, 1500);
			const evidence = [`${result.summary.steps} step(s); ${result.summary.saveAttempted ? result.summary.summary : result.summary.finished ? 'the model finished the journey' : 'stopped by its step/time limit'}${result.summary.loopWarnings ? `; ${result.summary.loopWarnings} loop warning(s)${result.summary.loopStopped ? ', ended for looping' : ''}` : ''}.`];
			if (result.summary.actionGap) return {tested:result.summary.steps, evidence:[...scenario.trail, result.summary.actionGap], inconclusive:result.summary.actionGap};
			for (const field of scenario.fieldInspections ?? []) {
				evidence.push(field.label ? `Field ${field.ref}: “${field.label}” (${field.source}).` : `Field ${field.ref}: ${field.source}.`);
			}
			if (scenario.initialViewVerified) evidence.push('The final URL and visible landmarks matched the initial view.');
			if (result.summary.summary && !result.summary.saveAttempted) evidence.push(`Model summary (not used as completion evidence): ${result.summary.summary.slice(0, 300)}`);
			if (!result.summary.steps) return { tested: 0, evidence, inconclusive: baseModels.reasonerAvailable() ? 'The journey ran out of time before its first step.' : `The reasoning model was unavailable (${baseModels.state.reasoner.lastError ?? `call budget ${baseModels.state.reasoner.calls}/${settings.reasoner.maxCalls} reached`}).` };
			return { tested: result.summary.steps, evidence };
		},
		async visual(scenario, deadline) {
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
	async function runScenario(scenario, deadline) {
		scenario.state = 'running';
		delete scenario.passEvidence;
		delete scenario.lastStep;
		delete scenario.linkObservations;
		scenario.startedAt = Date.now();
		currentScenario = scenario.id;
		const activityId = await activityLog.start(scenario.title, { scenarioId: scenario.id, category: scenario.unit, toolName: `qa_${scenario.unit}` });
		scenario.activityId = activityId;
		const before = state.candidates.length;
		await syncTodos();
		try {
			await persist({ checkpoint: true, required: Boolean(scenario.saveTarget) });
			if (followUp && (state.loginWall || state.accessMode === 'signed-in') && !state.signedIn) {
				scenario.state = 'blocked';
				scenario.reason = 'The selected route requires sign-in. The follow-up has no verified session.';
				if (scenario.unit === 'search') scenario.lastStep = {runId:session.id, scenarioId:scenario.id, id:activityId,
					action:'Checked access before searching', actual:scenario.reason};
				return;
			}
			const unit = units[scenario.unit];
			if (!unit) { scenario.state = 'unsupported'; scenario.reason = `No executor for "${scenario.unit}".`; return; }
			const result = await unit(scenario, deadline) ?? {};
			if (result.lastStep) scenario.lastStep = {...redact(session.id, result.lastStep), runId:session.id, scenarioId:scenario.id, id:activityId};
			scenario.tested = result.tested ?? 0;
			if (result.assertions?.length && !stopped() && !result.inconclusive) {
				scenario.passEvidence = bindPassEvidence(session.id, scenario, redact(session.id, result.assertions));
			}
			scenario.evidence = (result.evidence ?? []).slice(0, 12).map(text => redact(session.id, String(text).slice(0, 400)));
			const added = state.candidates.length - before;
			scenario.candidates = added;
			scenario.evidenceGap = result.inconclusive || undefined;
			if (stopped()) { scenario.state = added || scenario.tested ? (added ? 'failed' : 'passed') : 'not_executed'; scenario.reason = scenario.state === 'not_executed' ? 'Stopped by the owner.' : undefined; }
			else if (result.blocked && !added) { scenario.state = 'blocked'; scenario.reason = result.blocked; }
			else if (result.notApplicable && !added) { scenario.state = 'not_applicable'; scenario.reason = result.notApplicable; }
			else if (result.inconclusive && !added) { scenario.state = 'inconclusive'; scenario.reason = result.inconclusive; }
			else if (!scenario.tested && !added) { scenario.state = Date.now() >= deadline ? 'not_executed' : 'inconclusive'; scenario.reason = Date.now() >= deadline ? 'Its time slice ended before anything was tested.' : 'The executor ran but had nothing it could test.'; }
			else { scenario.state = added ? 'failed' : 'passed'; scenario.reason = added ? `${plural(added, 'possible issue')} pending verification.` : undefined; }
		} catch (error) {
			if (stopped()) { scenario.state = 'not_executed'; scenario.reason = 'Stopped by the owner.'; }
			else {
				scenario.state = 'inconclusive';
				scenario.reason = `The executor failed: ${String(error?.message ?? error).split('\n')[0].slice(0, 200)}`;
				console.warn(`[qa-engine] scenario ${scenario.id} failed:`, error?.message);
			}
		} finally {
			currentScenario = undefined;
			scenario.endedAt = Date.now();
			const crashed = scenario.state === 'inconclusive' && /executor failed/.test(scenario.reason ?? '');
			await activityLog.end(scenario.activityId, crashed ? 'failed' : ACTIVITY_STATUS[scenario.state] ?? 'done',
				scenario.state === 'passed' ? `Executed · ${scenario.tested ?? 0} checked` : scenario.state === 'failed' ? `${plural(scenario.candidates ?? 0, 'possible issue')} → verification` : `${scenario.state.replace(/_/g, ' ')}${scenario.reason ? ` · ${scenario.reason}` : ''}`,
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
		// Accessibility analysis monitor (DOM Intelligence Phase 6): opt-in
		// only, default OFF. axe-core + custom WCAG checks — never changes
		// run outcomes.
		let a11yBridge = null;
	// Push-SQA DOM case generation: writes are additionally gated to the
	// reviewed case's origin when the case requires write access.
	const writeOrigins = String(env.QASE_DOM_CASE_WRITE_ORIGINS ?? '').split(',').map(s => s.trim());
	const reviewedCase = session.testCaseSnapshot?.generation ? session.testCaseSnapshot : undefined;
	const allowWrites = state.allowWrites === true && (!reviewedCase || !reviewedCase.generation.requiresWrite || writeOrigins.includes(new URL(reviewedCase.sourceUrl).origin));
	const environment = session.environmentSnapshot;
	const selectedProfile = {
		environmentId: session.environmentId ?? environment?.envId ?? null,
		device: environment?.device ?? session.device ?? null,
		deviceType: environment?.deviceType ?? primary.deviceType ?? null,
		os: environment?.os ?? null,
		osVersion: environment?.osVersion ?? null,
		browser: environment?.browser ?? null,
		browserCode: environment?.browserCode ?? null,
		browserVersion: environment?.browserVersion ?? null,
		executionLevelRequested: environment?.executionLevelRequested ?? null
	};
	let startingBrowser = false;
	try {
		await runStore.setStatus(session, 'running', 'Testing the site');
		startingBrowser = true;
		browser = await createQaBrowser({
			session, allowWrites, env,
			viewportPlan: viewportSelection.viewports,
			onContext(profile) {
				const counts = state.coverage.viewportContexts ??= {};
				counts[profile.label] = (counts[profile.label] ?? 0) + 1;
			},
			onViewport(name, size) {
				const profile = viewportSelection.viewports.find(p => p.name === name);
				noteViewport(profile);
				const scenario = currentScenario && plan.scenarios.find(s => s.id === currentScenario);
				if (scenario) {
					const labels = scenario.viewports ??= [];
					const label = size.width === profile.viewport.width && size.height === profile.viewport.height
						? profile.label : name + ' ' + size.width + '×' + size.height;
					if (!labels.includes(label)) labels.push(label);
				}
			},
			diagnostics,			runId: session.id,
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
		startingBrowser = false;
		session.runtimeFacts = {
			identity: { status: 'launched', selectedProfile, ...browser.launchIdentity }
		};
		if (record) {
			record.bridge = { getLastFrame: () => browser?.getLastFrame(), stopFrames: () => browser?.stopFrames() };
			// DOM Intelligence Phase 10: the live record exposes the browser
			// bridge so approved-scenario execution can reuse THIS run's
			// browser instead of launching another.
			record.browser = browser;
		}
		fetchImpl = browser.guardedFetch(fetchImpl);
		snapshotBridge = attachSnapshotMonitor({
			enabled: options.domSnapshots === true && scenarioInScope('dom_engine', options),
			session, runStore, browser, env,
			policy: { captureTriggers: ['initial', 'after-navigation', 'after-action', 'checkpoint'] },
		});
		// Standalone QA sessions have no Studio project field. DOM inspection
		// and its persisted evidence use the same tenant as QA diagnostics.
		if (options.functionalTests || dynamicEnabled(env, 'qa')) session.projectId ??= createTenantContext(env).projectId;
		functionalBridge = attachFunctionalMonitor({
			enabled: options.functionalTests === true && scenarioInScope('forms', options),
			session, runStore, browser, env,
			options: { maxScenarios: positive(env.QASE_QA_FUNCTIONAL_MAX_SCENARIOS, 40, 300) },
		});
		dynamicBridge = attachDynamicMonitor({
			enabled: dynamicEnabled(env, 'qa') && scenarioInScope('dom_idle', options),
			session, runStore, browser, env,
		});
		layoutBridge = attachLayoutMonitor({
			enabled: layoutEnabled(env, 'qa') && scenarioInScope('viewports', options),
			options: { viewports: viewportSelection.viewports.map(p => ({ ...p, ...p.viewport })) },
			session, runStore, browser, env, artifactStore,
		});
		runtimeBridge = attachRuntimeMonitor({
			enabled: runtimeEnabled(env, 'qa') && scenarioInScope('websocket', options),
			session, runStore, browser, env,
		});
		a11yBridge = attachAccessibilityMonitor({
			enabled: accessibilityEnabled(env, 'qa') && scenarioInScope('accessibility', options),
			session, runStore, browser, env,
		});
		if (!await browser.policyAllows(session.targetUrl, true)) throw Object.assign(new Error('The target is blocked by the browser safety policy (private or reserved network address). Allow it with QASE_BROWSER_ALLOWED_PRIVATE_HOSTS for an authorized internal target.'), { policyBlocked: true });
		browser.startFrames();
		session.runtimeFacts = { ...(session.runtimeFacts ?? {}), ...await browser.observeRuntime(primary) };
		const identity = session.runtimeFacts.identity;
		identity.observedUserAgent = session.runtimeFacts.userAgent ?? null;
		identity.userAgentOverride = browser.contextUserAgent(primary) ?? null;
		identity.sources.observedUserAgent = identity.observedUserAgent ? 'navigator.userAgent' : null;
		const selectedMajor = String(selectedProfile.browserVersion ?? '').split('.')[0];
		if (selectedMajor && identity.version && selectedMajor !== identity.version.split('.')[0]) {
			limitation('observe', `Selected browser profile: ${selectedProfile.browser} ${selectedProfile.browserVersion}. Launched runtime: ${identity.engine} ${identity.version}.`);
		}
		if (session.runtimeFacts.brandedBinary?.fallbackUsed) limitation('observe', `The installed ${session.environmentSnapshot?.browser ?? 'browser'} failed to start (${session.runtimeFacts.brandedBinary.error}); the run used the bundled ${browser.engine} engine instead.`);
		state.coverage.engine = `${browser.engine} ${browser.version}`;
		await persist({ checkpoint: true });
		if (reviewedCase) {
			const g = reviewedCase.generation;
			let result = state.domCaseExecution;
			if (result?.status === 'running') result = {status:'inconclusive', detail:'Execution was interrupted. The previous action was not repeated.'};
			if (!result) {
				state.domCaseExecution = {status:'running',caseNumber:reviewedCase.caseNumber,version:g.version};
				await persist({checkpoint:true, required:true});
				try {
					if (actionScope && !(g.objective === 'Repeat verified navigation' || g.objective === 'Check link destination' ? actionScope.navigation : actionScope.forms)) {
						result = {status:'inconclusive',detail:'The reviewed check is outside the saved check selection.'};
					} else if (new URL(session.targetUrl).href !== reviewedCase.sourceUrl) {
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
				runtimeIdentity: session.runtimeFacts.identity,
				qaEngine:{version:2,domCaseExecution:state.domCaseExecution,runtimeDiagnostics:diagnostics.snapshot()}};
			session.report = report;
			state.status = 'done';
			await persist({checkpoint:true,required:true});
			await runStore.commit(session,'report',{report});
			await say(summary,{kind:'qa-report',id:'qa-case-' + session.id});
			await runStore.setStatus(session,'done');
			return;
		}
		// Vision self-check: prove the reasoning model reads images before relying on screenshots.
		if (baseModels.reasonerAvailable() && baseModels.state.reasoner.visionOk === undefined && settings.reasoner.vision) {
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

		// Stage A. Observe — before any plan exists.
		await stage('observe', async () => {
			let attempt = 0;
			let lastError;
			while (attempt++ < 3 && !stopped()) {
				try {
				const { page, log } = await openPage(session.targetUrl, { noReauth: true });
				// DOM snapshot baseline (Phase 4): captured once at run start, read-only.
				if (snapshotBridge) await snapshotBridge.captureInitial({ page }).catch(() => {});
				mainResponse = log.mainResponse;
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
					if (state.loginWall) state.loginUrl = finalUrl;
					else if (auth.loginLinks.length) state.loginUrl = auth.loginLinks[0];
					model.setAuth({ detected: Boolean(state.loginWall || auth.loginLinks.length || auth.sso.length || session.qaAuth?.authorized), passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: auth.loginLinks, sso: auth.sso, challenge: auth.challenge, loginUrl: state.loginUrl });
					model.addPage(finalUrl, { status: mainResponse?.status, title: features.title, heading: features.heading, features, login: state.loginWall, discoveredBy: 'observe', depth: 0, audited: false, auth: 'public' });
					state.observation = {
						at: Date.now(), url: reviewUrl(page.url()) ?? finalUrl, status: mainResponse?.status, title: features.title, heading: features.heading,
						features: Object.fromEntries(Object.entries(features).filter(([key, value]) => typeof value === 'number' && value > 0 && !['links', 'controls', 'headings'].includes(key))),
						links: features.links, controls: features.controls, auth: { passwordForm: passwordWall, identifierStep: auth.identifierStep, loginLinks: auth.loginLinks.map(pathOf), sso: auth.sso, challenge: auth.challenge },
						ariaLines: aria ? aria.split('\n').length : 0, ariaExcerpt: aria ? redact(session.id, aria.slice(0, 1200)) : undefined,
						console: log.console.length, pageErrors: log.pageErrors.length, failedRequests: log.failedRequests.length, requests: log.responses.length, screenshot: artifactId
					};
					loaded = Boolean(mainResponse) && mainResponse.status < 500;
					if (loaded) entryPage = page;
					else await page.close();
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
			return `It's up (HTTP ${obs.status}${state.loadMs ? `, ${(state.loadMs / 1000).toFixed(1)} s` : ''}): "${obs.heading || obs.title || pathOf(obs.url)}" with ${plural(obs.controls ?? 0, 'control')}${seen.length ? ` and ${seen.join(', ')}` : ''}. ${auth.passwordForm ? 'The start page is a sign-in screen.' : auth.identifierStep ? 'The start page asks for a username first (two-step sign-in).' : auth.loginLinks?.length ? `There is a sign-in entry point (${auth.loginLinks[0]}).` : 'I saw no sign-in.'}`;
		});
		mainResponse ??= state.mainResponse;
		if (!loaded) throw Object.assign(new Error('target_unreachable'), { expected: true });
		if (!followUp && state.observation && (!state.phases.discover || state.pageReview)) {
			await reviewFirstPages({
				state, browser, observation: state.observation, entryPage, save, stopped,
				reopen: async () => (await openPage(session.targetUrl, { anonymous: true, noReauth: true })).page,
				allowNext: actionScope?.navigation !== false && options.maxPages > 1 && !state.loginWall && !session.qaAuth?.authorized && Date.now() < stageDeadline('discover'),
				checkpoint: () => persist({ checkpoint: true, required: true })
			});
			const review = state.pageReview;
			if (review.mobileMenu?.status === 'running') {
				Object.assign(review.mobileMenu, { status: 'inconclusive', detail: 'Run interrupted during the menu check. The action was not replayed.' });
				await persist({ checkpoint: true, required: true });
			} else if (menuProfile && actionScope?.navigation !== false && !review.mobileMenu && !stopped() && !state.loginWall && !session.qaAuth?.authorized && browser.inScope(state.observation.url) && state.observation.status >= 200 && state.observation.status < 400 && Date.now() < budgetEnd()) {
				const profile = menuProfile;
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
		} else await entryPage?.close();

		// Stage B. Authenticate when sign-in exists (or an account was supplied). Re-done on resume:
		// browser sessions are not persisted.
		if (state.phases.signin?.status === 'done' && session.qaAuth?.authorized) state.phases.signin = undefined;
		if (session.qaAuth?.authorized || model.graph.auth.detected || state.accessMode === 'signed-in') await accountStep();
		else if (!state.phases.signin) state.phases.signin = { status: 'pending' };

		// Stage C. Discover: public pages signed out, then the signed-in area.
		await stage('discover', async deadline => {
			if (followUp) {
				await auditInto(state.signedInUrl ?? session.targetUrl, { discoveredBy: 'follow-up', depth: 0 });
				return 'Loaded the selected check target.';
			}
			state.visited = [];
			pages.clear();
			const share = state.signedIn ? 0.45 : 1;
			const publicDeadline = Date.now() + (deadline - Date.now()) * share;
			await crawlPass(publicDeadline, [session.targetUrl], { maxPages: state.signedIn ? Math.ceil(options.maxPages / 2) : options.maxPages, discoveredBy: 'crawl', anonymous: Boolean(state.signedIn) });
			// A sign-in form found only while crawling: ask now (once), then map the signed-in area.
			if (!state.signedIn && state.coverage.loginForm && !['done', 'skipped'].includes(state.phases.signin?.status)) {
				model.setAuth({ detected: true });
				await accountStep();
			}
			if (state.signedIn && !stopped()) {
				const before = pages.size;
				state.visited = state.visited.filter(url => pages.has(url));
				await crawlPass(deadline, [state.signedInUrl, session.targetUrl].filter(Boolean), { maxPages: pages.size + Math.max(4, Math.ceil(options.maxPages / 2)), discoveredBy: 'signed-in' });
				state.coverage.signedInPages = pages.size - before;
			}
			// Walk the UI itself: sidebars, tabs and menus that navigate without links.
			if (!stopped() && Date.now() < deadline) {
				const starts = model.ranked(session.targetUrl, state.signedInUrl).filter(url => !model.page(url)?.login && (state.signedIn ? model.page(url)?.auth !== 'public' || url === state.signedInUrl : true)).slice(0, 4);
				const discovered = await discoverViews({
					browser, open: url => openPage(url), prepare: page => dismissOverlays(page, { includeToasts: true, cursor: (target, text) => browser.pointAt(page, target, text) }).catch(() => []), starts: starts.length ? starts : [state.signedInUrl ?? session.targetUrl], inScope: browser.inScope, deadline, maxScreens: options.uiScreens,
					actionScope, knownTemplates: new Set(model.pages().map(routeTemplate)), progress, stats: (state.uiWalk ??= {}), knownPopupTexts: state.overlaysDismissed ?? [],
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
			return `I mapped ${plural(stats.screens, 'screen')}${state.coverage.signedInPages ? ' including the signed-in area' : ''}${stats.views ? ` and ${plural(stats.views, 'panel/tab/dialog')} reached by clicking (${views.join(', ')}${stats.views > 8 ? '…' : ''})` : ''}. Features: ${features.join(', ') || 'basic pages only'}.`;
		});
		if (state.phases.signin?.status === 'pending') {
			state.phases.signin = { status: 'skipped', detail: model.graph.auth.detected ? 'Public pages only' : 'No sign-in found' };
			if (!model.graph.auth.detected) model.setAuth({ detected: false });
		}

		// Functional interaction cycle (Phase 7): opt-in only. Runs after
		// discovery on the start URL (or signed-in URL). Fire-and-guarded —
		// the report it produces is observation-only and never changes this
		// run's outcomes or findings.
		if (!followUp && functionalBridge && !stopped()) {
			const functionalTarget = state.signedInUrl ?? session.targetUrl;
			let functionalPage;
			try {
				functionalPage = await openPage(functionalTarget, { noReauth: true });
				const report = await functionalBridge.captureFunctional({ page: functionalPage.page, url: functionalTarget });
				if (!report?.summary?.total || report.error) {
					limitation('execute', `DOM interaction checks: ${report?.error || 'no interaction steps were recorded'}.`, true);
				} else {
					const gaps = report.steps.filter(step => ['blocked', 'skipped', 'inconclusive'].includes(step.status)).length;
					if (gaps) limitation('execute', `DOM interaction checks: ${gaps} of ${report.steps.length} steps could not be verified.`, true);
				}
				const functionalStats = functionalBridge.stats();
				if (functionalStats.steps > 0) {
					await activityLog.note('Functional interaction cycle completed', `${functionalStats.steps} interaction steps executed; ${functionalStats.findings} verified-defect candidates.`, { type: 'functional', toolName: 'qa_functional' });
				}
			} catch (error) {
				limitation('execute', 'DOM interaction checks could not finish: ' + String(error?.message).slice(0, 200), true);
				console.warn('[qa-engine] functional cycle failed:', error?.message);
			} finally {
				await functionalPage?.page?.close().catch(() => {});
			}
		}

		// Dynamic DOM/SPA/animation cycle (Phase 8): opt-in only. One passive
		// monitoring cycle on the start page after discovery. Fire-and-guarded —
		// the report it produces is observation-only and never changes this
		// run's outcomes.
		if (!followUp && dynamicBridge && !stopped()) {
			const dynamicTarget = state.signedInUrl ?? session.targetUrl;
			let dynamicPage;
			try {
				dynamicPage = await openPage(dynamicTarget, { noReauth: true });
				const report = await dynamicBridge.captureDynamic({ ...dynamicPage, url: dynamicPage.page.url() });
				if (report?.status !== 'completed') {
					limitation('execute', `Dynamic DOM observation ${report?.status ?? 'unavailable'}: ${report?.reasons?.join(' ') || 'the full observation could not be verified'}.`, true);
				}
				const dynamicStats = dynamicBridge.stats();
				if (dynamicStats.cycles > 0) {
					await activityLog.note('Dynamic interaction cycle completed', `${dynamicStats.cycles} dynamic cycle(s); ${dynamicStats.findings} verified-defect candidates.`, { type: 'dynamic', toolName: 'qa_dynamic' });
				}
			} catch (error) {
				console.warn('[qa-engine] dynamic cycle failed:', error?.message);
				limitation('execute', 'Dynamic DOM observation could not finish: ' + String(error?.message).slice(0, 200), true);
			} finally {
				await dynamicPage?.page?.close().catch(() => {});
			}
		}

		// Stage D. Plan from observation: graph × capability registry, plus reasoner journeys.
		await stage('plan', async () => {
			if (plan.scenarios.length) return `${plan.scenarios.length} scenarios (resumed plan)`;
			if (followUp) {
				revisePlan(plan, [followUp.scenario], { trigger: 'Retry of a recorded check' });
				return 'One selected check.';
			}
			const derived = scenariosFromGraph({ graph: model, start: session.targetUrl, signedInUrl: state.signedInUrl, signedIn: Boolean(state.signedIn), options });
			const choice = router.decide('planning');
			let journeys = [];
			const allowJourney = scenarioInScope('explore', options);
			const navigationJourney = allowJourney && actionScope?.navigation && !actionScope.forms && !actionScope.search && !actionScope.interactions;
			const saveJourney = allowJourney && actionScope?.forms !== false && authorizedSaveJourney(model, state.allowWrites);
			if (saveJourney) journeys.push(saveJourney);
			if (navigationJourney && choice.model === 'reasoner' && options.journeys > 0) {
				journeys.push({ goal:'Open a navigation menu and follow an internal link. Verify its destination.', origin:'deterministic' });
			} else if (allowJourney && choice.model === 'reasoner' && journeys.length < options.journeys) {
				const proposal = await proposeJourneys({ models, model, focus: planningFocus, signal, max: options.journeys - journeys.length, reservedSave: saveJourney?.saveTarget });
				journeys.push(...proposal.journeys.map(item => ({ ...item, origin: 'reasoner' })));
			}
			if (allowJourney && !journeys.length && baseModels.reasonerAvailable()) journeys = [{ ...fallbackJourney(model, ownerFocus), origin: 'deterministic' }];
			if (allowJourney && !journeys.length) {
				router.record({ task: 'planning', model: 'deterministic', reason: 'No reasoning model: journeys were not planned; every other scenario comes from the graph.', fallback: true });
				limitation('plan', baseModels.state.reasoner.enabled ? `AI exploratory testing was unavailable (reasoning model error: ${baseModels.state.reasoner.lastError ?? 'no response'}); user journeys were not planned.` : 'AI exploratory testing was skipped: no reasoning model is configured, so user journeys were not planned.');
			}
			revisePlan(plan, derived.slice(0, options.maxScenarios), { trigger: `Initial plan from observing ${plural(model.stats().pages, 'page')}`, journeys });
			return `${plan.scenarios.length} scenarios`;
		}, () => {
			const units = {};
			for (const item of plan.scenarios) units[item.unit] = (units[item.unit] ?? 0) + 1;
			const journeys = plan.scenarios.filter(item => item.unit === 'explore');
			return `Plan: ${plural(plan.scenarios.length, 'scenario')} built from what I found${journeys.length ? `, including ${plural(journeys.length, 'user journey')} (${journeys.map(item => item.goal).slice(0, 2).join('; ')})` : ''}. It will change as I learn more.`;
		});

		// Stage E. Execute with continuous replanning.
		await stage('execute', async deadline => {
			let scenario;
			let ran = 0;
			while ((scenario = nextScenario(plan, options)) && !stopped()) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				const pending = plan.scenarios.filter(item => item.state === 'pending').length;
				const weight = scenario.unit === 'explore' ? 3 : scenario.unit === 'visual' ? 2 : 1;
				const slice = Math.max(scenario.unit === 'explore' ? 180_000 : 20_000, remaining * weight / (pending + 2));
				await progress(scenario.title);
				await runScenario(scenario, Math.min(deadline, Date.now() + slice));
				ran++;
				const revision = await replan(`After "${scenario.title}"${state.discoveries?.length ? ` (found ${state.discoveries.slice(-2).join(', ')})` : ''}`);
				if (revision) await activityLog.note(`Plan revised (r${revision.revision})`, `+${plural(revision.added.length, 'scenario')}: ${revision.added.slice(0, 3).map(id => plan.scenarios.find(item => item.id === id)?.title ?? id).join('; ')}`, { type: 'plan', toolName: 'qa_replan' });
				if (revision) await say(`I learned something new, so I updated the plan: +${plural(revision.added.length, 'scenario')} (${revision.added.slice(0, 3).map(id => plan.scenarios.find(item => item.id === id)?.title ?? id).join('; ')}).`, { id: `qa-replan-${revision.revision}-${state.startedAt}` });
				await flushUsage();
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
		if (startingBrowser) {
			const reason = redact(session.id, String(error?.message ?? error).split('\n')[0].slice(0, 400));
			session.runtimeFacts = { identity: {
				status: 'unavailable', selectedProfile, reason,
				engine: null, version: null, browserBrand: null, emulationMode: null, observedUserAgent: null,
				sources: { engine: null, version: null, browserBrand: null, emulationMode: null, observedUserAgent: null }
			} };
			limitation('observe', reason, true);
		} else if (error?.policyBlocked) {
			limitation('observe', error.message, true);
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
		if (!followUp && runtimeBridge && !stopped()) {
			const runtimeTarget = state.signedInUrl ?? session.targetUrl;
			let runtimePage;
			try {
				runtimePage = await openPage(runtimeTarget, { noReauth: true });
				await runtimePage.page.waitForTimeout(1200).catch(() => {});
				const report = await runtimeBridge.captureRuntime({ log: runtimePage.log }).catch(() => null);
				const stats = runtimeBridge.stats();
				if (stats.cycles > 0 && report) {
					await activityLog.note('Runtime diagnostics cycle completed', `${report.summary.diagnostics ?? 0} diagnostic record(s); ${report.summary.informational ?? 0} informational; ${report.summary.findings ?? 0} finding candidate(s).`, { type: 'runtime', toolName: 'qa_runtime' });
				}
			} catch (error) {
				console.warn('[qa-engine] runtime diagnostics cycle failed:', error?.message);
			} finally {
				await runtimePage?.page?.close().catch(() => {});
			}
		}

		// Layout analysis cycle (DOM Intelligence Phase 5): opt-in only,
		// read-only. Fire-and-guarded — never changes this run's outcomes.
		if (!followUp && layoutBridge && !stopped()) {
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
			} catch (error) {
				console.warn('[qa-engine] layout cycle failed:', error?.message);
			} finally {
				await layoutPage?.page?.close().catch(() => {});
			}
		}

		// Accessibility analysis cycle (DOM Intelligence Phase 6): opt-in
		// only. axe-core + custom WCAG checks on the run's start page.
		// Fire-and-guarded — never changes this run's outcomes.
		if (!followUp && a11yBridge && !stopped()) {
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
			session.domIntelPhaseReports = {
				functional: functionalBridge?.reports?.() ?? [],
				dynamic: dynamicBridge?.cycles?.() ?? [],
				runtime: runtimeBridge?.cycles?.() ?? [],
				layout: layoutBridge?.reports?.() ?? [],
				a11y: a11yBridge?.reports?.() ?? [],
			};
		} catch { /* stashing is best-effort; detection runs with what exists */ }
		await snapshotBridge?.dispose().catch(() => {});
		await functionalBridge?.dispose().catch(() => {});
		await dynamicBridge?.dispose().catch(() => {});
		await runtimeBridge?.dispose().catch(() => {});
		await layoutBridge?.dispose().catch(() => {});
		await a11yBridge?.dispose().catch(() => {});
		await browser?.close().catch(() => {});
	}

	await diagnostics.flush();
	state.runtimeDiagnostics = diagnostics.snapshot();
	state.coverage.journeyActions = recordedJourneyActions(state.runtimeDiagnostics.events);
	if (state.runtimeDiagnostics.status !== 'Completed') limitation('observe', 'Runtime diagnostics: ' + state.runtimeDiagnostics.status + '. ' + (state.runtimeDiagnostics.reason || state.runtimeDiagnostics.issues.join('. ') || (state.runtimeDiagnostics.dropped ? 'Event retention limit reached.' : state.runtimeDiagnostics.unobservedContracts?.length ? 'Some configured contracts were not exercised.' : 'No browser page was observed.')), true);

	// Triage and publish always run, even after a stop or failure.
	if (stopped()) limitation(state.phase, 'Stopped by the user before the plan finished; the report covers the work completed until then.', true);
	closeOutPlan(plan, stopped() ? 'Stopped by the owner before this scenario ran.' : !loaded ? 'The target could not be loaded.' : 'The run time budget ended before this scenario ran.');
	for (const scenario of plan.scenarios) {
		const gap = plannedSaveGap(scenario);
		if (!gap || !isRequiredCheck(scenario)) continue;
		scenario.evidenceGap = gap;
		if (scenario.state === 'passed') { scenario.state = 'inconclusive'; scenario.reason = gap; }
		limitation('forms', gap, true);
	}
	const notRun = plan.scenarios.filter(item => item.state === 'not_executed' && isRequiredCheck(item));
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
		result = await triage({ candidates: state.candidates, models, context: { target: session.targetUrl, pages: state.coverage.pages, viewports: state.coverage.viewports, blocked: blockedContext }, deadline: Date.now() + 240_000, onDecision: entry => router.record(entry), escalationBand: ESCALATION_BAND });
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
	if (!result.stats.verifiedBy?.length && result.stats.unverified) limitation('triage', `Neither JEV nor the reasoning model verified ${plural(result.stats.unverified, 'candidate')}. Detector confidence was used.`);
	const signInInScope = state.accessMode === 'signed-in' || (model.graph.auth.detected && state.accessMode !== 'public' && (state.accessMode !== 'auto' || state.loginWall || session.qaAuth?.authorized));
	if (signInInScope && !state.signedIn) limitation('signin', `Pages behind sign-in were not tested${model.graph.auth.blockedReason ? `: ${model.graph.auth.blockedReason}` : '.'}`, true);
	if (blocked.writes && !state.allowWrites) limitation('forms', `QASE blocked ${blocked.writes} write request${blocked.writes === 1 ? '' : 's'} during interaction so no data was changed; server-side handling of submitted data was not tested.`);

	// Final scenario outcomes follow verification: a scenario fails only through a confirmed finding.
	const confirmedBy = new Map();
	for (const item of result.findings) for (const id of item.scenarioIds ?? (item.scenarioId ? [item.scenarioId] : [])) confirmedBy.set(id, (confirmedBy.get(id) ?? 0) + 1);
	for (const scenario of plan.scenarios) {
		if (scenario.state !== 'failed') continue;
		scenario.findings = confirmedBy.get(scenario.id) ?? 0;
		if (!scenario.findings) { scenario.state = scenario.evidenceGap ? 'inconclusive' : 'passed'; scenario.reason = scenario.evidenceGap || `${plural(scenario.candidates ?? 0, 'possible issue')} dismissed by verification.`; }
		else scenario.reason = `${plural(scenario.findings, 'confirmed finding')}.`;
	}
	const verifier = result.stats.verifiedBy?.includes('jev') ? 'JEV' : result.stats.verifiedBy?.includes('reasoner') ? 'The reasoning model' : '';
	await say(verifier
		? `Verification recorded **${result.findings.length} confirmed**, with ${result.dismissed.length} remaining observations. ${verifier} contributed to verification${result.stats.escalated ? `; ${result.stats.escalated} uncertain verdict(s) were escalated to the reasoning model` : ''}.`
		: `I grouped ${plural(result.stats.merged ?? 0, 'possible issue')} and recorded ${plural(result.findings.length, 'confirmed finding')}. The report includes the available evidence for the remaining observations.`, { id: `qa-step-triage-${state.startedAt}` });

	state.phase = 'publish';
	state.phases.publish = { status: 'running', startedAt: Date.now() };
	await syncTodos();
	try {
		const refined = await refineWithReasoner({ models, target: session.targetUrl, findings: result.findings, coverage: state.coverage, limitations: state.limitations, signal: AbortSignal.timeout(150_000) }).catch(() => ({}));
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
			const fix = refined.fixes?.get(index) ?? item.fix ?? DEFAULT_FIX[item.category] ?? DEFAULT_FIX.functional;
			const finding = redact(session.id, {
				id: randomUUID(), ts: Date.now(), title: item.title, severity: item.severity, category: item.category, url: item.url,
				steps: item.steps, expected: item.expected || 'The page behaves correctly.', actual: item.actual,
				evidence: [item.evidence, item.viewports?.length ? `Reproduced at: ${item.viewports.join(', ')}` : '', item.urls?.length > 1 ? `Also on: ${item.urls.slice(1, 6).join(', ')}` : '', item.verification ? `Verified by ${item.verification.by} (p=${item.verification.probability}${item.verification.escalatedFrom ? `, escalated from JEV p=${item.verification.escalatedFrom.probability}` : ''})${item.verification.reason ? `: ${item.verification.reason}` : ''}` : 'Not model-verified (detector confidence)'].filter(Boolean).join('\n'),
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
				// byte-identical.
				classification: item.data?.classification,
				...(item.verification ? { verification: item.verification } : {}),
				...(correlations.get(item.id) ?? {})
			});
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
		// Capability coverage (152 categories) and the completion gate, both deterministic.
		const unitRan = { observe: Boolean(state.observation), page_audit: pages.size > 0, signin: Boolean(state.signedIn) };
		const coverageRows = capabilityCoverage({ runId: session.id, scenarios: plan.scenarios, graph: model.graph, diagnostics: state.runtimeDiagnostics, contractInScope: scenarioInScope('websocket', options), units: unitOutcomes(plan, unitRan), findings: published, dismissed: result.dismissed, signedIn: Boolean(state.signedIn), viewportsTested: state.coverage.viewportNames });
		state.capabilitySummary = { total: CAPABILITY_COUNT, ...summarizeCoverage(coverageRows) };
		const gate = evaluateCompletion({ runId: session.id, state, plan, graph: model.graph, coverageRows, findings: published, triaged, stopped: stopped() });
		state.gate = gate;
		const report = redact(session.id, buildReport({ session, findings: published, dismissed: result.dismissed, coverage: state.coverage, limitations: state.limitations, models: baseModels, triageStats: result.stats, loaded, refined,
			runtime: session.runtimeFacts?.identity,
			// Phase 12 T9/T10: ONE summary built from the STORED dom-engine
			// audit records — null (key omitted) when the DOM Engine did not
			// run, so reports without DOM coverage stay byte-identical.
			domSummary: buildDomSummary({ audits: domAudits, coverageReasons: domCoverage.reasons, moduleIds: domCoverage.modules }),
			adaptive: { gate, plan, graph: model.graph, observation: state.observation, coverageRows, routing: router.state(), routingSummary: router.summary(), authEvents: state.authEvents, signedIn: Boolean(state.signedIn), blocked } }));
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
		const cov = state.capabilitySummary;
		await say(`Completion gate: **${gate.status}**${gate.failed.length ? ` (open: ${gate.failed.join(', ')})` : ''}. ${report.qaEngine.passedCheckCount} verified checks passed. Coverage of ${cov.total} test categories: ${cov.passed} with verified evidence, ${cov.failed} failed, ${cov.blocked} blocked, ${cov.inconclusive} inconclusive, ${cov.not_applicable} not applicable, ${cov.unsupported} unsupported, ${cov.not_executed} not executed.`, { id: `qa-gate-${report.ts}` });
		await say(`${report.summary}`, { kind: 'qa-report', id: `qa-report-${report.ts}` });
		await runStore.setStatus(session, 'done');
	} catch (error) {
		console.error('[qa-engine] publish failed:', error);
		state.status = 'error';
		await persist({ checkpoint: true });
		await runStore.setStatus(session, 'error', `The report could not be saved: ${String(error?.message ?? error).slice(0, 200)}`);
	}
}
