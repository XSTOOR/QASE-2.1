/**
 * Safari DOM Intelligence Engine — Phase 03 · inspection service
 * (ticket #23534).
 *
 * Standalone orchestrator for one Safari DOM inspection run:
 *   connect (webDriverManager) → session record (sessionManager) →
 *   page facade (pageFacade) → navigation (origin-validated) →
 *   full inspection (inspectionRunner) → persistence (runStore
 *   'dom-inspection' seam via dom/records.js persistInspection) →
 *   evidence artifact (artifactStore with honest Safari identity
 *   sidecars) → teardown (session terminate + driver quit, bounded).
 *
 * HONESTY: unit tests run this entirely against LABELED FAKES (manager,
 * sessionManager, facade, runStore, artifactStore). Live Safari
 * validation is deferred until a real macOS WebDriver endpoint exists
 * (deviation authorized 2026-12-08). On this Linux host with no
 * QASE_SAFARI_WEBDRIVER_URL the service returns
 * environment_not_available — never fabricated results.
 *
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 * QA-run dispatch is Phase 12 — this service is invoked standalone.
 */
import { runDomInspection } from './inspectionRunner.js';
import { persistInspection } from '../dom/records.js';
import { newInspectionId, INSPECTION_VERSION } from '../dom/inspection.js';
import { createInPageFacadeProvider } from '../runtime/providerMonitor.js';
import { inPageEventsToLog } from '../runtime/inPageCollector.js';
import { runRuntimeDiagnostics } from '../runtime/engine.js';
import { envKillSwitchGate } from './killSwitch.js';
import { safariUrlGuardFacadeOptions } from './urlGuardWiring.js';

/**
 * @param {object} options
 * @param {object} options.webDriverManager  createSafariWebDriverManager() instance.
 * @param {object} options.sessionManager    createSafariSessionManager() instance.
 * @param {object} options.runStore          runStore with commit() (persistence seam).
 * @param {object} options.artifactStore     artifactStore with save() (evidence seam).
 * @param {object} [options.facadeFactory]   ({driver, targetUrl, logger}) => facade; defaults to pageFacade.
 * @param {object} [options.logger]
 */
export function createSafariDomInspectionService(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager;
	const runStore = options.runStore;
	const artifactStore = options.artifactStore;
	const logger = options.logger ?? { info() {}, event() { return {}; } };
	let facadeFactory = options.facadeFactory ?? null;
	if (!webDriverManager) throw new TypeError('createSafariDomInspectionService requires a webDriverManager');
	if (!sessionManager) throw new TypeError('createSafariDomInspectionService requires a sessionManager');
	if (!runStore) throw new TypeError('createSafariDomInspectionService requires a runStore');
	if (!artifactStore) throw new TypeError('createSafariDomInspectionService requires an artifactStore');

	async function resolveFacadeFactory() {
		if (facadeFactory) return facadeFactory;
		const { createSafariPageFacade } = await import('./pageFacade.js');
		facadeFactory = createSafariPageFacade;
		return facadeFactory;
	}

	/**
	 * Run one Safari DOM inspection.
	 * @param {object} params
	 * @param {string} params.targetUrl    page to inspect (origin-validated on goto).
	 * @param {object} params.identity     { projectId, runId, pageUrl?, inspectionId?, timestamp? } — runId required for persistence.
	 * @param {object} [params.session]    session shape for runStore.commit / artifactStore.save ({ id, runtimeFacts? }).
	 * @param {object} [params.controller] AbortSignal-like with addEventListener (wired by sessionManager.create).
	 */
	async function run({ targetUrl, identity, session = null, controller = null } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Safari DOM inspection requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Safari DOM inspection requires identity.runId for persistence.', data: null };
		}

		const inspectionId = identity.inspectionId ?? newInspectionId();
		let sessionRecord = session;
		let sessionId = null;
		let facade = null;
		let runtimeMonitorProvider;

		// 0. Phase 14 kill switch (rollback lever §9.1) — before ANY connection
		// AND before the try/finally teardown scope: no session created, no
		// sweep/quit side effects, no run fabricated, honest envelope.
		const killGate = await envKillSwitchGate('inspection-run');
		if (killGate) return killGate;

		try {
			// 1. Connection (honest when no endpoint: environment_not_available).
			if (!webDriverManager.isAlive()) {
				const connected = await webDriverManager.connect();
				if (connected.status !== 'initialized') {
					return { ok: false, status: connected.status, reason: connected.reason, data: null };
				}
			}

			// 2. Session record (single-session lock; captures live identity).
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

			// 3. Facade + navigation (origin-validated by the facade).
			const factory = await resolveFacadeFactory();
			facade = await webDriverManager.execute('create-page-facade', (driver) => {
				return factory({ driver, targetUrl, logger, ...safariUrlGuardFacadeOptions({ targetUrl, runStore, logger }) });
			});
			if (!facade) {
				return { ok: false, status: 'initialization_failed', reason: 'The page facade could not be created on the live driver.', data: null };
			}
			const navigated = await facade.goto(targetUrl);
			if (navigated?.ok === false) {
				return { ok: false, status: navigated.status, reason: navigated.reason, data: null };
			}

			// 4. Full inspection (26-field records, selectors, restrictions).
			// Phase 10 Stage 4 (#23970): Layer-2 runtime monitoring — the
			// W3C facade provider installs the SAME in-page collector
			// (__qaseNetMon) through executeScript that the Playwright path
			// uses, drains it around the inspection, and disposes it in the
			// finally block. Honest: this code path only ever runs with a real
			// macOS WebDriver endpoint; on this Linux deployment Phase 03
			// execution stays blocked (dependency honesty) and this wiring is
			// verified by the facade-provider unit tests.
			runtimeMonitorProvider = createInPageFacadeProvider();
			let runtimeMonitorReport = null;
			try {
				const attached = await runtimeMonitorProvider.attach(facade);
				if (!attached?.installed && !attached?.already) {
					logger.event('inspection.runtime-monitor-attach-failed', 'partially_supported', { inspectionId, limitations: attached?.limitations ?? [] });
				}
			} catch (error) {
				logger.event('inspection.runtime-monitor-attach-failed', 'partially_supported', { inspectionId, error: String(error?.message ?? error) });
			}

			const result = await runDomInspection({
				facade,
				identity: { ...identity, pageUrl: identity.pageUrl ?? targetUrl, inspectionId },
				logger
			});
			if (result.ok !== true) {
				return result;
			}

			// Drain + convert the collector's page-level events (honest when
			// empty — no events means no observable page activity, never a
			// fabricated record).
			try {
				const drained = await runtimeMonitorProvider.drain(facade);
				if (drained) {
					const converted = inPageEventsToLog(drained);
					const runtimeReport = await runRuntimeDiagnostics({
						session: sessionRecord ?? { id: identity.runId, projectId: identity.projectId ?? '' },
						runStore,
						log: converted,
						options: { source: 'safari-webdriver-facade' }
					});
					runtimeMonitorReport = {
						provider: 'in-page-webdriver',
						attached: true,
						summary: runtimeReport.summary,
						security: runtimeReport.security,
						status: runtimeReport.status,
					};
				} else {
					runtimeMonitorReport = { provider: 'in-page-webdriver', attached: true, drained: false, reason: 'no collector events before teardown' };
				}
			} catch (error) {
				logger.event('inspection.runtime-monitor-drain-failed', 'partially_supported', { inspectionId, error: String(error?.message ?? error) });
				runtimeMonitorReport = { provider: 'in-page-webdriver', attached: true, drained: false, error: String(error?.message ?? error).slice(0, 200) };
			}

			// 5. Persistence: existing runStore 'dom-inspection' seam (dom/records.js).
			let persistence = null;
			try {
				const payload = {
					inspectionId,
					version: INSPECTION_VERSION,
					pageUrl: result.data.documentUrl ?? targetUrl,
					frameId: 'main',
					status: { inspectionStatus: result.data.summary.inspectionStatus },
					elements: result.data.records,
					summary: result.data.summary,
					restrictions: result.data.restrictions,
					contexts: result.data.contextTree,
					selectorSummary: result.data.selectorSummary,
					// Safari identity (store filter + honest provenance):
					identity: { browser: 'Safari', launchedEngine: 'safari' },
					finishedAt: new Date().toISOString()
				};
				persistence = await persistInspection({
					session: sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					runStore,
					payload
				});
			} catch (error) {
				logger.event('inspection.persist-failed', 'initialization_failed', { inspectionId, error: String(error?.message ?? error) });
				persistence = { mode: 'none', inspectionId, committed: false, error: String(error?.message ?? error) };
			}

			// 6. Evidence artifact with honest Safari identity sidecar.
			let evidence = null;
			try {
				evidence = artifactStore.save(
					sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'dom-inspection',
						label: `safari-dom-inspection-${inspectionId}`,
						bytes: Buffer.from(JSON.stringify({
							inspectionId,
							documentUrl: result.data.documentUrl,
							extractedAt: result.data.extractedAt,
							elementCount: result.data.records.length,
							restrictionCount: result.data.restrictions.length,
							summary: result.data.summary,
							selectorSummary: result.data.selectorSummary
						}), 'utf8'),
						contentType: 'application/json',
						identity: { browser: 'Safari', launchedEngine: 'safari' }
					}
				);
			} catch (error) {
				logger.event('inspection.evidence-failed', 'initialization_failed', { inspectionId, error: String(error?.message ?? error) });
			}

			return {
				ok: true,
				status: 'initialized',
				data: {
					...result.data,
					runtimeMonitor: runtimeMonitorReport,
					persistence,
					evidence: evidence ? { artifactId: evidence.artifactId ?? null, artifact: evidence } : null
				}
			};
		} finally {
			// Phase 10 Stage 4 (#23970): monitoring hygiene — dispose the
			// in-page collector (restores fetch/XHR, removes listeners) before
			// the WebDriver teardown. Best-effort, never blocks teardown.
			try {
				await runtimeMonitorProvider?.dispose(facade);
			} catch { /* page/session may already be gone */ }
			// 7. Teardown: bounded quit; orphaned sessions swept — never hangs.
			try {
				if (sessionId && typeof sessionManager.terminate === 'function') {
					await sessionManager.terminate(sessionId, 'inspection complete');
				}
				if (typeof sessionManager.sweepOrphaned === 'function') {
					await sessionManager.sweepOrphaned();
				}
				await webDriverManager.quit();
			} catch (error) {
				logger.event('inspection.teardown-failed', 'partially_supported', { sessionId, error: String(error?.message ?? error) });
			}
		}
	}

	return { run };
}
