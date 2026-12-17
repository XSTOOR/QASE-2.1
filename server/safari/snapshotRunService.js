/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · standalone run service
 * (ticket #23808).
 *
 * Full run-lifecycle orchestration over the Phase 05 engines, mirroring
 * inspectionService.js / advancedInspectionService.js:
 *   connect (webDriverManager) → session record (sessionManager) →
 *   page facade → navigation (origin-validated) → snapshot engine lifecycle
 *   (initial capture → observer start → readiness capture → tick loop →
 *   end-of-run capture → dispose) → summary persistence (runStore
 *   'dom-snapshot-run' seam) → evidence artifact → bounded teardown.
 *
 * Monitoring options (all optional, all OFF by default — honest defaults):
 *   - monitoring.mutationObserver: install the MutationObserver service and
 *     poll it on a bounded tick loop (observationIntervalMs)
 *   - monitoring.stateMonitor / monitoring.layoutMonitor: reserved seams for
 *     Phase 06+ — the run service does NOT call diffInteractiveState/
 *     diffLayout itself (they are invoked per-capture by the snapshot
 *     engine callers that need them, e.g. the diff API); the run service
 *     only feeds them into per-stage configuration for future callers
 *
 * HONESTY: unit tests run this entirely against LABELED FAKES (manager,
 * sessionManager, facade, runStore, artifactStore). Live Safari validation
 * is deferred until a real macOS WebDriver endpoint exists
 * (QASE_SAFARI_WEBDRIVER_URL). On a host without one, run() returns
 * environment_not_available — never fabricated results.
 *
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 * QA-run dispatch is Phase 12 (Central orchestration) — this service is
 * invoked standalone.
 */
import { resolveSafariSnapshotConfig } from './snapshotConfig.js';
import { createSafariSnapshotService } from './snapshotService.js';
import { createSafariSnapshotEngine } from './snapshotEngine.js';
import { createSafariSnapshotComparator } from './snapshotCompare.js';
import { createSafariMutationObserverService } from './snapshotObserver.js';
import { createSafariChangeClassifier } from './snapshotClassify.js';
import { createSafariChangeFilter } from './snapshotFilter.js';
import { createSafariSnapshotStorage } from './snapshotStorage.js';
import { buildSafariDiffReport } from './snapshotReport.js';
import { createSafariLogger } from './logging.js';
import { gateRunServiceOnKillSwitch, envKillSwitchGate } from './killSwitch.js';
import { safariUrlGuardFacadeOptions } from './urlGuardWiring.js';
import { createSafariCheckpointTracker, createSafariRunCleanupVerifier, classifySafariError, summarizeTaxonomy } from './reliability.js';

const DEFAULT_OBSERVATION_INTERVAL_MS = 1000;
const DEFAULT_MAX_DURATION_MS = 60_000;

/**
 * @param {object} options
 * @param {object} options.webDriverManager  createSafariWebDriverManager() instance.
 * @param {object} options.sessionManager    createSafariSessionManager() instance.
 * @param {object} options.runStore          runStore with commit() (persistence seam).
 * @param {object} options.artifactStore     artifactStore with save() (evidence seam).
 * @param {object} [options.repository]      postgres repository seam (dual store).
 * @param {object} [options.facadeFactory]   ({driver, targetUrl, logger}) => facade.
 * @param {object} [options.logger]
 * @param {object} [options.config]          pre-resolved snapshot config (defaults to resolveSafariSnapshotConfig()).
 * @param {object} [options.killSwitch]      Phase 14 rollback gate (checkDisabled) — optional; the
 *                                           env-resolved QASE_SAFARI_KILL_SWITCH default gate is used when absent.
 */
export function createSafariSnapshotRunService(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager;
	const runStore = options.runStore;
	const artifactStore = options.artifactStore;
	const repository = options.repository ?? null;
	const logger = options.logger ?? createSafariLogger();
	const defaultConfig = resolveSafariSnapshotConfig(process.env);
	// Test overrides win; anything the caller does not provide resolves from
	// the environment (QASE_SAFARI_SNAPSHOT_* conventions).
	const config = options.config ? { ...defaultConfig, ...options.config } : defaultConfig;
	let facadeFactory = options.facadeFactory ?? null;

	if (!webDriverManager) throw new TypeError('createSafariSnapshotRunService requires a webDriverManager');
	if (!sessionManager) throw new TypeError('createSafariSnapshotRunService requires a sessionManager');
	if (!runStore) throw new TypeError('createSafariSnapshotRunService requires a runStore');
	if (!artifactStore) throw new TypeError('createSafariSnapshotRunService requires an artifactStore');
	// Phase 14 kill switch (rollback lever §9.1): honored ALWAYS, independently
	// of the security master gate. Injected gate (options.killSwitch) wins;
	// otherwise the env key QASE_SAFARI_KILL_SWITCH is read lazily at run time.
	const killSwitch = options.killSwitch ?? null;

	async function resolveFacadeFactory() {
		if (facadeFactory) return facadeFactory;
		const { createSafariPageFacade } = await import('./pageFacade.js');
		facadeFactory = createSafariPageFacade;
		return facadeFactory;
	}

	/**
	 * Run one Safari DOM snapshot + change-detection pass.
	 * @param {object} params
	 * @param {string} params.targetUrl    page to snapshot (origin-validated on goto).
	 * @param {object} params.identity     { projectId, runId, executionId?, pageUrl? } — runId required.
	 * @param {object} [params.session]    session shape for runStore.commit / artifactStore.save.
	 * @param {object} [params.controller] AbortSignal-like with addEventListener.
	 * @param {object} [params.monitoring] { mutationObserver?, observationIntervalMs?, maxDurationMs?, expected?, step?, action? }
	 */
	async function run({ targetUrl, identity, session = null, controller = null, monitoring = {} } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Safari DOM snapshot run requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Safari DOM snapshot run requires identity.runId for persistence.', data: null };
		}

		const executionId = identity.executionId ?? `safari-snap-${Date.now()}`;
		// MutationObserver monitoring is opt-in (default OFF — honest defaults:
		// a plain run does initial + readiness + end-of-run captures only).
		const observeMutations = monitoring.mutationObserver === true;
		const observationIntervalMs = Math.max(100, Number(monitoring.observationIntervalMs) || DEFAULT_OBSERVATION_INTERVAL_MS);
		const maxDurationMs = Math.max(500, Number(monitoring.maxDurationMs) || DEFAULT_MAX_DURATION_MS);
		const sessionIdentity = { sessionId: identity.sessionId ?? null, executionId };

		let sessionRecord = session;
		let sessionId = null;
		let facade = null;
		const stages = [];
		let summary;

		// 0. Phase 14 kill switch (rollback lever §9.1) — before ANY connection
		// AND before the try/finally teardown scope: no session created, no
		// sweep/quit side effects, no run fabricated, honest envelope.
		// Injected gate (options.killSwitch) wins; otherwise the env key is
		// read lazily at run time.
		if (killSwitch) {
			const gated = gateRunServiceOnKillSwitch('snapshot-run', { killSwitch, trigger: 'snapshot-run' });
			if (gated) return gated;
		} else {
			const gate = await envKillSwitchGate('snapshot-run');
			if (gate) return gate;
		}

		// 0b. Phase 14 reliability (#24101): checkpoint tracker records stage
		// completions AFTER their store commit; taxonomy classification of
		// failures lands in the run summary; cleanup verified in teardown.
		const checkpointTracker = createSafariCheckpointTracker({ runId: identity.runId, logger });
		const reliabilityErrors = [];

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
				const created = await sessionManager.create({
					runId: identity.runId,
					projectId: identity.projectId ?? '',
					controller
				});
				if (created?.ok === false) return created;
				if (created?.data?.record) sessionRecord = created.data.record;
				else if (created?.id) sessionRecord = created;
			}
			sessionId = sessionRecord?.id ?? null;

			// 3. Facade + navigation (bounded: an execute() throw is an honest
			// initialization failure, never an unhandled rejection).
			const factory = await resolveFacadeFactory();
			try {
				facade = await webDriverManager.execute('create-page-facade', (driver) => {
					return factory({ driver, targetUrl, logger, ...safariUrlGuardFacadeOptions({ targetUrl, runStore, repository, logger }) });
				});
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

			// 4. Engine assembly: service → comparator → observer → engine,
			//    storage persisting both snapshots and reports.
			const service = createSafariSnapshotService({ facade, config, logger });
			const comparator = createSafariSnapshotComparator({
				compareTimeoutMs: config.compareTimeoutMs,
			});
			const classifier = createSafariChangeClassifier({ logger });
			const filter = createSafariChangeFilter({ config: config.filter ?? {}, logger });
			const storage = createSafariSnapshotStorage({ runStore, repository, config, logger });
			const engine = createSafariSnapshotEngine({
				service,
				config,
				logger,
				compare: (previous, current) => comparator.compare(previous, current),
				persist: async ({ snapshot, diff }) => {
					const saved = await storage.save({ session: sessionRecord ?? { id: identity.runId }, snapshot });
					if (diff) {
						await storage.saveDiff({
							session: sessionRecord ?? { id: identity.runId },
							snapshotId: snapshot.snapshotId,
							previousSnapshotId: diff.previousSnapshotId ?? null,
							report: diff
						});
					}
					return saved;
				},
			});

			// 5. MutationObserver wiring (fire-and-guarded batches → captures).
			let observer = null;
			if (observeMutations) {
				observer = createSafariMutationObserverService({
					facade,
					config: { mutationBatchMs: config.mutationBatchMs, mutationBatchMax: config.mutationBatchMax },
					logger,
					sessionId: sessionIdentity.sessionId,
					executionId,
					onBatch: (batch) => engine.captureAtMutationBatch({
						projectId: identity.projectId,
						runId: identity.runId,
						pageUrl: targetUrl,
						sessionId: sessionIdentity.sessionId,
						executionId,
						testStep: `mutation-batch ${batch.batchId}`,
						checkpoint: batch.batchId,
					}),
				});
			}

			const startedAt = Date.now();

			/** Records one lifecycle stage honestly (never throws). */
			const stage = async (name, fn) => {
				const stageStarted = Date.now();
				try {
					const result = await fn();
					stages.push({ stage: name, status: 'completed', durationMs: Date.now() - stageStarted, result: result ?? null });
					// Phase 14 (#24101): completed stage checkpoint — preserved
					// only when the run's store commit later lands (see the
					// runStore.commit record() below); engine in-memory output
					// alone is NOT durable across a container replacement.
					if (name !== 'observer-tick') {
						checkpointTracker.record({ id: name, label: name, committedAt: null });
					}
					return result;
				} catch (error) {
					// Guarded: one failed stage never aborts the run — it is
					// recorded and the remaining lifecycle continues.
					stages.push({ stage: name, status: 'failed', durationMs: Date.now() - stageStarted, reason: String(error?.message ?? error).slice(0, 300) });
					logger.event('snapshot-run.stage-failed', 'failed', { stage: name, error: String(error?.message ?? error).slice(0, 200) });
					// Phase 14 (#24101): failed stages classify into the
					// 12-category taxonomy for the run summary.
					try { reliabilityErrors.push(classifySafariError(error)); } catch { /* never blocks the run */ }
					return null;
				}
			};

			const captureContext = {
				projectId: identity.projectId ?? 'unknown-project',
				runId: identity.runId,
				pageUrl: targetUrl,
				sessionId: sessionIdentity.sessionId,
				executionId,
			};

			// 6. Lifecycle: initial → observer → (observe loop) → end-of-run.
			const initial = await stage('initial-capture', () => engine.captureInitial(captureContext));
			if (observer) await stage('observer-start', () => observer.start());
			await stage('readiness-capture', () => engine.captureReadiness(captureContext));

			if (observer && observeMutations) {
				const deadline = Date.now() + maxDurationMs;
				let interrupted = false;
				while (Date.now() < deadline) {
					await stage('observer-tick', () => observer.tick());
					// The sleep is bounded by the remaining deadline.
					await new Promise(resolve => setTimeout(resolve, Math.min(observationIntervalMs, Math.max(0, deadline - Date.now()))));
					if (controller?.aborted) { interrupted = true; break; }
				}
				if (interrupted) {
					stages.push({ stage: 'observation-interrupted', status: 'failed', durationMs: 0, reason: 'controller aborted mid-observation' });
				}
				await stage('observer-stop', () => observer.stop());
			}

			const final = await stage('end-of-run-capture', () => engine.captureEndOfRun(captureContext));
			await stage('engine-dispose', () => engine.dispose());
			await stage('observer-dispose', () => observer?.dispose());
			await stage('retention', () => storage.applyRetention(identity.runId));

			// 7. Reports for every stored diff of this run — classified + filtered.
			// A FRESH comparator (empty cache): the engine's comparator cache
			// chains forward snapshot→snapshot; re-comparing an older pair
			// through a forward-chained cache would silently report 0 changes.
			const reportComparator = createSafariSnapshotComparator({ compareTimeoutMs: config.compareTimeoutMs });
			const reports = [];
			for (const entry of storage.list({ runId: identity.runId })) {
				if (!entry.snapshot) continue;
				const comparison = await reportComparator.compare(
					// A snapshot with no predecessor in this run reports no diff.
					previousSnapshotOf(storage, entry, identity.runId),
					entry.snapshot
				);
				if (!comparison || !Array.isArray(comparison.changes) || !comparison.changes.length) continue;
				const classification = classifier.classify(comparison, {
					snapshotId: entry.snapshotId,
					previousSnapshotId: entry.previousSnapshotId ?? comparison.previousSnapshotId ?? null,
					executionId,
					runId: identity.runId,
					action: monitoring.action ?? null,
					expected: monitoring.expected ?? null,
					step: monitoring.step ?? null,
					detectionSource: 'snapshot-diff',
				});
				const filtering = filter.apply(classification.classification.changes);
				reports.push(buildSafariDiffReport(comparison, {
					sessionId: sessionIdentity.sessionId,
					executionId,
					runId: identity.runId,
					projectId: identity.projectId ?? null,
					previousSnapshot: previousSnapshotOf(storage, entry, identity.runId),
					currentSnapshot: entry.snapshot,
					filter: filtering,
					classification,
					restrictions: entry.snapshot?.restrictions ?? [],
				}));
			}

			summary = {
				executionId,
				runId: identity.runId,
				targetUrl,
				startedAt: new Date(startedAt).toISOString(),
				endedAt: new Date().toISOString(),
				stages,
				engine: engine.stats(),
				observer: observer ? observer.status() : null,
				storage: storage.stats(),
				reportCount: reports.length,
				potentialDefectCount: reports.reduce((total, report) => total + (report.potentialDefectCount ?? 0), 0),
				securityRelevantCount: reports.reduce((total, report) => total + (report.securityRelevantCount ?? 0), 0),
				interrupted: stages.some(entry => entry.stage === 'observation-interrupted'),
				reliability: {
					taxonomy: summarizeTaxonomy(reliabilityErrors),
					checkpoints: checkpointTracker.stats(),
					resumePlan: checkpointTracker.resumePlan({ interruption: { reason: 'run ended' } }),
				},
				// A failed initial capture with no stored snapshots is an honest
				// failure of the run, not a silent empty success.
				// A FAILED capture still carries a snapshotId — readiness must
				// check that a capture actually succeeded (or a snapshot was
				// stored), never mere presence of an id.
				// A FAILED capture returns status 'failed' from the engine —
				// but 'skipped' (dedup) also must not count. Only genuinely
				// completed captures (or a stored snapshot) make the run ready.
				ready: Boolean(initial?.snapshot?.snapshotId && initial?.status !== 'failed' && initial?.status !== 'skipped') || Boolean(final?.snapshot?.snapshotId && final?.status !== 'failed' && final?.status !== 'skipped') || storage.stats().snapshots > 0,
			};

			// 8. Persistence: run summary via the runStore seam.
			// Phase 14 (#24101): the durability transition happens BEFORE the
			// commit payload is built — the payload spread must snapshot the
			// POST-commit preservation state so the persisted record (what
			// resume/post-mortem tooling reads) acknowledges durability, not
			// just the returned envelope. Ordering contract: mark → re-emit →
			// commit. If the commit FAILS, the tracker is un-marked again so
			// nothing ever claims durability that was not persisted.
			checkpointTracker.markAllCommitted();
			summary.reliability = {
				taxonomy: summarizeTaxonomy(reliabilityErrors),
				checkpoints: checkpointTracker.stats(),
				resumePlan: checkpointTracker.resumePlan({ interruption: { reason: 'run ended' } }),
			};
			let persistence = null;
			try {
				persistence = await runStore.commit(sessionRecord ?? { id: identity.runId }, 'dom-snapshot-run', {
					checkpoint: true,
					summary: { ...summary, browser: 'Safari', snapshotEngine: 'safari-webdriver' },
					reports: reports.map(report => ({
						reportVersion: report.reportVersion,
						snapshotPair: report.snapshotPair,
						elementCounts: report.elementCounts,
						categories: report.categories,
						potentialDefectCount: report.potentialDefectCount,
						securityRelevantCount: report.securityRelevantCount,
						filtering: { filteredCount: report.filtering?.filteredCount ?? 0, excludedByRule: report.filtering?.excludedByRule ?? {} },
					})),
				});
			} catch (error) {
				// Commit failed — the durability claim is false; the summary is
				// re-emitted with an honest nothing-preserved block (the tracker
				// keeps monotone marking internally, but the reported state
				// must never claim durability that was not persisted).
				summary.reliability = {
					taxonomy: summarizeTaxonomy(reliabilityErrors),
					checkpoints: { total: checkpointTracker.stats().total, committed: 0 },
					resumePlan: { resumableFrom: null, hint: 'The store commit failed — no stage output is durable; a resume must start from the beginning.' },
				};
				logger.event('snapshot-run.persist-failed', 'failed', { executionId, error: String(error?.message ?? error).slice(0, 200) });
				persistence = { committed: false, error: String(error?.message ?? error) };
			}

			// 9. Evidence artifact with honest Safari identity sidecar.
			let evidence = null;
			try {
				evidence = artifactStore.save(
					sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'dom-snapshot-run',
						label: `safari-dom-snapshot-run-${executionId}`,
						bytes: Buffer.from(JSON.stringify({
							executionId,
							targetUrl,
							engine: summary.engine,
							observer: summary.observer,
							storage: summary.storage,
							stages: summary.stages,
							reportCount: summary.reportCount,
						}), 'utf8'),
						contentType: 'application/json',
						identity: { browser: 'Safari', launchedEngine: 'safari' }
					}
				);
			} catch (error) {
				logger.event('snapshot-run.evidence-failed', 'failed', { executionId, error: String(error?.message ?? error).slice(0, 200) });
			}

			return {
				ok: summary.ready,
				status: summary.ready ? 'initialized' : 'failed',
				reason: summary.ready ? null : 'No snapshot could be captured or stored in this run — see stages for the honest failure reasons.',
				data: { ...summary, snapshots: storage.list({ runId: identity.runId }), diffs: storage.listDiffs(), reports, persistence, evidence: evidence ? { artifactId: evidence.artifactId ?? null, artifact: evidence } : null }
			};
			} finally {
				// 10. Bounded teardown; orphaned sessions swept — never hangs.
				// Phase 14 (#24101): in-page residue is probed BEFORE driver quit
				// (the page is only reachable while the driver is live); backend
				// verification runs AFTER terminate/sweep/quit so it observes the
				// POST-cleanup state — a clean verdict is only reachable when the
				// run genuinely cleaned up.
				let inPageReport = null;
				try {
					const verifier = createSafariRunCleanupVerifier({ sessionManager, logger });
					inPageReport = await verifier.probeInPageResidue(facade);
				} catch (error) {
					logger.event('snapshot-run.cleanup-verify-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
				}
				try {
					if (sessionId && typeof sessionManager.terminate === 'function') {
						await sessionManager.terminate(sessionId, 'snapshot run complete');
					}
					if (typeof sessionManager.sweepOrphaned === 'function') {
						await sessionManager.sweepOrphaned();
					}
					await webDriverManager.quit();
				} catch (error) {
					logger.event('snapshot-run.teardown-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
				}
				try {
					const verifier = createSafariRunCleanupVerifier({ sessionManager, logger });
					const cause = stages.some(s => s.status === 'failed' && s.stage === 'observation-interrupted') ? 'cancel' : summary?.ready ? 'success' : 'failure';
					const cleanupReport = await verifier.verify({ facade: null, sessionId, cause, inPageReport });
					logger.event('snapshot-run.cleanup-verified', cleanupReport.verdict === 'clean' ? 'completed' : 'failed', { sessionId, verdict: cleanupReport.verdict, inPage: cleanupReport.inPage.status, backend: cleanupReport.backend });
				} catch (error) {
					logger.event('snapshot-run.cleanup-verify-failed', 'failed', { sessionId, error: String(error?.message ?? error).slice(0, 200) });
				}
			}
	}

	return { run };
}

/** The stored predecessor of an entry within its run (chronological). */
function previousSnapshotOf(storage, entry, runId) {
	const entries = storage.list({ runId });
	const index = entries.findIndex(candidate => candidate.snapshotId === entry.snapshotId);
	if (index <= 0) return null;
	const previous = entries[index - 1];
	return previous.snapshot ?? null;
}
