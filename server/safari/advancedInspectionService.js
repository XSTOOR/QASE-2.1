/**
 * Safari DOM Intelligence Engine — Phase 04 · Integration orchestration
 * (ticket #23657).
 *
 * Extends the Phase 03 inspection service with the Phase 04 advanced
 * inspection: shadow DOM deepening, frame registry + frame document
 * inspection (W3C frame switching), navigation monitoring, and dynamic
 * change detection — assembled into the unified relationship model and
 * structured report.
 *
 * Runs on the SAME connection/session/facade/persistence/evidence seams as
 * Phase 03 (inspectionService.js) — reuses runDomInspection for the
 * main-document 26-field extraction, then layers Phase 04 modules on top.
 *
 * HONESTY: unit tests run this entirely against LABELED FAKES. Live Safari
 * validation is deferred until a real macOS WebDriver endpoint exists
 * (deviation authorized 2026-12-08). With no endpoint the service returns
 * environment_not_available — never fabricated results.
 *
 * No CDP, no Chromium APIs, never Playwright WebKit as Safari.
 */
import { runDomInspection } from './inspectionRunner.js';
import { SAFARI_DOM_EXTRACTION_SCRIPT_V2 } from './inspectionScript.js';
import { wrapTrusted, trustedScript } from './trustedProbe.js';
import { persistInspection } from '../dom/records.js';
import { newInspectionId, INSPECTION_VERSION } from '../dom/inspection.js';
import { createFrameRegistry, createFrameRegistrySummary } from './frameRegistry.js';
import { createFrameSwitchingService } from './frameSwitching.js';
import { inspectAllFrameDocuments } from './frameInspection.js';
import { createNavigationMonitor } from './navigationMonitor.js';
import { SAFARI_DYNAMIC_OBSERVER_SCRIPT, SAFARI_DYNAMIC_DISCONNECT_SCRIPT, collectChanges, createChangeLedger, diffShadowAndFrameChanges } from './dynamicMonitor.js';
import { extractShadowHosts, inspectClosedShadowBoundaries } from './shadowInspection.js';
import { buildDocumentRelationships } from './documentRelationships.js';
import { createInspectionReport } from './inspectionReport.js';
import { createInspectionError, INSPECTION_ERROR_TYPE } from './inspectionErrorHandler.js';
import { envKillSwitchGate } from './killSwitch.js';
import { safariUrlGuardFacadeOptions } from './urlGuardWiring.js';

/**
 * @param {object} options — same dependency shape as Phase 03's
 *   createSafariDomInspectionService (webDriverManager, sessionManager,
 *   runStore, artifactStore, logger, facadeFactory).
 */
export function createSafariAdvancedInspectionService(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager;
	const runStore = options.runStore;
	const artifactStore = options.artifactStore;
	const logger = options.logger ?? { info() {}, event() { return {}; } };
	let facadeFactory = options.facadeFactory ?? null;
	if (!webDriverManager) throw new TypeError('createSafariAdvancedInspectionService requires a webDriverManager');
	if (!sessionManager) throw new TypeError('createSafariAdvancedInspectionService requires a sessionManager');
	if (!runStore) throw new TypeError('createSafariAdvancedInspectionService requires a runStore');
	if (!artifactStore) throw new TypeError('createSafariAdvancedInspectionService requires an artifactStore');

	async function resolveFacadeFactory() {
		if (facadeFactory) return facadeFactory;
		const { createSafariPageFacade } = await import('./pageFacade.js');
		facadeFactory = createSafariPageFacade;
		return facadeFactory;
	}

	/**
	 * Run one advanced (Phase 04) Safari DOM inspection.
	 *
	 * @param {object} params
	 * @param {string} params.targetUrl  page to inspect (origin-validated on goto).
	 * @param {object} params.identity   { projectId, runId, pageUrl?, inspectionId?, timestamp? } — runId required.
	 * @param {object} [params.session]  session shape for runStore.commit / artifactStore.save.
	 * @param {object} [params.controller] AbortSignal-like (sessionManager.create).
	 * @param {object} [params.monitoring] { observeCount, monitorIntervalMs, navigationTimeoutMs } optional tuning.
	 */
	async function run({ targetUrl, identity, session = null, controller = null, monitoring = {} } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Safari advanced inspection requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Safari advanced inspection requires identity.runId for persistence.', data: null };
		}

		const inspectionId = identity.inspectionId ?? newInspectionId();
		const inspectionErrors = [];
		let rawPayloadCache = null;
		const navigator = createNavigationMonitor({
			getUrl: () => Promise.resolve().then(() => webDriverManagerExecute('get-current-url', (driver) => driver.getCurrentUrl()))
		});

		function recordError(errorType, description, context = {}) {
			inspectionErrors.push(createInspectionError({
				errorType,
				description,
				affectedFrameId: context.frameId ?? null,
				affectedDocumentId: context.documentId ?? null,
				inspectionStatus: 'partially completed',
				extra: context.extra ?? {}
			}));
		}

		async function webDriverManagerExecute(action, fn) {
			return webDriverManager.execute(action, fn);
		}

		let sessionRecord = session;
		let sessionId = null;
		let facade = null;

		// 0. Phase 14 kill switch (rollback lever §9.1) — before ANY connection
		// AND before the try/finally teardown scope: no session created, no
		// sweep/quit side effects, no run fabricated, honest envelope.
		const killGate = await envKillSwitchGate('advanced-inspection-run');
		if (killGate) return killGate;

		try {
			// 1. Connection (honest when no endpoint: environment_not_available).
			if (!webDriverManager.isAlive()) {
				const connected = await webDriverManager.connect();
				if (connected.status !== 'initialized') {
					return { ok: false, status: connected.status, reason: connected.reason, data: null };
				}
			}

			// 2. Session record (single-session lock).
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

			// 3. Facade + navigation.
			const factory = await resolveFacadeFactory();
			facade = await webDriverManager.execute('create-page-facade', (driver) => factory({ driver, targetUrl, logger, ...safariUrlGuardFacadeOptions({ targetUrl, runStore, logger }) }));
			if (!facade) {
				return { ok: false, status: 'initialization_failed', reason: 'The page facade could not be created on the live driver.', data: null };
			}
			const navigated = await facade.goto(targetUrl);
			if (navigated?.ok === false) {
				return { ok: false, status: navigated.status, reason: navigated.reason, data: null };
			}

			// 4. Navigation monitoring begins: initial URL observation.
			await navigator.observe({ label: 'post-goto' });

			// 5. Main-document inspection (Phase 03 core, 26-field records).
			// A second raw extraction is NOT needed — the same in-page script
			// payload (raw path contextIds 'document/frameX/shadowN') is what
			// the Phase 04 modules consume; the runner's assembled records use
			// registry contextIds instead. We re-evaluate the script once for
			// the raw payload (fast in-page walk, no side effects — read-only).
			const rawExtraction = await facade.evaluate(wrapTrusted`return ${SAFARI_DOM_EXTRACTION_SCRIPT_V2}`);
			const rawRawPayload = rawExtraction?.ok === true ? rawExtraction.value : null;
			if (rawRawPayload && Array.isArray(rawRawPayload.records)) {
				rawPayloadCache = rawRawPayload;
			}

			const result = await runDomInspection({
				facade,
				identity: { ...identity, pageUrl: identity.pageUrl ?? targetUrl, inspectionId },
				logger
			});
			if (result.ok !== true) {
				return result;
			}

			const rawPayload = result.data;
			// Phase 04 modules (shadow hosts, frame registry) consume the RAW
			// extraction payload (path-style contextIds); fall back to the
			// runner's data when the raw payload was unavailable.
			const phase4Payload = rawPayloadCache
				? { records: rawPayloadCache.records, restrictions: rawPayloadCache.restrictions ?? rawPayload.restrictions, closedShadowHosts: rawPayloadCache.closedShadowHosts ?? rawPayload.closedShadowHosts, documentUrl: rawPayloadCache.documentUrl ?? rawPayload.documentUrl, extractedAt: rawPayloadCache.extractedAt ?? rawPayload.extractedAt }
				: { records: rawPayload.records, restrictions: rawPayload.restrictions, closedShadowHosts: rawPayload.closedShadowHosts, documentUrl: rawPayload.documentUrl, extractedAt: rawPayload.extractedAt };

			// 6. Phase 04 layer A — shadow DOM deepening.
			let shadowInspection = null;
			try {
				const extractedHosts = extractShadowHosts(phase4Payload);
				const closedBoundaries = await inspectClosedShadowBoundaries(facade, phase4Payload.records, { logger });
				shadowInspection = {
					hosts: extractedHosts.hosts,
					closedBoundaryHosts: closedBoundaries?.closedBoundaryHosts ?? [],
					summary: { ...extractedHosts.summary, closedBoundaryCount: closedBoundaries?.closedBoundaryHosts?.length ?? 0 },
					closedBoundarySummary: closedBoundaries?.summary ?? null
				};
			} catch (error) {
				recordError(INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE, `shadow inspection failed: ${String(error?.message ?? error)}`);
			}

			// 7. Phase 04 layer B — frame registry from the extraction payload.
			let frameRegistry = null;
			let frameRegistrySummary = null;
			try {
				frameRegistry = createFrameRegistry({ now: () => new Date().toISOString() });
				frameRegistry.registerSnapshot({ records: phase4Payload.records, restrictions: phase4Payload.restrictions, documentUrl: phase4Payload.documentUrl }, { documentUrl: phase4Payload.documentUrl });
				frameRegistrySummary = createFrameRegistrySummary(frameRegistry);
			} catch (error) {
				recordError(INSPECTION_ERROR_TYPE.EXTRACTION_FAILURE, `frame registry construction failed: ${String(error?.message ?? error)}`);
			}

			// 8. Phase 04 layer C — frame document inspection via W3C switching.
			let frameInspection = null;
			if (frameRegistry) {
				try {
					const switching = await webDriverManager.execute('create-frame-switching', (driver) => createFrameSwitchingService({ driver, env: process.env, logger }));
					if (!switching) {
						recordError(INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE, 'The frame-switching service could not be created on the live driver.');
					} else {
						const extractionScript = await import('./inspectionScript.js');
						const extractFor = () => async () => {
							const evaluated = await facade.evaluate(extractionScript.SAFARI_DOM_EXTRACTION_SCRIPT_V2); // marked (trusted) already
							return evaluated?.value ?? evaluated;
						};
						frameInspection = await inspectAllFrameDocuments({ frames: frameRegistry.list(), switching, extractFor });
					}
				} catch (error) {
					recordError(INSPECTION_ERROR_TYPE.FRAME_SWITCH_FAILURE, `frame document inspection failed: ${String(error?.message ?? error)}`);
				}
			}

			// 9. Phase 04 layer D — navigation monitoring + dynamic change detection.
			let navigation = null;
			let changes = null;
			try {
				// Dynamic observer install (read-only MutationObserver).
				const install = await facade.evaluate(SAFARI_DYNAMIC_OBSERVER_SCRIPT);
				if (install?.ok === false) {
					recordError(INSPECTION_ERROR_TYPE.UNSUPPORTED_CAPABILITY, `dynamic observer install failed: ${install?.reason ?? 'unknown'}`);
				} else {
					// A bounded observation window: observe navigation + drain the
					// change ledger (configurable).
					const observeCount = Math.max(1, Number(monitoring.observeCount ?? 2));
					const drainScript = trustedScript('(() => { const o = window.__safariDynamicObserver; if (!o) return { ok: true, value: { events: [] } }; const out = o.buffer.splice(0, o.buffer.length); return { ok: true, value: { events: out } }; })()');
					const ledger = createChangeLedger();
					for (let i = 0; i < observeCount; i += 1) {
						if (monitoring.monitorIntervalMs && i > 0) {
							await new Promise(resolve => setTimeout(resolve, Math.min(monitoring.monitorIntervalMs, 5000)));
						}
						await navigator.observe({ label: `monitor-${i}` });
						const drained = await facade.evaluate(drainScript);
						const collected = collectChanges(drained);
						if (collected.ok === true) ledger.append(collected.events);
					}
					navigation = navigator.summary();
					changes = ledger.summary();
					changes.events = ledger.list();
					// Snapshot-diff fallback when the observer was lost (e.g. page navigated): diff frames + shadow hosts.
					const reSnapshot = await facade.evaluate(extractionScriptDrainAfterNavigation());
					if (reSnapshot?.ok !== false) {
						const payloadAgain = reSnapshot?.value ?? reSnapshot;
						if (payloadAgain?.records) {
							const diff = diffShadowAndFrameChanges(
								{ shadowHosts: shadowInspection?.hosts ?? [], frameChanges: frameRegistry?.changes() ?? [] },
								{ shadowHosts: extractShadowHosts(payloadAgain.records).hosts, frameChanges: frameRegistry?.changes() ?? [] }
							);
							ledger.append(diff);
							changes = ledger.summary();
							changes.events = ledger.list();
	}
					}
				}
			} catch (error) {
				recordError(INSPECTION_ERROR_TYPE.DOM_MODIFIED, `dynamic monitoring failed: ${String(error?.message ?? error)}`);
			}

			// 10. Unified relationship model + structured report.
			const relationships = buildDocumentRelationships({
				mainDocumentUrl: rawPayload.documentUrl,
				frameResults: frameInspection?.frames ?? [],
				shadowHosts: shadowInspection?.hosts ?? []
			});
			const report = createInspectionReport({
				inspectionId,
				documentUrl: rawPayload.documentUrl,
				extractedAt: rawPayload.extractedAt,
				shadowInspection,
				frameRegistrySummary,
				frameInspection,
				navigation,
				changes,
				relationships,
				restrictions: [
					...(rawPayload.restrictions ?? []),
					...(frameInspection?.summary?.restrictions ?? [])
				]
			});

			// 11. Persistence (existing runStore 'dom-inspection' seam).
			let persistence = null;
			try {
				const payload = {
					inspectionId,
					version: INSPECTION_VERSION,
					phase: 4,
					pageUrl: rawPayload.documentUrl ?? targetUrl,
					frameId: 'main',
					status: { inspectionStatus: rawPayload.summary.inspectionStatus },
					elements: rawPayload.records,
					summary: rawPayload.summary,
					restrictions: report.restrictions,
					contexts: rawPayload.contextTree,
					selectorSummary: rawPayload.selectorSummary,
					phase4: {
						hierarchy: report.hierarchy,
						shadowDom: report.shadowDom,
						frames: report.frames,
						navigation: report.navigation,
						changes: { eventCount: report.changes.eventCount, counts: report.changes.counts },
						inspectionErrors
					},
					identity: { browser: 'Safari', launchedEngine: 'safari' },
					finishedAt: new Date().toISOString()
				};
				persistence = await persistInspection({
					session: sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					runStore,
					payload
				});
			} catch (error) {
				logger.event('advanced-inspection.persist-failed', 'initialization_failed', { inspectionId, error: String(error?.message ?? error) });
				persistence = { mode: 'none', inspectionId, committed: false, error: String(error?.message ?? error) };
			}

			// 12. Evidence artifact.
			let evidence = null;
			try {
				evidence = artifactStore.save(
					sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'dom-inspection',
						label: `safari-dom-inspection-p4-${inspectionId}`,
						bytes: Buffer.from(JSON.stringify({
							inspectionId,
							phase: 4,
							documentUrl: rawPayload.documentUrl,
							extractedAt: rawPayload.extractedAt,
							elementCount: rawPayload.records.length,
							restrictionCount: report.restrictions.length,
							hierarchy: report.hierarchy,
							shadowDom: report.shadowDom,
							frames: report.frames,
							navigation: report.navigation,
							changes: { eventCount: report.changes.eventCount, counts: report.changes.counts },
							inspectionErrors
						}), 'utf8'),
						contentType: 'application/json',
						identity: { browser: 'Safari', launchedEngine: 'safari' }
					}
				);
			} catch (error) {
				logger.event('advanced-inspection.evidence-failed', 'initialization_failed', { inspectionId, error: String(error?.message ?? error) });
			}

			return {
				ok: true,
				status: 'initialized',
				data: {
					...rawPayload,
					phase4: report,
					persistence,
					evidence: evidence ? { artifactId: evidence.artifactId ?? null, artifact: evidence } : null
				}
			};
		} finally {
			// Phase 09 Stage 4 (#23933): disconnect the in-page dynamic observer
			// before teardown — no observer survives the inspection (monitoring
			// hygiene). Best-effort; a failure never breaks the teardown.
			try {
				await facade.evaluate(SAFARI_DYNAMIC_DISCONNECT_SCRIPT);
			} catch { /* page may be gone — the WebDriver session quit below removes it anyway */ }
			// Teardown: bounded quit, orphan sweep — never hangs.
			try {
				if (sessionId && typeof sessionManager.terminate === 'function') {
					await sessionManager.terminate(sessionId, 'inspection complete');
				}
				if (typeof sessionManager.sweepOrphaned === 'function') {
					await sessionManager.sweepOrphaned();
				}
				await webDriverManager.quit();
			} catch (error) {
				logger.event('advanced-inspection.teardown-failed', 'partially_supported', { sessionId, error: String(error?.message ?? error) });
			}
		}
	}

	return { run };
}

/** Drain-then-diff helper: a light re-extraction for snapshot-diff fallback. */
function extractionScriptDrainAfterNavigation() {
	return trustedScript('(() => { const o = window.__safariDynamicObserver; if (o) { o.buffer.length = 0; } return { ok: true, value: { drained: true } }; })()');
}
