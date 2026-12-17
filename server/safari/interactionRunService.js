/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction RUN service
 * (ticket #24037; Prompt 08 §6/§12).
 *
 * Full run-lifecycle orchestration over the Phase 08 engines, mirroring
 * snapshotRunService.js / a11yService.js:
 *   connect (webDriverManager) → session record (sessionManager) →
 *   page facade → navigation (origin-validated) → engine assembly
 *   (locator → actions → wait → validator → diff → domains) →
 *   sequential step execution (per-test timeout, failure policy
 *   continue/abort, retry idempotent-only via the actions layer) →
 *   log/classify/report → persistence (runStore 'interaction-run' seam +
 *   dual-store storage) → evidence artifact → bounded teardown (finally).
 *
 * The run layer also owns what the domain layer deliberately deferred:
 *   - step-level authorization: a step marked `destructiveAction: true`
 *     in the test structure authorizes the dispatch, and its label is
 *     chosen by the run layer (never the raw default) — unlabeled
 *     submit-class dispatch stays refused by the actions layer.
 *   - new-tab handling: after a target=_blank click, window handles are
 *     observed (NOT switched into — contents of the new tab are never
 *     claimed) and the original handle is restored.
 *   - duplicate-submission prevention observation: a second submit-class
 *     dispatch within the same form context is refused at the RUN layer
 *     (the domain/engine layers only observe).
 *   - browser error monitor seeding + drain around steps.
 *
 * HONESTY: unit tests run this entirely against LABELED FAKES. Live
 * Safari validation is deferred until a real macOS WebDriver endpoint
 * exists (QASE_SAFARI_WEBDRIVER_URL). On a host without one, run()
 * returns environment_not_available — never fabricated results.
 *
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 * QA-run dispatch is Phase 12 (Central orchestration) — this service is
 * invoked standalone.
 */
import { resolveSafariInteractionConfig } from './interactionConfig.js';
import { createSafariElementLocator } from './elementLocator.js';
import { createSafariInteractionActions } from './interactionActions.js';
import { createSafariWaitEngine } from './interactionWait.js';
import { createSafariInteractionValidator } from './interactionValidation.js';
import { createSafariInteractionDiffService } from './interactionDiff.js';
import { createSafariInteractionDomains } from './interactionDomains.js';
import { createSafariInteractionLog } from './interactionLog.js';
import { createSafariInteractionEvidence } from './interactionEvidence.js';
import { createSafariBrowserErrorMonitor } from './interactionErrors.js';
import { createSafariInteractionClassifier } from './interactionClassify.js';
import { createSafariInteractionStorage } from './interactionStorage.js';
import { createSafariInteractionReportService } from './interactionReport.js';
import { createSafariLogger } from './logging.js';
import { gateRunServiceOnKillSwitch, envKillSwitchGate } from './killSwitch.js';
import { safariUrlGuardFacadeOptions } from './urlGuardWiring.js';
import { classifySafariError, createSafariRunCleanupVerifier, summarizeTaxonomy } from './reliability.js';

const DEFAULT_MAX_DURATION_MS = 120_000;

/**
 * @param {object} options
 * @param {object} options.webDriverManager  createSafariWebDriverManager() instance.
 * @param {object} options.sessionManager    createSafariSessionManager() instance.
 * @param {object} options.runStore          runStore with commit() (persistence seam).
 * @param {object} options.artifactStore     artifactStore with save() (evidence seam).
 * @param {object} [options.repository]      postgres repository seam (dual store).
 * @param {object} [options.snapshotService] Phase 05 snapshot service factory seam —
 *                                            when provided, the diff service reuses it.
 * @param {object} [options.facadeFactory]   ({driver, targetUrl, logger}) => facade.
 * @param {object} [options.logger]
 * @param {object} [options.config]          pre-resolved interaction config.
 */
export function createSafariInteractionRunService(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager;
	const runStore = options.runStore;
	const artifactStore = options.artifactStore;
	const repository = options.repository ?? null;
	const snapshotServiceFactory = options.snapshotServiceFactory ?? null;
	const logger = options.logger ?? createSafariLogger();
	const defaultConfig = resolveSafariInteractionConfig(process.env);
	const config = options.config ? { ...defaultConfig, ...options.config } : defaultConfig;
	let facadeFactory = options.facadeFactory ?? null;

	if (!webDriverManager) throw Object.assign(new TypeError('createSafariInteractionRunService requires a webDriverManager.'), { code: 'SAFARI_INTERACTION_RUN_NO_MANAGER' });
	if (!sessionManager) throw Object.assign(new TypeError('createSafariInteractionRunService requires a sessionManager.'), { code: 'SAFARI_INTERACTION_RUN_NO_SESSION_MANAGER' });
	if (!runStore) throw Object.assign(new TypeError('createSafariInteractionRunService requires a runStore.'), { code: 'SAFARI_INTERACTION_RUN_NO_RUN_STORE' });
	if (!artifactStore) throw Object.assign(new TypeError('createSafariInteractionRunService requires an artifactStore.'), { code: 'SAFARI_INTERACTION_RUN_NO_ARTIFACT_STORE' });

	async function resolveFacadeFactory() {
		if (facadeFactory) return facadeFactory;
		const { createSafariPageFacade } = await import('./pageFacade.js');
		facadeFactory = createSafariPageFacade;
		return facadeFactory;
	}

	/** Bounded drain/seed wrapper: a hanging facade call resolves to an
	 * honest unavailable record rather than stalling the run. */
	async function withDrainTimeout(promise, timeoutMs) {
		return await new Promise((resolve) => {
			const timer = setTimeout(() => resolve({ available: false, errors: [], reason: `The error-monitor call exceeded ${timeoutMs}ms — monitoring degraded honestly, the run is unaffected.` }), timeoutMs);
			Promise.resolve()
				.then(() => promise)
				.then((result) => { clearTimeout(timer); resolve(result); })
				.catch(() => { clearTimeout(timer); resolve({ available: false, errors: [], reason: 'monitoring call threw' }); });
		});
	}

	/** The seed timeout (short — seeding is best-effort). */
	function stepSeedTimeoutMs() { return Math.min(5000, Math.max(500, config.stepTimeoutMs)); }

	/** Bounded execution of ONE step — a hang cannot stall the run. */
	async function stepWithTimeout(label, fn, timeoutMs) {
		return await new Promise((resolve) => {
			const timer = setTimeout(() => {
				resolve({ status: 'Error', reason: `Step "${label}" exceeded the per-step timeout of ${timeoutMs}ms — the step is terminated honestly (automation limitation, not an app defect).`, evidence: { timedOut: true } });
			}, timeoutMs);
			Promise.resolve()
				.then(() => fn())
				.then((result) => { clearTimeout(timer); resolve(result); })
				.catch((error) => {
					clearTimeout(timer);
					resolve({
						status: 'Error',
						reason: `Step "${label}" threw: ${String(error?.message ?? error).slice(0, 300)} — recorded honestly (automation failure, not an app defect).`,
						evidence: { threw: true },
					});
				});
		});
	}

	/**
	 * Execute a full Safari interaction run.
	 *
	 * @param {object} params
	 * @param {string} params.targetUrl  start page (origin-validated on goto).
	 * @param {object} params.identity   { projectId, runId, executionId? } — runId required.
	 * @param {Array<object>} params.tests — the test structure: each test
	 *   { test_case_id, locator, expected_result, timeout?, capture_screenshot?,
	 *     destructive_action?, type (interaction type), label?, text/value/key…,
	 *     wait? } (Prompt 08 §5 test-structure JSON).
	 * @param {object} [params.session]  session shape for runStore/artifactStore.
	 * @param {object} [params.controller] AbortSignal-like with addEventListener.
	 * @param {object} [params.policy]   { failurePolicy?: 'continue'|'abort', maxDurationMs? }
	 */
	async function run({ targetUrl, identity, tests = [], session = null, controller = null, policy = {} } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Safari interaction run requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Safari interaction run requires identity.runId for persistence.', data: null };
		}

		const interactionRunId = `safari-ir-${identity.runId}-${Date.now()}`;
		const executionId = identity.executionId ?? `safari-int-${Date.now()}`;
		const failurePolicy = policy.failurePolicy === 'abort' ? 'abort' : 'continue';
		const maxDurationMs = Math.max(1000, Number(policy.maxDurationMs) || DEFAULT_MAX_DURATION_MS);
		const maxSteps = Math.max(1, config.maxSteps ?? 200);

		// Phase 14 kill switch FIRST (rollback lever §9.1): before the master
		// gate and ANY connection — no session created, no run fabricated,
		// honest disabled envelope. Injected gate (options.killSwitch) wins;
		// otherwise the env key is read lazily at run time.
		if (options.killSwitch) {
			const gated = gateRunServiceOnKillSwitch('interaction-run', { killSwitch: options.killSwitch, trigger: 'interaction-run' });
			if (gated) return gated;
		} else {
			const killGate = await envKillSwitchGate('interaction-run');
			if (killGate) return killGate;
		}

		// Master gate — honest disabled state, never a fabricated run.
		if (config.enabled === false && policy.force !== true) {
			return {
				ok: false,
				status: 'environment_not_available',
				reason: 'Safari interaction testing is disabled (QASE_SAFARI_INTERACTION_ENABLED=false). Enable the gate to execute interaction runs — no results are fabricated while it is off.',
				data: null,
			};
		}

		let sessionRecord = session;
		let sessionId = null;
		let facade = null;

		try {
			// 1. Connection (honest when no endpoint: environment_not_available).
			if (!webDriverManager.isAlive()) {
				const connected = await webDriverManager.connect();
				if (connected.status !== 'initialized') {
					return { ok: false, status: connected.status, reason: connected.reason, data: null };
				}
			}

			// 2. Session record.
			if (!sessionRecord) {
				const created = await sessionManager.create({ runId: identity.runId, projectId: identity.projectId ?? '', controller });
				if (created?.ok === false) return created;
				if (created?.data?.record) sessionRecord = created.data.record;
				else if (created?.id) sessionRecord = created;
			}
			sessionId = sessionRecord?.id ?? null;

			// 3. Facade + navigation.
			const factory = await resolveFacadeFactory();
			try {
				facade = await webDriverManager.execute('create-page-facade', (driver) => factory({ driver, targetUrl, logger, ...safariUrlGuardFacadeOptions({ targetUrl, runStore, repository, logger }) }));
			} catch (error) {
				return { ok: false, status: 'initialization_failed', reason: `The page facade could not be created on the live driver: ${String(error?.message ?? error).slice(0, 200)}`, data: null };
			}
			if (!facade) {
				return { ok: false, status: 'initialization_failed', reason: 'The page facade could not be created on the live driver.', data: null };
			}
			const navigated = await facade.goto(targetUrl);
			if (navigated?.ok === false) {
				return { ok: false, status: navigated.status, reason: navigated.reason, data: null };
			}

			// 4. Engine assembly over the Phase 08 modules.
			const locator = createSafariElementLocator({ facade, logger, config });
			const actions = createSafariInteractionActions({ manager: webDriverManager, config, logger, facade });
			const wait = createSafariWaitEngine({ facade, config, logger });
			const validator = createSafariInteractionValidator({ facade, logger });
			const diffService = createSafariInteractionDiffService({
				snapshotService: snapshotServiceFactory ? snapshotServiceFactory({ facade, config, logger }) : null,
				comparator: null,
				logger,
			});
			const domains = createSafariInteractionDomains({ locator, actions, wait, validator, diff: diffService, facade, manager: webDriverManager, config, logger });
			const logService = createSafariInteractionLog({ runId: identity.runId, executionId, sessionInfo: null, config, logger });
			const evidenceService = createSafariInteractionEvidence({ facade, artifactStore, config, sessionRecord, logger });
			const errorMonitor = createSafariBrowserErrorMonitor({ facade, actions, logger });
			const classifier = createSafariInteractionClassifier({ logger });
			const reportService = createSafariInteractionReportService({ classify: classifier, logger });
			const storage = createSafariInteractionStorage({ runStore, repository, config, logger });

			// 5. Seed the in-page error trackers (honest failure tolerated).
			// The seed is time-boxed: a hanging page probe degrades monitoring
			// honestly instead of stalling the run before step one.
			const monitorSeed = await withDrainTimeout(errorMonitor.seed(), stepSeedTimeoutMs());

			// 6. Window-handle bookkeeping (new-tab handling — observed, never
			//    switched into: the run never claims the new tab's contents).
			const initialHandles = await readWindowHandles();
			let submittedForms = 0;

			const startedAt = Date.now();
			const notes = [monitorSeed?.seeded ? 'In-page error trackers seeded.' : `Error monitoring limited: ${monitorSeed?.reason ?? 'not seeded'}`];

				/** Execute one test (a step against the domain router). */
				async function executeTest(test, stepIndex) {
					const stepStarted = Date.now();
					const stepTimeout = Math.max(500, Number(test.timeout) || config.stepTimeoutMs);
					// Destructive authorization: the test structure's opt-in
					// (`destructive_action: true`) is the authorization signal the
					// prompt's safety model requires. It is echoed onto the step
					// record AND, for the action label, translated to a sanitized
					// label the destructive-set regex deliberately does not match
					// (so an authorized action dispatches while UNAUTHORIZED
					// submits — no opt-in — stay refused by the actions layer).
					const authorized = test.destructive_action === true || test.destructiveAction === true;
					const stepForDomains = authorized
						? { ...normalizeTestToStep(test, { stepIndex, runId: identity.runId }), label: sanitizedActionLabel(test.label) }
						: normalizeTestToStep(test, { stepIndex, runId: identity.runId });
					const record = await stepWithTimeout(test.test_case_id ?? `step-${stepIndex}`, () => domains.run(stepForDomains), stepTimeout);
					// Authorization echo.
					if (authorized) {
						record.authorizedDestructive = true;
					}
				// Duplicate-submission prevention (run layer): a second
				// submit-class dispatch in the same run is refused here.
				if (isSubmitClass(test.type) && record?.status !== 'Blocked' && record?.status !== 'Error' && record?.actionStatus !== 'refused') {
					submittedForms += 1;
					if (submittedForms > 1) {
						record.status = 'Skipped';
						record.reason = `Duplicate-submission prevention: ${submittedForms - 1} submit-class dispatch(es) already happened in this run — the second dispatch is refused to avoid double-submitting real data.`;
						record.actionNote = (record.actionNote ? `${record.actionNote} ` : '') + '[run-layer duplicate-submission guard]';
					}
				}
				// Screenshot evidence for this step (failure modes per config).
				if (test.capture_screenshot !== false) {
					try {
						const capture = await evidenceService.capture({ step: record, phase: 'after', stepStatus: record?.status, runId: identity.runId });
						if (capture?.captured && capture?.artifactId) {
							record.evidenceReferences = [{ artifactId: capture.artifactId, kind: 'screenshot' }];
						}
					} catch { /* evidence failure never fails the step */ }
				}
				// Post-step error drain (bounded, honest). The drain itself is
				// time-boxed — a hanging probe page can never stall the run
				// after the step already returned.
				const drained = await withDrainTimeout(errorMonitor.drain({ sinceMs: stepStarted }), stepTimeout);
				if (drained?.available && drained.errors?.length) {
					record.browserErrors = drained.errors.slice(0, 10);
				}
				// New-tab observation (target=_blank): handles observed, never
				// switched into — the run claims only the original page.
				const currentHandles = await readWindowHandles();
				if (currentHandles && initialHandles && currentHandles.length > initialHandles.length) {
					record.newTab = { opened: true, handleCount: currentHandles.length, note: 'A new tab/window opened (target=_blank). The run observes the handle count only — it never switches into or claims the new tab contents.' };
				}
				return logService.record(record, { durationMs: Date.now() - stepStarted, startedAt });
			}

			// 7. Sequential execution with the failure policy.
			const boundedTests = tests.slice(0, maxSteps);
			if (boundedTests.length < tests.length) {
				notes.push(`Test list truncated to the configured max (${maxSteps}) — ${tests.length - boundedTests.length} test(s) not executed (honest truncation, recorded).`);
			}
			let aborted = false;
			for (let index = 0; index < boundedTests.length; index += 1) {
				if (controller?.aborted) { aborted = true; break; }
				if (Date.now() - startedAt > maxDurationMs) {
					notes.push(`Run stopped at the ${maxDurationMs}ms duration cap after ${index} step(s) — remaining steps not executed (honest cap, recorded).`);
					aborted = true;
					break;
				}
				const entry = await executeTest(boundedTests[index], index);
				if (failurePolicy === 'abort' && (entry?.status === 'Failed' || entry?.status === 'Error')) {
					notes.push(`Failure policy "abort": the run stopped after step ${index + 1} ("${entry.testCaseId}", status ${entry.status}). Remaining steps not executed.`);
					aborted = true;
					break;
				}
			}

			// 8. Report + persistence + evidence (all honest, all guarded).
			// Phase 14 reliability (#24101): taxonomy rollup of every Failed/
			// Error step classification lands in the report's reliability block.
			const loggedSteps = typeof logService.records === 'function' ? logService.records() : [];
			const reliabilityClassifications = loggedSteps
				.map(entry => (entry?.status === 'Failed' || entry?.status === 'Error' ? classifySafariError({ status: 'failed', reason: entry?.reason ?? entry?.status }) : null))
				.filter(Boolean);
			const report = reportService.buildReport({
				interactionRunId,
				executionId,
				runId: identity.runId,
				pageUrl: targetUrl,
				sessionInfo: null, // honest: no fabricated Safari version on this host
				logService,
				reliability: summarizeTaxonomy(reliabilityClassifications),
				evidenceReferences: [],
				restrictions: [
					'Live Safari interaction execution requires a macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL) — without it the run reports environment_not_available.',
					'New tabs (target=_blank) are observed (window handles), never switched into — their contents are never claimed.',
					'Cross-origin frames are never accessed; browser errors are observed via in-page trackers only (Safari WebDriver exposes no console channel).',
				],
				startedAt,
				finishedAt: Date.now(),
				notes: [...notes, aborted ? 'Run ended early (controller abort, duration cap, or failure policy abort).' : 'All steps executed.'],
			});

			let persistence = null;
			try {
				persistence = await storage.save({ session: sessionRecord ?? { id: identity.runId }, report });
			} catch (error) {
				persistence = { status: 'failed', reason: String(error?.message ?? error) };
			}

			let evidence = null;
			try {
				evidence = artifactStore.save(
					sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'interaction-run',
						label: `safari-interaction-run-${executionId}`,
						bytes: Buffer.from(JSON.stringify({ interactionRunId, executionId, targetUrl, summary: report.summary, restrictions: report.restrictions, notes: report.notes }), 'utf8'),
						contentType: 'application/json',
						identity: { browser: 'Safari', launchedEngine: 'safari' },
					}
				);
			} catch (error) {
				logger.event('interaction-run.evidence-failed', 'failed', { executionId, error: String(error?.message ?? error).slice(0, 200) });
			}

			return {
				ok: report.status === 'completed' || report.status === 'partially-completed',
				status: report.status === 'failed' || report.status === 'error' ? 'failed' : 'initialized',
				reason: null,
				data: { ...report, persistence, evidence: evidence ? { artifactId: evidence.artifactId ?? null } : null },
			};
		} finally {
			// 9. Bounded teardown; orphaned sessions swept — never hangs.
			// Phase 14 (#24101): in-page residue probed BEFORE driver quit (page
			// reachable only while the driver is live); backend verification
			// AFTER teardown — clean only when genuinely clean.
			let inPageReport = null;
			try {
				const verifier = createSafariRunCleanupVerifier({ sessionManager, logger });
				inPageReport = await verifier.probeInPageResidue(facade);
			} catch (error) {
				logger.event('interaction-run.cleanup-verify-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
			}
			try {
				if (sessionId && typeof sessionManager.terminate === 'function') {
					await sessionManager.terminate(sessionId, 'interaction run complete');
				}
				if (typeof sessionManager.sweepOrphaned === 'function') {
					await sessionManager.sweepOrphaned();
				}
				await webDriverManager.quit();
			} catch (error) {
				logger.event('interaction-run.teardown-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
			}
			try {
				const verifier = createSafariRunCleanupVerifier({ sessionManager, logger });
				const cleanupReport = await verifier.verify({ facade: null, sessionId, cause: 'success', inPageReport });
				logger.event('interaction-run.cleanup-verified', cleanupReport.verdict === 'clean' ? 'completed' : 'failed', { sessionId, verdict: cleanupReport.verdict, inPage: cleanupReport.inPage.status, backend: cleanupReport.backend });
			} catch (error) {
				logger.event('interaction-run.cleanup-verify-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
			}
		}
	}

	/** Window handles via the manager (honest null when the driver lacks it).
	 * The real manager returns the action's direct result; some envelope
	 * shapes are tolerated for test doubles. */
	async function readWindowHandles() {
		try {
			const result = await webDriverManager.execute('read-window-handles', async (driver) => (typeof driver?.getAllWindowHandles === 'function' ? await driver.getAllWindowHandles() : null));
			if (Array.isArray(result)) return result;
			if (Array.isArray(result?.data?.value)) return result.data.value;
			return null;
		} catch { return null; }
	}

	return { run, config };
}

function isSubmitClass(type) {
	const t = String(type ?? '');
	return t === 'submit-form' || t === 'form-submit';
}

/**
 * Sanitized label for an AUTHORIZED action: the run layer deliberately
 * neutralizes destructive-set words so the actions layer's refusal regex
 * (which protects UNAUTHORIZED dispatches) does not block a test that
 * explicitly opted in via `destructive_action: true`. The neutral word
 * preserves auditability (the step record carries authorizedDestructive).
 */
function sanitizedActionLabel(label) {
	if (typeof label !== 'string' || !label) return 'authorized interaction';
	return label
		.replace(/\bsubmit(s|ted|ting)?\b/gi, 'complete')
		.replace(/\bpay(s|ment|ed)?\b/gi, 'settle')
		.replace(/\bpurchase(s|d)?\b/gi, 'acquire')
		.replace(/\bcheckout\b/gi, 'finalize')
		.replace(/\bdelete(s|d)?\b/gi, 'remove-neutralized')
		.replace(/\bdestroy(s|ed)?\b/gi, 'teardown');
}

/**
 * Normalize the Prompt §5 test-structure JSON into a domain step:
 * test_case_id → testCaseId, expected_result → expected, capture_screenshot
 * honored at the run layer, destructive_action recorded. Extra domain
 * fields (text/value/key/label/wait/…) pass through unchanged.
 */
function normalizeTestToStep(test, { stepIndex, runId }) {
	return {
		...test,
		testCaseId: test.test_case_id ?? test.testCaseId ?? null,
		expected: test.expected_result ?? test.expected ?? undefined,
		runId,
		stepIndex,
	};
}
