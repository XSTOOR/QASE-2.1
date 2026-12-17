import { createLocalApplicationServices } from './localServices.js';
import { createPostgresApplicationServices } from './postgresServices.js';
import { runPostgresMigrations } from './postgres/migrations.js';
import { createPostgresPool } from './postgres/pool.js';
import { createPostgresRunRepository } from './postgres/runRepository.js';
import { createTenantContext } from './tenancy.js';
import { createRedisEventTransport } from './redisEvents.js';
import { createPostgresExecutionQueue } from './postgres/executionQueue.js';
import { createDistributedApiAgent } from './distributedExecution.js';
import { createDistributedSecrets } from './distributedSecrets.js';
import { createLocalAuthService, createPostgresAuthService } from './auth.js';
import { createEnvironmentService, createLocalEnvironmentBackend } from './environmentService.js';
import { registerCatalogProvider } from './catalogProviderRegistry.js';
import { createBrowserstackCatalogProvider } from './browserstackCatalogProvider.js';
import { createPostgresEnvironmentRepository } from './postgres/environmentRepository.js';
import { createLocalDeviceCatalogBackend } from './localDeviceCatalog.js';
import { createPostgresDeviceCatalogRepository } from './postgres/deviceCatalogRepository.js';
import { createDeviceRuntimeManager } from './deviceRuntime/manager.js';
import { createLocalSimulationProvider } from './deviceRuntime/localSimulationProvider.js';
import { createBrowserstackRuntimeProvider } from './deviceRuntime/browserstackRuntimeProvider.js';
import { createNullRealDeviceProvider } from './deviceRuntime/nullRealDeviceProvider.js';
import { createTestCaseService, createLocalTestCaseBackend, createLocalExecutionHistory } from './testCaseService.js';
import { createPostgresTestCaseRepository } from './postgres/testCaseRepository.js';
import { createBugService, createLocalBugBackend } from './bugService.js';
import { createPostgresBugRepository } from './postgres/bugRepository.js';
import { createCoverageService } from './coverageService.js';
import { createMatrixService, createLocalMatrixBackend } from './matrixService.js';
import { createPostgresMatrixRepository } from './postgres/matrixRunRepository.js';
import { createTestCaseAutogen, autogenSettingsFromEnv } from './testCaseAutogen.js';
import { createDomTestGenerationService } from './qa/domTestGen/service.js';
import { createEdgeJobRunner } from './qa/domTestGen/edgeJobs.js';
import { createAiTestGenerationRepository } from './postgres/aiTestGenerationRepository.js';
import { createBugAnalysisService, bugAiSettings } from './qa/bugDetection/ai.js';
import { runBugDetection, phaseOutputsFromSession } from './domIntelligence/bugDetection.js';
import { createBugDetectionService } from './qa/bugDetection/service.js';
import { getConfig as readModelConfig } from './config.js';
import { createPhaseStateService, createLocalPhaseStateBackend } from './domPhaseExecution/phaseState.js';
import { createLocalExecutionLogBackend } from './domPhaseExecution/executionLog.js';
import { createExecutionController } from './domPhaseExecution/executionController.js';
import { createPostgresPhaseExecutionRepository } from './postgres/phaseExecutionRepository.js';
import { createPostgresPageInventoryRepository } from './postgres/pageInventoryRepository.js';
import { createPostgresSecurityGrantRepository } from './postgres/securityGrantRepository.js';
import { createPostgresUnifiedExecutionRepository } from './postgres/unifiedExecutionRepository.js';
import { createPostgresRecordingRepository } from './postgres/recordingRepository.js';
import { createPostgresPlanVersionRepository } from './postgres/planVersionRepository.js';
import { PHASE_CATALOG, PHASE_COUNT } from './domPhaseExecution/phaseCatalog.js';
import { EDGE_PHASE_CATALOG, EDGE_PHASE_COUNT } from './domPhaseExecution/edgePhaseCatalog.js';
import { buildFinalReport } from './domPhaseExecution/finalReport.js';
import { edgeEnvironmentProbe } from './domPhaseExecution/edgeEnvironmentProbe.js';
import { createPostgresEdgeOrchestrationRepository } from './postgres/edgeOrchestrationRepository.js';
import { createPostgresCaseExecutionHistoryRepository } from './postgres/caseExecutionHistoryRepository.js';
import { createPostgresExecutionHistory } from './postgres/caseExecutionHistoryService.js';
import { createPostgresInvestigationRepository } from './postgres/investigationRepository.js';

export const RUN_STORE_MODES = Object.freeze(['local', 'postgres']);
export const EXECUTION_MODES = Object.freeze(['local', 'distributed']);

/**
 * Auto-generate test cases when a QA run publishes its report. Subscribes to
 * the run bus; failures are logged and swallowed so generation can never
 * affect the run itself. Called for both local and postgres service paths.
 */
function attachTestCaseAutogen({ services, environment, getConfig }) {
	if (!services?.testCases || typeof services.runs?.subscribeGlobal !== 'function') return;
	const configProvider = getConfig ?? readModelConfig;
	// Reusable engine for the API surface ("Generate from run"); the same
	// settings and config resolution the bus trigger uses.
	const generating = new Map();
	services.testCaseAutogen = {
		async generateForRun(session) {
			if (generating.has(session.id)) return generating.get(session.id);
			if (session.domCaseGeneration?.status === 'Completed') return { created: [], skipped: 'already-generated', path: 'dom', status: 'Skipped' };
			const engine = createTestCaseAutogen({
				environment,
				testCases: services.testCases,
				settings: autogenSettingsFromEnv(environment),
				config: configProvider(),
				logger: (line) => console.log(line)
			});
			const job = engine.generateForSession(session).catch(error => {
				if (!session.report?.qaEngine?.domCaseEvidence) throw error;
				return {created:[],duplicates:[],path:'dom',status:'Failed',issues:['Generation could not read or update the case store.']};
			}).then(async result => {
				if (result.path === 'dom') {
					session.domCaseGeneration = { status: result.status, issues: result.issues, duplicates: result.duplicates, created: [...new Set([...(session.domCaseGeneration?.created ?? []),...result.created.map(c => c.caseNumber)])], at: Date.now() };
					await services.runs.commit(session, 'test_cases.generated', { generation: session.domCaseGeneration });
				}
				return result;
			}).finally(() => generating.delete(session.id));
			generating.set(session.id, job);
			return job;
		}
	};
	services.runs.subscribeGlobal(async (sessionId, event) => {
		try {
			if (event?.type !== 'report') return;
			const session = services.runs.get ? await services.runs.get(sessionId) : null;
			if (!session) return;
			await services.testCaseAutogen.generateForRun(session);
		} catch (error) {
			console.log(`[autogen] generation failed for run ${sessionId}: ${error?.message ?? error}`);
		}
	});
}

/**
 * DOM Intelligence Phase 11 (#22037) + Phase 12 Option A (#22880):
 * cross-phase bug detection. On every engine 'report' event, correlates
 * the stashed phase reports (session.domIntelPhaseReports — set by the
 * QA/SQA/Founder engines just before bridge disposal) plus committed
 * layout/a11y analyses into merged findings, publishes them through the
 * run store, and routes verified-defect candidates to HUMAN REVIEW with
 * a pre-filled bug draft. The engine NEVER auto-creates bugs (Option A,
 * user-approved) — bug creation happens only through the finding-review
 * workflow. Default OFF; enabled with QASE_BUG_DETECTION === 'true'.
 * Never auto-marks anything fixed.
 */
function attachBugDetection({ services, environment = process.env }) {
	if (!services?.bugs || typeof services.runs?.subscribeGlobal !== 'function') return;
	if (String(environment.QASE_BUG_DETECTION ?? '') !== 'true') return;

	// Phase 12 (#22880): the full BugDetectionService — verification,
	// root-cause, evidence manifests, duplicate labels, review routing.
	const bugDetectionService = createBugDetectionService({
		runStore: services.runs,
		bugService: services.bugs,
		priorFindings: () => services.runs.aggregateFindings?.({ limit: 200 }) ?? [],
		priorBugs: services.bugs.list ? () => services.bugs.list({}) : null,
		env: environment,
	});

	services.domIntelBugDetection = {
		service: bugDetectionService,
		async detectForRun(session) {
			// Phase 12 Option A: the full service pass — collect from the
			// stashed phase reports + committed analyses, correlate, merge,
			// publish, enrich with verification/root-cause/evidence/duplicate
			// records, and route verified defects to human review. The legacy
			// runBugDetection pipeline remains exported for API compatibility
			// but no longer auto-creates bugs either (bugs always []).
			return bugDetectionService.detectForSession({ session });
		}
	};
	services.runs.subscribeGlobal(async (sessionId, event) => {
		try {
			if (event?.type !== 'report') return;
			const session = services.runs.get ? await services.runs.get(sessionId) : null;
			if (!session) return;
			const result = await services.domIntelBugDetection.detectForRun(session);
			if (result.status === 'failed') {
				console.warn(`[bug-detection] failed for run ${sessionId}: ${result.errors[0] ?? 'unknown cause'}`);
			}
		} catch (error) {
			console.warn(`[bug-detection] failed for run ${sessionId}: ${error?.message ?? error}`);
		}
	});

	// Phase 12 (#22883): the advisory AI bug-analysis service (#22882). Built
	// lazily per process (config read at request time, same as domTestGen).
	// ON-DEMAND only — a run never spends model budget implicitly; the
	// reviewer explicitly requests an analysis from the review surface.
	let cachedAnalysisService = null;
	const analysisFactory = () => {
		cachedAnalysisService ??= createBugAnalysisService({
			environment,
			config: readModelConfig(),
			runStore: services.runs,
			logger: line => console.warn(`[bug-ai] ${line}`)
		});
		return cachedAnalysisService;
	};
	services.bugAi = {
		version: '1.0.0',
		async analyzeFinding({ finding, signal = null }) {
			const service = analysisFactory();
			// Usage accounting lands on the run's session — the caller passes
			// it explicitly (never derived from the finding).
			const session = finding?.runId && services.runs?.get ? await services.runs.get(finding.runId).catch(() => null) : null;
			return service.analyzeFinding({ finding, signal, session });
		},
		settings: bugAiSettings(environment)
	};
}

/**
 * Phase 11 (#22676): the DOM-intelligence AI test-case generation service.
 * Reuses the existing QA model layer (createQaModels via domTestGen's service)
 * with the same config resolution as the classic autogen — no separate AI
 * platform, no new stores. Exposed on services.domTestGen for the API surface;
 * generation stays ON-DEMAND (never wired to the run bus — human-initiated
 * only) so no run ever spends model budget implicitly.
 */
function attachDomTestGeneration({ services, environment, getConfig, aiRepo = null }) {
	if (!services?.testCases) return;
	const configProvider = getConfig ?? readModelConfig;
	// One in-flight generation per run — a second concurrent request returns
	// the same promise instead of double-spending the model budget.
	const generating = new Map();
	// Phase 11 Stage 2 (#23989): cancel wiring. Each in-flight generation
	// registers its AbortController so POST /api/test-cases/generate/:jobId/cancel
	// can abort the actual model spend, not just flip the DB job row. Keyed by
	// BOTH session id and jobId (jobId known once persist.js creates it) —
	// cancel arrives by jobId, generation starts by sessionId.
	const abortControllers = new Map();
	function abortInFlight(key) {
		const controller = abortControllers.get(key);
		if (!controller) return false;
		try { controller.abort(); } catch { /* already settled */ }
		return true;
	}
	const factory = () => createDomTestGenerationService({
		testCases: services.testCases,
		environment,
		config: configProvider(),
		runStore: services.runs,
		logger: line => console.warn(`[domtestgen] ${line}`),
	});
	// Lazily build once per process; QASE_DOMGEN_* flags are read from the
	// same environment each call (settings are captured per service instance,
	// which is built once — env changes need a container restart, same as
	// the classic autogen).
	services.domTestGen = {
		version: '1.1.0',
		async generateForRun(session, { categories = [], signal = null } = {}) {
			if (!session?.id) return { status: 'skipped', path: null, cases: [], issues: ['A run session is required.'], created: [], duplicates: [], counts: { accepted: 0, created: 0 } };
			if (generating.has(session.id)) {
				// Await the in-flight job — the concurrent caller gets the SAME
				// honest result (status/cases/created/usage/…) plus a note that
				// it joined an in-flight request. No second model spend.
				const existing = await generating.get(session.id);
				return { ...existing, issues: [...(existing.issues ?? []), 'This result comes from a generation request that was already in flight for the run; no second generation was started.'], deduplicated: true };
			}
			// Phase 11 Stage 2 (#23989): dedicated AbortController per
			// generation; external timeout signals are combined via listeners
			// so BOTH timeout and user cancel abort the in-flight call.
			const controller = new AbortController();
			const onExternalAbort = () => controller.abort();
			if (signal) {
				if (signal.aborted) controller.abort();
				else signal.addEventListener('abort', onExternalAbort, { once: true });
			}
			const sessionKey = String(session.id);
			abortControllers.set(sessionKey, controller);
			const job = (async () => {
				const { generateAndPersistForRun } = await import('./qa/domTestGen/persist.js');
				return await generateAndPersistForRun({
					service: serviceRef(),
					session,
					testCases: services.testCases,
					categories,
					signal: controller.signal,
					runStore: services.runs,
					// Phase 11 Safari (#23425): migration-061 job/mapping/review
					// repository when the postgres pool exists (local mode: null,
					// reported honestly as unavailable).
					aiRepo: aiRepoProxy,
					specifications: (await listSpecifications(session)).map(toSpecEntry),
				});
			})().finally(() => {
				generating.delete(session.id);
				// Clean up every registry entry this generation owned.
				for (const [key, registered] of abortControllers) {
					if (registered === controller) abortControllers.delete(key);
				}
				if (signal) signal.removeEventListener('abort', onExternalAbort);
			});
			generating.set(session.id, job);
			// Exposed for the API layer: register jobId keys + abort by any key.
			job.__abortController = controller;
			job.__sessionKey = sessionKey;
			return job;
		},
		// Phase 11 Stage 2 (#23989): cancel by run/session id or jobId —
		// returns true when an in-flight generation was actually aborted.
		abortGenerationFor(key) {
			return abortInFlight(String(key));
		},
		// Phase 11 Stage 2 (#23989): register an extra lookup key (jobId once
		// persist.js creates the job row) pointing at the same controller.
		registerAbortKey(key, jobId) {
			const controller = abortControllers.get(String(key));
			if (!controller || !jobId) return false;
			abortControllers.set(String(jobId), controller);
			return true;
		},
		// Phase 11 Safari (#23426): persist ONLY reviewer-approved records from
		// a staged preview batch — same pipeline, duplicates and review gating
		// included; never auto-approved, never auto-executed.
		async persistApproved(session, { records = [], batchId = null, reviewer = 'reviewer' } = {}) {
			if (!session?.id || !Array.isArray(records) || !records.length) {
				return { created: [], duplicates: [], skipped: { exact: 0 }, issues: ['No approved records to persist.'], counts: { accepted: 0, created: 0 } };
			}
			const { persistGeneratedCases } = await import('./qa/domTestGen/persist.js');
			const result = { status: 'completed', path: null, cases: records, issues: [] };
			const persisted = await persistGeneratedCases({
				session,
				result,
				testCases: services.testCases,
				specifications: (await listSpecifications(session)).map(toSpecEntry),
				logger: line => console.warn(`[domtestgen] ${line}`),
			});
			// Review decisions on the saved cases are recorded in the AI
			// generation repository (append-only) — best effort.
			if (aiRepo?.recordReviewDecision) {
				for (const record of persisted.created ?? []) {
					try {
						await aiRepo.recordReviewDecision({ jobId: null, caseNumber: record.caseNumber, reviewer, decision: 'approved', note: `Saved from preview batch ${batchId ?? 'unknown'}.` });
					} catch { /* best effort */ }
				}
			}
			return persisted;
		},
	};
	// Phase 11 Stage 2 (#23989): proxy around the real aiRepo. persist.js
	// still talks to the repository exactly as before; the proxy just
	// observes createGenerationJob + updateGenerationJobStatus(jobId,
	// 'cancelled') so (a) the jobId maps to the in-flight controller for
	// cancel-by-jobId and (b) a repository-side cancel also aborts the
	// live generation (single cancel surface, both directions).
	const aiRepoProxy = aiRepo ? new Proxy(aiRepo, {
		get(target, prop) {
			const value = target[prop];
			if (prop !== 'createGenerationJob' && prop !== 'updateGenerationJobStatus') return value;
			if (typeof value !== 'function') return value;
			if (prop === 'createGenerationJob') {
				return async (...args) => {
					const jobId = await value.apply(target, args);
					if (jobId) {
						// persist.js calls createGenerationJob({ runId, sessionId,
						// categories, createdBy, scope }) — the session key the
						// controller was registered under is session.id (the run id).
						const sessionArg = args[0] ?? {};
						const key = String(sessionArg.sessionId ?? sessionArg.runId ?? '');
						if (key && abortControllers.has(key)) {
							abortControllers.set(String(jobId), abortControllers.get(key));
						}
					}
					return jobId;
				};
			}
			return async (jobId, status, ...rest) => {
				const applied = await value.apply(target, [jobId, status, ...rest]);
				if (status === 'cancelled') abortInFlight(String(jobId));
				return applied;
			};
		},
	}) : null;
	// Shared lazily-constructed service instance (built on first use so the
	// model config is read at request time, not boot time).
	let cachedService = null;
	const serviceRef = () => cachedService ?? (cachedService = factory());

	// Phase 11 Edge (#24933): the Edge-track job runner wraps the Edge
	// generation service with the §14 job-state taxonomy, cancellation, and
	// coverage/revalidation views. Same aiRepo (migration-061 entities) — no
	// new infrastructure, no second LLM seam. The existing-case service for
	// the §8 duplicate pass is read lazily (services.testCases is built below
	// this point in the factory order) — the API route also passes it per
	// request; both resolve to the same service.
	const edgeJobRunner = createEdgeJobRunner({
		aiRepo: aiRepoProxy,
		logger: line => console.warn(`[edge-testgen] ${line}`),
	});
	services.domTestGen.edgeJobs = {
		version: edgeJobRunner.version,
		startEdgeGeneration: (input = {}) => edgeJobRunner.startEdgeGeneration({
			...input,
			existingCasesService: input.existingCasesService ?? services.testCases ?? null,
		}),
		cancelEdgeJob: edgeJobRunner.cancelEdgeJob,
		getJobView: edgeJobRunner.getJobView,
	};

	async function listSpecifications(session) {
		try {
			return await services.testCases.list({});
		} catch {
			return [];
		}
	}
	function toSpecEntry(record) {
		return {
			caseNumber: record.caseNumber,
			title: record.title,
			steps: (record.steps ?? []).slice(0, 6),
			expected: record.expected ?? null,
			source: record.source ?? null,
		};
	}
}

export function configuredExecutionMode(environment = process.env) {
	const mode = String(environment.QASE_EXECUTION_MODE ?? 'local').trim().toLowerCase();
	if (!EXECUTION_MODES.includes(mode)) {
		throw new TypeError(`QASE_EXECUTION_MODE must be one of: ${EXECUTION_MODES.join(', ')}.`);
	}
	return mode;
}

export function configuredRunStore(environment = process.env) {
	const mode = String(environment.QASE_RUN_STORE ?? 'local').trim().toLowerCase();
	if (!RUN_STORE_MODES.includes(mode)) {
		throw new TypeError(`QASE_RUN_STORE must be one of: ${RUN_STORE_MODES.join(', ')}.`);
	}
	return mode;
}

export function migrateOnPostgresStartup(environment = process.env) {
	const configured = environment.QASE_DATABASE_MIGRATE_ON_START;
	if (configured === undefined || configured === '') {
		return environment.NODE_ENV !== 'production';
	}
	const value = String(configured).trim().toLowerCase();
	if (value === 'true') return true;
	if (value === 'false') return false;
	throw new TypeError('QASE_DATABASE_MIGRATE_ON_START must be true or false.');
}

export function recoverPostgresRunsOnStartup(environment = process.env) {
	const configured = environment.QASE_POSTGRES_RECOVER_ACTIVE_RUNS;
	if (configured === undefined || configured === '') {
		return environment.NODE_ENV !== 'production';
	}
	const value = String(configured).trim().toLowerCase();
	if (value === 'true') return true;
	if (value === 'false') return false;
	throw new TypeError('QASE_POSTGRES_RECOVER_ACTIVE_RUNS must be true or false.');
}

/**
 * Selects exactly one authoritative run store. PostgreSQL failures are fatal;
 * silently falling back to local JSON would create split-brain run histories.
 * The selected store also receives the matching account/profile adapter so
 * authentication and run ownership cannot diverge between environments.
 */
export async function createConfiguredApplicationServices(options = {}) {
	const environment = options.environment ?? process.env;
	const mode = configuredRunStore(environment);
	const executionMode = configuredExecutionMode(environment);
	const executionRole = options.executionRole ?? 'api';
	if (!['api', 'worker'].includes(executionRole)) throw new TypeError('executionRole must be api or worker.');
	const tenantContext = createTenantContext(environment);

	if (mode === 'local') {
		if (executionMode === 'distributed') throw new Error('Distributed execution requires QASE_RUN_STORE=postgres.');
		// Phase 21: create the manager FIRST so every run turn can consult it.
		// RT1 (#14680): no external device-testing provider participates in
		// availability or execution. QASE's own runtime = the local simulation
		// provider (real local binaries + emulated device profiles). The
		// BrowserStack provider is registered ONLY when credentials are
		// explicitly configured AND the operator opts in via
		// QASE_ENABLE_EXTERNAL_PROVIDERS=true — otherwise it stays dormant and
		// never upgrades availability.
		const externalEnabled = String(process.env.QASE_ENABLE_EXTERNAL_PROVIDERS ?? '').trim().toLowerCase() === 'true';
		const stackCredentials = Boolean(String(process.env.BROWSERSTACK_USERNAME ?? '').trim())
			&& Boolean(String(process.env.BROWSERSTACK_ACCESS_KEY ?? '').trim());
		const runtimeProviders = [createLocalSimulationProvider()];
		if (externalEnabled && stackCredentials) runtimeProviders.push(createBrowserstackRuntimeProvider());
		runtimeProviders.push(createNullRealDeviceProvider());
		const deviceRuntime = options.createDeviceRuntimeManager?.() ?? createDeviceRuntimeManager({
			providers: runtimeProviders
		});
		const services = (options.createLocalServices ?? createLocalApplicationServices)({ tenantContext, deviceRuntime });
		services.tenantContext = tenantContext;
		await services.auth?.load?.();
		await services.runs.load();
		const deviceCatalog = options.createLocalDeviceCatalog?.() ?? createLocalDeviceCatalogBackend();
		await deviceCatalog.seed();
		services.environments = createEnvironmentService(
			options.createLocalEnvironmentBackend?.({ catalogBackend: deviceCatalog }) ?? createLocalEnvironmentBackend({ catalogBackend: deviceCatalog }),

			{ tenantContext }
		);
		// #14275 (Phase 2): register the BrowserStack catalog provider
		// (inert without credentials) BEFORE seeding so the registry-sourced
		// seed can merge provider overlays.
		registerCatalogProvider(createBrowserstackCatalogProvider());
		await services.environments.seed();
		services.environments.attachCatalog(deviceCatalog);
		services.deviceCatalog = deviceCatalog;
		const localTestCaseBackend = options.createLocalTestCaseBackend?.() ?? createLocalTestCaseBackend();
		services.testCases = createTestCaseService(
			localTestCaseBackend,
			{
				environments: services.environments, tenantContext,
				// P13-5 (#24993): local-mode per-case execution history (bounded
				// in-record executions array, .qase/test-cases.json durable).
				executionHistory: createLocalExecutionHistory(localTestCaseBackend),
			}
		);
		// Phase 6: bug reports with BUG-XXXX ids + auto environment association.
		services.bugs = createBugService(
			options.createLocalBugBackend?.() ?? createLocalBugBackend(),
			{ environments: services.environments, runs: services.runs, tenantContext }
		);
		// Phase 11 B (#21821): expose the (read-only, tenant-scoped) bug list to
		// the QA dedupe engine via the run-store handle. qa/index.js calls
		// runStore.priorBugs(session); failures degrade to no bug matches.
		if (services.runs && typeof services.runs.priorBugs !== 'function') {
			services.runs.priorBugs = async () => {
				try { return await services.bugs.list({ limit: 100 }); } catch { return []; }
			};
		}
		// Phase 12 T8: tenant-scoped bug SERVICE handle for verified-finding
		// filing (qa/index.js opts in via QASE_FILE_DOM_BUGS). Absent hook →
		// filing stays off; nothing else changes.
		if (services.runs && typeof services.runs.fileBugs !== 'function') {
			services.runs.fileBugs = async () => services.bugs;
		}
		// UCB-10 (#24469): tenant-scoped test-case service handle for the QA
		// engine's execution stamping (qa/index.js passes it as runStore.testCases;
		// the engine's stampCaseExecution is best-effort — an absent hook just
		// means the run outcome is not stamped back on the case record).
		if (services.runs && typeof services.runs.testCases !== 'function') {
			services.runs.testCases = () => services.testCases;
		}
		// Phase 05.5: local mode has no postgres repository — the snapshot
		// engine persists through runStore.commit (the Phase 4 local path).
		// The REST routes serve the session summary list from the aggregate.
		services.domSnapshotRepository = null;
		// DOM Phase Execution Controller (#23200): local JSON state store. The
		// controller is inert for existing runs — this only registers the
		// service (routes land in a later phase).
		services.domPhaseState = createPhaseStateService(
			options.createLocalPhaseStateBackend?.() ?? createLocalPhaseStateBackend({ stateDirectory: '.qase' }),
			{ catalog: PHASE_CATALOG },
		);
		// DOM Phase Execution Controller (#23201/#23202): local execution log
		// (append-only JSON) + the controlled execution controller itself. The
		// controller only ever executes explicitly requested phase suites;
		// inert for existing QA/SQA/Founder runs.
		services.domPhaseExecutions = createLocalExecutionLogBackend({ logDirectory: '.qase' });
		services.domPhaseController = createExecutionController({
			state: services.domPhaseState,
			executions: services.domPhaseExecutions,
			catalog: PHASE_CATALOG,
			// Real evidence artifacts via the shared artifact store (Phase 22
			// conventions) — stored under .qase/artifacts/<executionId>/.
			evidenceStore: services.artifacts ?? null,
		});
		// §13 controller-wide final report (aggregate of real state + log).
		services.domPhaseFinalReport = buildFinalReport({
			state: services.domPhaseState,
			executions: services.domPhaseExecutions,
			catalog: PHASE_CATALOG,
		});
		// Catalog accessor for the API registry route (per-phase dependency
		// status chip) — one frozen instance shared by all consumers.
		services.domPhaseCatalog = {
			get: (number) => PHASE_CATALOG.get(Number(number)) ?? null,
			count: PHASE_COUNT,
		};
		// EDGE DOM Phase Execution Controller track (#24337/#24339): the same
		// controller/state/log/final-report layers, driven by the Edge catalog
		// (14 Edge DOM phases seeded Not Started — no verified Edge history
		// exists), its own state file and execution log, and the REAL-msedge
		// environment probe (never Chromium substitution). Inert for existing
		// runs; the Edge routes land in app.js next to the Safari ones.
		services.edgeDomPhaseState = createPhaseStateService(
			createLocalPhaseStateBackend({ stateDirectory: '.qase', stateFile: 'edgeDomPhaseState.json', catalog: EDGE_PHASE_CATALOG }),
			{ catalog: EDGE_PHASE_CATALOG },
		);
		services.edgeDomPhaseExecutions = createLocalExecutionLogBackend({ logDirectory: '.qase', logFile: 'edgeDomPhaseExecutions.json' });
		services.edgeDomPhaseController = createExecutionController({
			state: services.edgeDomPhaseState,
			executions: services.edgeDomPhaseExecutions,
			catalog: EDGE_PHASE_CATALOG,
			evidenceStore: services.artifacts ?? null,
			environmentOptions: { environmentProbe: edgeEnvironmentProbe },
		});
		services.edgeDomPhaseFinalReport = buildFinalReport({
			state: services.edgeDomPhaseState,
			executions: services.edgeDomPhaseExecutions,
			catalog: EDGE_PHASE_CATALOG,
			environmentOptions: { environmentProbe: edgeEnvironmentProbe },
		});
		services.edgeDomPhaseCatalog = {
			get: (number) => EDGE_PHASE_CATALOG.get(Number(number)) ?? null,
			count: EDGE_PHASE_COUNT,
		};
		// Phase 21: device runtime manager with the three honest providers.
		services.deviceRuntime = deviceRuntime;
		// #14633 (NI02 Phase 1): server-side matrix runs — orchestrator hooks
		// are bound by app.js where the session-creation machinery lives.
		// Created BEFORE coverage so the coverage service can bind its list.
		services.matrix = createMatrixService(
			options.createLocalMatrixBackend?.() ?? createLocalMatrixBackend(),
			{ environments: services.environments, runs: services.runs, testCases: services.testCases }
		);
		// Phase 7: coverage dashboard aggregation (test cases × environments × runs).
		services.coverage = createCoverageService({
			testCases: services.testCases,
			environments: services.environments,
			runs: services.runs,
			listRuns: services.runs.listAll?.bind(services.runs),
			listMatrixRuns: services.matrix?.list?.bind(services.matrix),
			tenantContext
		});
		attachTestCaseAutogen({ services, environment, getConfig: options.getConfig });
		// Phase 11 Safari (#23425): AI-generation job/mapping/review repository
		// — local mode has NO postgres pool; jobs stay in-memory via the
		// serviceFactory single-flight map, honestly reported as unavailable.
		attachDomTestGeneration({ services, environment, getConfig: options.getConfig, aiRepo: null });
		attachBugDetection({ services, environment });
		return { mode, executionMode, services, tenantContext, pool: undefined };
	}

	const pool = options.pool ?? (options.createPool ?? createPostgresPool)({ environment });
	let repository;
	let eventTransport;
	let services;
	let credentialVault;
	try {
		if (migrateOnPostgresStartup(environment)) {
			await (options.runMigrations ?? runPostgresMigrations)(pool);
		}
		repository = (options.createRepository ?? createPostgresRunRepository)({
			pool,
			tenantContext,
			runRetentionDays: environment.QASE_RUN_RETENTION_DAYS
				? Number(environment.QASE_RUN_RETENTION_DAYS)
				: undefined
		});
		const auth = options.createAuthService
			? options.createAuthService({ pool, tenantContext })
			: typeof pool.connect === 'function' ? createPostgresAuthService({ pool, tenantContext }) : undefined;
		if (auth) await auth.load?.();
		if (executionMode === 'distributed') {
			eventTransport = (options.createEventTransport ?? createRedisEventTransport)({
				environment, tenantContext
			});
			credentialVault = (options.createCredentialVault ?? createDistributedSecrets)({
				environment, tenantContext
			});
		}
		// Phase 21: create the manager before services so run turns can consult it.
		// RT1 (#14680): same external-provider demotion as the local branch.
		const externalEnabled = String(process.env.QASE_ENABLE_EXTERNAL_PROVIDERS ?? '').trim().toLowerCase() === 'true';
		const stackCredentials = Boolean(String(process.env.BROWSERSTACK_USERNAME ?? '').trim())
			&& Boolean(String(process.env.BROWSERSTACK_ACCESS_KEY ?? '').trim());
		const runtimeProviders = [createLocalSimulationProvider()];
		if (externalEnabled && stackCredentials) runtimeProviders.push(createBrowserstackRuntimeProvider());
		runtimeProviders.push(createNullRealDeviceProvider());
		const deviceRuntime = options.createDeviceRuntimeManager?.() ?? createDeviceRuntimeManager({
			providers: runtimeProviders
		});
		services = (options.createPostgresServices ?? createPostgresApplicationServices)({
			repository,
			tenantContext,
			deviceRuntime,
			eventTransport,
			auth,
			hydrateAll: executionMode !== 'distributed',
			recoverActiveRuns: executionMode === 'distributed' ? false : recoverPostgresRunsOnStartup(environment)
		});
		await services.runs.load();
		await credentialVault?.load();
		const deviceCatalog = (options.createDeviceCatalogRepository ?? createPostgresDeviceCatalogRepository)(pool);
		await deviceCatalog.seed();
		const environmentRepository = (options.createEnvironmentRepository ?? createPostgresEnvironmentRepository)(
			pool,
			{ tenantContext, catalogBackend: deviceCatalog }
		);
		services.environments = createEnvironmentService(environmentRepository, { tenantContext });
		// #14275 (Phase 2): register the BrowserStack catalog provider BEFORE
		// seeding so the registry-sourced seed can merge provider overlays.
		// Without BROWSERSTACK_* credentials it is connected:false and
		// contributes nothing — the builtin catalog stands alone.
		registerCatalogProvider(createBrowserstackCatalogProvider());
		await services.environments.seed();
		services.environments.attachCatalog(deviceCatalog);
		services.deviceCatalog = deviceCatalog;
		services.testCases = createTestCaseService(
			(options.createTestCaseRepository ?? createPostgresTestCaseRepository)(pool, { tenantContext }),
			{
				environments: services.environments, tenantContext,
				// P13-5 (#24993): postgres per-case execution history (migration
				// 089) over the repository — the service facade appends + reads
				// through this sink; QA-run stamps and module reruns land in
				// the durable history with original↔rerun linkage.
				executionHistory: createPostgresExecutionHistory(
					(options.createCaseExecutionHistoryRepository ?? createPostgresCaseExecutionHistoryRepository)(pool),
					{ tenantContext }
				),
			}
		);
		services.bugs = createBugService(
			(options.createBugRepository ?? createPostgresBugRepository)(pool, { tenantContext }),
			{ environments: services.environments, runs: services.runs, tenantContext }
		);
		// Phase 11 B (#21821): same read-only priorBugs hook on the postgres path.
		if (services.runs && typeof services.runs.priorBugs !== 'function') {
			services.runs.priorBugs = async () => {
				try { return await services.bugs.list({ limit: 100 }); } catch { return []; }
			};
		}
		// Phase 12 T8: same tenant-scoped bug service handle, postgres path.
		if (services.runs && typeof services.runs.fileBugs !== 'function') {
			services.runs.fileBugs = async () => services.bugs;
		}
		// UCB-10 (#24469): same test-case service handle, postgres path.
		if (services.runs && typeof services.runs.testCases !== 'function') {
			services.runs.testCases = () => services.testCases;
		}
		// Phase 05.5: DOM snapshot persistence — expose the repository's
		// snapshot/diff methods to the REST routes (services.domSnapshotRepository)
		// and to the QA engine (runs.domSnapshotRepository) so postgres-backed
		// runs persist snapshots through persistDomSnapshot instead of the
		// local commit path.
		services.domSnapshotRepository = repository;
		if (services.runs && typeof services.runs.domSnapshotRepository !== 'function') {
			services.runs.domSnapshotRepository = () => repository;
		}
		// DAE F1/F5 (#24619/#24624): persistent page inventory — the postgres
		// repository rides the runs handle exactly like the snapshot
		// repository so the QA engine's crawl loop can feed discovered pages
		// and per-page test status. Best-effort: the feeder swallows write
		// failures into honest limitations.
		const pageInventoryRepository = (options.createPageInventoryRepository ?? createPostgresPageInventoryRepository)({ pool, tenantContext: services.tenantContext });
		services.pageInventoryRepository = pageInventoryRepository;
		if (services.runs && typeof services.runs.pageInventoryRepository !== 'function') {
			services.runs.pageInventoryRepository = () => pageInventoryRepository;
		}
		// DAE F7 (#24626): recording store — versioned interaction recordings
		// with intelligent replay. Same facade pattern as page-inventory.
		const recordingRepository = (options.createRecordingRepository ?? createPostgresRecordingRepository)({ pool, tenantContext: services.tenantContext });
		services.recordingRepository = recordingRepository;
		// DAE F10 (#24687): security tier grants — persistent, auditable
		// passive/active/restricted authorization. Same facade pattern.
		const securityGrantRepository = (options.createSecurityGrantRepository ?? createPostgresSecurityGrantRepository)({ pool, tenantContext: services.tenantContext });
		services.securityGrantRepository = securityGrantRepository;
		// DAE Part 17 (#24689): versioned AI test plan store — immutable plan
		// snapshots per (project, site, run). Same facade pattern as the
		// recording store; the QA engine saves best-effort during runs.
		const planVersionRepository = (options.createPlanVersionRepository ?? createPostgresPlanVersionRepository)({ pool, tenantContext: services.tenantContext });
		services.planVersionRepository = planVersionRepository;
		if (services.runs && typeof services.runs.planVersionRepository !== 'function') {
			services.runs.planVersionRepository = () => planVersionRepository;
		}
		// DAE F11 (#24688): unified execution store (parent/child coordination).
		const unifiedExecutionRepository = (options.createUnifiedExecutionRepository ?? createPostgresUnifiedExecutionRepository)({ pool, tenantContext: services.tenantContext });
		services.unifiedExecutionRepository = unifiedExecutionRepository;
		// DOM Phase Execution Controller (#23200/#23201/#23202): postgres
		// repository behind the same service facade as local mode; the SAME
		// repository instance is the execution log (INSERT-only) and the state
		// backend. The controller is the same in both store modes. Inert for
		// existing runs.
		const domPhaseExecutionRepository = (options.createPhaseExecutionRepository ?? createPostgresPhaseExecutionRepository)(pool, { catalog: PHASE_CATALOG });
		services.domPhaseState = createPhaseStateService(domPhaseExecutionRepository, { catalog: PHASE_CATALOG });
		services.domPhaseExecutions = domPhaseExecutionRepository;
		services.domPhaseController = createExecutionController({
			state: services.domPhaseState,
			executions: services.domPhaseExecutions,
			catalog: PHASE_CATALOG,
			// Real evidence artifacts via the shared artifact store (Phase 22
			// conventions) — stored under .qase/artifacts/<executionId>/.
			evidenceStore: services.artifacts ?? null,
		});
		// §13 controller-wide final report (aggregate of real state + log).
		services.domPhaseFinalReport = buildFinalReport({
			state: services.domPhaseState,
			executions: services.domPhaseExecutions,
			catalog: PHASE_CATALOG,
		});
		// Catalog accessor for the API registry route (per-phase dependency
		// status chip) — one frozen instance shared by all consumers.
		services.domPhaseCatalog = {
			get: (number) => PHASE_CATALOG.get(Number(number)) ?? null,
			count: PHASE_COUNT,
		};
		// EDGE DOM Phase Execution Controller track (#24337/#24339): postgres
		// repository per track (track='edge' rows, composite PK from migration
		// 066) behind the same service facade; real-msedge environment probe.
		const edgeDomPhaseExecutionRepository = (options.createEdgePhaseExecutionRepository ?? createPostgresPhaseExecutionRepository)(pool, { catalog: EDGE_PHASE_CATALOG, track: 'edge' });
		services.edgeDomPhaseState = createPhaseStateService(edgeDomPhaseExecutionRepository, { catalog: EDGE_PHASE_CATALOG });
		services.edgeDomPhaseExecutions = edgeDomPhaseExecutionRepository;
		services.edgeDomPhaseController = createExecutionController({
			state: services.edgeDomPhaseState,
			executions: services.edgeDomPhaseExecutions,
			catalog: EDGE_PHASE_CATALOG,
			evidenceStore: services.artifacts ?? null,
			environmentOptions: { environmentProbe: edgeEnvironmentProbe },
		});
		services.edgeDomPhaseFinalReport = buildFinalReport({
			state: services.edgeDomPhaseState,
			executions: services.edgeDomPhaseExecutions,
			catalog: EDGE_PHASE_CATALOG,
			environmentOptions: { environmentProbe: edgeEnvironmentProbe },
		});
		services.edgeDomPhaseCatalog = {
			get: (number) => EDGE_PHASE_CATALOG.get(Number(number)) ?? null,
			count: EDGE_PHASE_COUNT,
		};
		// PROMPT A · O5 (#24974): Edge DOM central-orchestration persistence
		// (migration 084) — the REST history/event routes read through this
		// repository. The orchestration service facade (over the O3 controller
		// + O5 state store) is composed in app.js; local store modes leave the
		// repository null and the routes answer 503 honestly (never fake rows).
		services.edgeOrchestrationRepository = (options.createEdgeOrchestrationRepository ?? createPostgresEdgeOrchestrationRepository)(pool);
		// PROMPT C · C2 (#25047): Edge DOM failure investigation persistence
		// (migration 085). The app.js route block constructs the store over
		// this repository; local store modes leave it null and the store
		// persists to .qase/edgeInvestigations.json instead.
		services.edgeInvestigationRepository = (options.createEdgeInvestigationRepository ?? createPostgresInvestigationRepository)(pool);
		// #14633 (NI02 Phase 1): matrix runs over the postgres backend.
		// Created BEFORE coverage so the coverage service can bind its list.
		services.matrix = createMatrixService(
			(options.createMatrixRepository ?? createPostgresMatrixRepository)(pool, { tenantContext }),
			{ environments: services.environments, runs: services.runs, testCases: services.testCases }
		);
		// Phase 7: coverage dashboard aggregation (test cases × environments × runs).
		services.coverage = createCoverageService({
			testCases: services.testCases,
			environments: services.environments,
			runs: services.runs,
			listRuns: services.runs.listAll?.bind(services.runs),
			listMatrixRuns: services.matrix?.list?.bind(services.matrix),
			tenantContext
		});
		attachTestCaseAutogen({ services, environment, getConfig: options.getConfig });
		// Phase 11 Safari (#23425): AI-generation job/mapping/review repository
		// (migration 061 entities) — created from the same pool, tenant-scoped.
		services.aiTestGeneration = (options.createAiTestGenerationRepository ?? createAiTestGenerationRepository)({
			pool, tenantContext,
		});
		attachDomTestGeneration({ services, environment, getConfig: options.getConfig, aiRepo: services.aiTestGeneration });
		// Phase 11 Stage 4 (#23993): the QA engine's DOM inspection flags
		// prior AI-generated DOM mappings stale when a page is re-inspected
		// with different element fingerprints (advisory only — never deletes).
		// Rides the run-store handle like priorBugs/fileBugs; failures
		// degrade to no flagging, never break the inspection.
		if (services.runs && typeof services.runs.aiTestGeneration !== 'function') {
			services.runs.aiTestGeneration = () => services.aiTestGeneration;
		}
		attachBugDetection({ services, environment });
		// Phase 21: device runtime manager with the three honest providers.
		services.deviceRuntime = deviceRuntime;
		let executionQueue;
		if (executionMode === 'distributed') {
			executionQueue = (options.createExecutionQueue ?? createPostgresExecutionQueue)({
				pool, tenantContext,
				leaseMs: environment.QASE_WORKER_LEASE_MS ? Number(environment.QASE_WORKER_LEASE_MS) : undefined,
				maxAttempts: environment.QASE_JOB_MAX_ATTEMPTS ? Number(environment.QASE_JOB_MAX_ATTEMPTS) : undefined,
				retentionDays: environment.QASE_JOB_RETENTION_DAYS ? Number(environment.QASE_JOB_RETENTION_DAYS) : undefined,
				maxActiveJobs: environment.QASE_QUEUE_MAX_ACTIVE_JOBS ? Number(environment.QASE_QUEUE_MAX_ACTIVE_JOBS) : undefined
			});
			if (executionRole === 'api') {
				services.agent = (options.createDistributedAgent ?? createDistributedApiAgent)({
					queue: executionQueue, realtime: eventTransport, runs: services.runs, tenantContext
				});
				services.secrets = credentialVault;
			}
			const baseReadiness = services.readiness.check;
			services.readiness.check = async () => {
				const result = await baseReadiness();
				const [secretsReady, queueReady] = await Promise.all([
					credentialVault.check(), executionQueue.check()
				]);
				return {
					...result,
					ready: result.ready === true && secretsReady && queueReady,
					checks: {
						...(result.checks ?? {}),
						distributedQueue: queueReady ? 'ready' : 'error',
						distributedSecrets: secretsReady ? 'ready' : 'error'
					}
				};
			};
			const baseClose = services.lifecycle.close;
			services.lifecycle.close = async () => {
				await Promise.allSettled([credentialVault.close(), baseClose()]);
			};
		}
		return {
			mode, executionMode, executionRole, services, tenantContext, pool,
			executionQueue, eventTransport, credentialVault
		};
	} catch (error) {
		if (services) {
			await services.lifecycle.close().catch(() => undefined);
		} else {
			await Promise.allSettled([
				credentialVault?.close(),
				eventTransport?.close(),
				repository?.close() ?? (typeof pool.end === 'function' ? Promise.resolve(pool.end()) : undefined)
			]);
		}
		throw error;
	}
}
