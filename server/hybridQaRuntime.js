import { createQaScenarioLedger, digestEvidence, diagnosticFailures } from './qaScenarioLedger.js';
import { createHybridTelemetry } from './hybridTelemetry.js';
import { createHybridModelRouter, HybridPause } from './hybridModelRouter.js';
import { createJevClassificationTools } from './jevClassificationTools.js';
import { createHybridQaTools } from './hybridQaTools.js';
import { profileIdentity } from './hybridConfig.js';
import { hybridCompletion } from './qaCompletionGate.js';
import { redact } from './secrets.js';
import { hybridHostContext, projectHybridMessages, prepareHybridInference } from './hybridContext.js';
import { assertionSummary, scenarioSummary } from './hybridSummaries.js';
import { createHybridRouteExecution } from './hybridRouteExecution.js';
import { checkPrimaryViewport } from './qaViewport.js';
import { hybridRecoveryProblem } from './hybridRecoveryGate.js';
import { hybridRoutePolicy } from './hybridRoutePolicy.js';
import { observeHybridAuthentication, needsHybridAuthQuestion, hasConfirmedAccess } from './hybridAuth.js';
import { prepareHostDecision, hostCloseoutCalls } from './hybridContinuation.js';
import { autonomous, ensureAutonomousCapacity, requestAutomaticCloseout, synchronizeAccessPhase } from './hybridAutonomy.js';
import { executionProgress, recordHybridSegment, fixedCheckCategory, scenarioExecutionAccount } from './qaExecutionState.js';
import {qaScenarioSchedule} from './qaScenarioScheduler.js';
import { createApplicationDiscovery, applicationDiscoveryStatus, observeApplication, authorizedOrigins, authorizeObservedOrigin } from './qaApplicationDiscovery.js';
import { isMeetingLinkRun, strandedMeetingCapabilities } from './meetingRunContract.js';
import { MEETING_CAPABILITY_PLAN } from './meetingCapabilities.js';
import { recordInferenceProgress } from './qaInferenceProgress.js';
import { randomUUID } from 'node:crypto';

const discovery = new Set(['browser_authenticate', 'browser_open', 'browser_snapshot', 'browser_get_url', 'browser_screenshot', 'browser_diagnostics', 'browser_tabs']);
const forbidden = new Set(['security_check', 'browser_dialog', 'browser_media', 'browser_test_meeting_link']);
// #19388 (Phase 5): a meeting-link run NEEDS browser_media — it is the only
// path to execute the meeting capability plan (permissions, probes, controls,
// end call). Everything else stays forbidden without separate authorization.
const mediaAllowed = session => {
  if (!session?.hybrid) return false;
  if (session.hybrid.meetingMediaAuthorized) return true;
  try {
    const target = String(session.targetUrl || '');
    if (!/\/meeting\//i.test(target)) return false;
    const state = session.hybrid;
    if (state.meetingPlanApplied) return true;
  } catch { return false; }
  return false;
};
const mutates = name => name.startsWith('browser_') && !['browser_snapshot', 'browser_get_url', 'browser_screenshot', 'browser_diagnostics', 'browser_tabs', 'browser_wait'].includes(name);
// Read-only observation tools (#19366). A dispatch interrupted by a restart
// or an abort leaves their receipt un-verified, but such an observation has
// no side effect on the target application: recording it as 'failed' and
// re-taking the observation is always safe and can never double-execute.
// Mutating tools (clicks, fills, form submissions, qa_checks) keep the
// strict 'uncertain' status — those may have taken effect and must never be
// replayed automatically. Mirrors READ_ONLY_TOOLS in modeReasoningRuntime.js.
const READ_ONLY_TOOLS = new Set(['browser_snapshot', 'browser_get_url', 'browser_screenshot', 'browser_diagnostics', 'browser_tabs']);

export async function hybridRegressionSuggestions(session, runStore) {
  if (!session.ownerUserId || !session.targetUrl || typeof runStore.list !== 'function' || typeof runStore.get !== 'function') return [];
  const suggestions = [];
  try {
    for (const summary of (await runStore.list()).filter(item => item.id !== session.id && item.mode === 'qa').slice(0, 20)) {
      const prior = await runStore.get(summary.id);
      if (!prior || prior.ownerUserId !== session.ownerUserId || !prior.targetUrl || new URL(prior.targetUrl).origin !== new URL(session.targetUrl).origin) continue;
      for (const finding of prior.findings || []) {
        suggestions.push(redact(session.id, { sourceRunId: prior.id, findingId: finding.id, category: finding.category === 'layout' ? 'responsive' : finding.category, title: String(finding.title || '').slice(0, 200), observedAt: finding.ts, authority: 'historical_hint_only' }));
        if (suggestions.length >= 10) return suggestions;
      }
    }
  } catch { /* Historical hints are optional, never a reason to fabricate coverage. */ }
  return suggestions;
}

/**
 * #19387 (Phase 4): raise pinned run budgets monotonically to the current
 * environment defaults (hybridConfig reads QASE_HYBRID_* env). Never lowers a
 * granted budget; never exceeds the absolute ceilings. Returns true when any
 * value was raised.
 */
export function repinBudgetsToCurrentDefaults(budgets, env = process.env) {
  if (!budgets || typeof budgets !== 'object') return false;
  const limit = (value, fallback, max) => Number.isFinite(Number(value)) && Number(value) > 0 ? Math.min(max, Math.floor(Number(value))) : fallback;
  const targets = {
    reasonerCalls: limit(env.QASE_HYBRID_OPUS_CALLS, 120, 200), classifierCalls: limit(env.QASE_HYBRID_JEV_CALLS, 60, 100),
    reasonerTokens: limit(env.QASE_HYBRID_OPUS_TOKENS, 800000, 2000000), classifierTokens: limit(env.QASE_HYBRID_JEV_TOKENS, 200000, 500000),
    browserActions: limit(env.QASE_HYBRID_BROWSER_ACTIONS, 400, 1000), durationMs: limit(env.QASE_HYBRID_DURATION_MS, 1800000, 3600000)
  };
  let raised = false;
  for (const [key, target] of Object.entries(targets)) {
    const current = Number(budgets[key]);
    if (Number.isFinite(current) && current < target) { budgets[key] = target; raised = true; }
  }
  return raised;
}

export function initializeHybridState(session, profile) {
  if (session.mode !== 'qa' || session.qaExecutionMode !== 'hybrid') throw new Error('Hybrid is available only for explicitly selected QA runs.');
  const identity = profileIdentity(profile);
  if (session.hybrid && session.hybrid.profileIdentity !== identity) throw new Error('Hybrid model/key identity changed. Requalify and create a new run; an in-progress run cannot switch models.');
  session.hybrid ??= { version: 1, profileIdentity: identity, sdkVersion: profile.sdkVersion,
    ...(session.qaDiscoveryVersion === 1 ? { discovery: { version: 1, status: 'pending', observations: [], features: [], probes: [] } } : {}),
    reasoner: { model: profile.reasoner.model, endpoint: profile.reasoner.endpoint }, classifier: { model: profile.classifier.model, endpoint: profile.classifier.endpoint },
    budgets: structuredClone(profile.budgets), allowWithoutClassifier: profile.allowWithoutClassifier, continuationPolicyVersion: profile.autonomy?.enabled ? 2 : 1, ...(profile.autonomy?.enabled ? { executionPolicy: { mode: 'autonomous', limits: structuredClone(profile.autonomy.limits), maxPages: profile.autonomy.maxPages } } : {}), status: 'ready', createdAt: Date.now() };
  // #19387 (Phase 4): budget re-pin on resume — raise a resumed run's pinned
  // ceilings to at least the CURRENT env defaults (never lower, never beyond
  // the absolute ceilings). Heals runs pinned under stale 300k-class env
  // without granting anything the operator did not configure.
  const raised = repinBudgetsToCurrentDefaults(session.hybrid.budgets);
  if (raised) session.hybrid.budgetsRepinnedAt = Date.now();
  // #19388 (Phase 5): pin the meeting capability contract on meeting runs.
  // meetingPlanApplied gates browser_media availability and the completion
  // gate's stranded-capability check. Non-meeting runs are untouched.
  if (isMeetingLinkRun(session) && !session.hybrid.meetingPlanApplied) {
    session.hybrid.meetingPlanApplied = true;
    session.hybrid.meetingCapabilityPlan = MEETING_CAPABILITY_PLAN.map(({ id, objective }) => ({ id, objective }));
  }
  // Budgets and degradation policy are pinned to the run, not changed by env on resume.
  profile.budgets = structuredClone(session.hybrid.budgets);
  profile.allowWithoutClassifier = session.hybrid.allowWithoutClassifier;
  return session.hybrid;
}

export function publicHybridState(session) {
  const state = session.hybrid;
  if (!state) return undefined;
  let completion;
  try { completion = hybridCompletion(session); } catch { /* report malformed states as pending verification */ }
  const inputTrials = (state.evidence || []).map(item => item.result?.formTesting).filter(item => item?.mode === 'live_non_submitting');
  const problem = hybridRecoveryProblem(session);
  const depth = hybridRoutePolicy(state);
  const recovery = { ...state.recovery, ...(problem ? { resumeBlockedReason: problem.reason } : {}) };
  return { version: state.version, status: state.status, executionPolicy: state.executionPolicy, reasoner: state.reasoner, classifier: state.classifier,
    authentication: state.authentication ? { status: state.authentication.status, verificationMethod: state.authentication.verificationMethod, required: state.authentication.required, origin: state.authentication.origin, attemptedAt: state.authentication.attemptedAt } : undefined,
    currentScenarioId: state.currentScenarioId, discovery: state.discovery ? { status: applicationDiscoveryStatus(session).status, features: state.discovery.features.length, observations: state.discovery.observations.length, limitations: state.discovery.limitations } : undefined, viewport: state.viewport, counts: completion?.counts, coverage: completion?.coverage || 0, accountability:completion?.accountability,
    confirmedDefects: completion?.confirmedDefects || 0, unresolved: completion?.unresolved || 0,
    unresolvedObservations: completion?.unresolvedObservations || [],
    inputTesting: { fieldsFilled: inputTrials.reduce((sum, item) => sum + item.fieldsFilled, 0), casesExecuted: inputTrials.reduce((sum, item) => sum + item.casesExecuted, 0), negativeCases: inputTrials.reduce((sum, item) => sum + item.negativeCases, 0), submissionExecuted: (state.writeAuthorization?.trials || []).some(trial => ['responded', 'uncertain', 'dispatched'].includes(trial.status)) }, writeTesting: state.writeAuthorization ? { enabled: state.writeAuthorization.enabled, maximumSubmissions: state.writeAuthorization.maximumSubmissions, trials: state.writeAuthorization.trials.map(({ id, status, endpoint, httpStatus, testDataPrefix }) => ({ id, status, endpoint, httpStatus, testDataPrefix })) } : undefined,
    gaps: completion?.gaps || [],
    // #19385 (Phase 2 review): surface the gap classification so an in-progress
    // run shows the same truth the published report will — coverage limitations
    // and autonomous resolutions are never silent.
    coverageLimitations: completion?.coverageLimitations || [], autonomousResolutions: completion?.autonomousResolutions || [],
    telemetry: state.telemetry, budgets: state.budgets, exploration: state.exploration ? { version: state.exploration.version, observed: depth.observed, observedPages: depth.observedPages, observedFeatures: depth.observedFeatures, tested: depth.tested, pending: depth.pending,
      attempted: depth.attempted, target: depth.target, remainingSlots: depth.remainingSlots, canExplore: depth.canExplore, stopReason: depth.stopReason, publicationAllowed: depth.publicationAllowed,
      interactions: { attempted: state.exploration.interactions?.length || 0, executed: state.exploration.interactions?.filter(item => item.status === 'executed').length || 0 } } : undefined, budgetFinalizing: Boolean(state.budgetFinalizing), pauseReason: state.pauseReason, recovery,
    scenarios: (state.scenarios || []).map(item => ({ id: item.id, objective: item.objective, category: item.category, routeUrl: item.routeUrl, status: item.status, uncertainty: item.uncertainty, assertions: item.assertions.length, routeCounts: scenarioSummary(item).routeCounts })) };
}

export function createHybridRuntime({ session, runStore, profile, record, onUsage, fetchImpl }) {
  const state = initializeHybridState(session, profile);
  state.scheduler??={version:1,maxInvestigations:2};
  if(state.executionPolicy&&!session.report)state.executionPolicy.incompleteOutcome??='pause';
  const telemetry = createHybridTelemetry(state);
  let commits = Promise.resolve();
  const checkpoint = () => {
    telemetry.tick(); state.updatedAt = Date.now();
    const work = async () => {
      try { return await runStore.commit(session, 'hybrid.state', { hybrid: publicHybridState(session) }); }
      catch { record.hybridPause = new HybridPause('HYBRID_PERSISTENCE', 'Progress could not be persisted. Execution paused before further actions.'); state.status = 'paused'; state.pauseReason = record.hybridPause.message; throw record.hybridPause; }
    };
    const next = commits.then(work); commits = next.catch(() => {}); return next;
  };
  const ledger = createQaScenarioLedger(session, { persist: checkpoint });
  const router = createHybridModelRouter({ session, profile, telemetry, checkpoint, onUsage, fetchImpl });
  let browserTail = Promise.resolve();
  let browserOperationActive = false;
  let signal;
  let modelTimer;
  state.repeatActions ??= [];
  const tools = [...createHybridQaTools(ledger, checkpoint), ...createJevClassificationTools({ session, ledger, router, checkpoint, profile, telemetry })];
  const routes = createHybridRouteExecution({ session, ledger, checkpoint, router, telemetry, invoke: (...args) => record.invokeHybridTool(...args) });
  tools.push(...routes.tools);
  const appDiscovery = createApplicationDiscovery({ session, checkpoint, invoke: (...args) => record.invokeHybridTool(...args) });
  tools.push(appDiscovery.tool);
  let catalog = [];
  let modelToolsReady = Promise.resolve(true);
  let closeoutCalls = [];
  tools.push({ name: 'qa_load_tools', category: 'qa', description: 'Expose extra approved SDK tools for a specific investigation. This grants no new permissions. Empty names lists the available approved tools.',
    parametersSchema: { type: 'object', additionalProperties: false, properties: { names: { type: 'array', maxItems: 12, items: { type: 'string' } } } },
    async run(input = {}) {
      const names = input.names || [];
      if (!Array.isArray(names) || names.length > 12 || names.some(name => !catalog.includes(name))) throw new Error('Only existing approved tools can be loaded.');
      state.extraModelTools = [...new Set([...(state.extraModelTools || []), ...names])].slice(-20); await checkpoint();
      return { success: true, enabled: state.extraModelTools, available: catalog };
    } });

  return {
    ledger, router, telemetry, checkpoint, tools,
    segmentProgress: () => executionProgress(state),
    async continueSegment(before) {
      routes.stats();
      const decision = recordHybridSegment(session, before);
      telemetry.event('sdk_segment_ended', { segments: decision.segments, stagnantSegments: decision.stagnantSegments, remainingScenarios: decision.remaining.scenarios.length });
      await checkpoint();
      return decision;
    },
    registerToolCatalog(names) { catalog = names.filter(name => !forbidden.has(name) || (name === 'security_check' && session.securityAuthorization?.confirmed === true && state.scope.includes('security')) || (name === 'browser_media' && mediaAllowed(session))); },
    async awaitToolDispatch(abortSignal) {
      abortSignal?.throwIfAborted();
      let abort;
      const cancelled = new Promise((_, reject) => {
        abort = () => reject(abortSignal.reason);
        abortSignal?.addEventListener('abort', abort, { once: true });
      });
      try {
        const allowed = await Promise.race([modelToolsReady, cancelled]);
        abortSignal?.throwIfAborted();
        if (!allowed) throw new Error('The complete verified model tool batch was not received; no tool may dispatch.');
      } finally { abortSignal?.removeEventListener('abort', abort); }
    },
    allows: name => !forbidden.has(name) || (name === 'security_check' && session.securityAuthorization?.confirmed === true && state.scope.includes('security')) || (name === 'browser_media' && mediaAllowed(session)),
    context(liveUrl) { return hybridHostContext(session, liveUrl); },
    wrapChat(service) {
      const original = service.chat.bind(service);
      service.chat = async (messages, options) => {
        let release;
        modelToolsReady = new Promise(resolve => { release = resolve; });
        try {
        // CleanSlate also calls this transport to compact its conversation,
        // without a tool catalog. That is not an execution turn: never replace
        // its summary with an access question or host closeout tool calls.
        // It still goes through the same exact-usage and cancellation gates.
        if (!Array.isArray(options?.tools)) {
          const source = await router.reasoner(original, redact(session.id, messages), { ...options, tools: [] });
          return (async function* () {
            let complete = false;
            try { for await (const part of source) yield part; complete = true; }
            finally { release(complete); }
          })();
        }
        if (autonomous(state)) synchronizeAccessPhase(state);
        const closeout = hostCloseoutCalls(session);
        if (closeout) {
          closeoutCalls = closeout;
          await checkpoint();
          return (async function* () {
            try { for (const call of closeout) yield { type: 'tool_call', call }; }
            finally { release(true); }
          })();
        }
        const clean = redact(session.id, messages);
        const page = record.bridge?.service?.activePage;
        const liveUrl = page && !page.isClosed() ? page.url() : record.bridge?.saved?.url;
        const projected = projectHybridMessages(clean, session, redact(session.id, hybridHostContext(session, liveUrl)));
        let prepared = prepareHybridInference(projected, options, session);
        if (autonomous(state) && prepared.closing && !state.budgetFinalizing) {
          ensureAutonomousCapacity(state, { reasonerTokens: prepared.minimumReasonerCapacity, reasonerCalls: state.telemetry.reasoner.calls + 4, durationMs: state.telemetry.elapsedMs + 120000, browserActions: state.telemetry.browserActions + 36 });
          Object.assign(profile.budgets, state.budgets);
          prepared = prepareHybridInference(projected, options, session);
          if (prepared.closing && !needsHybridAuthQuestion(session)) {
            requestAutomaticCloseout(session, 'configured_execution_limit');
            closeoutCalls = hostCloseoutCalls(session);
            if (closeoutCalls) {
              await checkpoint();
              return (async function* () { try { for (const call of closeoutCalls) yield { type: 'tool_call', call }; } finally { release(true); } })();
            }
          }
        }
        const schedule=qaScenarioSchedule(session,scenarioExecutionAccount);
        const exhaustedInvestigation=!hybridRoutePolicy(state).canExplore&&schedule.ready.length===0&&schedule.recoveryBlocked.length>0;
        const decision = prepareHostDecision(session, { closing: prepared.closing, forcedCoverage:exhaustedInvestigation });
        if (decision) {
          telemetry.event('host_question_requested', { kind: decision.kind, decisionId: decision.id });
          await checkpoint();
          return (async function* () {
            try { yield { type: 'tool_call', call: { id: decision.id, toolName: 'ask_question', input: decision.input } }; }
            finally { release(true); }
          })();
        }
        if (prepared.closing && !state.budgetFinalizing) { state.budgetFinalizing = true; state.status = 'finalizing_budget'; telemetry.event('budget_closeout_started'); }
        const progress = recordInferenceProgress(state);
        const discoveryStatus = applicationDiscoveryStatus(session);
        // A host scheduling intervention is still a native SDK tool turn,
        // not a second model/agent loop. Never invent routes, grant tools,
        // replay a dispatched call, or spend beyond pinned limits.
        const idleBrowser = !state.currentScenarioId && !state.recovery?.verificationRequired && !state.actions.some(a => ['running','uncertain'].includes(a.status));
        const dispatchAccess = hasConfirmedAccess(state) ? state.authentication.grantId : 'public';
        let scheduled;
        if (!prepared.closing && session.targetUrl && idleBrowser && discoveryStatus.required && !discoveryStatus.ready && discoveryStatus.status !== 'blocked' && (state.scheduler.hostDispatches || []).filter(d => d.reason === 'mandatory_discovery' && d.authenticationContext === dispatchAccess).length < 2) {
          scheduled = { toolName: 'qa_discover_application', input: {}, reason: 'mandatory_discovery' };
        } else if (!prepared.closing && idleBrowser && progress.stagnantTurns >= 3 && routes.stats().canExplore && (state.scheduler.hostDispatches || []).filter(d => d.reason === 'stalled_route_execution').length < 4) {
          const auth = hasConfirmedAccess(state) ? state.authentication.grantId : 'public';
          const candidates = routes.observe().filter(r => r.status === 'pending' && (r.authenticationContext || 'public') === auth);
          const alreadyOffered = new Set((state.scheduler.hostDispatches || []).flatMap(d => d.routeIds || []));
          const routeIds = candidates.filter(r => !alreadyOffered.has(r.id)).slice(0, Math.min(3, routes.stats().nextBatchSize)).map(r => r.id);
          if (routeIds.length) scheduled = { toolName: 'qa_test_routes', input: { route_ids: routeIds }, reason: 'stalled_route_execution', routeIds };
        }
        // #19535: a RUNNING console-health scenario stalled in a close-loop
        // (the model retries incompatible browser_qa_check actions instead of
        // browser_diagnostics) leaves idleBrowser false, so the route rescue
        // above never fires and the run walks into HYBRID_NO_PROGRESS with the
        // meeting/media plan unexecuted. The host dispatches the exact missing
        // diagnostics call itself — bounded to one per scenario — mirroring the
        // stalled-route intervention. The dispatch is an SDK tool turn, not a
        // second model loop, and never spends reasoner budget.
        if (!scheduled && !prepared.closing && progress.stagnantTurns >= 3 && !idleBrowser && state.currentScenarioId) {
          const stalled = ledger.scenario(state.currentScenarioId);
          if (stalled?.category === 'console_health' && stalled.status === 'running'
              && (state.scheduler.hostDispatches || []).filter(d => d.reason === 'stalled_console_diagnostics' && d.scenarioId === stalled.id).length < 1) {
            scheduled = { toolName: 'browser_diagnostics', input: {}, reason: 'stalled_console_diagnostics', scenarioId: stalled.id };
          }
        }
        if (scheduled) {
          const call = { id: `qase-schedule-${randomUUID()}`, toolName: scheduled.toolName, input: scheduled.input };
          state.scheduler.hostDispatches ??= [];
          state.scheduler.hostDispatches.push({ callId: call.id, reason: scheduled.reason, authenticationContext: dispatchAccess, routeIds: scheduled.routeIds, scenarioId: scheduled.scenarioId, at: Date.now(), progress: state.inferenceProgress.turns });
          telemetry.event('host_scenario_scheduled', { toolName: call.toolName, reason: scheduled.reason });
          await checkpoint();
          return (async function* () { try { yield { type: 'tool_call', call }; } finally { release(true); } })();
        }
        if (progress.stalled) {
          await checkpoint();
          throw new HybridPause('HYBRID_NO_PROGRESS', 'Eight model turns produced no new checks, observed features, assertions or accountable outcomes. Progress is saved; inspect the blocked workflow before spending more model budget.');
        }
        if (discoveryStatus.required && discoveryStatus.status === 'blocked') {
          await checkpoint();
          throw new HybridPause('QA_DISCOVERY_BLOCKED', 'Application discovery could not verify its entry surface or alternative paths. Progress is saved; resolve the recorded access, loading or navigation constraint before planning.');
        }
        telemetry.event('model_context_projected', { originalBytes: Buffer.byteLength(JSON.stringify(clean)), projectedBytes: Buffer.byteLength(JSON.stringify(prepared.messages)), messages: prepared.messages.length });
        const source = await router.reasoner(original, prepared.messages, prepared.options);
        return (async function* () {
          let complete = false;
          try { for await (const part of source) yield part; complete = true; }
          finally { release(complete); }
        })();
        } catch (error) { release(false); throw error; }
      };
    },
    wrapTool(tool) {
      if (!tool.name.startsWith('browser_') && tool.name !== 'security_check') return { ...tool, async run(input, context) {
        let unlock;
        if (['qa_work_schedule','qa_investigate_scenario','qa_plan_scenarios', 'qa_start_scenario', 'qa_close_scenario', 'qa_assert_snapshot', 'qa_assert_diagnostics', 'qa_assert_security', 'finish_qa_report'].includes(tool.name)) {
          const previous = browserTail; browserTail = new Promise(resolve => { unlock = resolve; });
          await previous;
        }
        try {
          signal?.throwIfAborted();
          if (state.pendingDecision && (tool.name !== 'ask_question' || digestEvidence(input) !== digestEvidence(state.pendingDecision.input))) throw new Error('A host decision is pending. Only its native user question may execute.');
          if (autonomous(state) && tool.name === 'ask_question' && !state.pendingDecision && !needsHybridAuthQuestion(session)) return { success: false, code: 'QASE_CONTINUE_AUTOMATICALLY', error: 'Choose the next safe check using the supplied goal, access state and evidence. Do not ask about budgets, priorities or publishing gaps. Missing optional expectations are report limitations; missing credentials require the secure access workflow.' };
          const closeout = state.finishRequested && (state.partialReportApproved?.decisionId || autonomous(state) && state.closeoutAuthorization?.source === 'pinned_run_policy');
          if (closeout) {
            // Match the exact host-issued call, not a model-supplied permission flag.
            const index = closeoutCalls.findIndex(call => call.toolName === tool.name && digestEvidence(call.input) === digestEvidence(input));
            if (index < 0 || !hostCloseoutCalls(session)) throw new Error('Owner-requested closeout permits only the exact host-issued ledger/report tool calls.');
            closeoutCalls.splice(index, 1);
          } else if (!(tool.name === 'ask_question' && state.pendingDecision)) router.check();
          if (!routes.access()) throw new Error('An approved route batch owns the browser/scenario lifecycle; wait for its result.');
          if (!appDiscovery.access()) throw new Error('Application discovery owns the browser; wait for its checkpoint.');
          if (tool.name === 'qa_discover_application' && state.actions.some(a => ['running','uncertain'].includes(a.status))) throw new HybridPause('HYBRID_UNCERTAIN_ACTION', 'Discovery has an uncertain prior action. Progress is saved; verify the browser/action state before continuing. No navigation was replayed.');
          if (state.budgetFinalizing && !['qa_close_scenario', 'update_todo', 'report_finding', 'finish_qa_report'].includes(tool.name)) throw new Error('Budget closeout permits only scenario dispositions, evidenced findings, todo dispositions and final report publication.');
          if (browserOperationActive && ['qa_start_scenario','qa_investigate_scenario', 'qa_close_scenario'].includes(tool.name)) throw new Error('Wait for the active browser operation before changing scenario ownership.');
          return await tool.run(input, context);
        }
        catch (error) { if (error instanceof HybridPause) { state.pauseReason = error.message; state.status = 'paused'; record.hybridPause = error; await checkpoint(); } throw error; }
        finally { unlock?.(); }
      } };
      return { ...tool, async run(input, context = {}) {
        const atomicScenario = tool.name === 'browser_qa_scenario';
        const previous = browserTail; let unlock; browserTail = new Promise(resolve => { unlock = resolve; });
        await previous;
        browserOperationActive = true;
        let action;
        let ownsPreviewLock = false;
        try {
          const activeSignal = context.signal || signal;
          activeSignal?.throwIfAborted();
          if (state.pendingDecision) throw new Error('A host decision is pending; browser execution waits for the user answer.');
          router.check();
          if (!routes.access()) throw new Error('An approved route batch owns the browser; wait for its result.');
          if (!appDiscovery.access()) throw new Error('Application discovery owns the browser; wait for its checkpoint.');
          if (state.budgetFinalizing) throw new Error('Browser exploration has stopped for budget closeout. Record remaining coverage gaps and publish the host-validated report.');
          if (['browser_qa_check', 'browser_qa_scenario'].includes(tool.name)) {
            const categories = { navigation: ['navigation', 'broken_links'], navigation_control: ['navigation'], open_test_form: ['navigation'], anchors: ['navigation', 'broken_links'], disclosure: ['navigation'], tabs: ['navigation'], dismiss_overlay: ['navigation'], submit_test_form: ['forms'], responsive: ['responsive'], forms: ['forms'], search: ['search'], media: ['media'], accessibility: ['accessibility'], content: ['content'], visual_consistency: ['visual_consistency'] };
            if (!appDiscovery.active() && !routes.preparing(input) && !(autonomous(state) && input?.action === 'dismiss_overlay') && categories[input?.action] && !categories[input.action].some(category => state.scope.includes(category))) throw new Error('The fixed check is outside the selected test scope or selected scenario category.');
          }
          if (state.recovery?.verificationRequired && !['browser_open', 'browser_snapshot', 'browser_get_url'].includes(tool.name)) throw new HybridPause('HYBRID_VERIFY_STATE', 'Recovery requires a fresh browser open and snapshot before actions.');
          const viewportProblem = checkPrimaryViewport(session, record.bridge?.service?.activePage);
          if (viewportProblem) { state.recovery = { ...state.recovery, verificationRequired: true }; throw new HybridPause('HYBRID_VIEWPORT_DRIFT', viewportProblem); }
          // Fixed checks can select only their existing, uniquely matching
          // validated suite. Arbitrary browser actions still require an owner.
          const discovering = appDiscovery.active() && tool.name === 'browser_qa_check' && ['inspect','dismiss_overlay','navigation_control','open_test_form','navigation'].includes(input?.action);
          const implicitCategory = tool.name === 'browser_qa_check' && !discovering && !state.currentScenarioId && fixedCheckCategory(input?.action);
          const implicit = implicitCategory && state.scenarios.filter(item => item.required && item.category === implicitCategory);
          if (implicit?.length === 1 && !['passed', 'failed'].includes(implicit[0].status)) {
            const account = scenarioExecutionAccount(session, implicit[0]);
            if (implicit[0].status === 'planned' || !account.attempted) await ledger.start(implicit[0].id);
          }
          if (atomicScenario) {
            const scenario = ledger.scenario(input.scenario_id);
            const compatible = { navigation: ['inspect', 'navigation', 'navigation_control', 'open_test_form', 'disclosure', 'anchors', 'tabs'], broken_links: ['inspect', 'navigation', 'anchors', 'links'], responsive: ['inspect', 'responsive'], forms: ['inspect', 'forms', 'submit_test_form'], search: ['inspect', 'search'], media: ['inspect', 'media'], accessibility: ['inspect', 'accessibility'], console_health: ['inspect'], content: ['inspect', 'content'], visual_consistency: ['inspect', 'visual_consistency'], authentication: ['inspect'], security_headers: ['inspect'] };
            if (!compatible[scenario.category]?.includes(input.action)) throw new Error(scenario.category === 'console_health'
              ? 'Console health is established ONLY by browser_diagnostics + qa_assert_diagnostics (evidence_id optional), then qa_close_scenario complete. This browser_qa_check action cannot establish it; do not retry it.'
              : 'This action cannot establish the selected scenario category; use its matching fixed check or record a concrete coverage gap.');
            if (state.actions.some(action => action.status === 'uncertain' && action.toolName === 'browser_qa_check' && action.scenarioId === scenario.id)) throw new HybridPause('HYBRID_UNCERTAIN_ACTION', 'The scenario has an uncertain prior browser-check receipt. It cannot be automatically replayed. Record the blocker or choose a separately verified investigation.');
            if (state.currentScenarioId && state.currentScenarioId !== scenario.id) throw new Error('Close the active scenario before executing another.');
            if (scenario.status === 'planned' || ['inconclusive', 'blocked', 'not_executed'].includes(scenario.status) && !scenarioExecutionAccount(session, scenario).attempted) await ledger.start(scenario.id);
            else if (scenario.status !== 'running') throw new Error('Only planned or currently running scenarios can execute; completed scenarios are not replayed automatically.');
          }
          if (!discovering && !routes.preparing(input) && !discovery.has(tool.name) && !state.currentScenarioId && !(tool.name === 'browser_qa_check' && (['inspect', 'scroll'].includes(input?.action) || autonomous(state) && input?.action === 'dismiss_overlay')) && tool.name !== 'security_check') throw new Error('Start a validated QA scenario before this browser action.');
          // #19455: the host-side security scan runs only inside the required
          // security scenario of an authorized security-scope run; it starts
          // that scenario implicitly (single required match) like fixed checks.
          if (tool.name === 'security_check') {
            if (session.securityAuthorization?.confirmed !== true || !state.scope.includes('security')) throw new Error('security_check requires a security-selected run with confirmed security authorization.');
            const securityScenarios = state.scenarios.filter(item => item.required && item.category === 'security');
            if (securityScenarios.length !== 1) throw new Error('The security scenario could not be uniquely identified from the run plan.');
            if (state.currentScenarioId && state.currentScenarioId !== securityScenarios[0].id) throw new Error('Close the active scenario before running the security scan.');
            if (securityScenarios[0].status === 'planned' || ['inconclusive', 'blocked', 'not_executed'].includes(securityScenarios[0].status) && !scenarioExecutionAccount(session, securityScenarios[0]).attempted) await ledger.start(securityScenarios[0].id);
            else if (securityScenarios[0].status !== 'running') throw new Error('The security scenario is completed; its scan is not replayed. Publish or investigate instead.');
          }
          const actionCost = tool.name === 'browser_authenticate' ? 5 : 1;
          if (ensureAutonomousCapacity(state, { browserActions: state.telemetry.browserActions + actionCost })) Object.assign(profile.budgets, state.budgets);
          if (state.telemetry.browserActions + actionCost > profile.budgets.browserActions) throw new HybridPause('HYBRID_BROWSER_BUDGET', 'Browser action budget exhausted.');
          if (needsHybridAuthQuestion(session) && tool.name === 'browser_authenticate') throw new Error('Ask for secure test-account authorization before attempting sign-in.');
          // #19455: the deterministic host-side security scan is permitted
          // ONLY on a run that selected security scope AND carries the
          // operator's confirmed security authorization, executed inside the
          // running security scenario. Every other run keeps the historical
          // separate-authorized-workflow refusal.
          if (forbidden.has(tool.name)) {
            const authorizedScan = tool.name === 'security_check'
              && session.securityAuthorization?.confirmed === true
              && state.scope.includes('security')
              && state.currentScenarioId === state.scenarios.find(item => item.required && item.category === 'security')?.id;
            // #19388 (Phase 5): browser_media is the execution path for the
            // meeting capability plan; allowed only on meeting-link runs.
            const authorizedMeeting = tool.name === 'browser_media' && mediaAllowed(session);
            if (!authorizedScan && !authorizedMeeting) throw new Error('This tool requires a separate authorized workflow and is unavailable in hybrid public QA.');
          }
          if (!['browser_qa_check', 'browser_qa_scenario'].includes(tool.name) && record.bridge) {
            await record.bridge.frameCapture;
            record.bridge.qaOperationActive = true; ownsPreviewLock = true;
          }
          if (['browser_open', 'browser_new_tab'].includes(tool.name)) {
            const destination = new URL(input.url);
            // #19388: navigation must stay on the target origin OR an origin
            // the target's own redirect chain authorized (meeting links
            // studio.* → meeting.*). Anything else leaves authorized scope.
            if (!session.targetUrl || (!authorizedOrigins(session).has(destination.origin) && destination.origin !== new URL(session.targetUrl).origin) || destination.username || destination.password || !['http:', 'https:'].includes(destination.protocol)) throw new Error('Hybrid navigation must stay in the authorized target origin.');
          }
          await record.bridge?.authorizeHybridAction?.(tool.name, input);
          if (['browser_click', 'browser_fill', 'browser_type', 'browser_check', 'browser_select', 'browser_key'].includes(tool.name) && state.actions.some(action => action.status === 'uncertain' && action.toolName === tool.name && digestEvidence(action.input) === digestEvidence(redact(session.id, input)))) throw new HybridPause('HYBRID_UNCERTAIN_ACTION', 'This action has an uncertain prior receipt. Inspect state and choose a different verified step or record the blocker; it cannot be automatically replayed.');
          const activeRoute = state.exploration?.batches?.findLast(batch => batch.status === 'running')?.currentRouteId;
          const key = digestEvidence([tool.name, redact(session.id, input), state.currentScenarioId, activeRoute, state.exploration?.currentControlId, state.lastObservedState || 'unobserved']);
          if (mutates(tool.name) && !(tool.name === 'browser_qa_check' && ['inspect', 'scroll'].includes(input?.action))) {
            let repeated = state.repeatActions.find(item => item.key === key);
            if (!repeated) { repeated = { key, count: 0, toolName: tool.name }; state.repeatActions.push(repeated); if (state.repeatActions.length > 128) state.repeatActions.shift(); }
            if (++repeated.count >= 3) throw new HybridPause('HYBRID_REPLAN_REQUIRED', 'Repeated action produced no new observed state. Replan from a fresh snapshot.');
          }
          state.telemetry.browserActions += actionCost;
          action = await ledger.beginAction(atomicScenario ? 'browser_qa_check' : tool.name, input);
          const result = await tool.run(tool.name === 'browser_diagnostics' ? { ...input, clear: true } : input, context);
          // #19388: authorize a redirect landing origin BEFORE ledger.record
          // → observeApplication. The record path runs synchronously inside
          // this wrapper; authorizing only at the agent's tool_result
          // handlers (after the nested invoke returns) left the inspect
          // receipt out-of-scope at observation time — meeting-link runs
          // ended with observations:0 and a permanent QA_DISCOVERY_BLOCKED.
          // Bounded: only OPENING THE TARGET URL authorizes its landing
          // origin; qa checks/clicks that navigate elsewhere authorize
          // nothing (scope cannot silently widen mid-run).
          if (session.hybrid && tool.name === 'browser_open' && input?.url === session.targetUrl && result?.success !== false && result?.url) {
            authorizeObservedOrigin(session, result.url);
          }
          if (result?.code === 'QA_NAVIGATION_RESTORE_FAILED') { state.recovery = { ...state.recovery, verificationRequired: true }; throw new HybridPause('QA_NAVIGATION_RESTORE_FAILED', 'Navigation restoration could not be verified. Inspect browser state; do not replay the action.'); }
          if (result?.code === 'QA_INPUT_RESTORE_FAILED') { state.recovery = { ...state.recovery, verificationRequired: true }; throw new HybridPause('QA_INPUT_RESTORE_FAILED', 'Live input restoration could not be verified. Progress is saved; do not replay input actions.'); }
          const restoreProblem = checkPrimaryViewport(session, record.bridge?.service?.activePage);
          if (restoreProblem) { state.recovery = { ...state.recovery, verificationRequired: true }; throw new HybridPause('HYBRID_VIEWPORT_DRIFT', restoreProblem); }
          state.policyBlocks = (record.bridge?.securityBlocks || []).slice(-100).map(({ url, code, resourceType }) => ({ url, code, resourceType }));
          // Cancellation after dispatch leaves an uncertain receipt. Never
          // convert a late result into a passing assertion or replay it.
          if (activeSignal?.aborted) throw activeSignal.reason;
          const evidence = await ledger.record(action, result);
          if (state.exploration?.observingWriteResult && result?.inventory) evidence.postWriteObservation = true;
          observeHybridAuthentication(session, result);
          evidence.authenticationContext = hasConfirmedAccess(state) ? state.authentication.grantId : 'public';
          observeApplication(session, evidence);
          if (result?.code === 'HYBRID_AUTH_UNCERTAIN') throw new HybridPause('HYBRID_AUTH_UNCERTAIN', 'Sign-in was dispatched but its outcome is uncertain. Progress is saved; verify the account state before any further sign-in attempt.');
          if (result?.inventory) routes.observe();
          if (tool.name === 'browser_snapshot' || result?.inventory) {
            const observed = evidence.result.inventory || evidence.result;
            state.lastObservedState = digestEvidence({ url: observed.url, title: observed.title, text: observed.bodyText || observed.text, elements: observed.elements, disclosures: observed.disclosures });
          }
          if (atomicScenario && evidence.success) {
            const scenario = ledger.scenario(input.scenario_id);
            if (scenario.assertions.some(item => item.actionId === action.id)) await ledger.close(scenario.id, 'complete');
            else await ledger.close(scenario.id, 'inconclusive', result.skipped || result.limitations || 'The fixed check produced no category-specific host assertions.');
          }
          let classification;
          if ((['browser_qa_check', 'browser_qa_scenario'].includes(tool.name) && (result?.assertions?.some(item => item.outcome === 'fail') || result?.gaps?.length || result?.success === false)) || (tool.name === 'browser_diagnostics' && diagnosticFailures(result, result.url || session.targetUrl).length)) {
            classification = await tools.find(item => item.name === 'classify_qa_observations').run({ evidence_ids: [evidence.id] }, { signal: activeSignal });
          }
          telemetry.browserTiming(input?.action || tool.name, action.completedAt - action.ts);
          if (result?.success === false || result?.executionComplete === false) { state.telemetry.toolFailures++; telemetry.event('tool_failed', { toolName: tool.name, actionId: action.id }); }
          if (state.recovery?.verificationRequired && evidence.success && tool.name === 'browser_snapshot') {
            const current = evidence.result.url;
            // #19388: the recovered page may legitimately sit on an origin the
            // target redirected to (meeting links) — authorizedOrigins covers
            // the target plus redirect-authorized origins.
            let inScope = false;
            try { inScope = authorizedOrigins(session).has(new URL(current).origin); } catch { inScope = false; }
            if (!current || !inScope) throw new HybridPause('HYBRID_VERIFY_STATE', 'Recovered browser is outside the authorized scope.');
            state.recovery.verificationRequired = false; state.recovery.verifiedAt = Date.now();
          }
          await checkpoint();
          const response = atomicScenario ? { success: result.success, action: result.action || input.action, url: evidence.url, limitations: result.limitations, skipped: result.skipped, error: result.error, gaps: result.gaps, executionComplete: result.executionComplete, formTesting: result.formTesting,
            scenarioStatus: ledger.scenario(input.scenario_id).status,
            assertionCounts: { passed: ledger.scenario(input.scenario_id).assertions.filter(item => item.actionId === action.id && item.outcome === 'pass').length,
              failed: ledger.scenario(input.scenario_id).assertions.filter(item => item.actionId === action.id && item.outcome === 'fail').length },
            hostAssertions: ledger.scenario(input.scenario_id).assertions.filter(item => item.actionId === action.id && item.outcome === 'fail').slice(0, 8).map(assertionSummary) } : result;
          return { ...response, hostEvidenceId: evidence.id, hostActionId: action.id, scenarioId: action.scenarioId, ...(classification ? { classification } : {}) };
        } catch (error) {
          // #19366: an interrupted read-only observation (snapshot/url/screenshot/
          // diagnostics/tabs) is safe to mark 'failed' and take again — it cannot
          // have altered the target, so it never wedges the run. A mutating tool
          // that never returned stays 'uncertain' and requires state verification.
          if (action?.status === 'running') { action.status = READ_ONLY_TOOLS.has(tool.name) ? 'failed' : 'uncertain'; action.completedAt = Date.now(); state.recovery = { verificationRequired: true, uncertainActionId: READ_ONLY_TOOLS.has(tool.name) ? undefined : action.id }; }
          if (error instanceof HybridPause) { state.pauseReason = error.message; state.status = 'paused'; record.hybridPause = error; }
          await checkpoint(); throw error;
        } finally { if (ownsPreviewLock) record.bridge.qaOperationActive = false; browserOperationActive = false; unlock(); }
      } };
    },
    async beginTurn(abortSignal) {
      abortSignal.throwIfAborted();
      // Only owner-approved durable extensions change pinned limits. Retain
      // the same budget object used by the existing model router.
      Object.assign(profile.budgets, state.budgets);
      const closeout = hostCloseoutCalls(session);
      if (!closeout) router.check();
      signal = abortSignal;
      delete state.pauseReason; record.hybridPause = undefined;
      // Recreate elapsed-time baseline at each human continuation, excluding
      // time spent waiting for credentials or paused between turns.
      telemetry.resume();
      state.status = 'running';
      const running = state.scenarios.filter(item => item.status === 'running');
      if (running.length > 1) throw new HybridPause('HYBRID_SCENARIO_OWNERSHIP', 'Multiple scenarios claim browser ownership. Progress is saved for state repair.');
      if (state.currentScenarioId !== running[0]?.id) {
        state.currentScenarioId = running[0]?.id;
        telemetry.event('scenario_ownership_restored', { scenarioId: state.currentScenarioId });
      }
      // #19366: same read-only/mutating split at turn start. A read-only
      // observation in flight when the process died or the turn aborted is
      // marked 'failed' and can simply be taken again; only mutating tools
      // stay 'uncertain' and require state verification before resuming.
      for (const action of state.actions.filter(item => item.status === 'running')) { action.status = READ_ONLY_TOOLS.has(action.toolName) ? 'failed' : 'uncertain'; action.completedAt = Date.now(); if (!READ_ONLY_TOOLS.has(action.toolName)) state.recovery = { verificationRequired: true, uncertainActionId: action.id }; }
      if (state.recovery?.verificationRequired) telemetry.event('recovery_requested');
      const remaining = (autonomous(state) ? state.executionPolicy.limits.durationMs : profile.budgets.durationMs) - state.telemetry.elapsedMs;
      if (!closeout) modelTimer = setTimeout(() => { record.hybridPause = new HybridPause('HYBRID_TIME_BUDGET', 'Execution time budget exhausted.'); record.controller?.abort(record.hybridPause); }, Math.max(1, remaining));
      signal.addEventListener('abort', () => telemetry.event('cancelled'), { once: true });
      await checkpoint();
    },
    async endTurn(status) {
      clearTimeout(modelTimer); modelTimer = undefined;
      state.status = status; if (status === 'paused' || status === 'cancelled') state.recovery = { ...state.recovery, verificationRequired: true };
      telemetry.event(status === 'done' ? 'completed' : status === 'paused' ? 'recovery_checkpoint' : status);
      await checkpoint();
      telemetry.pause();
    },
    usage(usage) { router.reasonerUsage(usage); }
  };
}
