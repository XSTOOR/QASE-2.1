import * as path from 'node:path';
import { registerJourneyRoutes } from './qa/journeyApi.js';
import * as fs from 'node:fs';
import { chooseAutomaticBrowser } from './automaticBrowser.js';
import { createSingleRunAdmission } from './singleRunAdmission.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import compression from 'compression';
import { createInstanceAccess, securityHeaders } from './instanceAccess.js';
import { isDeviceId, DEFAULT_DEVICE_ID, publicDeviceProfile, DEVICE_PROFILES } from './deviceProfiles.js';
import { engineRegistryResolved, isEngineId } from './browserEngines.js';
import { browserCapabilityRegistry } from './browsers/registry.js';
import { probeTargetReachability } from './targetReachability.js';
import { assertApplicationServices } from './contracts.js';
import { mountDemoSite } from './demoSite.js';
import { labHandler } from './qa/fixtureSite.js';
import { mountDefectFixtures, listDefectFixtures, getDefectFixture, fixtureExpectation } from './defectFixtures.js';
import { verifyFixtureAgainstProfile } from './defectFixtureRunner.js';
import { createOperationalControls } from './operations.js';
import { createRunAdmission } from './runAdmission.js';
import { runWithRequestActor } from './requestActor.js';
import { authThrottleKey, createAuthThrottle } from './authThrottle.js';
import { InviteError } from './invites.js';
import { sanitizeErrorDetail } from './errorSanitizer.js';
import { createQaState } from './qa/engine.js';
import { publicQaState, validateQaViews } from './qa/index.js';
import { validateSignedInJourney } from './qa/player/signedInJourney.js';
import { selectsBusinessOutcomeCase, validateBusinessOutcomeLaunch } from './qa/player/businessOutcomeCase.js';
import { createPlayerLaunchPlan, playerOptions } from './qa/player/engine.js';
import { playerLaunchProfiles } from './qa/player/launchPlan.js';
import { retestFinding } from './qa/retest.js';
import { validateFinding, validateExecutionReport, rejectionSummary, SCHEMA_VERSION as REPORTING_SCHEMA_VERSION } from './qa/reportingSchema.js';
import { createToolRegistry, TOOL_REGISTRY_VERSION } from './qa/toolRegistry.js';
import { createToolResolvers } from './qa/toolResolvers.js';
import { createFounderActions } from './founderActions.js';
import { FounderHandoffError } from './founderHandoff.js';
import { computeMatrixCoverage } from './matrixCoverage.js';
import { createCatalogRoutes } from './catalogApi.js';
import { createTestCaseRoutes } from './testCaseApi.js';
import { playerPilotTags } from '../public/qaPlayerPilotCases.js';
import { createDomIntelligenceRoutes } from './domIntelligence/api.js';
import { createAuditLog } from './security/auditLog.js';
import { createPostgresAuditRepository } from './postgres/auditRepository.js';
import { createPostgresPageInventoryRepository } from './postgres/pageInventoryRepository.js';
import { createPostgresSecurityGrantRepository } from './postgres/securityGrantRepository.js';
import { createPostgresUnifiedExecutionRepository } from './postgres/unifiedExecutionRepository.js';
import { createPostgresRecordingRepository } from './postgres/recordingRepository.js';
import { createPostgresPlanVersionRepository } from './postgres/planVersionRepository.js';
import { validateSteps, replayRecording as runReplayRecording } from './qa/recordings.js';
import { summarize as summarizeInventory } from './qa/pageInventory.js';
import { createBugRoutes } from './bugApi.js';
import { createDomSnapshotRoutes } from './domSnapshotApi.js';
import { createDomPhaseExecutionRoutes } from './domPhaseExecution/api.js';
import { createEdgeOrchestrationRoutes } from './edgeOrchestration/edgeOrchestrationRoutes.js';
import { createEdgeE2eValidationRoutes } from './edgeE2eValidation/validationRoutes.js';
import { createEdgeInvestigationRoutes } from './qa/edgeInvestigation/investigationApi.js';
import { createCrossBrowserProvider } from './qa/edgeInvestigation/crossBrowserResults.js';
import { createInvestigationStore } from './qa/edgeInvestigation/investigationStore.js';
import { createEdgeSessionManager } from './edgeOrchestration/edgeSession.js';
import { createEdgeModuleAdapters } from './edgeOrchestration/edgeModuleAdapters.js';
import { createEdgeModuleServices } from './edgeOrchestration/edgeModuleServices.js';
import { createEdgeExecutionController } from './edgeOrchestration/edgeExecutionController.js';
import { createEdgeOrchestrationService } from './edgeOrchestration/edgeOrchestrationService.js';
import { createEdgeOrchAI } from './edgeOrchestration/edgeOrchAI.js';
import { createEdgeLifecycleServices } from './edgeOrchestration/edgeLifecycleServices.js';
import { edgeEnvironmentProbe } from './domPhaseExecution/edgeEnvironmentProbe.js';
import { createSafariConnectionRoutes } from './safari/api.js';
// PHASE 02 (#24437): Edge connection layer — composes the Phase 02
// components (adapter, session manager, health, CDP, diagnostics, retry)
// behind role-gated /api/edge routes. Default-off (QASE_EDGE_ENABLED),
// completely independent of the Chrome/Safari pipelines.
import { canReadEdgeSessions, createEdgeConnectionRoutes } from './edge/api.js';
import { createEdgePhase4Routes } from './edge/phase4Api.js';
import { createEdgePhase5Routes } from './edge/phase5Api.js';
import { createEdgePhase6Routes } from './edge/phase6Api.js';
import { createEdgePhase7Routes } from './edge/phase7Api.js';
import { createEdgeInteractionRoutes } from './edge/interactionApi.js';
import { buildEdgeOperationalStatus } from './edge/operationalStatus.js';
import { EDGE_MODULE_IDS } from './edgeOrchestration/edgeModuleRegistry.js';
import { localBrowserEntry } from './localBrowserRegistry.js';
import { createEdgeLayerFacade } from './edge/layer.js';
import { createEdgeDomInspectionRoutes } from './edge/domInspectionApi.js';
import { createEdgeInteractionRunService } from './edge/interactionRunService.js';
import { resolveEdgeInteractionConfig } from './edge/interactionConfig.js';
import { createEdgeDomInspectionService } from './edge/domInspectionService.js';
import { maskSensitive } from './runtime/collector.js';
import { createSafariAdapter } from './safari/adapter.js';
import { createSafariLogger } from './safari/logging.js';
import { createSafariSessionManager } from './safari/sessionManager.js';
import { createSafariSessionSecurity } from './safari/sessionSecurity.js';
import { createSafariAuditLog } from './safari/auditLog.js';
// Phase 14 central orchestration (#24237): browser-adapter registry wiring.
import { createAdapterWiring, createSafariRealAvailabilityProbe } from './domIntelligence/orchestration/adapterRegistry.js';
import { createSafariInspectionRoutes } from './safari/inspectionApi.js';
import { createOrchestrationApi } from './domIntelligence/orchestration/orchestrationApi.js';
import { createSafariInspectionStore } from './safari/inspectionStore.js';
import { createSafariPhase4Routes } from './safari/phase4Api.js';
import { createSafariA11yRoutes } from './safari/a11yApi.js';
import { createSafariSnapshotRoutes } from './safari/snapshotApi.js';
import { createSafariSnapshotStorage } from './safari/snapshotStorage.js';
import { createSafariInteractionRoutes } from './safari/interactionApi.js';
import { createSafariInteractionStorage } from './safari/interactionStorage.js';
import { createInteractionRoutes } from './interaction/api.js';
import { createInteractionStorage } from './interaction/storage.js';
import { createLayoutAnalysisRoutes } from './layoutAnalysisApi.js';
import { createA11yAnalysisRoutes } from './a11yAnalysisApi.js';
import { createRuntimeDiagnosticsRoutes } from './runtimeDiagnosticsApi.js';
import { createNetworkRuntimeRerunRoutes } from './networkRuntime/rerunApi.js';
import { createNetworkRuntimeIssueStatusRoutes } from './networkRuntime/issueStatusApi.js';
import { createEdgeDynamicIssueStatusRoutes } from './edgeDyn/issueStatusApi.js';
import { createEdgeDynamicRerunRoutes } from './edgeDyn/rerunApi.js';
import { createDomAnalyticsRoutes } from './domAnalyticsApi.js';
import { createMatrixRoutes } from './matrixApi.js';
import { createMatrixOrchestrator } from './matrixOrchestrator.js';
import { createUnifiedExecutionRoutes } from './daexec/routes.js';
import { checkEnvironmentHealth } from './environmentHealth.js';
import { createMailer } from './mailer.js';
import { resolveBrowserSupport } from './browserSupportResolution.js';
import { buildFeedbackSectionMarkdown, buildBugSectionMarkdown } from './report.js';
import { normalizeQaScopeSelection, normalizeDomModuleSelection, normalizeNetworkRuntimeSelection, normalizeEdgeDynSelection, EDGE_DYN_SCOPE_VALUE, normalizeBackendDbSelection, BACKEND_DB_SCOPE_VALUE, NETWORK_RUNTIME_SCOPE_VALUE, normalizeUiConsistencySelection, UI_CONSISTENCY_SCOPE_VALUE } from '../public/qaScopeCatalog.js';
import { createConfiguredTelegramNotifier } from './telegramNotifier.js';
import { resolveDisplayTimeZone, formatFeedbackTimestamp } from './displayTime.js';
import { preflightFounderRuntime, preflightQaRuntime, preflightSqaRuntime } from './reviewRuntime.js';
import { engineForEnvironment } from './runRuntime.js';
import { createSqaRunState, isSqaEngineSession } from './sqa/engine.js';
import { buildSqaMarkdown } from './sqa/report.js';
import { publicQaTestCatalog } from './qaTestCatalog.js';
import { validateQaSelectedTests, validateSecurityAuthorization } from './appQaSelection.js';
import { createFounderRunState, isFounderEngineSession, normalizeBrief } from './founder/engine.js';
import { buildFounderMarkdown } from './founder/report.js';
import { getConfig } from './config.js';
import { renderReportPdf } from './reportPdf.js';
import { buildAllFixPromptsMarkdown } from './fixPromptBuilder.js';
import { PublicInputError, publicInput } from './publicErrors.js';
import { createFullReviewCoordinator } from './fullReview/coordinator.js';
import { createFullReviewState, fullReviewConcurrency, MODE_LABEL } from './fullReview/state.js';
import { buildFullReviewMarkdown } from './fullReview/report.js';
import { buildFinalBrief, pointerMessage } from './fullReview/brief.js';
import { recordEvent, summarize, durationBucket } from './analytics.js';
import { buildTrendModel, MAX_DAYS } from './qa/analyticsAggregator.js';
import {
	AuthError,
	clearAuthCookies,
	requestAuthToken,
	requestCookieCsrfToken,
	requestCsrfToken,
	setAuthCookies
} from './auth.js';

function safeErrorResponse(request, response, error, status = 400) {
	if (error instanceof AuthError) {
		return response.status(error.status ?? 400).json({ error: error.message });
	}
	if (error instanceof PublicInputError) {
		return response.status(error.status).json({ error: error.message });
	}
	if (error?.code === 'run_admission_rejected') {
		// Phase 7 quota admission: a 429 with the actionable quota detail —
		// never a generic 500 for a deliberate governance rejection.
		return response.status(error.status ?? 429).json({ error: error.message, quota: error.quota });
	}
	if (error?.code?.startsWith('QASE_REVIEW_')) {
		// Phase 11 C (#21822): review-workflow errors carry their own status.
		return response.status(error.status ?? 400).json({ error: error.message, code: error.code });
	}
	console.error(`[Qase server ${request.qaseRequestId ?? 'no-request-id'}] sanitized route error:`, error?.code ?? error?.message ?? String(error));
	return response.status(500).json({ error: 'The request could not be completed. Try again.' });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s<>"']*)?/i;

/** Local analytics counters live beside the session store. */
const ANALYTICS_DIR = path.join(process.cwd(), '.qase', 'analytics');

/** Fire-and-forget analytics; a counter failure must never break a request. */
function track(name, dimensions) {
	try { recordEvent(ANALYTICS_DIR, name, { dimensions }); } catch { /* best-effort */ }
}

/** Cohort dimension: pilot users' events carry cohort='pilot'. */
function cohortFor(authRole) {
	return authRole === 'pilot' ? { cohort: 'pilot' } : {};
}

/**
 * Resolve an optional environmentId for run creation. Returns undefined for a
 * run without an environment (back-compat), the frozen environment record on a
 * hit, and a 422-worthy public error for unknown or deactivated environments.
 */
async function resolveEnvironmentForRun(services, environmentId) {
	if (environmentId === undefined || environmentId === null || environmentId === '') return undefined;
	if (typeof environmentId !== 'string') {
		throw new PublicInputError('environmentId must be a string.', 422);
	}
	const environment = await services.environments.get(environmentId);
	if (!environment) {
		throw new PublicInputError(`Unknown environment "${environmentId}".`, 422);
	}
	if (environment.active !== true) {
		throw new PublicInputError(`Environment "${environmentId}" is inactive (deprecated) and cannot start new runs.`, 422);
	}
	return environment;
}

/**
 * Resolve an optional testCaseId for run creation (Phase 4). Returns undefined
 * when no case is given (back-compat). When a case IS given, the environment
 * (if any) must be assigned to the case. Returns the case for snapshotting.
 */
async function resolveTestCaseForRun(services, testCaseId, environmentId, execution) {
	if (testCaseId === undefined || testCaseId === null || testCaseId === '') return undefined;
	if (typeof testCaseId !== 'string') {
		throw new PublicInputError('testCaseId must be a string.', 422);
	}
	const { TestCaseValidationError } = await import('./testCaseService.js');
	try {
		return await services.testCases.resolveForRun(testCaseId, environmentId, execution);
	} catch (error) {
		if (error instanceof TestCaseValidationError) {
			throw new PublicInputError(error.message, 422);
		}
		throw error;
	}
}

/** Pulls the site under test out of whatever the user typed. */
function extractUrl(text) {
	const match = text.match(URL_PATTERN);
	if (!match) {
		return undefined;
	}
	const raw = match[0].replace(/[.,;:)]+$/, '');
	try {
		return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).toString();
	} catch {
		return undefined;
	}
}

/** Phase XB1 (#23153): the path segment of a finding URL, '/-rooted'.
 *  Returns undefined for non-URLs — never a guessed path. */
function pagePathOfUrl(url) {
	try {
		return new URL(url).pathname || '/';
	} catch {
		return undefined;
	}
}

function readinessPayload(result) {
	if (result === true) return { ready: true };
	if (result === false || result === undefined || result === null) return { ready: false };
	if (typeof result !== 'object') return { ready: false };
	return { ready: result.ready === true, checks: result.checks };
}

/**
 * Phase 14 P14-6 (#25133): launch-free Edge readiness probe for /readyz.
 * Cached (30s TTL): the registry presence probe is a filesystem read, but
 * readiness can be polled frequently by orchestrators. Absent Edge ⇒
 * degraded-not-unhealthy UNLESS QASE_EDGE_REQUIRED=true (then not-ready).
 * A probe failure is honest not-ready (fail-closed).
 */
function createCachedEdgeReadinessProbe(getEnvironment, registryProbe) {
	let cached = null;
	let cachedAt = 0;
	return async function edgeReadiness() {
		const environment = getEnvironment();
		const required = String(environment.QASE_EDGE_REQUIRED ?? '').toLowerCase() === 'true';
		const now = Date.now();
		if (cached && now - cachedAt < 30_000) {
			// Reviewer WARN fix (#25133): a cache hit must re-derive ready
			// under the FRESH required flag — the flag is re-read per call,
			// so a cached observation made under an advisory posture must
			// not leak its old verdict into a now-required posture (and
			// vice versa). The observation (edgeAvailable) is cached; the
			// posture evaluation never is.
			if (cached.edgeAvailable === null) {
				// Unmeasurable observation (probe threw) — fail closed only
				// under the required posture, exactly like the cold path.
				return { ...cached, required, ready: !required, check: 'degraded-edge-unmeasurable' };
			}
			return {
				...cached,
				required,
				ready: cached.edgeAvailable === true || (cached.edgeAvailable !== true && !required),
				check: cached.edgeAvailable === true
					? 'ready'
					: (required ? 'edge-required-unavailable' : 'degraded-edge-unavailable'),
			};
		}
		let outcome;
		try {
			const entry = await registryProbe();
			outcome = {
				ready: true,
				check: entry ? 'ready' : (required ? 'edge-required-unavailable' : 'degraded-edge-unavailable'),
				required,
				edgeAvailable: Boolean(entry),
				probedAt: new Date(now).toISOString(),
			};
			if (required && !entry) outcome.ready = false;
		} catch {
			outcome = {
				ready: required ? false : true,
				check: 'degraded-edge-unmeasurable',
				required,
				edgeAvailable: null,
				probedAt: new Date(now).toISOString(),
			};
		}
		cached = { ...outcome };
		cachedAt = now;
		return outcome;
	};
}

function configuredFrameAncestors(environment) {
	const raw = String(environment.QASE_DRYTIS_EMBED_ORIGIN ?? '').trim();
	if (!raw) return Object.freeze([]);
	let origin;
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== 'https:' || parsed.username || parsed.password
			|| parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.hostname.includes('*')) {
			throw new Error('invalid origin');
		}
		origin = parsed.origin;
	} catch {
		throw new TypeError('QASE_DRYTIS_EMBED_ORIGIN must be one exact HTTPS origin.');
	}
	return Object.freeze([origin]);
}

/**
 * Creates the HTTP application without listening or installing process signal
 * handlers. Startup stays in index.js; tests can provide in-memory services.
 */
/** Optional QA test account supplied at launch: stored in the run vault, never persisted in plain text. */
function validateTestAccount(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Test account must be an object.');
	const text = (field, max) => typeof value[field] === 'string' ? value[field].trim().slice(0, max) : '';
	const username = text('username', 320), password = typeof value.password === 'string' ? value.password.slice(0, 4096) : '';
	if (!username && !password) return undefined;
	if (!username || !password) throw new TypeError('Provide both the test-account username and password, or neither.');
	if (value.authorized !== true) throw new TypeError('Confirm that QASE may sign in with this test account.');
	const url = field => { const raw = text(field, 2000); if (!raw) return undefined; const parsed = new URL(raw); if (!['http:', 'https:'].includes(parsed.protocol)) throw new TypeError(`${field} must be an http(s) URL.`); return parsed.href; };
	return { username, password, loginUrl: url('loginUrl'), expectedUrl: url('expectedUrl') };
}

export function createApplication(options = {}) {
	const services = assertApplicationServices(options.services);
	const environment = options.environment ?? process.env;
	const playerEngineEnabled = environment.QASE_QA_ENGINE === 'player';
	const signedInReplayEnabled = environment.QASE_REPLAY === 'true';
	const isProduction = String(environment.NODE_ENV ?? '').toLowerCase() === 'production';
	const access = options.access ?? createInstanceAccess({
		tenantContext: options.tenantContext ?? services.tenantContext
	});
	const demoEnabled = environment.NODE_ENV !== 'production'
		&& (options.demoEnabled ?? String(environment.QASE_ENABLE_DEMO ?? '').toLowerCase() !== 'false');
	const heartbeatMs = Math.max(1_000, Number(options.sseHeartbeatMs) || 15_000);
	const publicDirectory = options.publicDirectory ?? path.join(here, '..', 'public');
	// Phase 14 P14-6 (#25133): cached launch-free Edge readiness probe for
	// /readyz (degraded-not-unhealthy unless QASE_EDGE_REQUIRED=true).
	const cachedEdgeReadinessProbe = createCachedEdgeReadinessProbe(
		() => environment,
		options.edgeRegistryProbe ?? (() => localBrowserEntry('edge')),
	);
	const operations = options.operations ?? createOperationalControls({
		environment,
		// Phase 14 P14-6 (#25133): in-app resource metric suppliers. Each is
		// OPTIONAL at render time (absent/throwing ⇒ no line, honest). Live
		// browser-session count comes from the Edge layer when armed; the
		// failed-cleanup counter comes from the P14-5 watcher when enabled.
		resourceMetrics: {
			// P14-6 note: the Edge facade's session/status accessors are async;
			// render() is synchronous. Rather than fabricate a session count,
			// the async surfaces expose it via the /api/edge/operational-status
			// route, and only the SYNC gauges are wired here:
			// failedCleanups (P14-5 watcher) and edgeAvailability
			// (launch-free, cached by the operational-status route).
			failedCleanups: () => services.edgeFailedCleanups?.() ?? undefined,
			edgeAvailability: () => {
				const gauge = services.edgeAvailabilityGauge;
				return gauge && typeof gauge === 'object' ? gauge : undefined;
			},
		},
	});
	const logger = options.logger;
	if (logger !== undefined && typeof logger?.error !== 'function') throw new TypeError('Application logger is invalid.');
	const isDraining = typeof options.isDraining === 'function' ? options.isDraining : () => false;
	const mailer = options.mailer ?? createMailer({ environment, logger });
	const activeTurns = new Set();
	// Phase 14 S2 (#22767): default run-admission caps (per-user /
	// per-project) counting ACTIVE runs — admission only, never eviction.
	// Reviewer fix (round 1): live entries are sidecar handles that never
	// carry .status by themselves — resolve the real session status through
	// the store's reads, and treat a live record's .running flag as an
	// active-session signal even when the session object is not reachable.
	const admissionGuard = createRunAdmission({
		environment,
		logger,
		listActiveRuns: async () => {
			const out = [];
			// 1) Live sidecar handles: an in-flight engine turn sets
			//    record.running = true (server/qa/index.js, sqa, founder) —
			//    that alone proves activity even without session access.
			const entries = typeof services.runs?.listLive === 'function' ? services.runs.listLive() : [];
			const liveIds = new Set();
			for (const entry of Array.isArray(entries) ? entries : []) {
				const record = entry?.record ?? entry;
				if (!record) continue;
				liveIds.add(entry?.id);
				if (record.running === true) out.push({ status: 'running', ownerUserId: undefined, projectId: undefined });
			}
			// 2) Session status: the authoritative source. listLive never
			//    carries it, so resolve per live id through the unscoped
			//    store reads (getAny/get) and fall back to the bounded
			//    request-scoped list for shape parity across store modes.
			for (const id of liveIds) {
				try {
					const session = typeof services.runs?.getAny === 'function' ? await services.runs.getAny(id) : await services.runs?.get?.(id);
					if (session?.status) out.push({ status: session.status, ownerUserId: session.ownerUserId,
						// Session records carry no projectId field in either store
						// mode (tenancy is store-level); the current tenant/project
						// context is the correct scope for admission decisions.
						projectId: services.tenantContext?.projectId });
				} catch { /* best-effort: counting failures fail open */ }
			}
			return out;
		}
	});
	const drytisIntegrationApi = options.drytisIntegrationApi;
	if (drytisIntegrationApi !== undefined && typeof drytisIntegrationApi?.mount !== 'function') {
		throw new TypeError('Drytis integration API must provide mount(app).');
	}
	const publicApi = options.publicApi;
	if (publicApi !== undefined && typeof publicApi?.mount !== 'function') {
		throw new TypeError('Public API must provide mount(app).');
	}
	const drytisDelivery = options.drytisDelivery;
	if (drytisDelivery !== undefined) {
		const hasTarget = drytisDelivery.ticketsTarget !== undefined || drytisDelivery.founderHandoffTarget !== undefined;
		if ((drytisDelivery.deliveryClient !== undefined) !== hasTarget) {
			throw new TypeError('Drytis delivery client and an explicit tickets or Founder target must be configured together.');
		}
		if (drytisDelivery.deliveryClient !== undefined
			&& typeof drytisDelivery.deliveryClient?.deliver !== 'function') {
			throw new TypeError('Drytis delivery client must provide deliver().');
		}
	}

	const app = express();
	app.disable('x-powered-by');

	// DAE F2 (#24620): measured latency instrumentation on QASE's own /api/*
	// routes. Bounded rings, honest p50/p95/p99, 300ms lightweight target
	// reported as met/missed from ACTUAL measurements at /api/metrics/latency.
	// Instrumentation never throws into a request path.
	app.use('/api', services.latencyTracker?.middleware
		? services.latencyTracker.middleware()
		: (request, response, next) => next());

	// Project-level Founder Mode persistence (Phase 3): on every successful
	// founder finalization, mirror the validated report into the per-project
	// founder state store. Failures are logged and never break the run —
	// the run-level report remains the source of truth for recovery.
	const founderProjectState = typeof services.runs.getFounderProjectState === 'function'
		? {
			get: services.runs.getFounderProjectState.bind(services.runs),
			save: services.runs.saveFounderProjectState.bind(services.runs),
			update: services.runs.updateFounderProjectState?.bind(services.runs)
		}
		: undefined;
	const founderActions = founderProjectState ? createFounderActions({
		backend: founderProjectState,
		deliveryClient: drytisDelivery?.founderHandoffTarget ? drytisDelivery.deliveryClient : undefined,
		target: drytisDelivery?.founderHandoffTarget,
		automaticFounderHandoff: drytisDelivery?.automaticFounderHandoff,
		projectId: services.tenantContext?.projectId
	}) : undefined;
	app.locals.qaseFounderHandoff = founderActions;
	if (drytisDelivery?.automaticFounderHandoff && (!founderActions
		|| typeof services.events.subscribeGlobal !== 'function'
		|| typeof services.runs.getAny !== 'function' || typeof services.runs.publish !== 'function')) {
		throw new TypeError('Automatic Founder handoff requires durable Founder state and a global run event stream.');
	}
	if (typeof services.events.subscribeGlobal === 'function' && founderProjectState) {
		services.events.subscribeGlobal((sessionId, event) => {
			if (event?.type !== 'founder.finalized') return;
			const work = (async () => {
				try {
					const session = await services.runs.getAny?.(sessionId);
					if (!session) return;
					const result = await founderActions.publish(session);
					if (result?.state.automaticHandoff) services.runs.publish(session, 'founder.handoff');
				} catch (error) {
					logger?.error?.('founder.project-state.persist-failed', { errorName: error?.name, reason: sanitizeErrorDetail(error, 200) });
				}
			})();
			activeTurns.add(work);
			void work.finally(() => activeTurns.delete(work));
		});
	}
	// Telegram feedback notifications: built once, disabled/invalid → undefined.
	// Delivery is fire-and-forget AFTER the record is persisted; feedback
	// storage and reports never depend on it.
	const telegramNotifier = options.telegramNotifier !== undefined
		? options.telegramNotifier
		: createConfiguredTelegramNotifier({
			environment,
			logger: logger ?? { info: () => {}, warn: () => {}, error: () => {} }
		});
	if (telegramNotifier !== undefined && typeof telegramNotifier?.dispatchFeedbackNotification !== 'function') {
		throw new TypeError('Telegram notifier must provide dispatchFeedbackNotification().');
	}
	app.locals.qaseDemoEnabled = demoEnabled;
	app.locals.qaseFrameAncestors = configuredFrameAncestors(environment);
	// Authoritative display timezone for user-facing timestamps (feedback
	// report tab, md/PDF reports, Telegram notifications). One zone for every
	// surface so all renderings of the same submission match exactly.
	const displayTimeZone = resolveDisplayTimeZone(environment);
	app.locals.qaseDisplayTimeZone = displayTimeZone;
	if (options.trustProxy ?? String(environment.QASE_TRUST_PROXY ?? '').toLowerCase() === 'true') {
		app.set('trust proxy', 1);
	}
	app.use(operations.middleware);
	app.use(securityHeaders);
	// Gzip the big catalog payloads (the full-catalog index is ~13MB raw,
	// ~300KB gzipped) — keeps the launcher's first load off the SSE limit.
	app.use(compression());
	app.use(securityHeaders);

	app.get('/healthz', (_request, response) => {
		response.set('Cache-Control', 'no-store');
		response.json({ status: 'ok' });
	});

	app.get('/readyz', async (_request, response) => {
		response.set('Cache-Control', 'no-store');
		if (isDraining()) {
			response.status(503).json({ status: 'not_ready' });
			return;
		}
		try {
			const readiness = readinessPayload(await services.readiness.check());
			// Phase 14 P14-6 (#25133): Edge availability folds into readiness
			// as degraded-not-unhealthy — an absent Edge binary never flips
			// readiness unless QASE_EDGE_REQUIRED=true armed the hard
			// posture. The launch-free probe is cached (30s TTL) so /readyz
			// stays cheap.
			const edgeReadiness = await cachedEdgeReadinessProbe();
			response.status(readiness.ready && edgeReadiness.ready ? 200 : 503).json({
				status: (readiness.ready && edgeReadiness.ready) ? 'ready' : 'not_ready',
				checks: { ...(readiness.checks ?? {}), edge: edgeReadiness.check }
			});
		} catch {
			response.status(503).json({ status: 'not_ready' });
		}
	});

	operations.mount(app, { queue: options.executionQueue });
	// The service-to-service data plane authenticates the exact raw request
	// bytes. It must be mounted before any JSON middleware can transform them.
	drytisIntegrationApi?.mount(app);
	// Public read-only connector surface (#17002): GET-only, bearer-token
	// protected, mounted before the /api auth gate for the same isolation
	// reasons as the Drytis integration plane.
	publicApi?.mount(app);

	// QA matrix launcher (#14942): the request body carries every selected
	// configuration id (a full default selection is ~37k ids ≈ 2MB). The route
	// itself caps the RUN at 2000 configurations with an actionable 422 —
	// the global 1mb limit would preempt that with a bare 413 ("Request body
	// is too large") that gives the user nothing to act on. A generous
	// route-specific limit lets the cap message win; arbitrary bulk beyond it
	// is still bounded.
	app.use('/api/qa-matrix-runs', express.json({ limit: '8mb' }));
	app.use(express.json({ limit: '1mb' }));
	app.get('/login', (_request, response) => {
		// The HTML shell must never be served from cache — a stale shell
		// referencing pre-versioned asset URLs resurrects broken layouts.
		response.set('Cache-Control', 'no-cache');
		response.sendFile('index.html', { root: publicDirectory });
	});
	// Versioned assets (?v=…) are immutable per version — cache hard. Everything
	// else (unversioned paths, index.html) revalidates every load.
	app.use(express.static(publicDirectory, {
		setHeaders(response, filePath) {
			if (filePath.endsWith('.html')) response.set('Cache-Control', 'no-cache');
			else if (/[?&]v=/.test(response.req?.url ?? '') || filePath.endsWith('.css') || filePath.endsWith('.js')) {
				response.set('Cache-Control', 'public, max-age=0, must-revalidate');
			}
		}
	}));
	// #14650 (NI02 Phase 2): known-defect fixture pages — mounted BEFORE
	// mountDemoSite because its router has a catch-all 404 under /demo that
	// would otherwise swallow /demo/defects/*. Reproduction depends on the
	// emulated form factor (viewport/touch), never fabricated.
	if (demoEnabled) {
		mountDefectFixtures(app);
		// Seeded-defect QA Lab for trying the QA engine (see server/qa/fixtureSite.js).
		app.use('/demo/qa-lab', (request, response) => labHandler(request, response, { prefix: '/demo/qa-lab' }));
		mountDemoSite(app);
	}

	// Drytis owns authentication and routes each user to a dedicated Qase
	// instance. The in-process boundary rejects cross-origin browser API calls
	// and attributes work to the trusted instance owner.
	access.mount(app);
	// ── Maintenance gate (#21589 Phase 7) ─────────────────────────────
	// The maintenance flag blocks the USER plane only — everything above
	// this line (healthz/readyz/metrics, Drytis integration, public API)
	// stays fully functional so monitoring, delivery and the turn-it-back-off
	// path never depend on the gated user surface. Static HTML/SPA assets are
	// allowed through; the plane is gated at its API boundary instead.
	const maintenanceGate = options.maintenanceGate;
	app.use((request, response, next) => {
		if (!maintenanceGate) { next(); return; }
		const healthPath = request.path === '/healthz' || request.path === '/readyz' || request.path === '/metrics';
		const drytisPlane = request.path === '/internal' || request.path.startsWith('/internal/');
		const publicPlane = request.path === '/api/public' || request.path.startsWith('/api/public/');
		if (request.method === 'GET' || request.method === 'HEAD' || healthPath || drytisPlane || publicPlane) {
			next(); return; // read traffic and control planes stay up
		}
		void (async () => {
			let state;
			try { state = await maintenanceGate.state(); } catch { next(); return; }
			if (state?.on !== true) { next(); return; }
			response.status(503).json({ error: state.message ?? 'QASE is undergoing maintenance. Please try again shortly.', maintenance: true });
		})().catch(() => next());
	});
	const authService = services.auth;
	const authRequired = options.authRequired ?? (Boolean(authService)
		&& String(environment.QASE_AUTH_REQUIRED ?? 'true').toLowerCase() !== 'false');
	const safeCookies = request => Boolean(request.secure
		|| String(environment.NODE_ENV ?? '').toLowerCase() === 'production');
	app.use('/api/auth', (_request, response, next) => {
		response.set('Cache-Control', 'no-store');
		next();
	});
	// ── Telegram webhook (mounted BEFORE /api auth + CSRF) ──────────
	// Meta calls back on message lifecycle (sent/delivered/read/failed).
	// GET = subscription verification; POST = status payloads. Both must be
	// reachable without QASE session auth; Meta never holds our session
	// cookies, so /api gating would reject it.
	const telegramWebhookSecretToken = String(environment.QASE_TELEGRAM_WEBHOOK_SECRET ?? '').trim();
	// ── Telegram webhook (mounted BEFORE /api auth + CSRF) ──────────
	// Telegram delivers updates to configured webhooks. QASE does not use
	// Telegram as an inbound channel, so the endpoint only verifies it is
	// reachable and acknowledges; nothing triggers notifications here.
	// A shared secret (set via BotFather / setWebhook secret_token) keeps
	// outsiders from probing: unauthenticated POSTs are simply dropped.
	app.post('/webhooks/telegram', (request, response) => {
		// Always answer 200 quickly: Telegram retries non-200 aggressively
		// and we must never leak internals into the response body.
		response.status(200).send('OK');
		if (!telegramWebhookSecretToken) return;
		const header = request.headers['x-telegram-bot-api-secret-token'];
		if (header !== telegramWebhookSecretToken) return;
		// No inbound commands are implemented; acknowledged and ignored.
	});

	app.use('/api', (request, response, next) => {
	const publicAuthRoute = request.path === '/auth/register' || request.path === '/auth/login' || request.path === '/pilot-status'
		|| request.path === '/auth/forgot-password' || request.path === '/auth/reset-password'
		|| request.path === '/auth/verify-reset-otp' || request.path === '/auth/recover';
		if (!authService || !authRequired || publicAuthRoute) {
			return runWithRequestActor({ ...request.auth, requestId: request.qaseRequestId }, next);
		}
		void (async () => {
			const identity = await authService.authenticate(requestAuthToken(request));
			if (!identity) {
				response.status(401).json({ error: 'Authentication required.' });
				return;
			}
			if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
				const headerToken = requestCsrfToken(request);
				const cookieToken = requestCookieCsrfToken(request);
				if (!headerToken || !cookieToken || headerToken !== cookieToken) {
					response.status(403).json({ error: 'A valid CSRF token is required.' });
					return;
				}
			}
			request.auth = { ...request.auth, ...identity };
			runWithRequestActor({ ...request.auth, requestId: request.qaseRequestId }, next);
		})().catch(next);
	});

	function authFailure(response, error) {
		const expected = error instanceof AuthError || error instanceof InviteError;
		const status = expected ? error.status : 500;
		response.status(status).json({ error: expected ? error.message : 'Authentication is temporarily unavailable. Please try again.' });
	}

	// Operator endpoints: pilot-role users (invite-admitted beta users) are
	// excluded; owner/admin/developer are trusted on this single-tenant
	// instance where the bootstrap developer IS the operator.
	function requireOperator(request, response) {
		if (request.auth?.role === 'pilot') {
			response.status(403).json({ error: 'This action is limited to instance operators.' });
			return false;
		}
		return true;
	}

	app.get('/api/pilot-status', (_request, response) => {
		response.json({ pilot: String(environment.QASE_PILOT_MODE ?? '') === 'true' });
	});
	const fallbackAuthThrottle = createAuthThrottle();
	app.use('/api/auth', async (request, response, next) => {
		if (request.method !== 'POST' || !['/login', '/register', '/password', '/forgot-password', '/reset-password', '/verify-reset-otp', '/recovery-codes', '/recover'].includes(request.path)) return next();
		const consume = authService?.consumeAuthAttempt ?? fallbackAuthThrottle;
		try {
			const ipAllowed = await consume(authThrottleKey(`ip:${request.ip}`), 40);
			// instanceAccess pre-populates request.auth with the instance owner for
			// every /api route, so request.auth.userId would throttle ALL accounts
			// as one. The submitted email is the real per-account key.
			const submittedEmail = String(request.body?.email ?? '').trim().toLowerCase();
			const accountKey = submittedEmail || 'no-email';
			const accountAllowed = await consume(authThrottleKey(`account:${accountKey}`), 10);
			if (!ipAllowed || !accountAllowed) { response.set('Retry-After', '900').status(429).json({ error: 'Too many attempts. Please try again in 15 minutes.' }); return; }
			next();
		} catch (error) { authFailure(response, error); }
	});

	app.post('/api/auth/register', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		// Registration is open in dev/pilot instances, but a production instance
		// must opt in explicitly — open registration plus a shared env model key
		// would let anyone reach the instance's paid endpoint. A valid unused
		// invite code is the third state: one operator-minted code admits
		// exactly one pilot user while registration stays closed to everyone else.
		const registrationOpen = String(environment.QASE_OPEN_REGISTRATION ?? '') === 'true';
		let invited = false;
		const inviteService = options.inviteService;
		const inviteCode = request.body?.inviteCode;
		const inviteRequired = authRequired && isProduction && !registrationOpen;
		if (inviteRequired && !inviteService) {
			response.status(403).json({ error: 'Registration is closed on this instance. Ask the operator for an account.' });
			return;
		}
		if (inviteRequired && (typeof inviteCode !== 'string' || inviteCode.trim() === '')) {
			response.status(403).json({ error: 'Registration is invite-only on this instance. Enter an invite code.' });
			return;
		}
		// Prevalidate for a uniform admission error. redeem rechecks under its
		// lock and persists consumption before registering; known validation
		// failures release the code, while uncertain storage failures fail closed.
		if (inviteCode !== undefined && String(inviteCode).trim() !== '') {
			try {
				await inviteService.validate(inviteCode);
				invited = true;
			} catch (error) {
				if (inviteRequired) {
					// Uniform 403 for invalid, expired and used codes — no oracle.
					response.status(403).json({ error: 'Registration is invite-only on this instance. Enter a valid invite code.' });
					return;
				}
				invited = false;
			}
		}
		try {
			const register = () => authService.register({ ...(request.body ?? {}), ...(invited ? { role: 'pilot' } : {}) });
			let result;
			if (invited) {
				const email = String(request.body?.email ?? '').trim().toLowerCase();
				if (typeof inviteService.redeem === 'function') result = await inviteService.redeem(inviteCode, email, register);
				else { await inviteService.consume(inviteCode, email); result = await register(); }
			} else result = await register();
			setAuthCookies(response, result.token, result.csrf, { secure: safeCookies(request) });
			response.status(201).json(result.user);
		} catch (error) { authFailure(response, error); }
	});

	app.post('/api/auth/login', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			const result = await authService.login(request.body ?? {});
			setAuthCookies(response, result.token, result.csrf, { secure: safeCookies(request) });
			response.json(result.user);
		} catch (error) { authFailure(response, error); }
	});

	app.get('/api/auth/me', async (request, response) => {
		if (!authService) { response.json(request.auth); return; }
		if (!authRequired) { response.json(request.auth); return; }
		const identity = await authService.authenticate(requestAuthToken(request));
		if (!identity) { response.status(401).json({ error: 'Authentication required.' }); return; }
		response.json(await authService.profile(identity.userId));
	});

	app.post('/api/auth/logout', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try { await authService?.logout(requestAuthToken(request)); } finally { clearAuthCookies(response, { secure: safeCookies(request) }); }
		response.status(204).end();
	});
	app.post('/api/auth/password', async (request, response) => {
		if (!authService?.changePassword) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			await authService.changePassword(request.auth.userId, request.body ?? {});
			clearAuthCookies(response, { secure: safeCookies(request) });
			response.status(204).end();
		} catch (error) { authFailure(response, error); }
	});

	// Password reset via email OTP (public, pre-auth, throttled). The request
	// endpoint is deliberately oracle-free — identical response whether or not
	// the account exists. The 6-digit OTP travels ONLY inside the email body
	// (mock outbox in dev/test, SMTP in production); it is never returned by
	// any API response and never logged. After a verified OTP the client gets a
	// short-lived, single-use reset authorization to set the new password.
	app.post('/api/auth/forgot-password', async (request, response) => {
		if (!authService?.requestPasswordReset) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		const neutral = { message: 'If an account exists for that email, a reset code has been sent.' };
		try {
			const issued = await authService.requestPasswordReset(String(request.body?.email ?? ''));
			if (issued) {
				const text = `A password reset was requested for your Qase account (${issued.user.email}).\n\nYour verification code is: ${issued.otp}\n\nIt expires in 5 minutes and can be used only once. If you did not request this, you can ignore this email — your password stays unchanged.`;
				await mailer.send({
					to: issued.user.email,
					subject: 'Your Qase password-reset code',
					text,
					html: `<p>A password reset was requested for your Qase account (<strong>${issued.user.email}</strong>).</p><p>Your verification code is:</p><p style="font-size:22px;letter-spacing:4px"><strong>${issued.otp}</strong></p><p>It expires in <strong>5 minutes</strong> and can be used only once.</p><p>If you did not request this, you can ignore this email — your password stays unchanged.</p>`
				});
			}
			response.json(neutral);
		} catch (error) {
			// Even a mailer failure must not leak account existence.
			authFailure(response, error);
		}
	});

	app.post('/api/auth/verify-reset-otp', async (request, response) => {
		if (!authService?.verifyResetOtp) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			const verified = await authService.verifyResetOtp({ email: request.body?.email, otp: request.body?.otp });
			// The authorization token is the ONLY secret issued; it is handed
			// to the verified client and consumed once at reset-password.
			response.json({ message: 'Code verified. Choose a new password.', authorization: verified.authorization });
		} catch (error) { authFailure(response, error); }
	});

	app.post('/api/auth/reset-password', async (request, response) => {
		if (!authService?.resetPassword) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			await authService.resetPassword({ token: request.body?.authorization, password: request.body?.password });
			response.json({ message: 'Password updated. You can now sign in.' });
		} catch (error) { authFailure(response, error); }
	});

	// Recovery codes (#15725/#15727). Generation is AUTHENTICATED and gated on
	// the current password; the plaintext codes appear exactly once in this one
	// response and are never logged or persisted in the clear. Status is a
	// read-only count for the Profile → Security panel (never the codes).
	app.post('/api/auth/recovery-codes', async (request, response) => {
		if (!authService?.generateRecoveryCodes) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			const generated = await authService.generateRecoveryCodes(request.auth.userId, { currentPassword: request.body?.currentPassword });
			response.json(generated);
		} catch (error) { authFailure(response, error); }
	});
	app.get('/api/auth/recovery-codes', async (request, response) => {
		if (!authService?.recoveryCodeStatus) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		response.json(await authService.recoveryCodeStatus(request.auth.userId));
	});
	// Public, pre-auth, throttled. Deliberately oracle-free: identical response
	// for unknown email / account without codes / wrong or used code, so the
	// endpoint cannot be used to enumerate accounts. A matched unused code is
	// consumed atomically and exchanged for the same short-lived, single-use
	// reset authorization the email-OTP flow issues (reset-password above).
	app.post('/api/auth/recover', async (request, response) => {
		if (!authService?.recoverWithCode) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try {
			const recovered = await authService.recoverWithCode({ email: request.body?.email, code: request.body?.code });
			response.json({ message: 'Recovery code accepted. Choose a new password.', authorization: recovered.authorization });
		} catch (error) { authFailure(response, error); }
	});

	app.get('/api/profile', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		response.json(await authService.profile(request.auth.userId));
	});

	app.put('/api/profile', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try { response.json(await authService.updateProfile(request.auth.userId, request.body ?? {})); }
		catch (error) { authFailure(response, error); }
	});

	app.get('/api/memory', async (request, response) => {
		if (!authService) { response.json([]); return; }
		response.json(await authService.listMemory(request.auth.userId));
	});

	app.put('/api/memory', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try { response.status(201).json(await authService.putMemory(request.auth.userId, request.body ?? {})); }
		catch (error) { authFailure(response, error); }
	});

	app.delete('/api/memory/:id', async (request, response) => {
		if (!authService) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
		try { response.json({ deleted: await authService.deleteMemory(request.auth.userId, request.params.id) }); }
		catch (error) { authFailure(response, error); }
	});

	async function requireSession(request, response) {
		const session = await services.runs.get(request.params.id);
		if (!session) {
			response.status(404).json({ error: 'No such session.' });
			return undefined;
		}
		if (authService && request.auth?.userId) {
			session.userMemory = await authService.listMemory(request.auth.userId);
		}
		return session;
	}

	/**
	 * Attaches the requesting user's feedback for this run (reports embed the
	 * submitter's own record; nothing from other runs or users leaks in).
	 */
	async function attachUserFeedback(session, userId) {
		if (!services.feedback || !session?.id) return session;
		try {
			const record = await services.feedback.forRun(session.id, userId ?? null);
			if (record) {
				if (userId && authService?.profile) {
					try {
						const submitter = await authService.profile(userId);
						record.userName = submitter?.displayName || submitter?.email?.split('@')[0];
					} catch { /* display name is best-effort */ }
				}
			}
			session.userFeedback = record ? decorateFeedbackRecord(record) : undefined;
		} catch {
			session.userFeedback = undefined;
		}
		return session;
	}

	/**
	 * Phase 12 (#22884): inject the bugs filed from THIS run's reviewed
	 * findings, so the downloaded report renders the confirmed-bugs section
	 * from ACTUAL bug-tracker records (userFeedback-style injection — the
	 * session record itself is never mutated in the store). Bounded: the
	 * bug rows carrying this run's id, capped at 30; the report layer
	 * re-caps its display.
	 */
	async function attachReportedBugs(session) {
		if (!session?.id || !services.bugs?.list) return session;
		try {
			// linkedRunId is the finding-review confirm linkage; the backend
			// filters server-side (bounded per-run read). Only display fields
			// are projected — no internals.
			const bugs = await services.bugs.list({ linkedRunId: session.id }) ?? [];
			session.reportedBugs = bugs.slice(0, 30)
				.map(({ bugNumber, title, severity, priority, status, defectCategory, category, verificationStatus, sourceModule, occurrences, createdAt }) => ({
					bugNumber, title, severity, priority, status, defectCategory, category, verificationStatus, sourceModule,
					occurrences: Array.isArray(occurrences) ? occurrences : undefined, createdAt
				}));
		} catch {
			session.reportedBugs = [];
		}
		return session;
	}

	/**
	 * #14652 (NI04): inject the matrix coverage snapshot for sessions spawned
	 * by a matrix run, so the downloaded report renders the per-run gap
	 * section from ACTUAL item data (userFeedback-style injection — the
	 * session record itself is never mutated in the store).
	 */
	async function attachMatrixCoverage(session) {
		if (!session?.matrixRunId || !services.matrix?.get || !services.matrix?.list) return session;
		try {
			const run = await services.matrix.get(session.matrixRunId);
			if (!run) return session;
			session.matrixCoverage = computeMatrixCoverage([run]);
			// #14942 (Phase 4): the report layer renders per-configuration rows
			// from the recorded items (see buildMatrixSectionMarkdown). Items are
			// enriched with the same per-environment defect linkage the API uses,
			// so report rows carry their own evidence counts.
			const items = Array.isArray(run.items) ? run.items : [];
			const byEnvironment = new Map();
			for (const item of items) {
				if (!item.environmentId) continue;
				if (!byEnvironment.has(item.environmentId)) {
					try {
						byEnvironment.set(item.environmentId, await services.bugs.list({ environmentId: item.environmentId }));
					} catch {
						byEnvironment.set(item.environmentId, []);
					}
				}
				const defects = byEnvironment.get(item.environmentId) ?? [];
				item.defects = defects.map(({ bugNumber, title, severity, status }) => ({ bugNumber, title, severity, status }));
			}
			session.matrixItems = items;
		} catch (error) {
			console.warn('attachMatrixCoverage failed:', error?.message ?? error);
			session.matrixCoverage = undefined;
		}
		return session;
	}

	/** Runs a turn detached: HTTP returns immediately and progress arrives by SSE. */
	function startTurn(session, turnOptions) {
		let turn;
		try {
			const start = () => services.agent.runTurn(session, turnOptions, services.runs, services.deviceRuntime);
			const approved = session.testCaseSnapshot?.generation;
			turn = approved ? services.testCases.get(session.testCaseId).then(current => {
				if (!current || current.generation?.version !== approved.version || current.generation.reviewStatus !== 'Ready for Execution' || current.generation.stale) {
					throw new Error('The test case changed after launch. Review it and start a new run.');
				}
				return start();
			}) : Promise.resolve(start());
		} catch (error) {
			turn = Promise.reject(error);
		}
		const tracked = turn.catch(async error => {
			const message = sanitizeErrorDetail(error);
			try {
				await services.runs.addMessage(session, { role: 'system', text: message, kind: 'error' });
				await services.runs.setStatus(session, 'error', message);
			} catch {
				console.error('[Qase persistence] Could not record the failed agent turn.');
			}
		});
		activeTurns.add(tracked);
		void tracked.finally(() => activeTurns.delete(tracked));
		return tracked;
	}

	app.get('/api/config', async (request, response) => {
		response.set('Cache-Control', 'private, no-store');
		response.json({
			...await services.configuration.getPublic(),
			signedInJourneyAvailable: playerEngineEnabled,
			...(playerEngineEnabled ? { qaPlayerProfiles: playerLaunchProfiles(playerOptions(environment).maxPages) } : {}),
			workspaceFeatures: {
				edgeSessions: Boolean(services.edgeLayer && canReadEdgeSessions(request.auth)),
				unifiedExecutions: Boolean(services.unifiedExecutionRepository)
			}
		});
	});

	app.get('/api/qa/catalog', (_request, response) => {
		response.set('Cache-Control', 'private, max-age=300');
		response.json(publicQaTestCatalog());
	});

	// Modern writes bind to an owned published run, its content key and action
	// revision. Unbound legacy clients must reload instead of targeting a new set.
	async function founderActionRun(request, response, runId) {
		if (!founderActions) { response.status(501).json({ error: 'Founder persistence is unavailable.' }); return; }
		if (typeof runId !== 'string' || !/^[a-f0-9-]{36}$/i.test(runId)) { response.status(409).json({ error: 'Open the completed Founder report and reload its saved selection.', code: 'report_binding_required' }); return; }
		const session = await services.runs.get(runId);
		if (!session || (request.auth?.userId && session.ownerUserId !== request.auth.userId)) { response.status(404).json({ error: 'No such session.' }); return; }
		return session;
	}
	function founderActionError(request, response, error) {
		if (error instanceof FounderHandoffError) response.status(error.status).json({ error: error.message, code: error.code });
		else safeErrorResponse(request, response, error, 500);
	}
	app.get('/api/founder/state', async (request, response) => {
		response.set('Cache-Control', 'no-store');
		try {
			if (request.query.runId !== undefined) {
				const session = await founderActionRun(request, response, request.query.runId); if (!session) return;
				response.json({ state: await founderActions.read(session) }); return;
			}
			if (!founderProjectState) { response.status(501).json({ error: 'Founder persistence is unavailable.' }); return; }
			const raw = await founderProjectState.get();
			// Legacy summaries are read-only and never expose other owners' records.
			const owner = request.auth?.userId ?? services.tenantContext?.actorUserId;
			if (!raw || (owner && raw.ownerUserId !== owner)) { response.json({ state: null }); return; }
			const { actionRecords, legacyAction, ...summary } = raw;
			response.json({ state: { ...summary, readOnly: true } });
		} catch (error) { founderActionError(request, response, error); }
	});

	app.patch('/api/founder/state/selections', async (request, response) => {
		if (request.auth?.role === 'pilot') { response.status(403).json({ error: 'Pilot accounts cannot modify Founder Mode selections.' }); return; }
		try {
			const input = request.body ?? {}, ids = input.selectedRecommendationIds;
			if (!Array.isArray(ids) || ids.length > 50 || !ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) { response.status(400).json({ error: 'selectedRecommendationIds must contain up to 50 recommendation ids.' }); return; }
			const session = await founderActionRun(request, response, input.runId); if (!session) return;
			response.json({ state: await founderActions.select(session, input) });
		} catch (error) { founderActionError(request, response, error); }
	});

	app.post('/api/founder/handoff', async (request, response) => {
		if (request.auth?.role === 'pilot') { response.status(403).json({ error: 'Pilot accounts cannot send Founder recommendations to Studio.' }); return; }
		try {
			const input = request.body ?? {}, ids = input.selectedRecommendationIds;
			if (!Array.isArray(ids) || !ids.length || ids.length > 50 || !ids.every(id => typeof id === 'string' && id.length > 0 && id.length <= 128)) { response.status(400).json({ error: 'selectedRecommendationIds must contain between 1 and 50 recommendation ids.' }); return; }
			const session = await founderActionRun(request, response, input.runId); if (!session) return;
			if (input.export === true) { response.json({ ok: false, unavailable: true, payload: await founderActions.build(session, input) }); return; }
			const result = await founderActions.send(session, input);
			response.json({ ...result, handoff: result.handoff ?? result.state?.handoff });
		} catch (error) { founderActionError(request, response, error); }
	});

	// Phase 14 P14-1 (#25128): instance configuration can hold API keys and
	// execution settings — mutations require developer+ (viewer/pilot → 403,
	// audited). The connection test probes credentials from the request body;
	// same gate.
	const requireDeveloperPlusGuarded = (request, response, operation, resourceId) => {
		if (!authRequired) return true;
		if (['owner', 'admin', 'developer'].includes(request.auth?.role)) return true;
		try {
			services.auditLog?.record?.({
				userId: request.auth?.userId ?? null,
				projectId: null,
				category: 'security-event',
				operation,
				resourceType: 'instance-config',
				resourceId,
				outcome: 'DENIED',
				authorizationDecision: `role=${request.auth?.role ?? 'none'}`,
			});
		} catch { /* audit never breaks the request */ }
		response.status(403).json({ error: 'This action is limited to owners, admins, and developers.', code: 'QASE_FORBIDDEN_ROLE' });
		return false;
	};

	app.put('/api/config', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'config-update', 'api-config')) return;
			const config = await services.configuration.save(request.body ?? {});
			const kept = await services.agent.invalidateIdleRuntimes();
			response.json({ ...config, runsKeepingOldSettings: kept });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.post('/api/config/test', async (request, response) => {
		if (!requireDeveloperPlusGuarded(request, response, 'config-test', 'api-config')) return;
		response.json(await services.configuration.testConnection(request.body ?? {}));
	});



	app.get('/api/devices', (_request, response) => {
		response.json({
			default: DEFAULT_DEVICE_ID,
			devices: DEVICE_PROFILES.map(profile => publicDeviceProfile(profile.id))
		});
	});

	app.get('/api/engines', async (_request, response) => {
		response.json({
			default: 'chromium',
			engines: await engineRegistryResolved()
		});
	});

	// Apple compatibility matrix: list/filter environments. All facet dimensions
	// are accepted as query params (platform, device, os, osVersion, browser,
	// browserVersion, deviceType, executionProvider, active, isRealDevice, search,
	// limit, offset).
	// DB-backed catalog routes (Phase 2 of the device matrix): /api/catalog/*.
	// #14648: mount the read-only /api/catalog/meta route BEFORE the
	// /api/catalog/:entity wildcard these routes register, otherwise 'meta'
	// UCB-02 (#24461): unified browser capability registry — one normalized
	// record per browser family (name/version/OS/engine/viewport/DPR/features),
	// merged from the real detection sources. Read-only.
	app.get('/api/browsers/capabilities', async (_request, response) => {
		response.json(await browserCapabilityRegistry());
	});

	// DAE F4 (#24622): tool catalog for reasoning-based tool selection —
	// read-only, auth'd (mounted under /api so the auth middleware applies).
	// Describes REAL registered tools, their permissions, limits, security
	// classification and honest availability. The execution path
	// (selectAndExecute) is internal-only; recommendations from models or
	// planners are always validated against permissions/scope/schema before
	// dispatch.
	app.get('/api/tools', async (request, response) => {
		const registry = services.toolRegistry ?? createToolRegistry();
		response.set('Cache-Control', 'no-store').json(registry.catalog());
	});
	// resolves as an unknown catalog entity and the metadata endpoint 400s.
	if (services.deviceCatalog) {
		app.get('/api/catalog/meta', async (request, response) => {
			try {
				const { catalogProviderMeta } = await import('./catalogProviderRegistry.js');
				response.set('Cache-Control', 'no-store');
				response.json(await catalogProviderMeta());
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
		const { route: catalogRoutes } = createCatalogRoutes({
			catalogBackend: services.deviceCatalog,
			onError: safeErrorResponse
		});
		catalogRoutes(app);
	}

	// Launcher configuration catalog (QA matrix Phase 1, #14935): the complete
	// honestly-annotated device–OS–browser–version set for the Start QA
	// dialog. Derived from the environment catalog + browser support
	// resolution + runtime board — no new data source, no invented versions.
	if (services.environments) {
		app.get('/api/qa-configurations', async (request, response) => {
			try {
				const query = request.query ?? {};
				const limit = query.limit === undefined ? 200 : Number(query.limit);
				if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 80000)) {
					response.status(400).json({ error: 'limit must be an integer from 1 through 80000.' });
					return;
				}
				const offset = query.offset === undefined ? undefined : Number(query.offset);
				if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
					response.status(400).json({ error: 'offset must be a non-negative integer.' });
					return;
				}
				const { buildQaConfigurations, buildQaConfigurationsByDevice } = await import('./qaConfigurations.js');
				const { catalogProviderMeta } = await import('./catalogProviderRegistry.js');
				const [providersMeta] = await Promise.all([
					catalogProviderMeta().catch(() => ({ providers: [] })),
					Promise.resolve()
				]);
				const providers = (providersMeta?.providers ?? []).map((provider) => ({
					slug: provider.slug,
					name: provider.name ?? provider.slug,
					kind: provider.kind ?? 'catalog',
					connected: Boolean(provider.connected),
					stale: Boolean(provider.stale)
				}));
				const board = services.deviceRuntime && typeof services.deviceRuntime.deviceBoard === 'function'
					? services.deviceRuntime.deviceBoard()
					: [];
				// Rows whose engine is not installed here are shown unavailable, with the fix.
				const engines = Object.fromEntries((await engineRegistryResolved().catch(() => [])).map(entry => [entry.id, entry.available]));
				// #15439 Issue 2: device-grouped windows — one window returns ALL
				// rows of `limit` DEVICE groups in canonical platform order, so
				// the tree shows iPhone/iPad/Android/desktops from the first
				// screen instead of 200 rows of one device.
				if (query.groupBy === 'device') {
					const result = await buildQaConfigurationsByDevice(
						{
							environmentsService: services.environments,
							providers,
							board,
							engines,
							limit,
							offset: offset ?? 0
						},
					{
						platform: query.platform,
						manufacturer: query.manufacturer,
						osVersion: query.osVersion,
						orientation: query.orientation,
						browserCode: query.browserCode,
						search: query.search,
						// #16045: category filter — filterConfigurations already
						// supports the field; the route now forwards it.
						deviceType: query.deviceType
					}
				);
				response.set('Cache-Control', 'no-store');
				response.json(result);
				return;
				}
				const result = await buildQaConfigurations(
					{
						environmentsService: services.environments,
						providers,
						board,
						engines,
						limit,
						offset,
						index: query.index === '1' || query.index === 'true'
					},
					{
						platform: query.platform,
						manufacturer: query.manufacturer,
						osVersion: query.osVersion,
						orientation: query.orientation,
						browserCode: query.browserCode,
						search: query.search,
						deviceType: query.deviceType
					}
				);
				response.set('Cache-Control', 'no-store');
				response.json(result);
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
	}

	// Device runtime control plane (Phase 21): availability board, sessions,
	// queue, honest fallbacks. Never downgrades a level silently.
	if (services.deviceRuntime) {
		const runtime = services.deviceRuntime;
		// Pre-register every environment on the availability board so the UI
		// can show honest execution type / availability before first use.
		if (typeof runtime.seedBoard === 'function' && services.environments?.list) {
			// RT2 (#14704): pass the real browser-support resolver so the board
			// reflects which browsers the local runtime can genuinely execute.
			const reseedBoard = () => Promise.resolve(services.environments.list({ limit: 80000 }))
				.then((rows) => runtime.seedBoard(Array.isArray(rows) ? rows : rows?.environments ?? [], { resolveBrowserSupport }))
				.catch(() => { /* board fills lazily via sessions */ });
			void reseedBoard();
			// RT2 (#14753): the board is LIVE, not boot-only. Re-run the
			// resolver on an interval so a capability change (binary removed /
			// installed, registry TTL re-probe) flips statuses within one
			// refresh interval. seedBoard preserves live sessions (BUSY/
			// RUNNING wins — never rewritten) so this is safe mid-flight.
			setInterval(() => { void reseedBoard(); }, 60_000).unref?.();
		}
		app.get('/api/device-runtime/devices', (request, response) => {
			response.json({
				devices: runtime.deviceBoard(),
				providers: runtime.providers
			});
		});
		app.post('/api/device-runtime/sessions', async (request, response) => {
			try {
				const body = request.body ?? {};
				let environment = body.environment ?? null;
				if (!environment && typeof body.environmentId === 'string') {
					environment = await services.environments.get(body.environmentId).catch(() => null);
				}
				// A device session may only be linked to a run the caller owns (the run store is owner-scoped).
				if (body.linkedRunId && !await services.runs.get(String(body.linkedRunId))) {
					response.status(404).json({ error: 'No such session.' });
					return;
				}
				const result = await runtime.requestSession({
					environment,
					requestedLevel: body.requestedLevel,
					ownerUserId: request.auth?.userId ?? null,
					linkedRunId: body.linkedRunId,
					linkedTestCaseId: body.linkedTestCaseId,
					allowQueue: body.allowQueue !== false
				});
				const statusByResult = { started: 201, queued: 202, busy: 409, not_available: 503, failed: 500 };
				response.status(statusByResult[result.status] ?? 200).json(result);
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
		// Device sessions belong to the user who requested them: other users get "unknown", exactly
		// as for an id that does not exist.
		const ownsDeviceSession = (request, session) => Boolean(session) && (!request.auth?.userId || session.ownerUserId === request.auth.userId);
		app.get('/api/device-runtime/sessions', (request, response) => {
			response.json({ sessions: services.deviceRuntime.listSessions({ status: request.query?.status }).filter(session => ownsDeviceSession(request, session)) });
		});
		app.get('/api/device-runtime/sessions/:id', (request, response) => {
			const session = runtime.getSession(request.params.id);
			if (!ownsDeviceSession(request, session)) {
				response.status(404).json({ error: 'Unknown device session.' });
				return;
			}
			response.json(session);
		});
		app.post('/api/device-runtime/sessions/:id/cancel', async (request, response) => {
			if (!ownsDeviceSession(request, runtime.getSession(request.params.id))) {
				response.status(404).json({ error: 'Unknown device session.' });
				return;
			}
			const result = await runtime.cancelSession(request.params.id);
			if (!result.cancelled) {
				response.status(409).json(result);
				return;
			}
			response.json(result);
		});
	}

	// DOM Intelligence (Phase 10): DOM-scenario generation + review + execution.
	// Phase 14 S4 (#22769): mounted BEFORE the classic /api/test-cases routes —
	// the DOM review route owns the domTarget draft workflow and falls through
	// (next()) for classic cases, so the classic route keeps serving them.
	if (services.testCases && services.runs) {
		// Phase 14 S1 (#22766): append-only audit log for security-sensitive
		// operations on this surface. Postgres sink when the run repository
		// carries a pool (postgres mode); in-memory ring only in local mode —
		// the log itself is fail-closed and never throws into a request.
		const auditPool = services.domSnapshotRepository?.pool ?? null;
		let auditSink = null;
		if (auditPool && services.tenantContext) {
			try {
				const auditRepository = createPostgresAuditRepository({ pool: auditPool, tenantContext: services.tenantContext });
				auditSink = (record) => auditRepository.sink(record);
			} catch { /* fall back to the in-memory ring on wiring failure */ }
		}
		// DAE F1 (#24619): page inventory repository (postgres mode). Best-effort
		// wiring — local mode simply leaves it null and the API answers 501.
		// serviceFactory wires this on the postgres path; this guard is for
		// any postgres-shaped services that arrived WITHOUT it (no overwrite,
		// no duplicate handle).
		if (!services.pageInventoryRepository && services.domSnapshotRepository?.pool && services.tenantContext) {
			try {
				services.pageInventoryRepository = createPostgresPageInventoryRepository({
					pool: services.domSnapshotRepository.pool,
					tenantContext: services.tenantContext
				});
			} catch { services.pageInventoryRepository = null; }
		}
		// DAE F10 (#24687): security tier grants repository — same
		// non-duplicating wiring. serviceFactory wires the postgres path;
		// local mode stays null and the grant API answers 501.
		if (!services.securityGrantRepository && services.domSnapshotRepository?.pool && services.tenantContext) {
			try {
				services.securityGrantRepository = createPostgresSecurityGrantRepository({
					pool: services.domSnapshotRepository.pool,
					tenantContext: services.tenantContext
				});
			} catch { services.securityGrantRepository = null; }
		}
		// DAE F7 (#24626): recording store — same non-duplicating wiring
		// pattern. serviceFactory wires the postgres path; local mode stays
		// null and the API answers 501.
		// DAE Part 14 (#24686): bind REAL resolvers behind the tool registry
		// (#24622 built it resolver-less; every tool honestly reported "no
		// implementation bound"). Each resolver calls an EXISTING function —
		// no new execution paths. The registry is read-only surface for
		// GET /api/tools; selectAndExecute stays internal-only.
		if (!services.toolRegistry) {
			try {
				const { resolvers, availability } = createToolResolvers({
					artifactStore: services.artifacts,
					env: environment
				});
				services.toolRegistry = createToolRegistry({ resolvers, availability, env: environment });
			} catch (error) {
				console.warn('[app] tool resolver wiring failed (registry stays honest):', error?.message);
				services.toolRegistry = createToolRegistry({ env: environment });
			}
		}
		if (!services.recordingRepository && services.domSnapshotRepository?.pool && services.tenantContext) {
			try {
				services.recordingRepository = createPostgresRecordingRepository({
					pool: services.domSnapshotRepository.pool,
					tenantContext: services.tenantContext
				});
			} catch { services.recordingRepository = null; }
		}
		if (!services.planVersionRepository && services.domSnapshotRepository?.pool && services.tenantContext) {
			try {
				services.planVersionRepository = createPostgresPlanVersionRepository({
					pool: services.domSnapshotRepository.pool,
					tenantContext: services.tenantContext
				});
			} catch { services.planVersionRepository = null; }
		}
		// DAE F11 (#24688): unified execution repository — same
		// non-duplicating wiring pattern. serviceFactory wires the postgres
		// path; local mode stays null and the API answers 501.
		if (!services.unifiedExecutionRepository && services.domSnapshotRepository?.pool && services.tenantContext) {
			try {
				services.unifiedExecutionRepository = createPostgresUnifiedExecutionRepository({
					pool: services.domSnapshotRepository.pool,
					tenantContext: services.tenantContext
				});
			} catch { services.unifiedExecutionRepository = null; }
		}
		// DAE F7 (#24626): replay executor reuses the QA engine's browser
		// management (createQaBrowser + one fresh context; never simulated).
		// The page is opened lazily per replay and closed after, so no state
		// leaks between replays and no listener outlives the request.
		if (!services.replayRecording) {
			services.replayRecording = async ({ recording, allowWrites }) => {
				const { createQaBrowser, primaryProfile } = await import('./qa/browser.js');
				const browser = await createQaBrowser({
					session: { id: `replay-${recording.id}`, mode: 'qa', engine: 'chromium', device: 'desktop', targetUrl: recording.site_origin },
					allowWrites: allowWrites === true,
					env: process.env
				});
				try {
					const context = await browser.context({ profile: primaryProfile({ engine: 'chromium', device: 'desktop' }) });
					const page = await context.newPage();
					return await runReplayRecording({
						recording,
						repository: services.recordingRepository,
						page,
						allowWrites: allowWrites === true,
						saveArtifact: async () => null
					});
				} finally {
					await browser.close().catch(() => {});
				}
			};
		}
		const auditLog = createAuditLog({ sink: auditSink, maxRecords: 5000 });
		services.auditLog = auditLog;
		createDomIntelligenceRoutes({
			runs: services.runs,
			testCases: services.testCases,
			artifactStore: services.artifacts ?? null,
			auditLog,
			onError: safeErrorResponse,
		})(app);
	}

	// Safari connection layer (Phase 02 #23528): one shared adapter + logger
	// for the /api/safari routes below. Built with the real process env —
	// default-off (QASE_SAFARI_ENABLED unset) and completely independent of
	// the QA/SQA/Founder browser pipelines; no DB writes, no Chrome change.
	const safariLogger = createSafariLogger({ env: environment });
	services.safariLogger = safariLogger;
	// Phase 14 (#24099): the adapter's session-security guard is built with a
	// runStore-backed audit log so ownership/cap refusals and expiries persist
	// as safari-audit records in production (honest degradation to a null
	// audit backend if the runs store is unavailable — the guard still runs).
	try {
		const runsStore = services.runs?.commit ? services.runs : null;
		const auditBackend = runsStore
			? createSafariAuditLog({ runStore: runsStore, logger: safariLogger })
			: null;
		// The adapter owns its session manager; construct it here so the guard
		// and the adapter share ONE manager instance.
		const sharedSessionManager = createSafariSessionManager({ logger: safariLogger });
		const safariSessionSecurity = createSafariSessionSecurity({
			sessionManager: sharedSessionManager,
			auditLog: auditBackend,
			logger: safariLogger,
		});
		services.safariAdapter = createSafariAdapter({
			env: environment,
			logger: safariLogger,
			sessionManager: sharedSessionManager,
			sessionSecurity: safariSessionSecurity,
		});
	} catch (error) {
		// Honest fallback: adapter without the security guard — Safari is
		// default-off; never block app boot on the hardening layer.
		services.safariAdapter = createSafariAdapter({ env: environment, logger: safariLogger });
	}
	// Phase 14 central orchestration (#24237): production adapter-registry
	// wiring (orchestration/adapterRegistry.js) — registers the
	// safari-webdriver adapter over this REAL Safari layer and the
	// playwright engine adapter; resolution is honest (blocked when the
	// macOS WebDriver endpoint is unconfigured). Async singleton is
	// materialized eagerly so the sync route wiring below can use it.
	services.adapterWiring = createAdapterWiring({
		env: environment,
		logger: safariLogger,
		safariAggregate: services.safariAdapter,
		realAvailabilityProbe: createSafariRealAvailabilityProbe({ env: environment })
	});

	// PHASE 02 (#24437): Edge connection layer — lazy facade with an honest
	// fallback to null (routes then report 503 EDGE_UNAVAILABLE). Default-off
	// via QASE_EDGE_ENABLED; the layer never launches at boot (connect() is
	// the only launch path, role-gated). The shared audit log records
	// role-denials the same way the Safari surface does.
	// Phase 05 (#24482, reviewer WARN 2 fix): pass the runStore so the
	// snapshot storage composes durably (local mode: 'dom-snapshot' /
	// 'dom-snapshot-diff' checkpoints, identical to Safari's names). Without
	// a runStore the facade's snapshotStorage() stays an honest null.
	try {
		services.edgeLayer = createEdgeLayerFacade({
			env: environment,
			runStore: (typeof services.runs?.commit === 'function') ? services.runs : null,
		});
	} catch (error) {
		// Honest degradation: routes report unavailable; app boot never blocked.
		services.edgeLayer = null;
	}

	// Phase 14 P14-6 (#25133): SYNC resource-metric gauges. The Edge facade's
	// status/sessions accessors are async while /metrics render is sync, so
	// these gauges cache the last launch-free observation (refreshed whenever
	// the status route or a layer call runs) instead of fabricating a value.
	// Before the first observation the gauge is absent — honest no-line.
	services.edgeAvailabilityGauge = null;
	services.edgeFailedCleanups = () => {
		// P14-5 cleanup watcher counter when the watcher is armed; honest
		// absence otherwise (never a fabricated zero).
		const counter = services.edgeCleanupWatcher?.failedCleanups?.();
		return typeof counter === 'number' ? counter : undefined;
	};

	// PHASE 03 (#24450): Edge DOM inspection service — bridges the Phase 02
	// layer facade (session manager resolved lazily inside the service) and
	// the Phase 03 core (runDomInspectionForEdge). Same default-off gate as
	// the connection layer: null facade → routes report 503 honestly. The
	// service never launches a browser — it only operates on live sessions,
	// and app construction stays synchronous (lazy resolution).
	try {
		services.edgeDomInspection = services.edgeLayer
			? createEdgeDomInspectionService({
				layer: services.edgeLayer,
				logger: services.logger ?? null,
			})
			: null;
	} catch (error) {
		services.edgeDomInspection = null;
	}

	// PHASE 08 (#24494): Edge interaction run service — composed over the
	// Phase 02 Edge layer facade (real Edge sessions), the shared artifact
	// store (screenshot evidence), and the resolved interaction config.
	// Default-off master gate (QASE_EDGE_INTERACTION_ENABLED) is enforced by
	// the run service honestly (blocked envelope, never fabricated results).
	try {
		services.edgeInteractionRun = services.edgeLayer
			? createEdgeInteractionRunService({
				layer: services.edgeLayer,
				artifactStore: services.artifacts ?? null,
				config: resolveEdgeInteractionConfig(process.env),
				logger: services.logger ?? null,
			})
			: null;
	} catch (error) {
		// Honest degradation: routes report unavailable; app boot never blocked.
		services.edgeInteractionRun = null;
	}

	// Test cases with multi-environment assignment (Phase 4): /api/test-cases.
	if (services.testCases) {
		const testCaseRoutes = createTestCaseRoutes({
			testCases: services.testCases,
			runs: services.runs,
			autogen: services.testCaseAutogen ?? null,
			domTestGen: services.domTestGen ?? null,
			aiTestGeneration: services.aiTestGeneration ?? null,
			onError: safeErrorResponse
		});
		testCaseRoutes(app);
	}

	// Bug reports with BUG-XXXX ids + auto environment association (Phase 6).
	// Phase 14 P14-1 (#25128): mutations gated to owner/admin/developer with
	// security-event audit records; viewer/pilot are read-only.
	if (services.bugs) {
		createBugRoutes({
			bugs: services.bugs,
			auditLog: services.auditLog ?? null,
			authRequired,
			onError: safeErrorResponse
		})(app);
	}

	// DOM Snapshot & Change Detection Engine (Phase 05.5): read-only snapshot
	// history + diff report surface per run. The repository handle carries the
	// postgres persistence methods (listDomSnapshots etc.); in local mode the
	// routes serve the session summary list honestly (payloads unstored → 404).
	createDomSnapshotRoutes({
		services,
		repository: services.domSnapshotRepository ?? null,
		onError: safeErrorResponse
	})(app);

	// CSS & Layout Analysis Engine (Phase 06.7): read-only layout-analysis
	// report blocks per run (same session-scoping contract as the snapshot
	// routes above). Blocks come from the run's stored 'layout-analysis'
	// commits; no blocks → honest empty list, never fabricated.
	createLayoutAnalysisRoutes({
		services,
		onError: safeErrorResponse
	})(app);

	// Accessibility Analysis Engine (Phase 07.D): read-only a11y scan +
	// finding surface per run (same session-scoping contract as the layout
	// routes above). Postgres mode reads migration-053 rows; local mode
	// surfaces what the run stored — no scans → honest empty list.
	createA11yAnalysisRoutes({
		services,
		repository: services.domSnapshotRepository ?? null,
		onError: safeErrorResponse
	})(app);

	// Safari Network & Runtime Validation Engine (Phase 10 Stage 3, #23962):
	// read-only runtime-diagnostics surface per run (same session-scoping
	// contract as the a11y routes above). Postgres mode reads the
	// migration-049 rows through the repository (listRuntimeDiagnostics,
	// previously dormant); local mode surfaces the run's stashed runtime
	// cycles — no cycles → honest empty state, never fabricated.
	createRuntimeDiagnosticsRoutes({
		services,
		repository: services.domSnapshotRepository ?? null,
		onError: safeErrorResponse
	})(app);

	// Phase 10N (#24359): Network & Runtime rerun — re-execute one
	// subcategory or an individual request on a REAL fresh Edge page,
	// recorded as a new monitoring cycle linked to the original issue.
	// Session-owner scoped; read-only browser context (never replays
	// sensitive payloads).
	// Phase 14 P14-1 (#25128): role gate before any browser launch +
	// audited denials (viewer/pilot → 403, no Edge process started).
	createNetworkRuntimeRerunRoutes({
		services,
		auditLog: services.auditLog ?? null,
		authRequired,
		onError: safeErrorResponse
	})(app);

	// PHASE 10N (#24430): Network & Runtime issue status lifecycle —
	// PATCH the findings panel's Fixed/Open/Ignored/Requires Revalidation
	// status onto the session (additive state, queued commit; no new
	// tables). Session-owner scoped; 404 on unknown issue, 422 on a bad
	// status value.
	createNetworkRuntimeIssueStatusRoutes({
		services,
		onError: safeErrorResponse
	})(app);

	// PHASE 09 (#24368/#24369): Edge Dynamic DOM & Animation findings —
	// status lifecycle API (Fixed/Open/Ignored/Requires Revalidation) for
	// the dynamic findings panel. Same additive-session-state contract as
	// the networkRuntime route above: queued commit, no new tables.
	createEdgeDynamicIssueStatusRoutes({
		services,
		onError: safeErrorResponse
	})(app);

	// PHASE 09 (#24369): Edge Dynamic DOM evidence + rerun API — re-executes
	// ONE failed/flagged subcategory test against a real fresh browser
	// (Edge branded binary when the session selected Edge), appends a NEW
	// cycle with rerunOf linkage (original preserved), bounded by a retry
	// cap and refusing passing tests — same contract as the networkRuntime
	// rerun route (Phase 10N #24359).
	// Phase 14 P14-1 (#25128): role gate before any browser launch +
	// audited denials (viewer/pilot → 403, no Edge process started).
	createEdgeDynamicRerunRoutes({
		services,
		auditLog: services.auditLog ?? null,
		authRequired,
		onError: safeErrorResponse
	})(app);

	// DOM execution analytics (Phase 13.4, migration 057): cross-run module
	// aggregates for the existing analytics dashboard + per-run drill-in.
	// Read-only over stored rows; local mode reports unavailability honestly.
	createDomAnalyticsRoutes({
		services,
		repository: services.domSnapshotRepository ?? null,
		onError: safeErrorResponse
	})(app);

	// EDGE DOM Phase Execution Controller track (#24339, Prompt 01): the SAME
	// route factory mounted at /api/dom-phases/edge with the Edge catalog,
	// state, controller and final report, plus the REAL-msedge environment
	// probe (never Chromium substitution). The 14 Edge DOM phases are
	// registered Not Started; executions happen ONLY on explicit request.
	// Registered BEFORE the Safari mount: its static /edge path segment must
	// not be captured by the Safari /:number catch-all route.
	createDomPhaseExecutionRoutes({
		controller: services.edgeDomPhaseController ?? null,
		state: services.edgeDomPhaseState ?? null,
		executions: services.edgeDomPhaseExecutions ?? null,
		catalog: services.edgeDomPhaseCatalog ?? null,
		auditLog: services.auditLog ?? null,
		finalReport: services.edgeDomPhaseFinalReport ?? null,
		onError: safeErrorResponse,
		basePath: '/api/dom-phases/edge',
		environmentProbe: edgeEnvironmentProbe,
		track: 'edge',
	})(app);

	// PROMPT A · O3+O5 (#24972/#24974): Edge DOM central-orchestration engine
	// — shared branded-Edge session manager (launchBrowser = createQaBrowser
	// engine 'edge', the SAME runtime the QA engine uses; never Chromium
	// substitution), module adapters over the Edge module services, the O3
	// execution controller, and the O5 orchestration service facade that
	// persists durable state (postgres repository via serviceFactory) and
	// publishes progress on the EXISTING SSE run bus (services.runs.bus).
	// The engine only launches Edge on an explicit orchestrated start —
	// boot stays synchronous and no browser is launched here. Imports are
	// static (module init), the lazy browser import stays inside the
	// launchBrowser closure.
	try {
		const edgeSessionManager = createEdgeSessionManager({
			launchBrowser: async ({ config } = {}) => {
				const { createQaBrowser, primaryProfile } = await import('./qa/browser.js');
				// config.targetUrl arrives from the O3 controller launch (the
				// run's target). The diagnostics policy needs it up front —
				// without it new URL(undefined) throws and every live
				// orchestration fails as "Invalid URL".
				// P13-3 (#24991, spec step 4): config.channel is the P13-2
				// channel pin threaded from the QA run (service start →
				// controller sessionConfig → session launch). It rides the
				// synthetic session's browserChannel — createQaBrowser →
				// runtimePlan → resolveRunRuntime resolves the pinned channel
				// (validating against the installed registry; undefined =
				// env default 'msedge').
				const browser = await createQaBrowser({
					session: { id: 'edge-orchestration', mode: 'qa', engine: 'edge', device: 'desktop', targetUrl: config?.targetUrl, ...(config?.channel ? { browserChannel: config.channel } : {}) },
					env: process.env,
				});
				return { browser, facts: { profile: primaryProfile({ engine: 'edge', device: 'desktop' }) } };
			},
		});
		const edgeModuleServicesFactory = createEdgeModuleServices({
			services: {
				// The existing application services — the module services
				// reuse them; no new stores, no duplicate modules.
				runs: services.runs ?? null,
				artifacts: services.artifacts ?? null,
				bugs: services.bugs ?? null,
				domTestGen: services.domTestGen ?? null,
				domIntelBugDetection: services.domIntelBugDetection ?? null,
				edgeLayer: services.edgeLayer ?? null,
				edgeInteractionRun: services.edgeInteractionRun ?? null,
			},
			env: environment,
		});
		// PROMPT A · O6 (#24975): EDGE-10/EDGE-11 lifecycle services over the
		// REAL domTestGen + bugDetection seams (staged-for-review generation;
		// Option A review routing), composed ON TOP of the module-services
		// factory — EDGE-01..09 keep the factory implementations; EDGE-10/11
		// use the O6 lifecycle adapters (generated ≠ executed, no auto bugs).
		const edgeLifecycle = createEdgeLifecycleServices({
			environment,
			runStore: services.runs ?? null,
			bugService: services.bugs ?? null,
			artifactStore: services.artifacts ?? null,
			redactor: null, // domTestGen default redaction (qa/redact.js)
			logger: line => console.warn(`[edge-orch-lifecycle] ${line}`),
		});
		const edgeModuleServiceMap = {
			...edgeModuleServicesFactory.services,
			...edgeLifecycle.toAdapterServices(),
		};
		const edgeOrchestrationAdapters = createEdgeModuleAdapters({
			services: edgeModuleServiceMap,
			env: environment,
		});
		const edgeExecutionController = createEdgeExecutionController({
			sessionManager: edgeSessionManager,
			registryEnv: environment,
			adapters: edgeOrchestrationAdapters,
			moduleServices: edgeModuleServiceMap,
		});
		// O6 §12: AI orchestration intelligence on the EXISTING reasoner seam.
		const edgeOrchAI = createEdgeOrchAI({ environment, log: line => console.warn(`[edge-orch-ai] ${line}`) });
		services.edgeOrchestrator = createEdgeOrchestrationService({
			executionController: edgeExecutionController,
			registryEnv: environment,
			repository: services.edgeOrchestrationRepository ?? null,
			eventsBus: services.runs?.bus ? { emit: services.runs.bus.emit.bind(services.runs.bus) } : null,
			auditLog: services.auditLog ?? null,
			orchAI: edgeOrchAI,
		});
		// P13-3 (#24991): expose the ONE orchestrator instance to the QA
		// engine via the run-store handle pattern (priorBugs/testCases ride
		// the same seam — qa/index.js forwards runStore.edgeOrchestrator).
		// Branded-Edge QA runs then drive THIS instance (never a second
		// controller); local/honest-failure modes leave it null.
		if (services.runs) services.runs.edgeOrchestrator = services.edgeOrchestrator;
	} catch (error) {
		// Honest degradation: routes report unavailable; app boot never blocked.
		console.warn('[qase] Edge orchestration engine not wired:', error?.message ?? error);
		services.edgeOrchestrator = null;
	}

	// PROMPT A · O5 (#24974): Edge DOM central orchestration REST surface —
	// start / live state / per-run history / cancel / module rerun /
	// failed-only retry / report / progress events over the orchestration
	// service facade (O3 controller + O2 planner + O5 state store). Real
	// backend controls only; honest 503 when the engine is not wired.
	// Live progress rides the EXISTING SSE run bus (no new transport).
	// MOUNTED AFTER the engine wiring block below — it reads the
	// services.edgeOrchestrator the engine assigns (mount order matters:
	// capturing before assignment would permanently 503 every route).
	{
		const edgeOrchestrationRepository = services.edgeOrchestrationRepository ?? null;
		createEdgeOrchestrationRoutes({
			orchestrator: services.edgeOrchestrator ?? null,
			persistence: edgeOrchestrationRepository,
			// O7 (#24976): the modules route reads the SAME environment the
			// engine plans with — UI gate state can never disagree with the
			// orchestrator's own view of what is enabled.
			registryEnv: environment,
			auditLog: services.auditLog ?? null,
			onError: safeErrorResponse,
		})(app);
	}

	// PROMPT B · Phase 5 (#25019/#25126): Edge E2E validation REST surface —
	// scenario registry, latest full-suite report, readiness classification,
	// and a diagnostic run trigger. In-memory latest-run state (a validation
	// run is a diagnostic action, not user data); 404 honestly before the
	// first run; the run itself executes the real Edge suite (honest Blocked
	// per scenario when the browser gate is off).
	{
		createEdgeE2eValidationRoutes({
			auditLog: services.auditLog ?? null,
			onError: safeErrorResponse,
		})(app);
	}


	// PROMPT C · C2 (#25047): Edge DOM failure investigation REST surface —
	// investigation records (INV-) over the dual-mode store (local JSON /
	// postgres migration 085), 14-status lifecycle guards (no New→Resolved,
	// Verified only after a PASSING revalidation), append-only revalidations,
	// analysis updates, and bulk import from the C1 audit records. Mutations
	// owner/admin/developer; reads include viewer; honest 503 when unwired.
	{
		const investigationRepository = services.edgeInvestigationRepository ?? null;
		const investigationStore = createInvestigationStore({
			repository: investigationRepository,
			localPath: '.qase/edgeInvestigations.json',
			logger: (entry) => console.warn('[edge-investigation]', JSON.stringify(entry)),
		});
		// Test isolation: memory-fixture apps must NOT see the workspace's
		// real cross-browser sweep file (their Report D asserts the honest
		// not-run state). QASE_EDGE_INVESTIGATION_CROSS_BROWSER_PATH points
		// the provider at a test-local path (or a missing one).
		const crossBrowserProvider = createCrossBrowserProvider({
			path: process.env.QASE_EDGE_INVESTIGATION_CROSS_BROWSER_PATH ?? '.qase/edgeInvestigationCrossBrowser.json',
		});
		createEdgeInvestigationRoutes({
			store: investigationStore,
			auditLog: services.auditLog ?? null,
			// C6 (#25051): Report D cross-browser numbers come from the last
			// REAL sweep recorded on disk (— written only when suites
			// actually ran). Missing → null → the
			// report honestly says 'not run in this session'.
			crossBrowserResults: crossBrowserProvider,
			onError: safeErrorResponse,
		})(app);
	}

	// DOM Phase Execution Controller (#23202): centralized Safari DOM phase
	// management — registry, dependency validation, controlled single-phase
	// execution, resume/retry/cancel, append-only execution log, reports.	// Read for owner/admin/developer/viewer; mutations owner/admin/developer
	// (PEC-016); inert for existing QA/SQA/Founder runs.
	createDomPhaseExecutionRoutes({
		controller: services.domPhaseController ?? null,
		state: services.domPhaseState ?? null,
		executions: services.domPhaseExecutions ?? null,
		catalog: services.domPhaseCatalog ?? null,
		auditLog: services.auditLog ?? null,
		finalReport: services.domPhaseFinalReport ?? null,
		onError: safeErrorResponse,
	})(app);

	// Safari connection surface (Phase 02 #23528, Prompt 02 §11): live
	// availability/connect/disconnect/session/health/logs routes for the
	// dedicated Safari WebDriver layer. Role-gated mutations with audited
	// denials (SAF-CON-022); default-off (QASE_SAFARI_ENABLED) — on a Linux
	// host every route reports environment_not_available honestly and the
	// Chrome QA pipelines are untouched. No new DB tables: live state only.
	createSafariConnectionRoutes({
		adapter: services.safariAdapter ?? null,
		logger: services.safariLogger ?? null,
		auditLog: services.auditLog ?? null,
		// Phase 14 central orchestration (#24237): live adapter-registry
		// wiring — exposes which browser adapters are registered on this
		// instance (playwright engine path + safari-webdriver) and the
		// honest real-Safari availability on the status surface.
		orchestration: services.adapterWiring ?? null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 02 (#24437): Edge connection surface — live status/connect/
	// disconnect/session/health/capabilities routes over the composed Edge
	// layer. Role-gated mutations with audit-logged denials; default-off
	// (QASE_EDGE_ENABLED) — the honest status is environment_not_available
	// until enabled, and the Chrome QA pipelines are untouched. No new DB
	// tables: live state only.
	createEdgeConnectionRoutes({
		edgeLayer: services.edgeLayer ?? null,
		auditLog: services.auditLog ?? null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 03 (#24450): Edge DOM inspection surface — run/list/read DOM
	// inspections on LIVE Edge sessions, plus a masked evidence snapshot
	// endpoint. Role-gated mutations (owner/admin/developer), ownership-scoped
	// reads, honest 503 when the Edge layer is disabled, single-flight per
	// session, server-side element capping with pagination metadata. No new
	// DB tables: in-memory ring + artifact snapshots.
	createEdgeDomInspectionRoutes({
		inspectionService: services.edgeDomInspection ?? null,
		artifactStore: services.artifacts ?? null,
		maskSensitive,
		auditLog: services.auditLog ?? null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 04 (#24458): Edge shadow/iframe/navigation inspection surface —
	// POST runs the REAL Phase 04 inspection on a live Phase 02 session
	// (composed layer, no second automation framework); GET returns the
	// latest report or the honest not-executed state. Phase lifecycle
	// (execution, evidence, statuses) stays behind the Phase Execution
	// Controller (/api/dom-phases/edge) — these routes never fabricate.
	createEdgePhase4Routes({
		edgeLayer: services.edgeLayer ?? null,
		auditLog: services.auditLog ?? null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 05 (#24482): Edge DOM snapshot capture + history surface — POST
	// captures a REAL snapshot on a live Phase 02 session via the composed
	// layer (snapshotService #24476 — no duplicate engine); GET returns the
	// latest snapshot summary or the honest not-executed state. Phase
	// lifecycle (execution, evidence, statuses) stays behind the Phase
	// Execution Controller (/api/dom-phases/edge) — these routes never
	// fabricate or claim phase completion.
	createEdgePhase5Routes({
		edgeLayer: services.edgeLayer ?? null,
		auditLog: services.auditLog ?? null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 06 (#24484): Edge CSS & layout analysis surface — POST runs the
	// REAL Phase 06 orchestrator (shared server/layout engine) on a live
	// Phase 02 session; GET surfaces reports with server-side paginated
	// findings, honest 503/404/409, and screenshot evidence from the
	// artifact store. Phase lifecycle stays behind the Phase Execution
	// Controller (/api/dom-phases/edge) — these routes never claim
	// completion.
	createEdgePhase6Routes({
		edgeLayer: services.edgeLayer ?? null,
		artifactStore: services.artifacts ?? null,
		auditLog: services.auditLog ?? null,
		// Phase 06 (#24484, reviewer WARN 2 fix): compose the runStore so the
		// shared layout engine's 'layout-analysis' checkpoint commit is real
		// (same composition the Phase 05 facade received in #24482).
		runStore: (typeof services.runs?.commit === 'function') ? services.runs : null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 07 (#24487): Edge accessibility analysis surface — routes over the
	// Phase 07 orchestrator (SHARED Chrome a11y engine + pure Safari extension
	// checks composed via the Edge layer). Role-gated scans with single-flight
	// 409, honest not-executed GETs, server-side paginated findings with
	// severity/WCAG/category/status/URL/method filters, finding status
	// transitions, per-check recheck, screenshot evidence from the artifact
	// store, and masked evidence snapshots. Scan lifecycle events ride the
	// EXISTING run activity feed (runStore.addActivity → SSE). Phase
	// lifecycle stays behind the Phase Execution Controller (/api/dom-phases/edge).
	createEdgePhase7Routes({
		edgeLayer: services.edgeLayer ?? null,
		artifactStore: services.artifacts ?? null,
		auditLog: services.auditLog ?? null,
		// QA-run real-time progress: the run store's activity feed is the
		// existing SSE channel; the session lookup stays lazy (best-effort
		// progress, never a hard dependency).
		runStore: (typeof services.runs?.addActivity === 'function') ? services.runs : null,
		onError: safeErrorResponse,
	})(app);

	// PHASE 08 (#24494): Edge interaction testing surface — routes over the
	// interaction run service (run execution, category list, bounded report
	// reads). Role-gated mutations with audit-logged denials; the run
	// service enforces the master gate honestly (disabled ⇒ blocked
	// envelope, never fabricated results). The service itself is wired in
	// createApplication's services phase (services.edgeInteractionRun).
	createEdgeInteractionRoutes({
		interactionRunService: services.edgeInteractionRun ?? null,
		auditLog: services.auditLog ?? null,
		onError: safeErrorResponse,
		config: resolveEdgeInteractionConfig(process.env),
	})(app);

	// Phase 14 P14-6 (#25133): read-only Edge OPERATIONAL STATUS for the
	// monitoring surface — launch-free availability verdict, production-config
	// validation, module registry count, evidence-storage writability, and
	// live session occupancy from the Edge layer. Distinct path from the
	// Phase 02 connection-status route (which stays untouched at
	// /api/edge/status). Viewer+ read; never launches a browser; honest
	// degraded-not-unhealthy when Edge is absent and not required
	// (unhealthy only under QASE_EDGE_REQUIRED=true).
	app.get('/api/edge/operational-status', async (request, response) => {
		response.set('Cache-Control', 'no-store');
		if (authRequired && !['owner', 'admin', 'developer', 'viewer', 'pilot'].includes(request.auth?.role)) {
			response.status(403).json({ error: 'QASE_FORBIDDEN_ROLE', detail: 'Edge operational status requires an authenticated viewer-or-higher role.' });
			return;
		}
		try {
			const status = await buildEdgeOperationalStatus({
				edgeLayer: services.edgeLayer ?? null,
				env: process.env,
				moduleCount: () => EDGE_MODULE_IDS.length,
				evidenceStorageWritable: () => {
					// Probe the artifact ROOT writability directly (the
					// store has no status() surface): a real fs check on
					// each call, absent store ⇒ honest unmeasurable.
					const store = services.artifacts ?? null;
					if (!store || typeof store.save !== 'function') return undefined;
					try {
						const artifactRoot = path.resolve(
							process.env.QASE_ARTIFACT_DIR
								|| path.join(process.cwd(), '.qase', 'artifacts')
						);
						fs.mkdirSync(artifactRoot, { recursive: true });
						fs.accessSync(artifactRoot, fs.constants.W_OK);
						return true;
					} catch {
						return false;
					}
				},
			});
			// Refresh the sync /metrics gauge from the launch-free layer fact.
			// index.js owns the process-wide cache (P14-6) — update it when
			// provided, plus the services-local copy.
			services.edgeAvailabilityGauge = status.layer
				? { available: status.layer.browser?.status === 'AVAILABLE', checkedAt: status.checkedAt }
				: null;
			if (typeof options.onEdgeGaugeObservation === 'function') {
				options.onEdgeGaugeObservation(services.edgeAvailabilityGauge);
			}
			response.status(status.status === 'unhealthy' ? 503 : 200).json(status);
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// Safari DOM inspection (Phase 03 #23535): read-only surface over the
	// existing runStore 'dom-inspection' checkpoints (Safari-tagged payloads
	// only — Chrome DOM inspections are never surfaced here). Execution
	// stays behind the Phase Execution Controller (/api/dom-phases), which
	// honestly 409s while the Phase 02 dependency is blocked.
	createSafariInspectionRoutes({
		inspectionStore: createSafariInspectionStore({ runs: services.runs ?? null, logger: services.safariLogger ?? null }),
		onError: safeErrorResponse,
	})(app);

	// Safari DOM Phase 04 (advanced shadow/iframe/navigation inspection
	// #23657): read-only surface over Phase 04 payloads (Safari-tagged with a
	// phase4 section). Execution stays behind the Phase Execution Controller
	// (/api/dom-phases), which honestly 409s while the Phase 02 dependency is
	// blocked; these routes never fabricate data.
	createSafariPhase4Routes({
		inspectionStore: createSafariInspectionStore({ runs: services.runs ?? null, logger: services.safariLogger ?? null }),
		onError: safeErrorResponse,
	})(app);

	// Safari DOM Phase 07 (accessibility analysis #23887): read-only surface
	// over Phase 07 a11y scan payloads (Safari-tagged, phase7 section).
	// Execution stays behind the Phase Execution Controller (/api/dom-phases),
	// which honestly 409s while the Phase 02 dependency is blocked; these
	// routes never fabricate data and never claim tree inspection.
	createSafariA11yRoutes({
		inspectionStore: createSafariInspectionStore({ runs: services.runs ?? null, logger: services.safariLogger ?? null }),
		onError: safeErrorResponse,
	})(app);

	// #23807 (Phase 05): read-only surface over stored Safari DOM snapshots,
	// difference reports, and historical comparisons. Snapshots/diffs are
	// persisted by the Phase 05 execution pipeline (dual-store seams);
	// execution stays behind the Phase Execution Controller, which honestly
	// 409s while Phase 02/04 dependencies are blocked. Empty states are
	// honest — never fabricated. Auth + role-gated owner/admin/developer/viewer.
	createSafariSnapshotRoutes({
		storage: createSafariSnapshotStorage({
			runStore: services.runs ?? null,
			repository: services.domSnapshotRepository ?? null,
			logger: services.safariLogger ?? null,
		}),
		onError: safeErrorResponse,
	})(app);

	// #24036 (Phase 08): read-only surface over stored Safari interaction
	// runs (Safari-tagged interaction-run commits, dual-store seam). Execution
	// stays behind the Phase Execution Controller (/api/dom-phases), which
	// honestly 409s while the Phase 02 dependency is blocked; these routes
	// never fabricate runs and report honest empty/404 states. Auth +
	// role-gated owner/admin/developer/viewer.
	createSafariInteractionRoutes({
		storage: createSafariInteractionStorage({
			runStore: services.runs ?? null,
			repository: services.domSnapshotRepository ?? null,
			logger: services.safariLogger ?? null,
		}),
		onError: safeErrorResponse,
	})(app);

	// #25073 (Phase 1): unified DOM Interaction Testing read-only surface over
	// the dual-store seam (runStore 'interaction-run' commits + postgres
	// migration 086). Execution stays behind run orchestration (Phase 2
	// wiring); these routes never fabricate runs and report honest empty/404
	// states. Auth + role-gated owner/admin/developer/viewer read.
	createInteractionRoutes({
		storage: createInteractionStorage({
			runStore: services.runs ?? null,
			repository: services.domSnapshotRepository ?? null,
			logger: services.safariLogger ?? null,
		}),
		onError: safeErrorResponse,
	})(app);

	// Orchestration execution history (Prompt A §15, O6 #23626): read-only
	// dashboard surface over the central orchestrator's persisted results —
	// every entry is projected from session.domIntelligence (only the
	// orchestrator stamps it), so unstamped runs never appear and the
	// dashboard's empty state is honest. No new tables; auth + role-gated
	// owner/admin/developer/viewer read.
	createOrchestrationApi({
		runs: services.runs ?? null,
		onError: safeErrorResponse
	})(app);


	// Matrix runs — one shared workflow across device/browser profiles
	// (#14633 NI02 Phase 1). The orchestrator binds to the session machinery
	// that lives in this closure (startTurn, resolveEnvironmentForRun).
	if (services.matrix) {
		// Engine follows the browser: firefox → Firefox engine, safari → WebKit,
		// everything else Chromium (the same mapping resolveExecution applies at
		// launch — this is just the session-level default tag).
		// The engine follows the item's browser and platform (server/runRuntime.js):
		// Firefox → Gecko, Safari → WebKit, every iPhone/iPad browser → WebKit.
		const engineForMatrixItem = (item) => engineForEnvironment(item) ?? 'chromium';
		const orchestrator = createMatrixOrchestrator(
			{ runs: services.runs, agent: services.agent, matrix: services.matrix, environments: services.environments },
			{
				// RT2 (#14704): pre-execution health gate — real engine/network/
				// emulation probes; a FAIL blocks the item with the exact reason.
				checkEnvironmentHealth,
				selectAutomaticEnvironment: async run => chooseAutomaticBrowser(services.environments, {
					...options.automaticBrowserOptions,
					health: options.automaticBrowserOptions?.health ?? (env => checkEnvironmentHealth(env, { targetUrl: run.targetUrl }))
				}),
				// Start a real session for the item — the same path
				// POST /api/sessions + message uses, so emulation, runtime gates,
				// findings, and reports behave identically for matrix items.
				startSession: async (matrixRun, item) => {
					// DAE F10 (#24687): resolve tier grants for matrix-launched
					// sessions (best-effort; read failure → tiers stay
					// ungranted and the engine skips honestly, matching the
					// direct QA path).
					let matrixSecurityTierGrants = null;
					if (matrixRun.securityAuthorization?.confirmed && services.securityGrantRepository) {
						try {
							const siteOrigin = (() => { try { return new URL(matrixRun.items?.[0]?.targetUrl ?? matrixRun.targetUrl ?? '').origin; } catch { return null; } })();
							const tiers = {};
							for (const tierId of services.securityGrantRepository.TIERS) {
								const grant = await services.securityGrantRepository.activeGrant({ tier: tierId, ...(siteOrigin ? { siteOrigin } : {}) });
								tiers[tierId] = Boolean(grant);
							}
							matrixSecurityTierGrants = tiers;
						} catch (error) {
							console.warn('[app] matrix security tier grant resolution failed (tiers stay ungranted):', error?.message);
						}
					}
					const environment = await resolveEnvironmentForRun(services, item.environmentId);
					const caseId = item.testCaseId ?? matrixRun.items?.[0]?.testCaseId;
					const matrixCase = caseId ? await services.testCases.get(caseId) : undefined;
					if (caseId && !matrixCase) throw new Error('The selected test case is no longer available.');
					if (matrixCase?.generation && (matrixCase.generation.reviewStatus !== 'Ready for Execution' || matrixCase.generation.stale || matrixCase.generation.requiresWrite)) throw new Error('The selected case needs a current approval for read-only matrix execution.');
					const session = await services.runs.create(
						`${matrixRun.title} — ${item.device} · ${item.browser} ${item.browserVersion}`,
						{
							device: DEFAULT_DEVICE_ID,
							engine: engineForMatrixItem(item),
							ownerUserId: matrixRun.ownerUserId ?? undefined,
							environmentId: environment.envId,
							environmentSnapshot: environment,
							testCaseId: caseId ?? undefined,
							...(matrixCase?.generation ? {testCaseSnapshot:matrixCase, qaExecutionMode:'hybrid'} : {}),
							selectedTests: matrixRun.selectedTests ?? undefined,
							securityAuthorization: matrixRun.securityAuthorization ?? undefined,
							scopeSelection: matrixRun.scopeSelection ?? undefined,
							// PROMPT A §11 (#22953): matrix runs honor the user's
							// per-module DOM Intelligence selection.
							domModuleSelection: matrixRun.domModuleSelection ?? undefined,
							// PHASE 10N (#24353): matrix runs honor the user's
							// Network & Runtime subcategory selection.
							networkRuntimeSelection: matrixRun.networkRuntimeSelection ?? undefined,
							// PHASE 09 (#24366): matrix runs honor the user's
							// Edge Dynamic DOM & Animation subcategory selection.
							edgeDynSelection: matrixRun.edgeDynSelection ?? undefined,
							// UCB-08 (#24467): matrix runs honor the user's
							// Backend & Database Validation subcategory selection.
							backendDbSelection: matrixRun.backendDbSelection ?? undefined,
							// UIC-01 (#24543): matrix runs honor the user's
							// Cross-Page UI Consistency subcategory selection.
							uiConsistencySelection: matrixRun.uiConsistencySelection ?? undefined,
							// UCB-10 (#24469): matrix runs honor the user's
							// explicit API expectations (validated at admission).
							apiExpectations: Array.isArray(matrixRun.apiExpectations) && matrixRun.apiExpectations.length
								? matrixRun.apiExpectations
								: undefined,
							// PHASE 09 (#24367): matrix runs honor the user's
							// run-level Edge Dynamic DOM options (clamped in
							// the session store).
							edgeDynRunOptions: matrixRun.edgeDynRunOptions ?? undefined,
							// #24925: matrix runs honor the user's run-level
							// Network & Runtime options (mode + thresholds,
							// clamped in the session store).
							networkRuntimeRunOptions: matrixRun.networkRuntimeRunOptions ?? undefined,
							// UCB-05 (#24464): matrix runs honor the user's
							// per-run cross-browser fan-out engines.
							crossBrowserEngines: matrixRun.crossBrowserEngines ?? undefined,
							// DAE F10 (#24687, reviewer WARN fix): matrix runs
							// resolve tier grants the same way direct QA runs
							// do — so injection/redirect gating is uniform
							// across launch paths. Only when the classic
							// securityAuthorization gate is confirmed.
							...(matrixRun.securityAuthorization?.confirmed && services.securityGrantRepository && matrixSecurityTierGrants ? { securityTierGrants: matrixSecurityTierGrants } : {}),
							matrixRunId: matrixRun.id
						}
					);
					return session;
				},
				sendTask: async (session, matrixRun, { signal } = {}) => {
					signal?.throwIfAborted();
					// #15043 (B1): QA-start runs carry their own kickoff text
					// (target URL + coverage message); test-case runs send the
					// raw target as before.
					const text = matrixRun.kickoffText ?? matrixRun.targetUrl;
					await services.runs.addMessage(session, { role: 'user', text });
					session.targetUrl = matrixRun.targetUrl;
					await services.runs.commit(session, 'session', { targetUrl: matrixRun.targetUrl });
					signal?.throwIfAborted();
					await services.agent.ensureRuntime(session);
					if (signal?.aborted) throw new Error('Run startup was cancelled before the agent turn began.');
					startTurn(session, { task: text });
				},
				// Pipeline Phase 3 (#15493): authorized auto-answer — resume a
				// paused child with the SAME session and turn machinery the
				// interactive /answer route uses, so policy-covered questions
				// (target permission, scan continuation) don't block an
				// unattended run.
				resumeSession: async (session, answer) => {
					if (!session?.pendingQuestion) return false;
					const text = String(answer ?? '').trim();
					if (!text) return false;
					await services.runs.addMessage(session, { role: 'user', text, kind: 'answer' });
					startTurn(session, { resumeAnswer: text });
					return true;
				},
				// Pipeline Phase 3 (#15493): browser hygiene — close the item's
				// child-session browser after every execution (suspend
				// semantics: the conversation survives; the process does not).
				closeSessionBrowser: async (session) => {
					await services.agent.closeBrowser(session.id, services.runs);
				},
				// #14650 (NI02 Phase 2): per-profile evidence — list the
				// artifacts the session ACTUALLY produced (screenshots/video
				// from the existing Phase-22 store). Empty list = none
				// captured; never fabricated.
				collectArtifacts: async (session) => {
					const list = services.artifacts?.list?.(session.id) ?? [];
					return list.map((meta) => ({
						artifactId: meta.artifactId,
						type: meta.type,
						contentType: meta.contentType,
						bytes: meta.bytes,
						capturedAt: meta.capturedAt,
						label: meta.label ?? null
					}));
				},
				// #14650 (NI02 Phase 2): known-defect fixtures verified per
				// profile — the ENGINE probes the fixture page under the
				// item's emulated context; verdicts record reproduced
				// TRUE/FALSE/NOT_VERIFIED with evidence, never a guess.
				// Note: listDefectFixtures() entries are summary-only (no
				// verify/affects functions) — resolve the FULL fixture by id
				// at verification time, never execute the stripped form.
				resolveEnvironment: (item) => resolveEnvironmentForRun(services, item.environmentId),
				verifyFixtures: listDefectFixtures(),
				runFixtureVerification: ({ fixture, environment }) => {
					const fullFixture = getDefectFixture(fixture?.id);
					if (!fullFixture) {
						return Promise.resolve({
							reproduced: 'NOT_VERIFIED',
							evidence: null,
							error: `Unknown fixture "${fixture?.id}".`,
							expected: 'NOT_VERIFIED'
						});
					}
					const baseUrl = process.env.QASE_PUBLIC_URL?.trim()
						|| `http://127.0.0.1:${Number(process.env.PORT ?? 5173)}`;
					// The full fixture (with its affects predicate) is resolved
					// HERE — the caller only ever sees the serializable summary,
					// so the expectation must be computed on the full object.
					return verifyFixtureAgainstProfile({ fixture: fullFixture, environment, baseUrl })
						.then((verdict) => ({
							...verdict,
							expected: fixtureExpectation(fullFixture, environment)
						}));
				},
			emit: (matrixRunId, payload) => {
				// #14649: matrix events ride the existing SSE run bus keyed by
				// matrix-run id. services.events.publish() re-targets a SESSION
				// aggregate (it stamps updatedAt on its first argument), so we
				// go through the raw run-store bus instead. Fan-out failures
				// must never stall execution — swallow + log.
				try {
					services.runs?.bus?.emit?.(matrixRunId, {
						type: payload.type,
						sessionId: matrixRunId,
						ts: Date.now(),
						...payload
					});
				} catch (error) {
					console.error('[matrix] event emit failed', matrixRunId, error);
				}
			}
		}
		);
		services.matrixOrchestrator = orchestrator;
		const admitSingleRun = createSingleRunAdmission({ matrix: services.matrix, orchestrator });
		// #14633 (NI02 Phase 1): clean up any matrix run a previous container
		// died mid-flight — dangling RUNNING items become ERROR "interrupted".
		orchestrator.resumeRecovery();
		// #15043 (B1): QA-start path — Start QA submits its selected
		// device–browser configurations here; one matrix run, one item per
		// configuration, honest statuses for everything not executable.
		app.post('/api/qa-matrix-runs', async (request, response) => {
			try {
				// Phase 14 P14-1 (#25128): admission parity with POST /api/sessions —
				// browser-launching run creation excludes read-only roles.
				// Same deliberate policy as the session-creation gate: viewers
				// observe results; they do not start runs.
				if (authRequired && !['owner', 'admin', 'developer'].includes(request.auth?.role)) {
					try {
						services.auditLog?.record?.({
							userId: request.auth?.userId ?? null,
							projectId: null,
							category: 'security-event',
							operation: 'qa-matrix-run-create',
							resourceType: 'matrix-run',
							resourceId: null,
							outcome: 'DENIED',
							authorizationDecision: `role=${request.auth?.role ?? 'none'}`,
						});
					} catch { /* audit never breaks the request */ }
					response.status(403).json({ error: 'Starting a QA run is limited to owners, admins, and developers.', code: 'QASE_FORBIDDEN_ROLE' });
					return;
				}
				const body = request.body ?? {};
				const targetUrl = String(body.targetUrl ?? '').trim();
				if (!/^https?:\/\//i.test(targetUrl)) {
					response.status(400).json({ error: 'targetUrl must be an http(s) URL.' });
					return;
				}
				let envIds = Array.isArray(body.configurationEnvIds)
					? body.configurationEnvIds.map(String).filter(Boolean)
					: [];
				// The customer launcher always creates one runnable configuration.
				const isParentRequest = body.kind === 'parent';
				const automatic = body.browserMode === 'automatic' || (!body.browserMode && envIds.length === 0);
				if ((body.browserMode && !['automatic', 'custom'].includes(body.browserMode)) || isParentRequest || body.parentId || body.batchKey || (!automatic && envIds.length !== 1)) {
					response.status(422).json({ error: 'Choose exactly one browser and one device. Multiple configurations and batches are not supported in this launcher.' });
					return;
				}
				if (automatic && (envIds.length || isParentRequest || body.parentId || body.batchKey)) {
					response.status(422).json({ error: 'Automatic browser selection cannot be combined with custom configurations or batches.' });
					return;
				}
				// Validate the QA context exactly as POST /api/sessions does —
				// the same tests/scope/security rules apply to every item.
				let selectedTests;
				let securityAuthorization;
				try {
					selectedTests = validateQaSelectedTests(body.selectedTests);
					securityAuthorization = validateSecurityAuthorization(body.securityAuthorization, selectedTests);
				} catch (error) {
					response.status(422).json({ error: error instanceof Error ? error.message : String(error) });
					return;
				}
				let scopeSelection = null;
				if (body.scopeSelection !== undefined && body.scopeSelection !== null) {
					const { normalizeQaScopeSelection } = await import('../public/qaScopeCatalog.js');
					try {
						scopeSelection = normalizeQaScopeSelection(body.scopeSelection);
					} catch (error) {
						response.status(422).json({ error: error instanceof Error ? error.message : String(error) });
						return;
					}
				}
				let domModuleSelection = null;
				if (body.domModuleSelection !== undefined && body.domModuleSelection !== null) {
						const { normalizeDomModuleSelection } = await import('../public/qaScopeCatalog.js');
					try {
						domModuleSelection = normalizeDomModuleSelection(body.domModuleSelection);
					} catch (error) {
						response.status(422).json({ error: error instanceof Error ? error.message : String(error) });
						return;
					}
				}
				// PHASE 10N (#24353): Network & Runtime subcategory selection.
				let networkRuntimeSelection = null;
				if (body.networkRuntimeSelection !== undefined && body.networkRuntimeSelection !== null) {
					try {
						networkRuntimeSelection = normalizeNetworkRuntimeSelection(body.networkRuntimeSelection);
					} catch (error) {
						response.status(422).json({ error: error instanceof Error ? error.message : String(error) });
						return;
					}
				}
				// UCB-08 (#24467): Backend & Database subcategory selection.
				// Env-gated fail-fast: the 'backend-db' scope category requires
				// QASE_BACKEND_VALIDATION='true' (default off) — an authorized
				// test database is additionally required at execution time and
				// production is hard-refused there.
				let backendDbSelection = null;
				if (body.backendDbSelection !== undefined && body.backendDbSelection !== null) {
					backendDbSelection = normalizeBackendDbSelection(body.backendDbSelection);
				}
				const backendCategorySelected = (Array.isArray(scopeSelection) && scopeSelection.includes(BACKEND_DB_SCOPE_VALUE))
					|| body.backendDbSelection !== undefined;
				if (backendCategorySelected && process.env.QASE_BACKEND_VALIDATION !== 'true') {
					response.status(422).json({ error: 'Backend & Database Validation is not enabled on this deployment (QASE_BACKEND_VALIDATION). Ask the operator to enable it and configure an authorized test database.' });
					return;
				}
				// UIC-01 (#24543): Cross-Page UI Consistency subcategory
				// selection. Env-gated fail-fast: the
				// 'cross-page-consistency' scope category requires
				// QASE_UI_CONSISTENCY_VALIDATION='true' (default off).
				let uiConsistencySelection = null;
				if (body.uiConsistencySelection !== undefined && body.uiConsistencySelection !== null) {
					uiConsistencySelection = normalizeUiConsistencySelection(body.uiConsistencySelection);
				}
				const uiConsistencyCategorySelected = (Array.isArray(scopeSelection) && scopeSelection.includes(UI_CONSISTENCY_SCOPE_VALUE))
					|| body.uiConsistencySelection !== undefined;
				if (uiConsistencyCategorySelected && process.env.QASE_UI_CONSISTENCY_VALIDATION !== 'true') {
					response.status(422).json({ error: 'Cross-Page UI Consistency validation is not enabled on this deployment (QASE_UI_CONSISTENCY_VALIDATION). Ask the operator to enable it before selecting the cross-page-consistency scope.' });
					return;
				}
				// UCB-10 (#24469): explicit API expectations — strict shape
				// validation + honest gating (deployment flag, network-runtime
				// scope, api-response-validation subcategory when narrowed).
				let apiExpectations = null;
				if (body.apiExpectations !== undefined && body.apiExpectations !== null) {
					const { admitApiExpectations } = await import('./qa/apiExpectations.js');
					const admission = admitApiExpectations({
						expectations: body.apiExpectations,
						env: process.env,
						scopeSelected: Array.isArray(scopeSelection) && scopeSelection.includes(NETWORK_RUNTIME_SCOPE_VALUE),
						subcategorySelection: networkRuntimeSelection,
					});
					if (!admission.ok) {
						response.status(422).json({ error: admission.error });
						return;
					}
					apiExpectations = Array.isArray(body.apiExpectations) && body.apiExpectations.length ? body.apiExpectations : null;
				}
				// PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory
				// selection. Edge-gated fail-fast: a non-empty selection with a
				// non-Edge environment is refused honestly, BEFORE a session
				// exists (the category is named for the Edge browser).
				let edgeDynSelection = null;
				// PHASE 09 (#24367): run-level options passthrough (object
				// shape only — values are clamped in the store/runner).
				let edgeDynRunOptions = null;
				if (body.edgeDynRunOptions !== undefined && body.edgeDynRunOptions !== null) {
					if (typeof body.edgeDynRunOptions !== 'object' || Array.isArray(body.edgeDynRunOptions)) {
						response.status(422).json({ error: 'Edge Dynamic DOM options must be an object.' });
						return;
					}
					edgeDynRunOptions = body.edgeDynRunOptions;
				}
				// #24925: Network & Runtime run-level options (object shape
				// only — values clamped by the store/engine, mode validated
				// by normalizeExecutionRequest).
				let networkRuntimeRunOptions = null;
				if (body.networkRuntimeRunOptions !== undefined && body.networkRuntimeRunOptions !== null) {
					if (typeof body.networkRuntimeRunOptions !== 'object' || Array.isArray(body.networkRuntimeRunOptions)) {
						response.status(422).json({ error: 'Network & Runtime run options must be an object.' });
						return;
					}
					networkRuntimeRunOptions = body.networkRuntimeRunOptions;
				}
				if (body.edgeDynSelection !== undefined && body.edgeDynSelection !== null) {
					edgeDynSelection = normalizeEdgeDynSelection(body.edgeDynSelection);
					if (edgeDynSelection) {
						const { validateEdgeDynEnvironment } = await import('./edgeDyn/scope.js');
						// Validate against every requested configuration's real
						// environment snapshot (automatic mode resolves after
						// admission; its choice is checked again below in
						// launchSingle — Edge-gated category refuses there too).
						const snapshots = [];
						for (const envId of envIds) {
							try {
								const environment = await resolveEnvironmentForRun(services, envId);
								if (environment) snapshots.push(environment);
							} catch {
								// Unknown envIds are NOT rejected here — the matrix
								// service owns that validation (same as scope).
							}
						}
						const gate = snapshots.length
							? snapshots.map(snapshot => validateEdgeDynEnvironment({ environmentSnapshot: snapshot }))
								.find(result => !result.ok)
							: { ok: true };
						if (gate && !gate.ok) {
							response.status(422).json({ error: gate.error });
							return;
						}
					}
				}
				// UCB-05 (#24464): per-run cross-browser fan-out engines (same
				// validation contract as /api/sessions: honest 422 on junk,
				// normalized + deduped + capped; empty/absent = env default).
				let crossBrowserEngines = null;
				if (body.crossBrowserEngines !== undefined && body.crossBrowserEngines !== null) {
					const { normalizeCrossBrowserEngines, isLauncherFanoutEngine } = await import('../public/crossBrowserLaunch.js');
					if (!Array.isArray(body.crossBrowserEngines) || body.crossBrowserEngines.some(id => !isLauncherFanoutEngine(id))) {
						response.status(422).json({ error: 'Cross-browser engines must be an array of chromium, firefox, webkit, or edge values.' });
						return;
					}
					crossBrowserEngines = normalizeCrossBrowserEngines(body.crossBrowserEngines);
					if (crossBrowserEngines.length === 0) crossBrowserEngines = null;
				}
				const launchSingle = async () => {
					// Unknown envIds are NOT rejected here — the matrix service
					let browserSelection = null;
					let chosen;
					if (automatic) {
						try {
							// Browser processes may only launch after scheduler admission.
							chosen = await chooseAutomaticBrowser(services.environments, { ...options.automaticBrowserOptions, probe: false });
							envIds = [chosen.environment.envId];
							browserSelection = chosen.selection;
						} catch (error) {
							if (error.code !== 'AUTOMATIC_BROWSER_UNAVAILABLE') throw error;
							return { status: 503, body: { error: error.message } };
						}
						// #24366: automatic browser choice is Edge-gated too —
						// an Edge-only category must not silently run on the
						// automatic non-Edge default.
						if (edgeDynSelection) {
							const { validateEdgeDynEnvironment } = await import('./edgeDyn/scope.js');
							const gate = validateEdgeDynEnvironment({ environmentSnapshot: chosen?.environment ?? null });
							if (!gate.ok) return { status: 422, body: { error: gate.error } };
						}
					}
					if (!orchestrator.canStartImmediately()) return { status: 503, body: { code: 'QA_CAPACITY_BUSY', error: 'The test service is busy. No run was queued. Please try again shortly.' } };
					const record = await services.matrix.create({
						browserSelection,
						title: String(body.title ?? `QA run — ${targetUrl}`).slice(0, 120),
						targetUrl,
						testCaseId: body.testCaseId,
						configurationEnvIds: envIds,
						kickoffText: body.kickoffText,
						selectedTests,
						securityAuthorization,
						scopeSelection,
						domModuleSelection,
						networkRuntimeSelection,
						edgeDynSelection,
					backendDbSelection,
					uiConsistencySelection,
					edgeDynRunOptions,
					networkRuntimeRunOptions,
					crossBrowserEngines,
					apiExpectations
				}, { ownerUserId: request.auth?.userId ?? null, role:request.auth?.role });
					const started = orchestrator.start(record.id);
					if (!started.ok) {
						return { status: 409, body: { error: started.error } };
					}
					return { status: 201, body: await services.matrix.get(record.id) };
				};
				const result = await admitSingleRun(request.auth?.userId ?? null, launchSingle);
				if (result && !response.headersSent) {
					if (result.status === 503 || result.status === 409) response.set('Retry-After', '15');
					response.status(result.status).json(result.body);
				}
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
		createMatrixRoutes({
			matrix: services.matrix,
			orchestrator,
			bugs: services.bugs,
			onError: safeErrorResponse,
			// Pipeline Phase 5 (#15500): matrix SSE transport — the results
			// board subscribes for push updates on /api/matrix-runs/:id/events.
			events: services.events,
			loadSession: async id => (await services.runs.get(id)) ?? null
		})(app);
	}

	// DAE F11 (#24688): unified QA/SQA/Founder execution routes.
	{
		createUnifiedExecutionRoutes({
			services: { ...services, probeTargetReachability: options.probeTargetReachability ?? probeTargetReachability },
			safeErrorResponse,
			environment
		})(app);
	}

	// Coverage dashboard aggregation (Phase 7): cases × environments × runs.
	if (services.coverage) {
		app.get('/api/coverage', async (request, response) => {
			try {
				const payload = await services.coverage.snapshot();
				// Read-your-write matters for the dashboard (a run just finished
				// must appear immediately), so never cache the snapshot.
				response.set('Cache-Control', 'no-store');
				response.json(payload);
			} catch (error) {
				safeErrorResponse(request, response, error);
			}
		});
	}

	app.get('/api/environments', async (request, response) => {
		try {
			const query = request.query;
			const limit = query.limit === undefined ? undefined : Number(query.limit);
			if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 80000)) {
				response.status(400).json({ error: 'limit must be an integer from 1 through 80000.' });
				return;
			}
			const offset = query.offset === undefined ? undefined : Number(query.offset);
			if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) {
				response.status(400).json({ error: 'offset must be a non-negative integer.' });
				return;
			}
			const rows = await services.environments.list(query);
			const total = (await services.environments.facets(query)).total;
			// Read-your-write matters for the admin UI (edit → refresh must show
			// the new value), so the environment list is never cached.
			response.set('Cache-Control', 'no-store');
			response.json({ total, count: rows.length, environments: rows });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// Facet counts per filter dimension for the admin UI dropdowns.
	app.get('/api/environments/facets', async (request, response) => {
		try {
			response.set('Cache-Control', 'no-store');
			response.json(await services.environments.facets(request.query));
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// Browser availability per platform, including why unavailable browsers
	// (Brave, DuckDuckGo, Firefox-on-iOS) are excluded from the matrix.
	// #14632: short cache — verdicts recompute per call server-side and must
	// not survive a provider-credential change on the client for long.
	app.get('/api/environments/availability', (_request, response) => {
		response.set('Cache-Control', 'private, max-age=30');
		response.json(services.environments.availability());
	});

	// #14648: read-only catalog metadata — version, registered
	// providers with connected/rowCount, generatedAt (incl. live browser
	// support report). No secrets, ever. Registered earlier (before the
	// /api/catalog/:entity wildcard) when the device catalog is attached.
	app.get('/api/catalog/meta', async (request, response) => {
		try {
			const { catalogProviderMeta } = await import('./catalogProviderRegistry.js');
			response.set('Cache-Control', 'no-store');
			response.json(await catalogProviderMeta());
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// #14275 (Phase 2): admin-gated manual catalog refresh — re-fetches
	// provider overlays (provider rows only; builtin rows are untouchable).
	app.post('/api/catalog/refresh', async (request, response) => {
		try {
			const identity = request.auth;
			const isAdmin = !identity?.role || ['owner', 'admin'].includes(identity.role);
			if (!isAdmin) {
				response.status(403).json({ error: 'Catalog refresh requires an admin session.' });
				return;
			}
			const result = await services.environments.refreshCatalog();
			response.json(result);
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// Bulk environment operations (Phase 3 device matrix UI). Mounted BEFORE
	// /api/environments/:envId so the literal "bulk" segment isn't treated as an id.
	app.post('/api/environments/bulk', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'environment-bulk-create', null)) return;
			const body = request.body ?? {};
			const result = await services.environments.bulkCreate(body.combinations ?? []);
			response.status(201).json(result);
		} catch (error) {
			if (error?.code === 'QASE_ENVIRONMENT_INVALID') {
				response.status(422).json({ error: error.message });
				return;
			}
			safeErrorResponse(request, response, error);
		}
	});

	app.post('/api/environments/bulk-toggle', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'environment-bulk-toggle', null)) return;
			const body = request.body ?? {};
			if (!Array.isArray(body.envIds)) {
				response.status(400).json({ error: 'envIds must be an array.' });
				return;
			}
			if (body.envIds.length > 1000) {
				response.status(400).json({ error: 'envIds is limited to 1000 entries per request.' });
				return;
			}
			const active = body.active !== false;
			const result = await services.environments.bulkToggleActive(body.envIds, active);
			response.json(result);
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.get('/api/environments/:envId', async (request, response) => {
		try {
			const environment_ = await services.environments.get(request.params.envId);
			if (!environment_) {
				response.status(404).json({ error: 'Unknown environment.' });
				return;
			}
			response.set('Cache-Control', 'private, max-age=60');
			response.json(environment_);
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.post('/api/environments', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'environment-create', null)) return;
			const created = await services.environments.create(request.body ?? {});
			response.status(201).json(created);
		} catch (error) {
			if (error?.code === 'QASE_ENVIRONMENT_INVALID') {
				response.status(422).json({ error: error.message });
				return;
			}
			if (error?.code === 'QASE_ENVIRONMENT_CONFLICT') {
				response.status(409).json({ error: error.message, envId: error.envId });
				return;
			}
			safeErrorResponse(request, response, error);
		}
	});

	app.patch('/api/environments/:envId', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'environment-update', request.params.envId)) return;
			const patch = request.body ?? {};
			if (typeof patch.active !== 'boolean' && patch.active !== undefined) {
				response.status(400).json({ error: 'active must be a boolean.' });
				return;
			}
			if (patch.executionProvider !== undefined && !['local', 'browserstack'].includes(patch.executionProvider)) {
				response.status(400).json({ error: 'executionProvider must be "environment" or "local".' });
				return;
			}
			if (patch.executionLevelRequested !== undefined && patch.executionLevelRequested !== null
				&& !['REAL_DEVICE', 'VIRTUAL_DEVICE', 'SIMULATED'].includes(patch.executionLevelRequested)) {
				response.status(400).json({ error: 'executionLevelRequested must be REAL_DEVICE, VIRTUAL_DEVICE or SIMULATED.' });
				return;
			}
			if (patch.orientation !== undefined && patch.orientation !== null && !['portrait', 'landscape'].includes(patch.orientation)) {
				response.status(400).json({ error: 'orientation must be "portrait" or "landscape".' });
				return;
			}
			if (patch.description !== undefined && patch.description !== null && typeof patch.description !== 'string') {
				response.status(400).json({ error: 'description must be a string.' });
				return;
			}
			const updated = await services.environments.update(request.params.envId, patch);
			if (!updated) {
				response.status(404).json({ error: 'Unknown environment.' });
				return;
			}
			response.json(updated);
		} catch (error) {
			// Phase 20 scenario validation errors are user input errors, not 500s.
			if (error?.code === 'QASE_ENVIRONMENT_INVALID') {
				response.status(422).json({ error: error.message });
				return;
			}
			safeErrorResponse(request, response, error);
		}
	});

	// Delete a saved environment (Phase 10 drawer). Test cases / runs keep their
	// envId references; history is never rewritten.
	app.delete('/api/environments/:envId', async (request, response) => {
		try {
			if (!requireDeveloperPlusGuarded(request, response, 'environment-delete', request.params.envId)) return;
			const deleted = await services.environments.remove(request.params.envId);
			if (!deleted) {
				response.status(404).json({ error: 'Unknown environment.' });
				return;
			}
			response.json({ deleted: true, envId: request.params.envId });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.get('/api/engines', async (_request, response) => {
		response.json({
			default: 'chromium',
			engines: await engineRegistryResolved()
		});
	});

	app.get('/api/sessions', async (request, response) => {
		const limit = request.query.limit === undefined ? 100 : Number(request.query.limit);
		if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
			response.status(400).json({ error: 'limit must be an integer from 1 through 100.' });
			return;
		}
		response.json(await services.runs.list({ limit }));
	});

	// Test Execution Timer analytics. Computed server-side from stored run
	// timestamps; falls back to an empty aggregate when the repository does
	// not support analytics (in-memory store).
	app.get('/api/analytics/durations', async (request, response) => {
		const targetUrl = typeof request.query.targetUrl === 'string' && request.query.targetUrl.trim() !== ''
			? request.query.targetUrl.trim()
			: undefined;
		if (typeof services.runs.durationAnalytics !== 'function') {
			response.json({ runCount: 0, byTarget: [] });
			return;
		}
		response.json(await services.runs.durationAnalytics({ targetUrl }));
	});

	app.get('/api/analytics/targets/durations', async (request, response) => {
		const targetUrl = typeof request.query.targetUrl === 'string' ? request.query.targetUrl.trim() : '';
		if (targetUrl === '') {
			response.status(400).json({ error: 'targetUrl query parameter is required.' });
			return;
		}
		if (typeof services.runs.targetDurationHistory !== 'function') {
			response.json([]);
			return;
		}
		response.json(await services.runs.targetDurationHistory(targetUrl));
	});

	// DAE F2 (#24620): MEASURED latency report — p50/p95/p99 per /api route
	// with honest met/missed verdicts vs the 300ms lightweight target. Values
	// come from the instrumentation middleware's actual measurements; routes
	// with no samples are listed as unmeasured, never claimed as met.
	app.get('/api/metrics/latency', (request, response) => {
		try {
			const tracker = services.latencyTracker;
			if (!tracker || typeof tracker.report !== 'function') {
				response.status(501).json({ error: 'Latency instrumentation is not available in this deployment.' });
				return;
			}
			const report = tracker.report();
			response.json({
				...report,
				scope: 'QASE /api/* endpoints only — target-site latency is reported separately in run diagnostics.',
				measuredAt: new Date().toISOString()
			});
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// DAE F1 (#24619): persistent page inventory — cumulative discovered vs
	// tested pages per site. Postgres mode serves the durable rows; local
	// mode answers honestly that the inventory is unavailable (no fake data).
	// Coverage is honest by construction: summarize() never reports complete
	// while eligible (untested/discovered/failed) pages remain.
	app.get('/api/projects/:id/page-inventory', async (request, response) => {
		try {
			const repository = services.pageInventoryRepository;
			if (!repository) {
				response.status(501).json({ error: 'Page inventory persistence is not available in this deployment mode (Postgres required).' });
				return;
			}
			// The repository is bound to the trusted tenant context (org+project).
			// A :id that disagrees with the configured project is rejected rather
			// than silently ignored — the caller asked for a different project's data.
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) {
				response.status(403).json({ error: 'Page inventory is scoped to the deployment project; this project id is not accessible.' });
				return;
			}
			const limit = Number(request.query.limit);
			const siteOrigin = typeof request.query.siteOrigin === 'string' && request.query.siteOrigin.trim() !== ''
				? request.query.siteOrigin.trim()
				: null;
			const status = typeof request.query.status === 'string' && request.query.status.trim() !== ''
				? request.query.status.trim()
				: null;
			const category = typeof request.query.category === 'string' && request.query.category.trim() !== ''
				? request.query.category.trim()
				: null;
			const rows = await repository.list({
				siteOrigin,
				status,
				category,
				limit: request.query.limit !== undefined && Number.isFinite(limit) && limit >= 1 && Number.isInteger(limit) ? limit : 200
			});
			const records = rows ?? [];
			response.json({
				projectId: request.params.id,
				siteOrigin,
				summary: summarizeInventory(records),
				// The honest untested queue: eligible pages awaiting a run
				// (untested + discovered + failed), oldest discovery first.
				untestedQueue: records.filter(record => ['untested', 'discovered', 'failed'].includes(record.status)),
				records
			});
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// DAE F10 (#24687): security tier grant API — the auditable authorization
	// layer above the classic securityAuthorization gate. Approvals and
	// revocations are append-only history; the active grant answers GET.
	// Tenant-scoped like page-inventory/recordings; 501 in local mode.
	app.get('/api/projects/:id/security-grants', async (request, response) => {
		try {
			const repository = services.securityGrantRepository;
			if (!repository) { response.status(501).json({ error: 'Security tier grants are not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Security grants are scoped to the deployment project; this project id is not accessible.' }); return; }
			const tier = typeof request.query.tier === 'string' && request.query.tier.trim() !== '' ? request.query.tier.trim() : null;
			const limit = Number(request.query.limit);
			const history = await repository.history({ tier, limit: Number.isFinite(limit) && limit >= 1 ? limit : 100 });
			// #24687 reviewer round 2: redact account identifiers from the
			// AUDIT TRAIL too — history rows would otherwise carry the raw
			// accountA/accountB names. Only configured-flags are exposed,
			// matching the effective view.
			const redactedHistory = history.map(row => ({ ...row, accountA: undefined, accountB: undefined, accounts: row.tier === 'restricted' ? { accountAConfigured: Boolean(row.accountA), accountBConfigured: Boolean(row.accountB) } : undefined }));
			// Effective active grants per tier for this project.
			const effective = {};
			for (const tierId of repository.TIERS) {
				const grant = await repository.activeGrant({ tier: tierId });
				effective[tierId] = grant ? { approvedBy: grant.approvedBy, approvedAt: grant.approvedAt, siteOrigin: grant.siteOrigin,
					// #24687 reviewer WARN fix: account identifiers are sensitive
					// (named test accounts) — report only whether each slot is
					// configured, never the identifiers themselves.
					accounts: tierId === 'restricted' ? { accountAConfigured: Boolean(grant.accountA), accountBConfigured: Boolean(grant.accountB) } : undefined } : null;
			}
			response.json({ projectId: request.params.id, effective, history: redactedHistory });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});
	app.post('/api/projects/:id/security-grants', async (request, response) => {
		try {
			// Phase 14 P14-1 (#25128): privilege-escalation adjacent — approving
			// a security tier requires developer+ (viewer/pilot → 403, audited).
			// Runs BEFORE the repository check so the gate is effective in
			// local mode too (501 must never mask a denial).
			if (!requireDeveloperPlusGuarded(request, response, 'security-grant-approve', request.params.id)) return;
			const repository = services.securityGrantRepository;
			if (!repository) { response.status(501).json({ error: 'Security tier grants are not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Security grants are scoped to the deployment project; this project id is not accessible.' }); return; }
			const body = request.body ?? {};
			// The approver identity is the AUTHENTICATED caller, never a body field.
			const approver = request.auth?.email ?? request.auth?.userId;
			if (!approver) { response.status(401).json({ error: 'Authentication required to approve a security tier.' }); return; }
			const tier = String(body.tier ?? '');
			if (!repository.TIERS.includes(tier)) { response.status(422).json({ error: 'tier must be passive, active or restricted.' }); return; }
			let siteOrigin = '*';
			if (body.siteOrigin !== undefined && body.siteOrigin !== null) {
				const raw = String(body.siteOrigin).trim();
				if (raw !== '*') {
					try { siteOrigin = new URL(raw).origin; } catch { response.status(422).json({ error: 'siteOrigin must be a valid origin or "*". ' }); return; }
				}
			}
			const grant = await repository.approve({
				tier,
				siteOrigin,
				approvedBy: String(approver),
				notes: typeof body.notes === 'string' ? body.notes : null,
				// #24687 reviewer WARN fix: pass account fields through only
				// when they are non-empty strings; anything else (object,
				// number, blank) becomes null so the repository's
				// two-named-accounts validation rejects it → 422 below.
				accountA: body.accountA === undefined || body.accountA === null ? undefined : (typeof body.accountA === 'string' && body.accountA.trim() !== '' ? body.accountA : null),
				accountB: body.accountB === undefined || body.accountB === null ? undefined : (typeof body.accountB === 'string' && body.accountB.trim() !== '' ? body.accountB : null)
			}).catch((error) => {
				if (error instanceof TypeError) { const thrown = new PublicInputError(error.message); thrown.status = 422; throw thrown; }
				throw error;
			});
			response.status(201).json({ grant });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});
	app.post('/api/projects/:id/security-grants/revoke', async (request, response) => {
		try {
			// Phase 14 P14-1 (#25128): developer+ gate, mirroring the approve route
			// (before the repository check).
			if (!requireDeveloperPlusGuarded(request, response, 'security-grant-revoke', request.params.id)) return;
			const repository = services.securityGrantRepository;
			if (!repository) { response.status(501).json({ error: 'Security tier grants are not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Security grants are scoped to the deployment project; this project id is not accessible.' }); return; }
			const body = request.body ?? {};
			const revoker = request.auth?.email ?? request.auth?.userId;
			if (!revoker) { response.status(401).json({ error: 'Authentication required to revoke a security tier.' }); return; }
			const tier = String(body.tier ?? '');
			if (!repository.TIERS.includes(tier)) { response.status(422).json({ error: 'tier must be passive, active or restricted.' }); return; }
			let siteOrigin = '*';
			if (body.siteOrigin !== undefined && body.siteOrigin !== null && String(body.siteOrigin).trim() !== '*') {
				try { siteOrigin = new URL(String(body.siteOrigin).trim()).origin; } catch { response.status(422).json({ error: 'siteOrigin must be a valid origin or "*". ' }); return; }
			}
			const revoked = await repository.revoke({ tier, siteOrigin, revokedBy: String(revoker) });
			if (!revoked) { response.status(404).json({ error: `No active ${tier} grant to revoke.` }); return; }
			response.json({ revoked });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});
	app.get('/api/projects/:id/recordings', async (request, response) => {
		try {
			const repository = services.recordingRepository;
			if (!repository) { response.status(501).json({ error: 'Recording persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Recordings are scoped to the deployment project; this project id is not accessible.' }); return; }
			const limit = Number(request.query.limit);
			const siteOrigin = typeof request.query.siteOrigin === 'string' && request.query.siteOrigin.trim() !== '' ? request.query.siteOrigin.trim() : null;
			const records = await repository.listRecordings({ siteOrigin, limit: Number.isFinite(limit) && limit >= 1 && Number.isInteger(limit) ? limit : 100 });
			response.json({ projectId: request.params.id, siteOrigin, records });
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	app.post('/api/projects/:id/recordings', async (request, response) => {
		try {
			const repository = services.recordingRepository;
			if (!repository) { response.status(501).json({ error: 'Recording persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Recordings are scoped to the deployment project; this project id is not accessible.' }); return; }
			const { siteOrigin, label, steps, engine, device, testPlanVersion, evidenceRefs, sourceRunId } = request.body ?? {};
			const validation = validateSteps(steps);
			if (!siteOrigin || !label || !validation.ok) { response.status(400).json({ error: `siteOrigin, label and valid steps are required${validation.error ? `: ${validation.error}` : ''}.` }); return; }
			const record = await repository.createRecording({ siteOrigin, label, steps, engine, device, testPlanVersion, evidenceRefs, sourceRunId });
			response.status(201).json({ recording: record });
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	app.get('/api/projects/:id/recordings/:recordingId', async (request, response) => {
		try {
			const repository = services.recordingRepository;
			if (!repository) { response.status(501).json({ error: 'Recording persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Recordings are scoped to the deployment project; this project id is not accessible.' }); return; }
			const recording = await repository.getRecording(request.params.recordingId);
			if (!recording) { response.status(404).json({ error: 'Recording not found.' }); return; }
			const history = await repository.getRecordingHistory({ siteOrigin: recording.site_origin, label: recording.label });
			const executions = await repository.listExecutions(recording.id);
			response.json({ recording, history, executions });
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	app.post('/api/projects/:id/recordings/:recordingId/replay', async (request, response) => {
		try {
			const repository = services.recordingRepository;
			if (!repository) { response.status(501).json({ error: 'Recording persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'Recordings are scoped to the deployment project; this project id is not accessible.' }); return; }
			const recording = await repository.getRecording(request.params.recordingId);
			if (!recording) { response.status(404).json({ error: 'Recording not found.' }); return; }
			const { allowWrites = false } = request.body ?? {};
			// Replay runs a REAL browser fragment against the recorded site —
			// delegated to the QA engine's browser management (never simulated).
			const result = await services.replayRecording?.({ recording, allowWrites: allowWrites === true });
			if (!result) { response.status(501).json({ error: 'Replay execution is not available in this deployment mode.' }); return; }
			response.json(result);
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	// DAE Part 17 (#24689): versioned AI test plan store — read-only routes.
	// The engine writes immutable snapshots; this surface lists and reads
	// them. Local mode (no Postgres) answers 501, never simulated plans.
	app.get('/api/projects/:id/plan-versions', async (request, response) => {
		try {
			const repository = services.planVersionRepository;
			if (!repository) { response.status(501).json({ error: 'AI test plan persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'AI test plans are scoped to the deployment project; this project id is not accessible.' }); return; }
			const limit = Number(request.query.limit);
			const siteOrigin = typeof request.query.siteOrigin === 'string' && request.query.siteOrigin.trim() !== '' ? request.query.siteOrigin.trim() : null;
			if (request.query.limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 500 || !Number.isInteger(limit))) {
				response.status(400).json({ error: 'limit must be an integer from 1 through 500.' }); return;
			}
			const records = await repository.listPlanVersions({ siteOrigin, limit: Number.isFinite(limit) && limit >= 1 && Number.isInteger(limit) ? limit : 100 });
			response.json({ projectId: request.params.id, siteOrigin, records });
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	app.get('/api/projects/:id/plan-versions/:versionId', async (request, response) => {
		try {
			const repository = services.planVersionRepository;
			if (!repository) { response.status(501).json({ error: 'AI test plan persistence is not available in this deployment mode (Postgres required).' }); return; }
			const configuredProjectId = services.tenantContext?.projectId;
			if (configuredProjectId && request.params.id !== String(configuredProjectId)) { response.status(403).json({ error: 'AI test plans are scoped to the deployment project; this project id is not accessible.' }); return; }
			const version = await repository.getPlanVersion(request.params.versionId);
			if (!version) { response.status(404).json({ error: 'AI test plan version not found.' }); return; }
			const history = await repository.getPlanVersionHistory({ siteOrigin: version.site_origin, sourceRunId: version.source_run_id });
			response.json({ version, history });
		} catch (error) { safeErrorResponse(request, response, error); }
	});

	// UCB-11 (#24470): trends over the unified 8-status vocabulary. Derived
	// on read from /api/sessions-shaped rows — no new store method, no
	// persistence. Days with zero runs are omitted (never fabricated).
	app.get('/api/analytics/trends', async (request, response) => {		try {
			const days = Number(request.query.days);
			if (request.query.days !== undefined && (!Number.isFinite(days) || days < 1 || days > MAX_DAYS || !Number.isInteger(days))) {
				response.status(400).json({ error: `days must be an integer from 1 through ${MAX_DAYS}.` });
				return;
			}
			// Same owner-scoped listing as /api/sessions (list() applies the
			// request actor via currentRequestActor in the postgres path and
			// ownerUserId scoping in the local path).
			const runs = await services.runs.list({ limit: 100 });
			response.json(buildTrendModel(runs ?? [], { days: Number.isFinite(days) ? days : undefined }));
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	/* ── User feedback on test runs ───────────────────────────── */

	/** Public base URL used in Telegram message deep links back to the run report. */
	const telegramQaseUrl = (() => {
		const raw = String(environment.QASE_PUBLIC_URL ?? '').trim();
		return raw === '' ? undefined : raw;
	})();
	/** How long POST /api/feedback may WAIT for the Telegram dispatch result. */
	const telegramResultTimeoutMs = (() => {
		const parsed = Number(environment.QASE_TELEGRAM_RESULT_TIMEOUT_MS);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : 10_000;
	})();

	/** Response projection of a notification record — sanitized, no replay data. */
	function telegramProjection(notification) {
		const status = notification?.status;
		const message = status === 'FAILED'
			? 'Feedback saved, but the Telegram notification failed.'
			: status === 'PENDING' || status === 'SENDING'
				? 'Feedback saved, but the Telegram notification result is pending.'
				: undefined;
		return {
			status,
			...(message ? { message } : {}),
			recipients: (notification?.recipients ?? []).map(recipient => ({
				chatId: recipient.chatId,
				state: recipient.state,
				attempts: recipient.attempts,
				...(recipient.messageId ? { messageId: recipient.messageId } : {}),
				...(recipient.errorCode ? { errorCode: recipient.errorCode } : {}),
				...(recipient.lastError ? { lastError: recipient.lastError } : {})
			}))
		};
	}

	const feedbackService = response => {
		if (!services.feedback) {
			response.status(501).json({ error: 'Feedback is not available on this instance.' });
			return undefined;
		}
		return services.feedback;
	};

	function requireFeedbackAdmin(request, response) {
		if (request.auth?.role && !['owner', 'admin'].includes(request.auth.role)) {
			response.status(403).json({ error: 'Feedback review requires an owner or administrator.' });
			return false;
		}
		return true;
	}

	/** Attach the server-rendered, system-timezone formatted submission
	 *  timestamp so every client (report tab, admin panel) displays the SAME
	 *  string the Telegram notification and md/PDF reports use — no
	 *  browser-local re-formatting that could drift from QASE. */
	function decorateFeedbackRecord(record) {
		if (!record || typeof record !== 'object') return record;
		return {
			...record,
			submittedAtFormatted: Number.isFinite(record.submittedAt)
				? formatFeedbackTimestamp(record.submittedAt, displayTimeZone)
				: '—'
		};
	}

	app.post('/api/feedback', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		const runId = typeof request.body?.runId === 'string' ? request.body.runId.trim() : '';
		if (runId === '') {
			response.status(400).json({ error: 'runId is required.' });
			return;
		}
		const session = await services.runs.get(runId);
		if (!session) {
			response.status(404).json({ error: 'No such test run.' });
			return;
		}
		// Feedback exists for finished runs — both successes and failures —
		// never mid-execution.
		if (!['done', 'error'].includes(session.status)) {
			response.status(409).json({ error: 'Feedback is available once the test run has finished.' });
			return;
		}
		const pausedSeconds = Number.isFinite(session.pausedSeconds) ? session.pausedSeconds : 0;
		const durationSeconds = session.startedAt === undefined ? undefined : Math.max(
			0,
			Math.floor(
				((session.pausedAt ?? session.completedAt ?? Date.now()) - session.startedAt) / 1000
				- pausedSeconds
			)
		);
		try {
			const record = await feedback.create({
				runId,
				submittedBy: request.auth?.userId ?? null,
				context: {
					mode: session.mode,
					targetUrl: session.targetUrl,
					runStatus: session.status,
					durationSeconds
				},
				rating: request.body?.rating,
				category: request.body?.category,
				comments: request.body?.comments,
				improvement: request.body?.improvement
			});
			// Notify AFTER the record is durably stored. The dispatch is
			// bounded by an await-with-timeout so the response truthfully
			// reports {feedbackSaved, telegramSent} from real provider
			// results — but a stuck/slow provider can never hang feedback:
			// the dispatch itself keeps running detached, only the await
			// gives up. A dispatch failure is logged by the notifier and
			// never fails this request.
			let telegram;
			if (telegramNotifier && record?.id) {
				// Authoritative metadata only — no second timestamp read, no
				// frontend-supplied or default identity: the name comes from
				// the authenticated session's user record (same source QASE's
				// UI renders), the timestamp from the stored feedback record.
				const dispatched = Promise.resolve(telegramNotifier.dispatchFeedbackNotification(record, {
					mode: session.mode,
					title: session.title,
					targetUrl: session.targetUrl,
					projectName: 'QASE',
					qaseUrl: telegramQaseUrl,
					submittedByName: request.auth?.displayName ?? request.auth?.email,
					submittedAt: record.submittedAt,
					// System display timezone (QASE_DISPLAY_TIMEZONE, default
					// Asia/Kolkata) — the SAME zone QASE renders timestamps in,
					// so Telegram matches QASE regardless of the submitter's
					// profile default (UTC) or their browser zone.
					submittedAtTimeZone: displayTimeZone
				}));
				// Await with a strict timeout (default 10s): PENDING result on
				// expiry, feedback still saved, dispatch continues detached.
				telegram = await new Promise(resolve => {
					const timer = setTimeout(() => resolve(undefined), telegramResultTimeoutMs);
					if (typeof timer?.unref === 'function') timer.unref();
					dispatched.then(
						() => { clearTimeout(timer); resolve(telegramNotifier.getNotification?.(record.id)); },
						() => { clearTimeout(timer); resolve(telegramNotifier.getNotification?.(record.id)); }
					);
				}).then(notification => notification ?? { status: 'PENDING' });
			}
			response.status(201).json({
				...record,
				feedbackSaved: true,
				telegramSent: Boolean(telegram?.status === 'SENT'),
				...(telegram ? { telegram: telegramProjection(telegram) } : {})
			});
		} catch (error) {
			if (error?.code === 'duplicate_feedback') {
				response.status(409).json({ error: 'Feedback already exists for this test run.', existingId: error.existingId });
				return;
			}
			if (error?.code === 'invalid_input') {
				response.status(400).json({ error: 'Feedback validation failed.', fields: error.fields });
				return;
			}
			throw error;
		}
	});

	// The submitter's own feedback for a run — powers the completion UI's
	// "edit your feedback" mode and the already-submitted state.
	app.get('/api/sessions/:id/feedback', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		const session = await requireSession(request, response);
		if (!session) return;
		const record = await feedback.forRun(session.id, request.auth?.userId ?? null);
		response.json(record ? decorateFeedbackRecord(record) : null);
	});

	app.get('/api/feedback/stats', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		if (!requireFeedbackAdmin(request, response)) return;
		response.json(await feedback.stats());
	});

	// Telegram notification status — admin visibility into delivery attempts.
	// Contract note: 'SENT' means the Telegram Bot API ACCEPTED the message
	// (message_id returned) for that chat; group delivery beyond acceptance
	// is not tracked.
	app.get('/api/feedback/notifications', (request, response) => {
		if (!requireFeedbackAdmin(request, response)) return;
		if (!telegramNotifier?.listNotifications) {
			response.status(200).json({ enabled: false, notifications: [], note: 'Telegram notifications are not enabled in this environment.' });
			return;
		}
		const q = request.query;
		const notifications = telegramNotifier.listNotifications({
			status: typeof q.status === 'string' && q.status.trim() !== '' ? q.status.trim().toUpperCase() : undefined,
			feedbackId: typeof q.feedbackId === 'string' && q.feedbackId.trim() !== '' ? q.feedbackId.trim() : undefined
		});
		response.json({ enabled: true, notifications, note: "status 'SENT' reflects Telegram API acceptance." });
	});

	// Retry a FAILED notification — replays only chats not yet accepted.
	app.post('/api/feedback/notifications/:id/retry', async (request, response) => {
		if (!requireFeedbackAdmin(request, response)) return;
		if (!telegramNotifier?.retryNotification) {
			response.status(501).json({ error: 'Telegram notifications are not enabled in this environment.' });
			return;
		}
		const result = await telegramNotifier.retryNotification(String(request.params.id ?? ''));
		if (!result.ok) {
			const statusByReason = { not_found: 404, already_sent: 409, in_progress: 409, not_replayable: 409 };
			const status = statusByReason[result.reason] ?? 400;
			const messageByReason = {
				not_found: 'No such notification.',
				already_sent: 'Notification already sent to all chats.',
				in_progress: 'Notification dispatch is already in progress.',
				not_replayable: 'Notification cannot be replayed (missing stored feedback).'
			};
			response.status(status).json({ error: messageByReason[result.reason] ?? 'Retry not allowed.', reason: result.reason });
			return;
		}
		response.json({ ...result.notification, note: "status 'SENT' reflects Telegram API acceptance." });
	});

	app.get('/api/feedback', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		if (!requireFeedbackAdmin(request, response)) return;
		const q = request.query;
		const rating = /^\d+$/.test(String(q.rating ?? '')) ? Number(q.rating) : undefined;
		const since = /^\d+$/.test(String(q.since ?? '')) ? Number(q.since) : undefined;
		const until = /^\d+$/.test(String(q.until ?? '')) ? Number(q.until) : undefined;
		const rows = await feedback.list({
			runId: typeof q.runId === 'string' && q.runId.trim() !== '' ? q.runId.trim() : undefined,
			targetUrl: typeof q.targetUrl === 'string' && q.targetUrl.trim() !== '' ? q.targetUrl.trim() : undefined,
			rating,
			category: typeof q.category === 'string' && q.category.trim() !== '' ? q.category.trim() : undefined,
			status: typeof q.status === 'string' && q.status.trim() !== '' ? q.status.trim() : undefined,
			since,
			until,
			q: typeof q.q === 'string' && q.q.trim() !== '' ? q.q.trim() : undefined,
			limit: /^\d+$/.test(String(q.limit ?? '')) ? Number(q.limit) : undefined
		});
		response.json(rows.map(row => decorateFeedbackRecord(row)));
	});

	app.get('/api/feedback/mine', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		// The submitter's own feedback across runs — powers run-list badges.
		const runs = String(request.query.runs ?? '')
			.split(',')
			.map(id => id.trim())
			.filter(Boolean)
			.slice(0, 100);
		const all = await feedback.list({
			submittedBy: request.auth?.userId ?? null,
			limit: 500
		});
		const decorated = all.map(row => decorateFeedbackRecord(row));
		response.json(runs.length === 0 ? decorated : decorated.filter(record => runs.includes(record.runId)));
	});

	app.get('/api/feedback/:id', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		if (!requireFeedbackAdmin(request, response)) return;
		const record = await feedback.get(request.params.id);
		if (!record) {
			response.status(404).json({ error: 'No such feedback.' });
			return;
		}
		// Trace back to the execution: include the run summary, never secrets.
		const session = await services.runs.get(record.runId);
		response.json({
			...decorateFeedbackRecord(record),
			run: session ? {
				id: session.id,
				title: session.title,
				status: session.status,
				targetUrl: session.targetUrl,
				startedAt: session.startedAt,
				completedAt: session.completedAt,
				findingCount: Array.isArray(session.findings) ? session.findings.length : 0
			} : undefined
		});
	});

	app.put('/api/feedback/:id', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		// Two authorizations share this route: an owner/admin may change the
		// review status AND content; the submitter may edit their OWN content
		// (rating/category/comments/improvement) but never a review status.
		const identity = request.auth;
		const isAdmin = !identity?.role || ['owner', 'admin'].includes(identity.role);
		if (!isAdmin) {
			const existing = await feedback.get(request.params.id);
			if (!existing) {
				response.status(404).json({ error: 'No such feedback.' });
				return;
			}
			if (existing.submittedBy !== identity?.userId) {
				response.status(403).json({ error: 'You can only edit your own feedback.' });
				return;
			}
			if (request.body?.status !== undefined) {
				response.status(403).json({ error: 'Review status can only be changed by an owner or administrator.' });
				return;
			}
		}
		try {
			const record = await feedback.update(request.params.id, {
				status: isAdmin ? request.body?.status : undefined,
				rating: request.body?.rating,
				category: request.body?.category,
				comments: request.body?.comments,
				improvement: request.body?.improvement
			});
			response.json(decorateFeedbackRecord(record));
		} catch (error) {
			if (error?.code === 'not_found') {
				response.status(404).json({ error: 'No such feedback.' });
				return;
			}
			if (error?.code === 'invalid_input') {
				response.status(400).json({ error: 'Feedback validation failed.', fields: error.fields });
				return;
			}
			throw error;
		}
	});

	app.delete('/api/feedback/:id', async (request, response) => {
		const feedback = feedbackService(response);
		if (!feedback) return;
		if (!requireFeedbackAdmin(request, response)) return;
		const removed = await feedback.remove(request.params.id);
		if (!removed) {
			response.status(404).json({ error: 'No such feedback.' });
			return;
		}
		response.status(204).end();
	});

	/**
	 * Creates a QA run from launcher input; Full review creates its QA part with it.
	 * Throws PublicInputError for input the person must fix.
	 */
	async function createQaSession(request) {
		const device = isDeviceId(request.body?.device) ? request.body.device : DEFAULT_DEVICE_ID;
		const deviceLandscape = request.body?.deviceLandscape === true;
		if (request.body?.engine !== undefined && !isEngineId(request.body.engine)) {
			throw new PublicInputError(`Unsupported browser engine "${String(request.body.engine)}". Choose chromium, firefox, or webkit.`, 400);
		}
		let selectedTests;
		let securityAuthorization;
		let testAccount;
		try {
			selectedTests = validateQaSelectedTests(request.body?.selectedTests);
			securityAuthorization = validateSecurityAuthorization(request.body?.securityAuthorization, selectedTests);
			// Every QA run uses the QA engine; the legacy field is accepted for old clients.
			if (request.body?.qaExecutionMode !== undefined && !['hybrid', 'legacy'].includes(request.body.qaExecutionMode)) throw new Error('Unknown QA execution mode.');
			if (request.body?.allowTestWrites !== undefined && typeof request.body.allowTestWrites !== 'boolean') throw new Error('Test-write authorization must be a boolean.');
			testAccount = validateTestAccount(request.body?.testAccount);
		} catch (error) {
			throw new PublicInputError(error instanceof Error ? error.message : 'Invalid test selection.', 400);
		}
		const environment = await resolveEnvironmentForRun(services, request.body?.environmentId);
		// The engine follows the selected browser (Safari → WebKit, Firefox →
		// Gecko); an unrunnable selection fails here, before a run exists.
		const testCase = await resolveTestCaseForRun(services, request.body?.testCaseId, environment?.envId);
		const engine = await preflightQaRuntime({ environment, engine: request.body?.engine ?? 'chromium' });
		const cohort = cohortFor(request.auth?.role).cohort;
		const scopeSelection = normalizeQaScopeSelection(request.body?.scopeSelection);
		// PROMPT A §11 (#22953): per-module DOM Intelligence selection from
		// the launcher — whitelisted, forwarded to the session so the
		// engines can hand it to the central orchestrator as coverage.
		const domModuleSelection = normalizeDomModuleSelection(request.body?.domModuleSelection);
		// PHASE 10N (#24353): Network & Runtime subcategory selection.
		const networkRuntimeSelection = normalizeNetworkRuntimeSelection(request.body?.networkRuntimeSelection);
		// UCB-08 (#24467): Backend & Database subcategory selection —
		// env-gated fail-fast (422 when the deployment has not enabled
		// QASE_BACKEND_VALIDATION).
		const backendDbSelection = normalizeBackendDbSelection(request.body?.backendDbSelection);
		const backendCategorySelected = (Array.isArray(request.body?.scopeSelection) && request.body.scopeSelection.includes(BACKEND_DB_SCOPE_VALUE))
			|| request.body?.backendDbSelection !== undefined;
		if (backendCategorySelected && process.env.QASE_BACKEND_VALIDATION !== 'true') {
			throw new PublicInputError('Backend & Database Validation is not enabled on this deployment (QASE_BACKEND_VALIDATION). Ask the operator to enable it and configure an authorized test database.', 422);
		}
		// UIC-01 (#24543): Cross-Page UI Consistency subcategory
		// selection — env-gated fail-fast (422 when the deployment
		// has not enabled QASE_UI_CONSISTENCY_VALIDATION).
		const uiConsistencySelection = normalizeUiConsistencySelection(request.body?.uiConsistencySelection);
		const uiConsistencyCategorySelected = (Array.isArray(request.body?.scopeSelection) && request.body.scopeSelection.includes(UI_CONSISTENCY_SCOPE_VALUE))
			|| request.body?.uiConsistencySelection !== undefined;
		if (uiConsistencyCategorySelected && process.env.QASE_UI_CONSISTENCY_VALIDATION !== 'true') {
			throw new PublicInputError('Cross-Page UI Consistency validation is not enabled on this deployment (QASE_UI_CONSISTENCY_VALIDATION). Ask the operator to enable it before selecting the cross-page-consistency scope.', 422);
		}
		// UCB-10 (#24469): explicit API expectations — strict shape
		// validation + honest gating (deployment flag, network-runtime
		// scope, api-response-validation subcategory when narrowed).
		let apiExpectations;
		if (request.body?.apiExpectations !== undefined && request.body?.apiExpectations !== null) {
			const { admitApiExpectations } = await import('./qa/apiExpectations.js');
			const admission = admitApiExpectations({
				expectations: request.body.apiExpectations,
				env: process.env,
				scopeSelected: Array.isArray(scopeSelection) && scopeSelection.includes(NETWORK_RUNTIME_SCOPE_VALUE),
				subcategorySelection: networkRuntimeSelection,
			});
			if (!admission.ok) {
				throw new PublicInputError(admission.error, 422);
			}
			apiExpectations = Array.isArray(request.body.apiExpectations) && request.body.apiExpectations.length ? request.body.apiExpectations : undefined;
		}
		// PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory
		// selection. Edge-gated fail-fast: a non-empty selection with a
		// non-Edge environment is refused honestly, BEFORE the session
		// exists (the category is named for the Edge browser). The plain
		// 'edge-dynamic' scope value (no subcategory narrowing → full
		// scan) is ALSO Edge-gated: checking the category is an
		// explicit Edge intent.
		const edgeDynSelection = normalizeEdgeDynSelection(request.body?.edgeDynSelection);
		const edgeDynCategorySelected = request.body?.scopeSelection?.includes?.(EDGE_DYN_SCOPE_VALUE) === true
			|| request.body?.edgeDynSelection !== undefined;
		if (edgeDynCategorySelected) {
			const { validateEdgeDynEnvironment } = await import('./edgeDyn/scope.js');
			const gate = validateEdgeDynEnvironment({ environmentSnapshot: environment ?? null });
			if (!gate.ok) {
				throw new PublicInputError(gate.error, 422);
			}
		}
		// PHASE 09 (#24367): run-level Edge Dynamic DOM options
		// (monitoringDurationMs, animationTimeoutMs,
		// renderThresholdMs, viewportWidth/Height). Object-shape
		// validation only here — the store and the runner clamp the
		// VALUES to the engine's own bounds.
		let edgeDynRunOptions = null;
		if (request.body?.edgeDynRunOptions !== undefined && request.body?.edgeDynRunOptions !== null) {
			if (typeof request.body.edgeDynRunOptions !== 'object' || Array.isArray(request.body.edgeDynRunOptions)) {
				throw new PublicInputError('Edge Dynamic DOM options must be an object.', 422);
			}
			edgeDynRunOptions = request.body.edgeDynRunOptions;
		}
		// UCB-05 (#24464): per-run cross-browser fan-out engines.
		// Optional array; junk is refused honestly BEFORE the session
		// exists; an empty array means "no per-run selection" (the
		// env default applies server-side, single-engine runs
		// unchanged).
		let crossBrowserEngines = null;
		if (request.body?.crossBrowserEngines !== undefined && request.body?.crossBrowserEngines !== null) {
			const { normalizeCrossBrowserEngines, isLauncherFanoutEngine } = await import('../public/crossBrowserLaunch.js');
			const raw = request.body.crossBrowserEngines;
			if (!Array.isArray(raw) || raw.some(id => !isLauncherFanoutEngine(id))) {
				throw new PublicInputError('Cross-browser engines must be an array of chromium, firefox, webkit, or edge values.', 422);
			}
			crossBrowserEngines = normalizeCrossBrowserEngines(raw);
			if (crossBrowserEngines.length === 0) crossBrowserEngines = null;
		}
		const session = await services.runs.create(
			engine === 'chromium' ? undefined : `QA — ${engine}`,
			{
				device, deviceLandscape, engine, ownerUserId: request.auth?.userId,
				cohort, selectedTests, securityAuthorization, qaExecutionMode: 'hybrid',
				...(scopeSelection ? { scopeSelection } : {}),
				...(domModuleSelection ? { domModuleSelection } : {}),
				...(networkRuntimeSelection ? { networkRuntimeSelection } : {}),
				...(backendDbSelection ? { backendDbSelection } : {}),
				...(uiConsistencySelection ? { uiConsistencySelection } : {}),
				...(apiExpectations ? { apiExpectations } : {}),
				...(edgeDynSelection ? { edgeDynSelection } : {}),
				...(edgeDynRunOptions ? { edgeDynRunOptions } : {}),
				...(crossBrowserEngines ? { crossBrowserEngines } : {}),
				environmentId: environment?.envId,
				environmentSnapshot: environment,
				testCaseId: testCase?.caseNumber,
				testCaseSnapshot: testCase
			}
		);
		session.hybrid = createQaState({ allowWrites: request.body?.allowTestWrites === true,
			auth: testAccount ? { authorized: true, loginUrl: testAccount.loginUrl, expectedUrl: testAccount.expectedUrl } : undefined });
		if (testAccount) {
			await services.secrets.store(session.id, { QA_USERNAME: testAccount.username, QA_PASSWORD: testAccount.password });
			session.secretNames = await services.secrets.names(session.id);
		}
		await services.runs.commit(session, 'hybrid.state', {});
		track('run_created', { mode: session.mode, ...cohortFor(request.auth?.role) });
		return session;
	}

	app.post('/api/sessions', async (request, response) => {
		try {
			// Phase 14 P14-1 (#25128): explicit role decision for run creation —
			// DELIBERATE POLICY (documented, replacing the prior implicit
			// acceptance): browser-launching run creation excludes read-only
			// roles (viewer/pilot). Quota admission (always present) already
			// bounds abuse; this gate bounds PRIVILEGE. In authRequired=false
			// deployments the prior behavior is preserved (pinned by
			// app.test.js).
			if (authRequired && !['owner', 'admin', 'developer'].includes(request.auth?.role)) {
				try {
					services.auditLog?.record?.({
						userId: request.auth?.userId ?? null,
						projectId: null,
						category: 'security-event',
						operation: 'session-create',
						resourceType: 'session',
						resourceId: null,
						outcome: 'DENIED',
						authorizationDecision: `role=${request.auth?.role ?? 'none'}`,
					});
				} catch { /* audit never breaks the request */ }
				response.status(403).json({ error: 'Starting a QA run is limited to owners, admins, and developers.', code: 'QASE_FORBIDDEN_ROLE' });
				return;
			}
			const device = isDeviceId(request.body?.device) ? request.body.device : DEFAULT_DEVICE_ID;
			const deviceLandscape = request.body?.deviceLandscape === true;
			if (request.body?.engine !== undefined && !isEngineId(request.body.engine)) {
				response.status(400).json({ error: `Unsupported browser engine "${String(request.body.engine)}". Choose chromium, firefox, webkit, or edge (the branded Microsoft Edge binary).` });
				return;
			}
			// P13-2 (#24990): Edge release channel pin. Validated BEFORE the
			// session exists: unknown channels and channel pins for non-Edge
			// engines are refused honestly. Absent = env default applies.
			let browserChannel;
			if (request.body?.browserChannel !== undefined && request.body.browserChannel !== null && request.body.browserChannel !== '') {
				const { normalizeBrowserChannelSelection } = await import('./qa/browserChannelSelection.js');
				try {
					browserChannel = normalizeBrowserChannelSelection(request.body.browserChannel, { engine: request.body?.engine ?? 'chromium' });
				} catch (error) {
					response.status(400).json({ error: error instanceof Error ? error.message : 'Invalid browser channel selection.' });
					return;
				}
			}
			let selectedTests;
			let securityAuthorization;
			let testAccount;
			let playerViews;
			let approvedSignedInJourney;
			const playerProfile = request.body?.qaPlayerProfile;
			try {
				selectedTests = validateQaSelectedTests(request.body?.selectedTests);
				securityAuthorization = validateSecurityAuthorization(request.body?.securityAuthorization, selectedTests);
				// Every QA run uses the QA engine; the legacy field is accepted for old clients.
				if (request.body?.qaExecutionMode !== undefined && !['hybrid', 'legacy'].includes(request.body.qaExecutionMode)) throw new Error('Unknown QA execution mode.');
				if (request.body?.allowTestWrites !== undefined && typeof request.body.allowTestWrites !== 'boolean') throw new Error('Test-write authorization must be a boolean.');
				if (request.body?.riskApproval !== undefined && typeof request.body.riskApproval !== 'boolean') throw new Error('Risk approval must be a boolean.');
				testAccount = validateTestAccount(request.body?.testAccount);
				if (playerEngineEnabled) playerViews = validateQaViews(request.body?.qaViews);
				if (playerProfile !== undefined && (!playerEngineEnabled || !['focused', 'site-audit'].includes(playerProfile)
					|| request.body?.qaSignedInJourney !== undefined || !selectedTests?.length)) {
					throw new Error('Choose a QA Player profile and at least one check for a standard QA run.');
				}
				if (request.body?.qaSignedInJourney !== undefined) {
					approvedSignedInJourney = validateSignedInJourney(request.body.qaSignedInJourney, {
						targetUrl: request.body.targetUrl ?? request.body.url, account: testAccount, views: playerViews,
						allowWrites: request.body.allowTestWrites === true
					});
					if (approvedSignedInJourney.replayFromRunId && !signedInReplayEnabled) {
						throw new Error('Signed-in journey replay is disabled on this server.');
					}
				}
			} catch (error) {
				response.status(400).json({ error: error instanceof Error ? error.message : 'Invalid test selection.' });
				return;
			}
			const environment = await resolveEnvironmentForRun(services, request.body?.environmentId);
			// The engine follows the selected browser (Safari → WebKit, Firefox →
			// Gecko); an unrunnable selection fails here, before a run exists.
			const testCase = await resolveTestCaseForRun(services, request.body?.testCaseId, environment?.envId, {role:request.auth?.role, allowWrites:request.body?.allowTestWrites === true, riskApproval:request.body?.riskApproval === true});
			let approvedBusinessOutcome;
			if (selectsBusinessOutcomeCase(testCase)) {
				try {
					approvedBusinessOutcome = validateBusinessOutcomeLaunch({
						env: options.environment ?? process.env, record: testCase, profile: playerProfile, checks: selectedTests,
						account: testAccount && { authorized: true, loginUrl: testAccount.loginUrl, expectedUrl: testAccount.expectedUrl },
						allowWrites: request.body.allowTestWrites === true,
						signedInJourney: approvedSignedInJourney, fanout: request.body.crossBrowserEngines?.length
					});
				} catch (error) {
					throw new PublicInputError(error.message, 422);
				}
			}
			if (playerPilotTags(testCase).length && (!playerProfile || approvedSignedInJourney)) {
				response.status(422).json({ error: 'Choose a Focused run or Site audit to run this Player pilot case.' });
				return;
			}
			const engine = await preflightQaRuntime({ environment, engine: request.body?.engine ?? 'chromium' });
			const cohort = cohortFor(request.auth?.role).cohort;
			const scopeSelection = normalizeQaScopeSelection(request.body?.scopeSelection);
			// PROMPT A §11 (#22953): per-module DOM Intelligence selection from
			// the launcher — whitelisted, forwarded to the session so the
			// engines can hand it to the central orchestrator as coverage.
			const domModuleSelection = normalizeDomModuleSelection(request.body?.domModuleSelection);
				// PHASE 10N (#24353): Network & Runtime subcategory selection.
				const networkRuntimeSelection = normalizeNetworkRuntimeSelection(request.body?.networkRuntimeSelection);
				// UCB-08 (#24467): Backend & Database subcategory selection —
				// env-gated fail-fast (422 when the deployment has not enabled
				// QASE_BACKEND_VALIDATION).
				const backendDbSelection = normalizeBackendDbSelection(request.body?.backendDbSelection);
				const backendCategorySelected = (Array.isArray(request.body?.scopeSelection) && request.body.scopeSelection.includes(BACKEND_DB_SCOPE_VALUE))
					|| request.body?.backendDbSelection !== undefined;
				if (backendCategorySelected && process.env.QASE_BACKEND_VALIDATION !== 'true') {
					response.status(422).json({ error: 'Backend & Database Validation is not enabled on this deployment (QASE_BACKEND_VALIDATION). Ask the operator to enable it and configure an authorized test database.' });
					return;
				}
				// UIC-01 (#24543): Cross-Page UI Consistency subcategory
				// selection — env-gated fail-fast (422 when the deployment
				// has not enabled QASE_UI_CONSISTENCY_VALIDATION).
				const uiConsistencySelection = normalizeUiConsistencySelection(request.body?.uiConsistencySelection);
				const uiConsistencyCategorySelected = (Array.isArray(request.body?.scopeSelection) && request.body.scopeSelection.includes(UI_CONSISTENCY_SCOPE_VALUE))
					|| request.body?.uiConsistencySelection !== undefined;
				if (uiConsistencyCategorySelected && process.env.QASE_UI_CONSISTENCY_VALIDATION !== 'true') {
					response.status(422).json({ error: 'Cross-Page UI Consistency validation is not enabled on this deployment (QASE_UI_CONSISTENCY_VALIDATION). Ask the operator to enable it before selecting the cross-page-consistency scope.' });
					return;
				}
				// UCB-10 (#24469): explicit API expectations — strict shape
				// validation + honest gating (deployment flag, network-runtime
				// scope, api-response-validation subcategory when narrowed).
				let apiExpectations;
				if (request.body?.apiExpectations !== undefined && request.body?.apiExpectations !== null) {
					const { admitApiExpectations } = await import('./qa/apiExpectations.js');
					const admission = admitApiExpectations({
						expectations: request.body.apiExpectations,
						env: process.env,
						scopeSelected: Array.isArray(scopeSelection) && scopeSelection.includes(NETWORK_RUNTIME_SCOPE_VALUE),
						subcategorySelection: networkRuntimeSelection,
					});
					if (!admission.ok) {
						response.status(422).json({ error: admission.error });
						return;
					}
					apiExpectations = Array.isArray(request.body.apiExpectations) && request.body.apiExpectations.length ? request.body.apiExpectations : undefined;
				}
				// PHASE 09 (#24366): Edge Dynamic DOM & Animation subcategory
				// selection. Edge-gated fail-fast: a non-empty selection with a
				// non-Edge environment is refused honestly, BEFORE the session
				// exists (the category is named for the Edge browser). The plain
				// 'edge-dynamic' scope value (no subcategory narrowing → full
				// scan) is ALSO Edge-gated: checking the category is an
				// explicit Edge intent.
				const edgeDynSelection = normalizeEdgeDynSelection(request.body?.edgeDynSelection);
				const edgeDynCategorySelected = request.body?.scopeSelection?.includes?.(EDGE_DYN_SCOPE_VALUE) === true
					|| request.body?.edgeDynSelection !== undefined;
				if (edgeDynCategorySelected) {
					const { validateEdgeDynEnvironment } = await import('./edgeDyn/scope.js');
					const gate = validateEdgeDynEnvironment({ environmentSnapshot: environment ?? null });
					if (!gate.ok) {
						response.status(422).json({ error: gate.error });
						return;
					}
				}
				// PHASE 09 (#24367): run-level Edge Dynamic DOM options
				// (monitoringDurationMs, animationTimeoutMs,
				// renderThresholdMs, viewportWidth/Height). Object-shape
				// validation only here — the store and the runner clamp the
				// VALUES to the engine's own bounds.
				let edgeDynRunOptions = null;
				if (request.body?.edgeDynRunOptions !== undefined && request.body?.edgeDynRunOptions !== null) {
					if (typeof request.body.edgeDynRunOptions !== 'object' || Array.isArray(request.body.edgeDynRunOptions)) {
						response.status(422).json({ error: 'Edge Dynamic DOM options must be an object.' });
						return;
					}
					edgeDynRunOptions = request.body.edgeDynRunOptions;
				}
				// #24925: Network & Runtime run-level options (mode,
				// monitoringDurationMs, requestTimeoutMs, slow/large thresholds,
				// baselineRunId for regression mode). Object-shape validation here;
				// the store clamps the VALUES to the engine's own bounds and the
				// engine rejects invalid modes/requestUrls honestly.
				let networkRuntimeRunOptions = null;
				if (request.body?.networkRuntimeRunOptions !== undefined && request.body?.networkRuntimeRunOptions !== null) {
					if (typeof request.body.networkRuntimeRunOptions !== 'object' || Array.isArray(request.body.networkRuntimeRunOptions)) {
						response.status(422).json({ error: 'Network & Runtime run options must be an object.' });
						return;
					}
					networkRuntimeRunOptions = request.body.networkRuntimeRunOptions;
				}
				// UCB-05 (#24464): per-run cross-browser fan-out engines.
				// Optional array; junk is refused honestly BEFORE the session
				// exists; an empty array means "no per-run selection" (the
				// env default applies server-side, single-engine runs
				// unchanged).
				let crossBrowserEngines = null;
				if (request.body?.crossBrowserEngines !== undefined && request.body?.crossBrowserEngines !== null) {
					const { normalizeCrossBrowserEngines, isLauncherFanoutEngine } = await import('../public/crossBrowserLaunch.js');
					const raw = request.body.crossBrowserEngines;
					if (!Array.isArray(raw) || raw.some(id => !isLauncherFanoutEngine(id))) {
						response.status(422).json({ error: 'Cross-browser engines must be an array of chromium, firefox, webkit, or edge values.' });
						return;
					}
					crossBrowserEngines = normalizeCrossBrowserEngines(raw);
					if (crossBrowserEngines.length === 0) crossBrowserEngines = null;
				}
			// Phase 7 quota admission (#21589): reject BEFORE the session exists
			// when the platform cap or the scope's concurrentRuns policy is full.
			// Running runs are never touched — this is admission, not eviction.
			// Phase 14 S2 (#22767): the admission guard now ALWAYS exists — an
			// explicit options.quotaAdmission (admin plane) wins, otherwise the
			// self-contained per-user/per-project caps from runAdmission.js.
			const quotaAdmission = options.quotaAdmission ?? admissionGuard;
			if (quotaAdmission) {
				await quotaAdmission.enforceRunAdmission({
					userId: request.auth?.userId,
					organizationId: services.tenantContext?.organizationId,
					projectId: services.tenantContext?.projectId
				});
			}
			// DAE F10 (#24687): resolve the run's ACTIVE security tier grant
			// from the persistent store (migration 077) BEFORE the session
			// exists. Best-effort + honest: no repository (local mode) or a
			// read failure → tiers stay ungranted and the engine records the
			// skip (the classic confirmed gate still covers passive probes).
			let securityTierGrants = null;
			if (securityAuthorization?.confirmed && services.securityGrantRepository) {
				try {
					const siteOrigin = (() => { try { return new URL(request.body?.targetUrl ?? request.body?.url ?? '').origin; } catch { return null; } })();
					const tiers = {};
					for (const tierId of services.securityGrantRepository.TIERS) {
						const grant = await services.securityGrantRepository.activeGrant({ tier: tierId, ...(siteOrigin ? { siteOrigin } : {}) });
						tiers[tierId] = Boolean(grant);
					}
					securityTierGrants = tiers;
				} catch (error) {
					console.warn('[app] security tier grant resolution failed (tiers stay ungranted):', error?.message);
					securityTierGrants = null;
				}
			}
			const session = await services.runs.create(
				engine === 'chromium' ? undefined : `QA — ${engine}`,
				{
					device, deviceLandscape, engine, ownerUserId: request.auth?.userId,
					cohort, selectedTests, securityAuthorization, qaExecutionMode: 'hybrid',
					...(securityTierGrants ? { securityTierGrants } : {}),
					...(scopeSelection ? { scopeSelection } : {}),
					...(domModuleSelection ? { domModuleSelection } : {}),
					...(networkRuntimeSelection ? { networkRuntimeSelection } : {}),
					...(backendDbSelection ? { backendDbSelection } : {}),
					...(uiConsistencySelection ? { uiConsistencySelection } : {}),
					...(apiExpectations ? { apiExpectations } : {}),
					...(edgeDynSelection ? { edgeDynSelection } : {}),
					...(edgeDynRunOptions ? { edgeDynRunOptions } : {}),
				...(networkRuntimeRunOptions ? { networkRuntimeRunOptions } : {}),
				...(crossBrowserEngines ? { crossBrowserEngines } : {}),
				// P13-2 (#24990): Edge channel pin (undefined = env default).
				...(browserChannel ? { browserChannel } : {}),
					environmentId: environment?.envId,
					environmentSnapshot: environment,
					testCaseId: testCase?.caseNumber,
					testCaseSnapshot: testCase,
					...(scopeSelection ? { scopeSelection } : {})
				}
			);
			session.hybrid = createQaState({ allowWrites: request.body?.allowTestWrites === true,
				auth: testAccount ? { authorized: true, loginUrl: testAccount.loginUrl, expectedUrl: testAccount.expectedUrl } : undefined });
			if (playerViews) {
				session.hybrid.engineChoice = 'player';
				session.hybrid.requestedViews = playerViews;
			}
			if (approvedSignedInJourney) session.hybrid.approvedSignedInJourney = approvedSignedInJourney;
			if (approvedBusinessOutcome) {
				session.hybrid.approvedBusinessOutcome = approvedBusinessOutcome;
				session.hybrid.auth.expectedUrl = approvedBusinessOutcome.target;
			}
			if (playerProfile) {
				session.hybrid.engineChoice = 'player';
				session.hybrid.launchPlan = createPlayerLaunchPlan({ ...session, qaViews: playerViews }, playerProfile, process.env);
			}
			if (testAccount) {
				await services.secrets.store(session.id, { QA_USERNAME: testAccount.username, QA_PASSWORD: testAccount.password });
				session.secretNames = await services.secrets.names(session.id);
			}
			await services.runs.commit(session, 'hybrid.state', {});
			track('run_created', { mode: session.mode, ...cohortFor(request.auth?.role) });
			response.status(201).json(session);
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	/**
	 * Compliance SQA: the agent identifies the product, researches the standards
	 * that apply and tests them (server/sqa/). The run starts when the launcher
	 * sends the target URL as the first message.
	 */
	/** Creates a compliance (SQA) run; Full review creates its compliance part with it. */
	async function createSqaSession(request) {
		let session;
		try {
			if (request.body?.authorizationConfirmed !== true) throw new PublicInputError('Confirm that you are allowed to test this product.', 422);
			if (request.body?.device !== undefined && !isDeviceId(request.body.device)) {
				throw new PublicInputError(`Unsupported SQA device "${String(request.body.device)}". Choose a device from the available catalog.`, 422);
			}
			if (request.body?.engine !== undefined && !isEngineId(request.body.engine)) {
				throw new PublicInputError(`Unsupported SQA browser engine "${String(request.body.engine)}". Choose chromium, firefox, webkit, or edge (the branded Microsoft Edge binary).`, 422);
			}
			const focus = typeof request.body?.focus === 'string' ? request.body.focus : undefined;
			const regions = typeof request.body?.regions === 'string' ? request.body.regions : undefined;
			const device = request.body?.device ?? DEFAULT_DEVICE_ID;
			const deviceLandscape = request.body?.deviceLandscape === true;
			const selectedEnvironment = await resolveEnvironmentForRun(services, request.body?.environmentId);
			// Fail at launch, not mid-run, when the chosen browser is not installed.
			const engine = await preflightSqaRuntime({ environment: selectedEnvironment, engine: request.body?.engine ?? 'chromium' });
			let testAccount;
			try { testAccount = validateTestAccount(request.body?.testAccount); }
			catch (error) { throw new PublicInputError(error.message, 422); }
			session = await services.runs.create('Compliance review', {
				device, deviceLandscape, engine, ownerUserId: request.auth?.userId,
				cohort: cohortFor(request.auth?.role).cohort,
				environmentId: selectedEnvironment?.envId, environmentSnapshot: selectedEnvironment
			});
			session.mode = 'sqa';
			// Optional project context from the launch popup; validated (unknown values dropped) in createSqaRunState.
			const context = request.body?.context && typeof request.body.context === 'object' && !Array.isArray(request.body.context) ? request.body.context : undefined;
			session.sqa = createSqaRunState({ focus, regions, context });
			session.device = device;
			session.deviceLandscape = deviceLandscape;
			session.environmentId = selectedEnvironment?.envId;
			session.environmentSnapshot = selectedEnvironment;
			if (testAccount) {
				await services.secrets.store(session.id, { QA_USERNAME: testAccount.username, QA_PASSWORD: testAccount.password });
				session.qaAuth = { authorized: true, loginUrl: testAccount.loginUrl, expectedUrl: testAccount.expectedUrl };
			}
			await services.runs.commit(session, 'sqa.created', { sqa: session.sqa });
			return session;
		} catch (error) {
			if (session) await services.runs.delete(session.id).catch(() => undefined);
			throw error;
		}
	}

	app.post('/api/sqa/sessions', async (request, response) => {
		try {
			response.status(201).json(await createSqaSession(request));
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	/** Creates a Founder review run; Full review creates its Founder part with it. */
	async function createFounderSession(request) {
		let session;
		try {
			// Tenant and actor identity come from trusted per-instance context; only
			// the review target and the owner's brief cross this boundary.
			if (request.body?.authorizationConfirmed !== true) throw new PublicInputError('Confirm that you are authorized to review this product.', 400);
			const targetUrl = (() => { try { const url = new URL(String(request.body?.targetUrl ?? '').trim()); return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; } })();
			if (!targetUrl) throw new PublicInputError('Enter the product URL (http:// or https://).', 400);
			const brief = normalizeBrief(request.body?.brief ?? {});
			const name = String(request.body?.name ?? '').trim().slice(0, 120) || new URL(targetUrl).host;
			const device = isDeviceId(request.body?.device) ? request.body.device : DEFAULT_DEVICE_ID;
			const deviceLandscape = request.body?.deviceLandscape === true;
			const reviewEnvironment = await resolveEnvironmentForRun(services, request.body?.environmentId);
			// Fail at launch, not mid-run, when the chosen browser is not installed.
			const engine = await preflightFounderRuntime({ environment: reviewEnvironment, engine: isEngineId(request.body?.engine) ? request.body.engine : 'chromium' });
			session = await services.runs.create(`Founder — ${name}`, {
				device, deviceLandscape, engine, ownerUserId: request.auth?.userId,
				cohort: cohortFor(request.auth?.role).cohort,
				environmentId: reviewEnvironment?.envId, environmentSnapshot: reviewEnvironment
			});
			session.mode = 'founder';
			session.founder = createFounderRunState({ targetUrl, name, brief });
			if (drytisDelivery?.automaticFounderHandoff && ['owner', 'admin', 'developer'].includes(request.auth?.role)) session.founder.automaticStudioHandoff = true;
			session.device = device;
			session.deviceLandscape = deviceLandscape;
			session.environmentId = reviewEnvironment?.envId;
			session.environmentSnapshot = reviewEnvironment;
			await services.runs.commit(session, 'founder.created', { founder: session.founder, authorizedTargetUrl: targetUrl });
			return session;
		} catch (error) {
			if (session) await services.runs.delete(session.id).catch(() => undefined);
			throw error;
		}
	}

	app.post('/api/founder/sessions', async (request, response) => {
		try {
			response.status(201).json(await createFounderSession(request));
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	/* ── Full review: QA, compliance and Founder review in one run ── */

	/**
	 * Starts one part of a Full review the way the launcher starts a run: its
	 * first message carries the target (QA's also carries the person's focus).
	 * The reachability pre-flight already ran once for the whole review.
	 */
	async function beginChildRun(child, text, notes = []) {
		const url = extractUrl(text);
		await services.runs.addMessage(child, { role: 'user', text });
		if (url && !child.targetUrl) {
			child.targetUrl = url;
			if (child.mode === 'founder' && child.founder?.scope?.target) { child.founder.scope.target.url = url; child.founder.updatedAt = new Date().toISOString(); }
			await services.runs.commit(child, child.mode === 'founder' ? 'founder.target_bound' : 'session', { targetUrl: url, title: child.title, ...(child.mode === 'founder' ? { authorizedTargetUrl: url } : {}) });
		}
		for (const note of notes) await services.runs.addMessage(child, note);
		await services.agent.ensureRuntime(child);
		startTurn(child, { task: text });
	}

	/** A shared test account goes into the child's own vault; the child signs in without asking. */
	async function shareAccountWithChild(child, account) {
		await services.secrets.store(child.id, { QA_USERNAME: account.username, QA_PASSWORD: account.password });
		child.secretNames = await services.secrets.names(child.id);
		child.qaAuth = { ...(child.qaAuth ?? {}), authorized: true, ...(account.loginUrl ? { loginUrl: account.loginUrl } : {}) };
		await services.runs.commit(child, 'secrets', { secretNames: child.secretNames });
	}

	/** Answers a child's account question from the Full review: use the stored account, or skip. */
	async function answerChildCredentials(child, answer) {
		if (answer.skip) return answerQaCredentials(child, { skip: true, text: 'Continue with the public pages only (chosen for the whole Full review).' });
		const record = services.runs.liveFor?.(child.id) ?? services.agent.getLiveState?.(child.id);
		child.qaAuth = { ...(child.qaAuth ?? {}), authorized: true, ...(answer.loginUrl ? { loginUrl: answer.loginUrl } : {}) };
		await services.runs.addMessage(child, { role: 'user', kind: 'credentials', text: 'Using the test account shared for the whole Full review (stored encrypted for this run; never sent to the model).' });
		if (typeof record?.qaAnswer === 'function') { record.qaAnswer({ credentials: { loginUrl: answer.loginUrl } }); return; }
		child.pendingQuestion = undefined;
		await services.runs.commit(child, 'question', { question: null });
		startTurn(child, { task: 'resume' });
	}

	/**
	 * Reviews finished before the final brief existed get it the first time they
	 * are opened or exported, built from their parts' stored results.
	 */
	async function ensureFullReviewBrief(session) {
		const report = session?.mode === 'full' ? session.fullReview?.report : undefined;
		if (!report || report.brief) return session;
		try {
			const children = [];
			for (const child of session.fullReview.children ?? []) {
				children.push({ mode: child.mode, sessionId: child.sessionId, status: child.status, session: await (services.runs.getAny ?? services.runs.get).call(services.runs, child.sessionId).catch(() => undefined) });
			}
			report.brief = buildFinalBrief({ parent: session, report, children });
			await services.runs.commit(session, 'full_review.state', { fullReview: session.fullReview, checkpoint: true });
			// Reviews finished before the final report existed: give each part the note that points back to it.
			for (const child of children) {
				if (!child.session || (child.session.messages ?? []).some(message => message.kind === 'full-review-pointer')) continue;
				await services.runs.addMessage(child.session, pointerMessage(session.id, report.brief)).catch(() => undefined);
			}
		} catch (error) {
			console.warn('[full-review] brief upgrade failed:', error?.message ?? error);
		}
		return session;
	}

	const fullReview = createFullReviewCoordinator({
		runs: services.runs,
		startChild: async (child, entry) => beginChildRun(child, entry.kickoff ?? child.targetUrl ?? '', entry.notes ?? []),
		stopChild: async child => { await services.runs.commit(child, 'run.stop_requested'); await services.agent.stop(child.id); },
		shareAccount: shareAccountWithChild,
		answerChildCredentials,
		answerChildBrief: (child, text) => answerFounderBrief(child, text),
		log: (event, detail) => console.warn(`[full-review] ${event}`, detail)
	});

	/**
	 * POST /api/full-review/sessions — one run that executes QA, compliance and
	 * the Founder review on the same product. Body: { targetUrl,
	 * authorizationConfirmed, environmentId, deviceLandscape, testAccount?,
	 * qa: { selectedTests, securityAuthorization, scopeSelection, allowTestWrites,
	 * kickoffText }, sqa: { focus, regions, context }, founder: { name, brief } }.
	 */
	app.post('/api/full-review/sessions', async (request, response) => {
		const created = [];
		try {
			const body = request.body ?? {};
			if (body.authorizationConfirmed !== true) throw new PublicInputError('Confirm that you are allowed to test and review this product.', 422);
			const targetUrl = (() => { try { const url = new URL(String(body.targetUrl ?? '').trim()); return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined; } catch { return undefined; } })();
			if (!targetUrl) throw new PublicInputError('Enter the product URL (http:// or https://).', 422);
			const testAccount = body.testAccount ? (() => { try { return validateTestAccount(body.testAccount); } catch (error) { throw new PublicInputError(error.message, 422); } })() : undefined;
			// The exact device comes from the chosen environment; `device` is only QASE's generic
			// device id (desktop, mobile…). A catalog device name there is not an error for the
			// review: the QA launcher sends one, and compliance would reject it.
			const common = { environmentId: body.environmentId, deviceLandscape: body.deviceLandscape === true, ...(isDeviceId(body.device) ? { device: body.device } : {}), ...(body.engine ? { engine: body.engine } : {}) };
			const as = extra => ({ ...request, auth: request.auth, body: { ...common, ...extra } });
			const account = testAccount ? { testAccount: { ...testAccount, authorized: true } } : {};
			const { testAccount: _ignored, ...qaInput } = body.qa ?? {};
			const qa = await createQaSession(as({ ...qaInput, ...account }));
			created.push(qa);
			const sqa = await createSqaSession(as({ authorizationConfirmed: true, focus: body.sqa?.focus, regions: body.sqa?.regions, context: body.sqa?.context, ...account }));
			created.push(sqa);
			const founder = await createFounderSession(as({ authorizationConfirmed: true, targetUrl, name: body.founder?.name, brief: body.founder?.brief ?? {} }));
			created.push(founder);
			if (testAccount) await shareAccountWithChild(founder, testAccount);

			const host = new URL(targetUrl).host;
			const parent = await services.runs.create(`Full review — ${host}`, {
				device: qa.device, deviceLandscape: qa.deviceLandscape, engine: qa.engine, ownerUserId: request.auth?.userId,
				cohort: cohortFor(request.auth?.role).cohort, environmentId: qa.environmentId, environmentSnapshot: qa.environmentSnapshot
			});
			parent.mode = 'full';
			parent.targetUrl = targetUrl;
			parent.fullReview = createFullReviewState({ targetUrl, children: { qa: qa.id, sqa: sqa.id, founder: founder.id }, concurrency: fullReviewConcurrency(environment) });
			const kickoff = typeof body.qa?.kickoffText === 'string' && body.qa.kickoffText.includes(targetUrl) ? body.qa.kickoffText.slice(0, 4000) : targetUrl;
			for (const child of parent.fullReview.children) child.kickoff = child.mode === 'qa' ? kickoff : targetUrl;
			for (const [mode, child] of [['qa', qa], ['sqa', sqa], ['founder', founder]]) {
				child.title = `${host} · ${MODE_LABEL[mode]} (Full review)`;
				child.parentRunId = parent.id;
				await services.runs.commit(child, 'session', { title: child.title });
			}
			if (testAccount) parent.fullReview.signIn = { status: 'shared', ...(testAccount.loginUrl ? { loginUrl: testAccount.loginUrl } : {}) };

			// One reachability pre-flight for all three parts.
			try {
				const probe = await (options.probeTargetReachability ?? probeTargetReachability)(targetUrl, { environment });
				const note = !probe.ok && probe.unreachable
					? { role: 'system', kind: 'warning', text: `Pre-flight check: ${targetUrl} is not reachable from this environment (${probe.reason}). If every navigation attempt fails, record the run as blocked by network conditions rather than filing a site-unreachable defect, unless you can independently verify the site is down for the public internet.` }
					: probe.note === 'split-horizon-dns'
						? { role: 'system', kind: 'warning', text: `Environment note: ${probe.detail} If a browser shows a certificate error or connection failure for this host, treat it as an environmental limitation, do not file it as a site defect, and state the limitation in the final report.` }
						: undefined;
				if (note) { for (const child of parent.fullReview.children) child.notes = [note]; await services.runs.addMessage(parent, note); }
			} catch { /* pre-flight must never block a run */ }

			await services.runs.addMessage(parent, { role: 'user', text: targetUrl });
			await services.runs.commit(parent, 'full_review.state', { fullReview: parent.fullReview, checkpoint: true });
			await services.runs.setStatus(parent, 'running', 'Starting the review');
			track('run_created', { mode: 'full', ...cohortFor(request.auth?.role) });
			fullReview.watch(parent);
			response.status(201).json(parent);
		} catch (error) {
			for (const session of created) await services.runs.delete(session.id).catch(() => undefined);
			safeErrorResponse(request, response, error);
		}
	});

	app.get('/api/sessions/:id', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (session.mode === 'full') await ensureFullReviewBrief(session);
		const liveState = services.agent.getLiveState(session.id);
		// Active (pause-excluded) seconds, server-authoritative: a paused run
		// freezes at the pause point instead of reporting undefined.
		const pausedSeconds = Number.isFinite(session.pausedSeconds) ? session.pausedSeconds : 0;
		const durationSeconds = session.startedAt === undefined ? undefined : Math.max(
			0,
			Math.floor(
				((session.pausedAt ?? session.completedAt ?? Date.now()) - session.startedAt) / 1000
				- pausedSeconds
			)
		);
		response.json({
			...session,
			...(session.mode === 'qa' && session.hybrid ? { hybrid: publicQaState(session) ?? session.hybrid } : {}),
			durationSeconds,
			secretNames: await services.secrets.names(session.id),
			running: liveState.running,
			frame: liveState.frame,
			// Server-authoritative clock sample: the client computes elapsed
			// timer time from this skew, never from its own render time.
			serverNow: Date.now()
		});
	});

	registerJourneyRoutes(app, { services, environment, requireSession, requireDeveloperPlusGuarded });

	app.get('/api/sessions/:id/qa-evidence', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (session.mode !== 'qa' || !publicQaState(session)) {
			return response.status(404).json({ error: 'Browser evidence is unavailable for this run.' });
		}
		// DAE F3 (#24621): every finding the export route emits is
		// schema-validated FIRST (on the full stored row, which carries the
		// strict schema's required fields); rejections are counted + logged
		// loudly. The validated rows are then narrowed to the SAME public
		// projection the route has always emitted (Phase XB1 engine-fact
		// fallbacks included) so no new field surface (detector, expected,
		// actual, fix, evidence, …) is exposed to the browser.
		const validatedFindings = [];
		let rejected = 0;
		const rejectionLog = [];
		for (const finding of session.findings ?? []) {
			const outcome = validateFinding(finding);
			if (outcome.ok) validatedFindings.push(outcome.value);
			else {
				rejected += 1;
				// Honest accounting: keep the row's id, log why it was
				// rejected, and surface it under unvalidatedFindings so
				// consumers can see what exists — never silently dropped.
				rejectionLog.push({ id: finding?.id, reason: rejectionSummary(outcome.errors) });
			}
		}
		if (rejected > 0) {
			request.log?.warn?.(`qa-evidence: ${rejected} finding(s) failed schema validation`, { sessionId: session.id, rejections: rejectionLog.slice(0, 5) });
		}
		response.set('Cache-Control', 'no-store').json({
			schemaVersion: REPORTING_SCHEMA_VERSION,
			state: publicQaState(session),
			findings: validatedFindings.map(({ id, title, severity, category, url, viewports, selector, artifactId, source, engine, engines, browser, browserVersion, platform, pagePath, pageTitle, steps, scenarioIds, scenarioId, data }) => ({
				id, title, severity, category, url, viewports, selector, artifactId, source,
				// Phase 1.3 (#24788): the structured navigation triple (crawl
					// link data.link — Phase XB3 Gap 5) and the check linkage
					// (scenarioIds from the engine publish loop) were destructured
					// but never forwarded, so the findings card could not map
					// link label / expected + actual destination / observed
					// heading / check ids. Additive subset only: legacy rows
					// without these fields keep the identical shape.
					navigation: data?.link && typeof data.link === 'object' ? {
						...data.link,
						label: data.linkLabel ?? data.link.label ?? undefined
					} : undefined,
					// Phase 2.3 (#24826/#24825): the Navigation Testing Engine's
					// structured check record (data.checkId, expected/actual
					// destination, observed heading, failure type, evidence refs)
					// — the same NAV-XXX check id the Activity feed and the state
					// navigationChecks carry, so all three surfaces link through
					// one id. Additive: legacy findings keep the identical shape.
					...(data?.checkId ? { checkId: data.checkId } : {}),
					...(data?.failureType ? { failureType: data.failureType } : {}),
					...(data?.module ? { module: data.module } : {}),
					...(data?.expectedDestination ? { expectedDestination: data.expectedDestination } : {}),
					...(data?.actualDestination ? { actualDestination: data.actualDestination } : {}),
					...(data?.observedHeading ? { observedHeading: data.observedHeading } : {}),
					...(Array.isArray(data?.evidenceRefs) && data.evidenceRefs.length ? { evidenceRefs: data.evidenceRefs } : {}),
					heading: data?.heading ?? data?.observedHeading ?? data?.link?.heading ?? undefined,
					checkIds: data?.checkId
						? [data.checkId, ...(Array.isArray(scenarioIds) ? scenarioIds.filter(Boolean) : scenarioId ? [scenarioId] : [])].slice(0, 8)
						: Array.isArray(scenarioIds) ? scenarioIds.filter(Boolean).slice(0, 8)
						: scenarioId ? [scenarioId] : undefined,
				// Phase XB1 (#23153): engine dimension + page context on the public
				// finding projection. Additive: legacy rows simply have undefined.
				engine: engine ?? data?.engine ?? undefined,
				engines: engines ?? data?.engines ?? undefined,
				browser: browser ?? data?.browser ?? undefined,
				browserVersion: browserVersion ?? data?.browserVersion ?? undefined,
				platform: platform ?? data?.platform ?? undefined,
				pagePath: pagePath ?? (url ? pagePathOfUrl(url) : undefined),
				pageTitle: pageTitle ?? data?.pageTitle ?? undefined,
				steps
			})),
			dismissed: session.report?.qaEngine?.dismissed ?? [],
			// additional engine (real runtime facts, or honest
			// blocked/failed + reason). Absent for single-engine runs.
			crossBrowser: session.crossBrowser?.subExecutions?.length
				? { engines: session.crossBrowser.engines, subExecutions: session.crossBrowser.subExecutions }
				: undefined,
			// UCB-06 (#24465): structured cross-browser comparison &
			// compatibility report (classification, engine coverage with
			// per-engine evidence, image-comparison policy). Computed at run
			// time from the same real data; absent for single-engine runs.
			crossBrowserComparison: session.report?.crossBrowserComparison ?? undefined,
			// UCB-07 (#24466): cross-browser performance (lab) — per-engine
			// vitals rows, metric comparisons across ≥2 engines, honest
			// support notes. Absent when fewer than 2 engines collected.
			crossBrowserPerformance: session.report?.crossBrowserPerformance ?? undefined,
			unvalidatedFindings: rejected > 0 ? { count: rejected, reasons: rejectionLog.slice(0, 40) } : undefined
		});
	});

		app.get('/api/findings', async (request, response) => {
		try {
			const rawLimit = Number(request.query.limit);
			// Phase 11 B (#21821): aggregate dedupe is ON by default (cross-run
			// confirmed duplicates counted once). `dedupe=0|false|off` opts back
			// into the legacy raw-row view for the per-run tools.
			const dedupeParam = String(request.query.dedupe ?? '').toLowerCase();
			const dedupe = ['0', 'false', 'off', 'no'].includes(dedupeParam) ? false : undefined;
			const findings = await services.runs.aggregateFindings({
				status: request.query.status,
				severity: request.query.severity,
				runId: request.query.run,
				search: request.query.q,
				source: request.query.source,
				// Phase XB4 (#23156): browser/URL/category filters on the
				// public backlog surface (validated in aggregateSessionFindings).
				engine: request.query.engine,
				category: request.query.category,
				url: request.query.url,
				dedupe,
				limit: Number.isSafeInteger(rawLimit) ? rawLimit : undefined
			});
			response.json({ findings, serverNow: Date.now() });
		} catch (error) {
			if (['QASE_FINDING_STATUS_INVALID', 'QASE_FINDING_SEVERITY_INVALID', 'QASE_FINDING_SOURCE_INVALID', 'QASE_FINDING_ENGINE_INVALID'].includes(error?.code)) {
				return response.status(400).json({ error: error.message });
			}
			safeErrorResponse(request, response, error);
		}
	});

	app.patch('/api/sessions/:id/findings/:findingId', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		// Any authenticated user may track bugs on runs they own;
		// requireSession already scopes access to the requesting owner.
		try {
			const finding = await services.runs.setFindingStatus(session, request.params.findingId, {
				status: request.body?.status,
				note: request.body?.note
			});
			response.json({ ok: true, finding });
		} catch (error) {
			if (error?.code === 'QASE_FINDING_NOT_FOUND') {
				return response.status(404).json({ error: 'That bug does not exist on this run.' });
			}
			if (error?.code === 'QASE_FINDING_STATUS_INVALID') {
				return response.status(400).json({ error: error.message });
			}
			safeErrorResponse(request, response, error);
		}
	});

	// ---------------------------------------------------------------------------
	// Phase 11 · C (#21822): finding review workflow — a Finding is an
	// observation; a Bug is a human-confirmed defect. Review state rides the
	// run record (session.findingReviews) via a checkpointed commit; the bug
	// tracker's schema and lifecycle are untouched. Mutating actions are
	// developer+ (viewers/pilots read-only), mirroring the requireOperator
	// pattern. Ownership scoping identical to the findings PATCH above.
	// ---------------------------------------------------------------------------
	const requireDeveloperPlus = (request, response) => {
		if (request.auth?.role && !['owner', 'admin', 'developer'].includes(request.auth.role)) {
			response.status(403).json({ error: 'Finding review actions are limited to developers and above.' });
			return false;
		}
		return true;
	};

	const findingReview = session => session?.mode === 'qa' || session?.mode === 'sqa' || session?.mode === 'founder'
		? import('./qa/findingReview.js')
		: Promise.reject(new Error('Review is only available for engine runs.'));

	app.get('/api/sessions/:id/findings/:findingId', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		try {
			const { readReview } = await findingReview(session);
			const finding = (session.findings ?? []).find(candidate => candidate.id === request.params.findingId);
			if (!finding) {
				return response.status(404).json({ error: 'That finding does not exist on this run.' });
			}
			// Detail view for the reviewer: finding + review state + the queue
			// row shape (detection/dedupe surface via aggregate rows).
			const aggregate = (await services.runs.aggregateFindings({ runId: session.id, limit: 500 }))
				.find(row => row.id === request.params.findingId);
			response.set('Cache-Control', 'no-store');
			const review = readReview(session, finding.id);
			response.json({
				// Phase 12 (#22883): the finding row carries reviewRouting
				// (verification/duplicate/root-cause + the pre-filled bug
				// draft) and the evidence manifest verbatim; the review slot
				// carries the advisory AI analysis record when one exists.
				// Nothing is fabricated — absent fields stay absent.
				finding: {
					...finding,
					reviewRouting: finding.reviewRouting ?? null,
					evidenceManifest: finding.evidenceManifest ?? null,
					review: review ?? undefined,
					aiAnalysis: review?.aiAnalysis ?? null,
					linkedBugNumber: review?.linkedBugNumber ?? finding.linkedBugNumber ?? null
				},
				aggregate: aggregate ?? null,
				session: { id: session.id, title: session.title, mode: session.mode, targetUrl: session.targetUrl, linkedTestCaseId: session.linkedTestCaseId ?? null, environmentId: session.environmentId ?? null }
			});
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.post('/api/sessions/:id/findings/:findingId/review', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!requireDeveloperPlus(request, response)) return;
		try {
			const { applyReviewAction } = await findingReview(session);
			const finding = (session.findings ?? []).find(candidate => candidate.id === request.params.findingId);
			if (!finding) {
				return response.status(404).json({ error: 'That finding does not exist on this run.' });
			}
			const input = request.body ?? {};
			const action = String(input.action ?? '');
			// For confirm: the linked test case (if any) is fetched read-only so
			// the reproduction can label AI-inferred expectations.
			let testCase = null;
			if (action === 'confirm' && services.testCases && session.linkedTestCaseId) {
				testCase = await services.testCases.get(session.linkedTestCaseId).catch(() => null);
			}
			const result = await applyReviewAction({
				session,
				finding,
				action,
				actor: { userId: request.auth?.userId ?? null, role: request.auth?.role ?? null },
				input: { ...input, testCase },
				hooks: {
					createBug: services.bugs ? payload => services.bugs.create(payload) : undefined,
					getBug: services.bugs ? bugNumber => services.bugs.get(bugNumber) : undefined,
					linkOccurrence: services.runs.linkOccurrence
				}
			});
			// Durable checkpoint: the review state must survive a restart once
			// acknowledged (same contract as findings themselves).
			await services.runs.commit(session, 'finding_review', { findingId: finding.id, action, state: result.review.state, bugNumber: result.bugNumber, checkpoint: true });
			// Phase 12 Safari S7 (#23506): when the confirmed finding carries
			// a Safari defect stamp, the ladder records 'confirmed' (and the
			// bug link) additively — never a parallel bug creation.
			let safariDefect = null;
			if (finding.safariDefect && result.review.state === 'confirmed') {
				try {
					const { onFindingReviewConfirmed } = await import('./safari/defect/safariDefectReview.js');
					const bridged = onFindingReviewConfirmed({ finding, reviewResult: { bugNumber: result.bugNumber, idempotent: result.idempotent } });
					if (bridged) {
						safariDefect = bridged.stamp;
						await services.runs.commit(session, 'safari_defect_review', {
							findingId: finding.id,
							from: bridged.stamp.transition.from,
							status: 'confirmed',
							bugNumber: bridged.bugNumber,
							actorUserId: request.auth?.userId ?? undefined,
						});
					}
				} catch (error) {
					// The Safari layer must never fail the review path.
					logger?.warn?.('safari defect ladder bridge skipped', { findingId: finding.id, error: String(error?.message ?? error).slice(0, 200) });
				}
			}
			response.json({
				ok: true,
				review: result.review,
				bugNumber: result.bugNumber,
				bug: result.bug ?? null,
				idempotent: result.idempotent,
				safariDefect
			});
		} catch (error) {
			if (error?.code === 'QASE_BUG_INVALID') {
				return response.status(422).json({ error: error.message, code: error.code });
			}
			safeErrorResponse(request, response, error);
		}
	});

	app.get('/api/findings/review-queue', async (request, response) => {
		try {
			const rawLimit = Number(request.query.limit);
			const { buildReviewQueue } = await import('./qa/findingReview.js');
			// Owner-scoped cross-run aggregate (same scoping as GET /api/findings).
			const rows = await services.runs.aggregateFindings({
				ownerUserId: request.auth?.userId,
				limit: 500
			});
			// The aggregate row does not carry the per-run review map — hydrate
			// review state from each run's record (read-only).
			const reviewByFinding = new Map();
			for (const row of rows.slice(0, 500)) {
				const ownerSession = services.runs.get ? await services.runs.get(row.runId).catch(() => null) : null;
				const review = ownerSession?.findingReviews?.[row.id];
				if (review) reviewByFinding.set(row.id, review);
			}
			const queue = buildReviewQueue(rows.map(row => ({ ...row, review: reviewByFinding.get(row.id) })), {
				limit: Number.isSafeInteger(rawLimit) ? rawLimit : 100
			});
			response.set('Cache-Control', 'no-store');
			response.json({ queue, total: queue.length, serverNow: Date.now() });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// ---------------------------------------------------------------------------
	// Phase 12 Safari · S7 (#23506): Safari defect review layer — the 8-state
	// ladder (additive field finding.safariDefect.status) + the Safari defect
	// review queue with text search. Bug creation happens ONLY through the
	// existing finding review path above; this layer records ladder
	// transitions and never creates/merges/closes bugs.
	// ---------------------------------------------------------------------------
	app.get('/api/sessions/:id/safari-defects', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		try {
			const { buildSafariDefectReviewQueue } = await import('./safari/defect/safariDefectReview.js');
			const queue = buildSafariDefectReviewQueue(session.findings ?? [], {
				query: request.query.q ?? null,
				status: request.query.status ?? null,
				severity: request.query.severity ?? null,
				limit: 100,
			});
			response.set('Cache-Control', 'no-store');
			response.json({
				queue: queue.queue,
				total: queue.total,
				counts: queue.counts,
				search: queue.search,
				ladder: ['detected', 'pending_review', 'needs_investigation', 'confirmed', 'rejected_not_a_defect', 'duplicate', 'approved_for_reporting', 'reported_in_qase'],
			});
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	app.post('/api/sessions/:id/safari-defects/:findingId/status', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!requireDeveloperPlus(request, response)) {
			// Phase 13 S8 (#23587): denied ladder attempts are audited like
			// every other security-sensitive mutation (fail-closed, never throws).
			try {
				services.auditLog?.record?.({
					category: 'safari-defect-review', operation: 'status/attempt',
					resourceType: 'run', resourceId: session.id, outcome: 'denied',
					userId: request.auth?.userId, projectId: session.projectId ?? session.id,
				});
			} catch { /* audit must never break the request */ }
			return;
		}
		try {
			const { applyDefectStatusTransition, validateReviewerPriority } = await import('./safari/defect/safariDefectReview.js');
			const finding = (session.findings ?? []).find(candidate => candidate.id === request.params.findingId);
			if (!finding) {
				return response.status(404).json({ error: 'That finding does not exist on this run.' });
			}
			const input = request.body ?? {};
			const priority = validateReviewerPriority(input.priority);
			const stamp = applyDefectStatusTransition({
				finding,
				to: String(input.status ?? ''),
				actor: { userId: request.auth?.userId ?? null, role: request.auth?.role ?? null },
				reason: input.reason,
				linkedBugNumber: input.bugNumber ?? null,
			});
			finding.safariDefect = stamp;
			if (priority) finding.safariDefect.priority = priority;
			// Durable checkpoint — the ladder transition survives a restart.
			await services.runs.commit(session, 'safari_defect_review', {
				findingId: finding.id,
				from: stamp.transition.from,
				status: stamp.status,
				priority: priority ?? undefined,
				reason: stamp.transition.reason ?? undefined,
				actorUserId: stamp.transition.actorUserId ?? undefined,
			});
			// Phase 13 S8 (#23587): allowed transitions land in the append-only
			// audit log (same contract as scenario reviews).
			try {
				services.auditLog?.record?.({
					category: 'safari-defect-review', operation: 'status',
					resourceType: 'finding', resourceId: finding.id, outcome: 'allowed',
					userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					detail: { runId: session.id, from: stamp.transition.from, to: stamp.status },
				});
			} catch { /* audit must never break the request */ }
			response.json({ ok: true, safariDefect: stamp });
		} catch (error) {
			if (error?.code?.startsWith('QASE_SAFARI_DEFECT')) {
				return response.status(error.status ?? 400).json({ error: error.message, code: error.code });
			}
			safeErrorResponse(request, response, error);
		}
	});

	// Phase 12 (#22883): on-demand ADVISORY AI analysis of one finding.
	// Returns suggestions only — nothing is confirmed, nothing is persisted
	// automatically (the reviewer attaches the record via the review
	// endpoint's attachAiAnalysis action, or just reads it). Developer+ only;
	// owner-scoped like the review endpoints.
	app.post('/api/sessions/:id/findings/:findingId/analyze', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!requireDeveloperPlus(request, response)) return;
		if (!services.bugAi) {
			return response.status(501).json({ error: 'AI bug analysis is not available on this deployment.' });
		}
		try {
			const finding = (session.findings ?? []).find(candidate => candidate.id === request.params.findingId);
			if (!finding) {
				return response.status(404).json({ error: 'That finding does not exist on this run.' });
			}
			const signal = AbortSignal.timeout(Number(process.env.QASE_BUG_AI_TIMEOUT_MS) || 120000);
			const result = await services.bugAi.analyzeFinding({
				// The stored finding row (already redacted at publish time) plus
				// its reviewRouting envelope — the analysis context builder
				// re-redacts every string fail-closed anyway.
				finding: { ...finding, runId: finding.runId ?? session.id },
				signal
			});
			signal.clear?.();
			// honest status mapping: failed → 502 (attempt failed), skipped →
			// 200 (honest skip: no model / disabled / cancelled), else 200.
			const status = result.status === 'failed' ? 502 : 200;
			response.status(status).json({
				ok: result.status !== 'failed',
				status: result.status,
				reason: result.reason ?? null,
				record: result.record,
				suggestions: result.suggestions ?? [],
				issues: result.issues ?? [],
				usage: result.usage ?? null
			});
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// Defense in depth: the only bug-creation path from a finding requires a
	// prior confirmation review record. The review endpoint above is the real
	// surface; this wrapper exists so programmatic callers cannot skip review.
	app.post('/api/bugs/from-finding', async (request, response) => {
		if (!services.bugs) {
			return response.status(501).json({ error: 'Bug tracking is not available on this instance.' });
		}
		if (!requireDeveloperPlus(request, response)) return;
		try {
			const { runId, findingId } = request.body ?? {};
			if (typeof runId !== 'string' || typeof findingId !== 'string') {
				return response.status(400).json({ error: 'runId and findingId are required.' });
			}
			const session = await services.runs.get(runId);
			if (!session) {
				return response.status(404).json({ error: 'No such test run.' });
			}
			const finding = (session.findings ?? []).find(candidate => candidate.id === findingId);
			if (!finding) {
				return response.status(404).json({ error: 'That finding does not exist on this run.' });
			}
			const { readReview, FindingReviewError } = await import('./qa/findingReview.js');
			const review = readReview(session, findingId);
			if (review?.state !== 'confirmed' || !review?.linkedBugNumber) {
				const error = new FindingReviewError('This finding has not been confirmed by review yet. Use the review endpoint first.', 'QASE_REVIEW_REQUIRED', 403);
				throw error;
			}
			const bug = await services.bugs.get(review.linkedBugNumber).catch(() => null);
			if (!bug) {
				return response.status(404).json({ error: `The linked bug ${review.linkedBugNumber} no longer exists.` });
			}
			response.json({ ok: true, bugNumber: review.linkedBugNumber, bug });
		} catch (error) {
			safeErrorResponse(request, response, error);
		}
	});

	// One-click bug retest: re-checks one finding (read-only) and records Fixed / Still broken.
	const retesting = new Set();
	const retest = options.retestFinding ?? retestFinding;
	app.post('/api/sessions/:id/findings/:findingId/retest', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		const finding = (session.findings ?? []).find(item => item.id === request.params.findingId);
		if (!finding) return response.status(404).json({ error: 'That bug does not exist on this run.' });
		if (session.mode !== 'qa') return response.status(400).json({ error: 'Retest is available for QA findings.' });
		// Finished = has its final report; a status left as running or queued must not block a retest.
		if (['running', 'awaiting_input', 'queued'].includes(session.status) && !session.report) return response.status(409).json({ error: 'Wait for the run to finish, then retest.' });
		const key = `${session.id}:${finding.id}`;
		if (retesting.has(key)) return response.status(409).json({ error: 'This bug is already being retested.' });
		retesting.add(key);
		try {
			const result = await retest({ session, finding, artifactStore: services.artifacts });
			finding.retests = [...(finding.retests ?? []), result].slice(-5);
			finding.lastRetest = result;
			const status = result.result === 'fixed' ? 'fixed' : result.result === 'still_broken' && finding.status !== 'wont_fix' ? 'open' : finding.status ?? 'open';
			const note = result.result === 'fixed' ? 'Confirmed fixed by retest.' : result.result === 'still_broken' ? 'Retest: still broken.' : undefined;
			const saved = await services.runs.setFindingStatus(session, finding.id, { status, ...(note ? { note } : {}) });
			response.json({ ok: true, retest: result, finding: saved });
		} catch (error) {
			safeErrorResponse(request, response, error);
		} finally {
			retesting.delete(key);
		}
	});
	app.delete('/api/sessions/:id', async (request, response) => {
		const session = await services.runs.get(request.params.id);
		if (!session) {
			response.json({ deleted: false });
			return;
		}
		if (services.agent.isRemote) await services.agent.stop(session.id);
		const deleted = await services.runs.delete(session.id);
		if (deleted) {
			const cleanup = await Promise.allSettled([
				Promise.resolve().then(() => services.secrets.clear(session.id)),
				Promise.resolve().then(() => services.artifacts?.removeAll(session.id)),
				Promise.resolve().then(() => services.agent.purgeArtifacts?.(session.id))
			]);
			const failed = cleanup
				.map((result, index) => result.status === 'rejected' ? index : -1)
				.filter(index => index >= 0);
			const deferred = services.agent.cleanupDeferred === true && failed.length === 0;
			if (!deferred && typeof services.runs.recordCleanup === 'function') {
				const errorCode = failed.length > 1
					? 'multiple_cleanup_failures'
					: failed[0] === 0 ? 'secret_clear_failed' : 'artifact_purge_failed';
				try {
					const referenceId = request.qaseRequestId
						? `request/${request.qaseRequestId}`
						: undefined;
					const attribution = referenceId ? { referenceId } : {};
					await services.runs.recordCleanup(session.id, failed.length > 0
						? { status: 'failed', errorCode, actorType: 'system', ...attribution }
						: { status: 'completed', actorType: 'system', ...attribution });
				} catch (error) {
					if (logger) logger.error('run.cleanup.attestation_failed', {
						requestId: request.qaseRequestId,
						errorName: error?.name ?? 'Error'
					});
					else console.error(`[Qase cleanup ${request.qaseRequestId ?? 'no-request-id'}] attestation failed`);
				}
			}
		}
		response.json({ deleted });
	});

	/** A URL starts a run; any other chat message steers the current one. */
	/**
	 * QA engine sign-in question. The running engine waits on record.qaAnswer;
	 * after a restart (no live waiter) the answer is applied and the run resumes.
	 */
	const SKIP_REPLY = /^(skip|no|nope|later|not now|public( pages)?( only)?|continue( without( signing in| login| an account)?)?|without (login|signing in))\b/i;
	async function answerQaCredentials(session, answer) {
		const record = services.runs.liveFor?.(session.id) ?? services.agent.getLiveState?.(session.id);
		if (answer.credentials) {
			await services.secrets.store(session.id, { QA_USERNAME: answer.credentials.username, QA_PASSWORD: answer.credentials.password });
			session.secretNames = await services.secrets.names(session.id);
			session.qaAuth = { ...(session.qaAuth ?? {}), authorized: true, ...(answer.credentials.loginUrl ? { loginUrl: answer.credentials.loginUrl } : {}) };
			await services.runs.addMessage(session, { role: 'user', kind: 'credentials', text: 'Shared a test account securely (stored encrypted for this run; never sent to the model).' });
		} else {
			await services.runs.addMessage(session, { role: 'user', kind: 'answer', text: answer.text || 'Continue with the public pages only.' });
		}
		if (typeof record?.qaAnswer === 'function') {
			record.qaAnswer(answer.credentials ? { credentials: { loginUrl: answer.credentials.loginUrl } } : { skip: true });
			return;
		}
		// No engine is waiting (the server restarted): record the decision and resume the run.
		if (session.hybrid && !answer.credentials) session.hybrid.credentialsDeclined = true;
		session.pendingQuestion = undefined;
		await services.runs.commit(session, 'question', { question: null });
		startTurn(session, { task: 'resume' });
	}

	/**
	 * Founder brief question. The running engine waits on record.founderReply;
	 * after a restart (no live waiter) the answer is saved and the run resumes.
	 */
	async function answerFounderBrief(session, text) {
		const answer = String(text ?? '').trim().slice(0, 1500);
		const record = services.runs.liveFor?.(session.id) ?? services.agent.getLiveState?.(session.id);
		await services.runs.addMessage(session, { role: 'user', kind: 'answer', text: answer || 'Skip' });
		if (typeof record?.founderReply === 'function') { record.founderReply({ text: answer }); return; }
		if (session.founder?.brief && answer && !/^(skip|no|nope|later|not now)/i.test(answer)) { session.founder.brief.goals = answer; session.founder.brief.answeredInChat = true; }
		if (session.founder?.phases) session.founder.phases.brief = { status: 'done', detail: answer ? 'answered in the conversation' : 'skipped' };
		session.pendingQuestion = undefined;
		await services.runs.commit(session, 'question', { question: null });
		startTurn(session, { task: 'resume' });
	}

	app.post('/api/sessions/:id/message', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		const text = String(request.body?.text ?? '').trim();
		if (!text) {
			response.status(400).json({ error: 'Message is empty.' });
			return;
		}
		if (session.mode === 'full') {
			// The Full review runs on its own; the only replies it takes are answers to a relayed question.
			if (session.pendingQuestion?.kind === 'founder_brief') { await fullReview.answerBrief(session, /^skip/i.test(text) ? '' : text); response.json({ ok: true }); return; }
			if (session.pendingQuestion?.kind === 'qa_credentials' && SKIP_REPLY.test(text)) { await fullReview.answerCredentials(session, { skip: true, text }); response.json({ ok: true }); return; }
			if (session.pendingQuestion?.kind === 'qa_credentials') { response.status(400).json({ error: 'Share the test account with the secure sign-in card, or reply skip.' }); return; }
			response.status(409).json({ error: 'A Full review runs on its own. Open one of its parts to follow it in detail.' });
			return;
		}
		if (session.mode === 'founder' && session.pendingQuestion?.kind === 'founder_brief') {
			await answerFounderBrief(session, text);
			response.json({ ok: true });
			return;
		}
		if (['qa', 'sqa', 'founder'].includes(session.mode) && session.pendingQuestion?.kind === 'qa_credentials') {
			// Passwords never go through the chat: only a "skip" reply is accepted here.
			if (SKIP_REPLY.test(text)) {
				await answerQaCredentials(session, { skip: true, text });
				response.json({ ok: true });
				return;
			}
			await services.runs.addMessage(session, { role: 'user', text: text.length > 400 ? `${text.slice(0, 400)}…` : text });
			await services.runs.addMessage(session, { role: 'agent', kind: 'qa-step', text: 'Please share the test account with the secure sign-in card below, so the password is encrypted and never stored in this conversation. Or reply **skip** to continue with the public pages only.' });
			response.json({ ok: true });
			return;
		}
		if (session.status === 'running' || services.agent.getLiveState(session.id).running) {
			response.status(409).json({ error: 'The agent is still working. Stop it before sending another instruction.' });
			return;
		}
		// #18637: the stop path could persist a reservation as uncertain/pending
		// even though its VERIFIED receipt was durably logged. Reconcile from the
		// durable receipt log before gating; only genuinely unaccounted usage
		// (no receipt, no log entry) stays blocked.

		const url = extractUrl(text);
		if (session.mode === 'founder' && !session.targetUrl && !url) {
			response.status(400).json({ error: 'Founder Mode needs a target URL before the review can start.' });
			return;
		}
		if (!session.targetUrl && session.hybrid?.approvedBusinessOutcome && url !== session.hybrid.approvedBusinessOutcome.target) {
			response.status(400).json({ error: 'Use the approved target URL for this BO-001 run.' });
			return;
		}
		if (session.mode === 'founder' && !session.targetUrl && url && session.founder?.scope?.target?.url) {
			const authorizedTargetUrl = new URL(session.founder.scope.target.url).toString();
			if (url !== authorizedTargetUrl) {
				response.status(400).json({ error: 'The requested URL does not match the authorized Founder Mode target.' });
				return;
			}
		}
		await services.runs.addMessage(session, { role: 'user', text });
		if (url && !session.targetUrl) {
			session.targetUrl = url;
			// Keep the engine tag when the host-based default title replaces it later.
			const engineSuffix = isEngineId(session.engine) && session.engine !== 'chromium' ? ` (${session.engine})` : '';
			session.title = `${new URL(url).host}${engineSuffix}`;
			if (session.mode === 'founder' && session.founder?.scope?.target) {
				session.founder.scope.target.url = url;
				session.founder.updatedAt = new Date().toISOString();
			}

			// Environmental pre-flight: detect split-horizon DNS (the run
			// container resolving a public hostname, or a name in its CNAME
			// chain, to a private endpoint with a mismatched certificate)
			// BEFORE the agent navigates. Without this, a browser that lands
			// on the internal endpoint reports a certificate error and the
			// run concludes "site unreachable" with a false CRITICAL —
			// observed for www.drytis.com behind a public CNAME pointing at
			// internal infrastructure. The note tells the agent (and the
			// report reader) that any TLS/connect failure for this host is
			// the environment's, not the site's.
			try {
				const probe = await (options.probeTargetReachability ?? probeTargetReachability)(url, { environment });
				if (!probe.ok && probe.unreachable) {
					await services.runs.addMessage(session, {
						role: 'system',
						text: `Pre-flight check: ${url} is not reachable from this environment (${probe.reason}). If every navigation attempt fails, record the run as blocked by network conditions rather than filing a site-unreachable defect, unless you can independently verify the site is down for the public internet.`,
						kind: 'warning'
					});
				} else if (probe.note === 'split-horizon-dns') {
					session.environmentNotes = [
						...(session.environmentNotes ?? []),
						{ host: new URL(url).hostname, note: 'split-horizon-dns', detail: probe.detail, ts: Date.now() }
					];
					await services.runs.addMessage(session, {
						role: 'system',
						text: `Environment note: ${probe.detail} If a browser shows a certificate error or connection failure for this host, treat it as an environmental limitation, do not file it as a site defect, and state the limitation in the final report.`,
						kind: 'warning'
					});
				}
			} catch { /* pre-flight must never block a run */ }

			await services.runs.commit(
				session,
				session.mode === 'founder' ? 'founder.target_bound' : 'session',
				{
					targetUrl: url,
					title: session.title,
					...(session.mode === 'founder' ? { authorizedTargetUrl: url } : {})
				}
			);
		}

		try {
			await services.agent.ensureRuntime(session);
		} catch (error) {
			const message = sanitizeErrorDetail(error);
			await services.runs.addMessage(session, { role: 'system', text: message, kind: 'error' });
			await services.runs.setStatus(session, 'error', message);
			response.status(500).json({ error: message });
			return;
		}

		const pending = session.pendingQuestion;
		startTurn(session, pending ? { resumeAnswer: text } : { task: text });
		if (!pending) {
			// Launcher hypothesis: do users deselect scope options or hit select-all?
			const scopeSelection = /focusing on:/i.test(text) ? 'focused' : 'default';
			track('run_launched', { mode: session.mode, scope_selection: scopeSelection, ...cohortFor(request.auth?.role) });
		}
		response.json({ ok: true });
	});

	app.post('/api/sessions/:id/answer', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!session.pendingQuestion) {
			response.status(409).json({ error: 'Nothing is waiting on an answer.' });
			return;
		}
		let answer = String(request.body?.answer ?? '').trim();
		if (!answer) {
			response.status(400).json({ error: 'Answer is empty.' });
			return;
		}
		if (session.mode === 'full') {
			if (session.pendingQuestion.kind === 'qa_credentials') await fullReview.answerCredentials(session, { skip: true, text: answer.slice(0, 400) });
			else if (session.pendingQuestion.kind === 'founder_brief') await fullReview.answerBrief(session, /^skip/i.test(answer) ? '' : answer);
			else { response.status(409).json({ error: 'Answer this question in the part of the review that asked it.' }); return; }
			response.json({ ok: true });
			return;
		}
		if (['qa', 'sqa', 'founder'].includes(session.mode) && session.pendingQuestion.kind === 'qa_credentials') {
			await answerQaCredentials(session, { skip: true, text: answer.slice(0, 400) });
			response.json({ ok: true });
			return;
		}
		if (session.mode === 'founder' && session.pendingQuestion.kind === 'founder_brief') {
			await answerFounderBrief(session, /^skip/i.test(answer) ? 'skip' : answer);
			response.json({ ok: true });
			return;
		}
		await services.runs.addMessage(session, { role: 'user', text: answer, kind: 'answer' });
		startTurn(session, { resumeAnswer: answer });
		response.json({ ok: true });
	});

	/** Credential answers are stored in the vault; only placeholders reach the agent. */
	app.post('/api/sessions/:id/credentials', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!session.pendingQuestion) {
			response.status(409).json({ error: 'Nothing is waiting on an answer.' });
			return;
		}

		const fields = request.body?.fields;
		if (!fields || typeof fields !== 'object' || Object.keys(fields).length === 0) {
			response.status(400).json({ error: 'No credentials supplied.' });
			return;
		}
		if (['qa', 'sqa', 'founder', 'full'].includes(session.mode) && session.pendingQuestion.kind === 'qa_credentials') {
			let account;
			try {
				account = validateTestAccount({ username: fields.QA_USERNAME, password: fields.QA_PASSWORD, authorized: request.body?.authorizeLogin === true, loginUrl: request.body?.loginUrl || undefined });
			} catch (error) {
				response.status(400).json({ error: error.message });
				return;
			}
			if (!account) {
				response.status(400).json({ error: 'Provide both the username and the password, or choose Continue without signing in.' });
				return;
			}
			if (session.mode === 'full') await fullReview.answerCredentials(session, { credentials: account });
			else await answerQaCredentials(session, { credentials: account });
			response.json({ ok: true, secretNames: ['QA_USERNAME', 'QA_PASSWORD'] });
			return;
		}
		const applyCredentials = async () => {
			const names = await services.secrets.store(session.id, fields);
			if (names.length === 0) {
				response.status(400).json({ error: 'No usable credentials supplied.' });
				return;
			}
			session.secretNames = await services.secrets.names(session.id);

			const note = String(request.body?.note ?? '').trim();
			const placeholders = names.map(name => `{{${name}}}`).join(', ');
			const answer = [
				'The credentials are stored in the host vault. You will not be shown the values.',
				`Fill the sign-in form using these literal placeholders as the browser_fill value: ${placeholders}.`,
				'The host substitutes the real secret at the keyboard. Never print, repeat or report a credential value.',
				note && `Note from the user: ${note}`
			].filter(Boolean).join(' ');

			await services.runs.addMessage(session, {
				role: 'user',
				kind: 'credentials',
				text: `Provided ${names.length} credential${names.length === 1 ? '' : 's'} securely: ${placeholders}`
			});
			await services.runs.commit(session, 'secrets', { secretNames: session.secretNames });
			startTurn(session, { resumeAnswer: answer });
			response.json({ ok: true, secretNames: names });
		};
		await applyCredentials();
	});

	app.post('/api/sessions/:id/stop', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (session.mode === 'full') { await fullReview.stop(session); response.json({ ok: true }); return; }
		await services.runs.commit(session, 'run.stop_requested');
		await services.agent.stop(session.id);
		response.json({ ok: true });
	});

	// Phase 22: evidence artifacts with environment + execution-level metadata.
	app.get('/api/sessions/:id/artifacts', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		response.json({ artifacts: (services.artifacts?.list(session.id) ?? []) });
	});

	app.get('/api/sessions/:id/artifacts/:artifactId', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		let found = null;
		try {
			found = services.artifacts?.get(session.id, request.params.artifactId);
		} catch (error) {
			// P14-2 (#25129): integrity failure — the artifact exists but its
			// bytes no longer match the persisted sha256 digest. Never serve
			// tampered evidence; 404 + integrity-failure audit security-event.
			if (error?.code === 'QASE_ARTIFACT_INTEGRITY') {
				try {
					services.auditLog?.record?.({
						// Identity falls back to the session owner: in embedded/local
						// mode request.auth may be absent, and buildAuditRecord drops
						// records with no userId AND no projectId — an integrity
						// failure must always be attributable.
						userId: request.auth?.userId ?? session.ownerUserId ?? null,
						projectId: null,
						category: 'security-event',
						operation: 'artifact-integrity-failure',
						resourceType: 'artifact',
						resourceId: `${session.id}/${request.params.artifactId}`,
						outcome: 'DENIED',
						detail: { reason: error.reason ?? 'checksum-mismatch', artifactId: error.artifactId ?? request.params.artifactId }
					});
				} catch { /* audit never breaks the request */ }
				response.status(404).json({ error: 'Artifact integrity failure: stored bytes do not match the recorded digest.', code: 'QASE_ARTIFACT_INTEGRITY' });
				return;
			}
			throw error;
		}
		if (!found) {
			response.status(404).json({ error: 'Unknown artifact.' });
			return;
		}
		// Phase 14 P14-1 (#25128): evidence access is auditable. The
		// owner-scope decision is already enforced by requireSession +
		// runs.get (ambient actor); record it explicitly here — never breaks
		// the request.
		try {
			services.auditLog?.record?.({
				userId: request.auth?.userId ?? null,
				projectId: null,
				category: 'evidence-access',
				operation: 'artifact-read',
				resourceType: 'artifact',
				resourceId: `${session.id}/${request.params.artifactId}`,
				outcome: 'ALLOWED',
				authorizationDecision: session.ownerUserId && request.auth?.userId && session.ownerUserId === request.auth.userId
					? 'owner'
					: `role=${request.auth?.role ?? 'none'}`,
				detail: { contentType: found.meta.contentType ?? null, executionLevel: found.meta.executionLevel ?? null }
			});
		} catch { /* audit never breaks the request */ }
		response.set('Content-Type', found.meta.contentType);
		response.set('X-Qase-Execution-Level', found.meta.executionLevel ?? 'UNKNOWN');
		response.set('X-Qase-Execution-Provider', found.meta.executionProvider ?? 'unknown');
		response.send(found.bytes);
	});

	app.get('/api/sessions/:id/report.md', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (session.mode === 'full') {
			await ensureFullReviewBrief(session);
			const markdown = buildFullReviewMarkdown(session);
			if (!markdown) { response.status(409).json({ error: 'The Full review has not finished yet.' }); return; }
			response.set('Content-Type', 'text/markdown; charset=utf-8').set('Content-Disposition', `attachment; filename="full-review-${session.id.slice(0, 8)}.md"`).send(markdown);
			return;
		}
		if (session.mode === 'sqa' && !session.report && !session.sqa?.assessment) {
			response.status(409).json({ error: 'The compliance assessment has not finished yet.' });
			return;
		}
		if (session.mode === 'founder' && (!session.founder?.report || !session.founder?.finalizedAt)) {
			response.status(409).json({ error: 'The Founder review has not finished yet.' });
			return;
		}
		let markdown;
		if (session.mode === 'sqa') {
			// Assessments made by the previous SQA engine have no compliance state; they export like a QA run.
			markdown = isSqaEngineSession(session) ? buildSqaMarkdown(session) : services.reports.buildMarkdown(session);
			// Append the submitter's own feedback (same section the QA report
			// embeds); attachUserFeedback scopes it to this run + user.
			const feedbackSection = buildFeedbackSectionMarkdown(await attachUserFeedback(session, request.auth?.userId));
			if (feedbackSection) markdown += `\n${feedbackSection}`;
			// Phase 12 (#22884): bugs confirmed from this run's reviewed
			// findings (review is session-generic) — appended the same way.
			const bugSection = buildBugSectionMarkdown(await attachReportedBugs(session));
			if (bugSection) markdown += `\n${bugSection}`;
		} else if (session.mode === 'founder') {
			// Reviews made by the previous Founder pipeline export like a QA run.
			markdown = isFounderEngineSession(session) ? buildFounderMarkdown(session) : services.reports.buildMarkdown(session);
			// Same USER FEEDBACK section as the QA/SQA reports (#16654):
			// the submitter's own feedback for THIS review, run-scoped.
			const founderFeedbackSection = buildFeedbackSectionMarkdown(await attachUserFeedback(session, request.auth?.userId));
			if (founderFeedbackSection) markdown += `\n${founderFeedbackSection}`;
			// Phase 12 (#22884): same confirmed-bugs append as SQA.
			const founderBugSection = buildBugSectionMarkdown(await attachReportedBugs(session));
			if (founderBugSection) markdown += `\n${founderBugSection}`;
		} else {
			markdown = services.reports.buildMarkdown(await attachReportedBugs(await attachMatrixCoverage(await attachUserFeedback(session, request.auth?.userId))));
		}
		response.type('text/markdown').send(markdown);
	});

	app.get('/api/sessions/:id/report.json', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		// DAE F3 (#24621): versioned, strictly validated execution-report
		// export. The report is built from REAL stored run state (findings,
		// coverage, report blocks) and validated with validateExecutionReport;
		// a validation failure refuses the export loudly (500 + reason) rather
		// than emitting a structurally invalid document.
		const base = new URL(request.protocol + '://' + request.get('host')).origin;
		const findings = session.findings ?? [];
		if (findings.length > 200) {
			// Honesty contract: never silently truncate. A run with more than
			// 200 findings refuses the export loudly with the true count.
			return response.status(409).json({ error: `This run has ${findings.length} findings, above the 200-finding export cap.`, findings: findings.length });
		}
		const bySeverity = {};
		for (const finding of findings) bySeverity[finding.severity] = (bySeverity[finding.severity] ?? 0) + 1;
		const coverage = session.report?.qaEngine?.coverage;
		const latency = services.latencyTracker ? services.latencyTracker.report().lightweightTargetSummary : undefined;
		const rawReport = {
			executionId: session.id,
			mode: session.mode ?? 'qa',
			status: session.status ?? 'completed',
			target: session.targetUrl,
			createdAt: session.startedAt ?? session.ts ?? Date.now(),
			counts: { total: findings.length, ...bySeverity },
			...(coverage ? { coverage: { pages: coverage.pages, viewports: coverage.viewports } } : {}),
			...(latency ? { performance: { latency: { routesMeasured: latency.routesMeasured, routesMet: latency.routesMet, routesMissed: latency.routesMissed, targetMs: 300 } } } : {}),
			findings,
			reports: [
				{ type: 'markdown', link: `${base}/api/sessions/${session.id}/report.md` },
				{ type: 'pdf', link: `${base}/api/sessions/${session.id}/report.pdf` }
			],
			...(session.report?.crossBrowserComparison ? { crossBrowserComparison: session.report.crossBrowserComparison } : {}),
			...(session.report?.crossBrowserPerformance ? { crossBrowserPerformance: session.report.crossBrowserPerformance } : {})
		};
		const outcome = validateExecutionReport(rawReport);
		if (!outcome.ok) {
			request.log?.error?.(`report.json: execution report failed schema validation`, { sessionId: session.id, errors: outcome.errors.slice(0, 10) });
			return response.status(500).json({ error: 'Execution report failed schema validation and was not exported.', details: outcome.errors.slice(0, 10).map(e => `${e.path}: ${e.message}`) });
		}
		response.set('Content-Disposition', `attachment; filename="qase-${session.mode || 'qa'}-report.json"`).type('application/json').send(JSON.stringify(outcome.value, null, 2));
	});

	app.get('/api/sessions/:id/fix-prompts.md', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		const findings = Array.isArray(session.findings) ? session.findings : [];
		if (findings.length === 0) {
			response.status(409).json({ error: 'This run has no findings to build fix prompts from.' });
			return;
		}
		const markdown = buildAllFixPromptsMarkdown(session);
		response.type('text/markdown').send(markdown);
	});

	app.get('/api/sessions/:id/report.pdf', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (session.mode === 'full') {
			if (!session.fullReview?.report) { response.status(409).json({ error: 'The Full review has not finished yet.' }); return; }
			await ensureFullReviewBrief(session);
		}
		if (session.mode === 'sqa' && !session.report && !session.sqa?.assessment) {
			response.status(409).json({ error: 'The compliance assessment has not finished yet.' });
			return;
		}
		if (session.mode === 'founder' && (!session.founder?.report || !session.founder?.finalizedAt)) {
			response.status(409).json({ error: 'The Founder review has not finished yet.' });
			return;
		}
		try {
			const pdf = await renderReportPdf(await attachReportedBugs(await attachUserFeedback(session, request.auth?.userId)));
			response.setHeader('Content-Type', 'application/pdf');
			response.setHeader('Content-Disposition', 'attachment; filename="qase-' + (session.mode === 'full' ? 'full-review' : session.mode || 'qa') + '-report.pdf"');
			response.send(pdf);
		} catch (error) {
			if (error?.code === 'QASE_PDF_BROWSER_UNAVAILABLE') {
				return response.status(503).json({ error: 'PDF rendering is temporarily unavailable.' });
			}
			safeErrorResponse(request, response, error, 500);
		}
	});

	const FEEDBACK_RATINGS = new Set(['up', 'down']);

	/** Thumbs up/down on a run. Last rating wins; owner-only. */
	app.post('/api/sessions/:id/feedback', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		const rating = request.body?.rating;
		if (!FEEDBACK_RATINGS.has(rating)) {
			response.status(400).json({ error: 'rating must be "up" or "down".' });
			return;
		}
		const note = String(request.body?.note ?? '').trim().slice(0, 2000) || undefined;
		session.feedback = { rating, ...(note ? { note } : {}), updatedAt: Date.now() };
		await services.runs.commit(session, 'feedback', { feedback: session.feedback });
		track('feedback', { rating, mode: session.mode, ...cohortFor(request.auth?.role) });
		response.json({ ok: true, feedback: session.feedback });
	});

	/** Drytis board push (dashboard side): accepts finding selection and pushes
	 *  signed tickets via the same delivery client the internal API uses. */
	app.post('/api/sessions/:id/drytis/push', async (request, response) => {
		const session = await requireSession(request, response);
		if (!session) return;
		if (!drytisDelivery?.deliveryClient || !drytisDelivery.ticketsTarget) {
			response.status(409).json({ error: 'Drytis ticket push is not configured on this instance.' });
			return;
		}
		if (!session.drytisIntegration) {
			response.status(409).json({ error: 'This run has no Drytis review attached.' });
			return;
		}
		const acceptedFindingIds = request.body?.acceptedFindingIds;
		if (!Array.isArray(acceptedFindingIds)
			|| acceptedFindingIds.some(id => typeof id !== 'string' || id.length === 0 || id.length > 200)) {
			response.status(400).json({ error: 'acceptedFindingIds must be an array of finding ids.' });
			return;
		}
		const state = session.drytisIntegration;
		const requestedAt = new Date().toISOString();
		const acceptedSet = new Set(acceptedFindingIds);
		const tickets = (session.findings ?? [])
			.filter(finding => acceptedSet.has(finding.id))
			.map(finding => ({
				id: finding.id,
				title: finding.title,
				body: [
					finding.actual ? `**Actual:** ${finding.actual}` : null,
					finding.expected ? `**Expected:** ${finding.expected}` : null,
					finding.steps?.length ? `**Steps:**\n${finding.steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}` : null,
					finding.evidence ? `**Evidence:** ${finding.evidence}` : null
				].filter(Boolean).join('\n\n'),
				severity: finding.severity,
				...(finding.engine ? { engine: finding.engine } : {}),
				...(finding.url ? { url: finding.url } : {}),
				...(finding.category ? { category: finding.category } : {})
			}));
		if (tickets.length === 0) {
			response.status(400).json({ error: 'No accepted findings to push.' });
			return;
		}
		const payload = {
			schemaVersion: 1,
			reviewId: state.externalReviewId,
			project: state.project,
			pushedAt: requestedAt,
			tickets
		};
		state.tickets = {
			acceptedFindingIds: [...acceptedSet],
			status: 'delivering',
			requestedAt
		};
		state.updatedAt = requestedAt;
		await services.runs.commit(session, 'drytis.tickets.requested', {
			accepted: tickets.length, origin: 'dashboard'
		});
		try {
			const receipt = await drytisDelivery.deliveryClient.deliver(drytisDelivery.ticketsTarget, payload, {
				idempotencyKey: `tickets-${session.id}-${tickets.map(ticket => ticket.id).sort().join(',')}`.slice(0, 128),
				correlationId: randomUUID()
			});
			const deliveredAt = new Date().toISOString();
			state.tickets = {
				acceptedFindingIds: [...acceptedSet],
				status: 'delivered',
				deliveredAt,
				ticketCount: tickets.length,
				...(Number.isInteger(receipt?.status) ? { upstreamStatus: receipt.status } : {})
			};
			state.updatedAt = deliveredAt;
			await services.runs.commit(session, 'drytis.tickets.completed', {
				ticketCount: tickets.length, origin: 'dashboard'
			});
			track('drytis_ticket_push', { tickets: tickets.length, mode: session.mode });
			response.json({ ok: true, tickets: state.tickets });
		} catch (error) {
			const failedAt = new Date().toISOString();
			state.tickets = {
				acceptedFindingIds: [...acceptedSet],
				status: 'failed',
				failedAt,
				error: { code: 'ticket_push_failed', message: 'The Drytis push did not complete.', retryable: true }
			};
			state.updatedAt = failedAt;
			await services.runs.commit(session, 'drytis.tickets.failed', { origin: 'dashboard' });
			response.status(502).json({ error: 'The Drytis push did not complete. Try again.' });
		}
	});

	/** Aggregated local usage counters. No PII. */
	app.get('/api/analytics/summary', (_request, response) => {
		try {
			response.json(summarize(ANALYTICS_DIR));
		} catch {
			response.json({ schemaVersion: 1, totalEvents: 0, events: {} });		}
	});

	// Phase 14 S1 (#22766): read-only audit-log surface. Owner/admin only —
	// the audit trail itself is security-sensitive (user + resource identities).
	if (services.auditLog) {
		app.get('/api/audit-log', async (request, response) => {
			try {
				if (!['owner', 'admin'].includes(request.auth?.role)) {
					return response.status(403).json({ error: 'Operator permission required.' });
				}
				const limit = Math.min(Math.max(1, Number(request.query.limit) || 100), 500);
				const records = services.auditLog.list({
					limit,
					category: typeof request.query.category === 'string' ? request.query.category.slice(0, 64) : null,
					userId: typeof request.query.userId === 'string' ? request.query.userId.slice(0, 128) : null
				});
				response.json({ records, persistenceErrors: services.auditLog.persistenceErrors?.() ?? [] });
			} catch (error) {
				response.status(500).json({ error: 'The audit log could not be read.' });
			}
		});
	}

	// Operator invite minting — registered after the auth middleware so
	// request.auth carries the caller's role.
	const inviteService = options.inviteService;
	if (inviteService) {
		// Per-operator rate limit on minting — spec controlled-pilot.md. Small
		// fixed budget: an operator never legitimately needs more than a
		// handful of codes per window; a hot loop minting thousands is a
		// script or a bug.
		const inviteMintThrottle = createAuthThrottle();
		app.post('/api/auth/invites', async (request, response, next) => {
			try {
				const operatorKey = request.auth?.userId ?? 'anonymous';
				const allowed = await inviteMintThrottle(authThrottleKey(`invite-mint:${operatorKey}`), 30);
				if (!allowed) { response.set('Retry-After', '900').status(429).json({ error: 'Too many invites minted in this window. Try again in 15 minutes.' }); return; }
				next();
			} catch (error) { authFailure(response, error); }
		});
		app.post('/api/auth/invites', async (request, response) => {
			if (!authRequired) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
			if (!requireOperator(request, response)) return;
			try {
				const invite = await inviteService.create({ note: request.body?.note, createdBy: request.auth?.userId });
				response.status(201).json(invite);
			} catch (error) {
				response.status(error?.status ?? 500).json({ error: error instanceof Error ? error.message : 'Could not create an invite.' });
			}
		});
		app.get('/api/auth/invites', async (request, response) => {
			if (!authRequired) { response.status(404).json({ error: 'Authentication is not configured.' }); return; }
			if (!requireOperator(request, response)) return;
			response.json({ invites: await inviteService.list() });
		});
	}

	// Operator-only pilot feedback review: every rating across all sessions,
	// newest first, with the optional note the user chose to type. This is the
	// review surface for the pilot gate (spec: controlled-pilot.md).
	app.get('/api/analytics/feedback', async (request, response) => {
		if (!requireOperator(request, response)) return;
		try {
			// listAll/getAny deliberately bypass per-user owner scoping — the
			// whole point of this endpoint is cross-user pilot feedback review,
			// already gated by the operator role check above.
			const listAll = services.runs.listAll ?? services.runs.list.bind(services.runs);
			const sessions = await listAll({ limit: 100 });
			const feedback = [];
			for (const summary of sessions) {
				const getAny = services.runs.getAny?.bind(services.runs) ?? services.runs.get.bind(services.runs);
				const session = await getAny(summary.id);
				if (session?.feedback?.rating) {
					feedback.push({
						sessionId: session.id,
						title: session.title,
						mode: session.mode,
						targetUrl: session.targetUrl,
						rating: session.feedback.rating,
						note: session.feedback.note,
						updatedAt: session.feedback.updatedAt
					});
				}
			}
			feedback.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
			response.json({ feedback });
		} catch {
			response.status(500).json({ error: 'Could not read feedback.' });
		}
	});

	app.get('/api/sessions/:id/events', async (request, response) => {
		let closed = false;
		let ready = false;
		let heartbeat;
		let unsubscribe;
		const cleanup = () => {
			closed = true;
			clearInterval(heartbeat);
			// Cleanup can precede asynchronous subscription completion. Clearing the
			// handle, rather than returning when closed, also disposes a late handle.
			const dispose = unsubscribe;
			unsubscribe = undefined;
			if (typeof dispose === 'function') {
				try { Promise.resolve(dispose()).catch(() => {}); } catch { /* connection already ended */ }
			}
		};
		const endStream = () => {
			cleanup();
			if (!response.destroyed && !response.writableEnded) response.end();
		};
		// A client can leave while either storage or Redis is still awaiting I/O.
		response.once('close', cleanup);
		response.once('error', cleanup);
		request.once('aborted', cleanup);
		const session = await requireSession(request, response);
		if (!session || closed || response.destroyed || response.writableEnded) return;

		response.writeHead(200, {
			'Content-Type': 'text/event-stream',
			'Cache-Control': 'no-cache, no-transform',
			Connection: 'keep-alive',
			'X-Accel-Buffering': 'no'
		});

		const write = chunk => {
			if (closed || response.destroyed || response.writableEnded) {
				cleanup();
				return;
			}
			try { response.write(chunk); } catch { endStream(); }
		};
		const send = event => {
			if (!ready || closed) return;
			try { write(`data: ${JSON.stringify(event)}\n\n`); } catch { endStream(); }
		};
		try {
			// Distributed transports subscribe to a session-scoped frame channel.
			// Awaiting it closes the race where the first live frame could be sent
			// before this API replica had joined that channel.
			unsubscribe = await services.events.subscribe(session.id, send);
		} catch {
			endStream();
			return;
		}
		if (closed || response.destroyed || response.writableEnded) {
			cleanup();
			return;
		}
		// The first bytes are the client's subscription-ready handshake. Sending
		// them before subscribing can lose a newly launched run's initial events.
		ready = true;
		write(': connected\n\n');

		try {
			const frame = services.agent.getLiveState(session.id).frame;
			if (frame) send({ type: 'frame', sessionId: session.id, frame });
		} catch {
			endStream();
			return;
		}
		if (!closed) heartbeat = setInterval(async () => {
			try {
				if (authRequired && !await authService.authenticate(requestAuthToken(request))) { endStream(); return; }
				if (!closed) write(': ping\n\n');
			} catch { endStream(); }
		}, heartbeatMs);
	});

	app.use('/api', (_request, response) => {
		response.status(404).json({ error: 'API route not found.' });
	});

	app.use((error, request, response, next) => {
		if (response.headersSent) {
			next(error);
			return;
		}
		// The Telegram webhook always answers 200 (Telegram retries non-200
		// aggressively); a JSON parse error there must not surface as 400.
		if (request.path === '/webhooks/telegram') {
			response.status(200).send('OK');
			return;
		}
		if (error?.type === 'entity.too.large') {
			response.status(413).json({ error: 'Request body is too large.' });
			return;
		}
		if (error instanceof SyntaxError && error?.status === 400) {
			response.status(400).json({ error: 'Request body is not valid JSON.' });
			return;
		}
		if (error?.name === 'RunVersionConflictError' || error?.code === 'RUN_VERSION_CONFLICT') {
			response.status(409).json({
				error: 'This run changed on another server. Refresh it and try again.'
			});
			return;
		}
		if (logger) logger.error('http.request.failed', {
			requestId: request.qaseRequestId,
			errorName: error?.name ?? 'Error'
		});
		else console.error(`[Qase server ${request.qaseRequestId ?? 'no-request-id'}]`, error instanceof Error ? error.message : String(error));
		response.status(500).json({ error: 'Unexpected server error.' });
	});

	// A Full review outlives a server restart: its parts resume on their own,
	// and the coordinator re-attaches to every review that has not finished.
	async function resumeFullReviews() {
		const all = typeof services.runs.listAll === 'function' ? await services.runs.listAll() : [];
		let resumed = 0;
		for (const summary of all ?? []) {
			if (summary?.mode !== 'full') continue;
			const parent = await (services.runs.getAny ?? services.runs.get).call(services.runs, summary.id).catch(() => undefined);
			if (parent && !parent.fullReview?.finalizedAt && fullReview.watch(parent)) resumed++;
		}
		return resumed;
	}
	if (options.resumeFullReviews !== false) {
		const timer = setTimeout(() => { void resumeFullReviews().catch(error => console.warn('[full-review] resume failed:', error?.message ?? error)); }, 1500);
		timer.unref?.();
	}

	return {
		app,
		access,
		demoEnabled,
		services,
		operations,
		fullReview,
		resumeFullReviews,
		whenIdle: () => Promise.allSettled([...activeTurns])
	};
}
