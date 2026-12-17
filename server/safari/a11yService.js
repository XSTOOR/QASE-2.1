/**
 * Safari DOM Intelligence Engine — Phase 07 · accessibility scan service
 * (ticket #23887).
 *
 * Standalone orchestrator for one Safari accessibility scan run:
 *   connect (webDriverManager) → session record (sessionManager) →
 *   page facade (pageFacade) → navigation (origin-validated) →
 *   full a11y scan (a11yOrchestrator) → report (a11yReport) →
 *   persistence (runStore 'dom-inspection' seam, phase 7 tagged) →
 *   evidence artifact (artifactStore, honest Safari identity) →
 *   bounded teardown.
 *
 * HONESTY (binding): with no QASE_SAFARI_WEBDRIVER_URL this returns
 * environment_not_available — results are NEVER fabricated. The scan
 * itself reports per-check statuses (Blocked/Not Executed for
 * keyboard-dependent checks when the driver is unavailable).
 */
import { runSafariA11yScan } from './a11yOrchestrator.js';
import { buildSafariA11yReport } from './a11yReport.js';
import { newInspectionId } from '../dom/inspection.js';
import { envKillSwitchGate } from './killSwitch.js';
import { safariUrlGuardFacadeOptions } from './urlGuardWiring.js';

/**
 * @param {object} options
 * @param {object} options.webDriverManager  createSafariWebDriverManager() instance.
 * @param {object} options.sessionManager    createSafariSessionManager() instance.
 * @param {object} options.runStore          runStore with commit() (persistence seam).
 * @param {object} options.artifactStore     artifactStore with save() (evidence seam).
 * @param {object} [options.facadeFactory]   ({driver, targetUrl, logger}) => facade.
 * @param {object} [options.logger]
 */
export function createSafariA11yService(options = {}) {
	const webDriverManager = options.webDriverManager;
	const sessionManager = options.sessionManager;
	const runStore = options.runStore;
	const artifactStore = options.artifactStore;
	const logger = options.logger ?? { info() {}, event() { return {}; } };
	if (!webDriverManager) throw new TypeError('createSafariA11yService requires a webDriverManager');
	if (!sessionManager) throw new TypeError('createSafariA11yService requires a sessionManager');
	if (!runStore) throw new TypeError('createSafariA11yService requires a runStore');
	if (!artifactStore) throw new TypeError('createSafariA11yService requires an artifactStore');
	let facadeFactory = options.facadeFactory ?? null;

	async function resolveFacadeFactory() {
		if (facadeFactory) return facadeFactory;
		const { createSafariPageFacade } = await import('./pageFacade.js');
		facadeFactory = createSafariPageFacade;
		return facadeFactory;
	}

	/**
	 * Run one Safari accessibility scan.
	 * @param {object} params
	 * @param {string} params.targetUrl   page to scan (origin-validated on goto).
	 * @param {object} params.identity    { projectId, runId, pageUrl?, scanId? } — runId required.
	 * @param {object} [params.session]   session shape for persistence.
	 * @param {object} [params.opts]      orchestrator options (axeTags, tabCount, includeKeyboard).
	 */
	async function run({ targetUrl, identity, session = null, opts = {} } = {}) {
		if (!targetUrl || typeof targetUrl !== 'string') {
			return { ok: false, status: 'initialization_failed', reason: 'Safari accessibility scan requires a targetUrl.', data: null };
		}
		if (!identity?.runId) {
			return { ok: false, status: 'initialization_failed', reason: 'Safari accessibility scan requires identity.runId for persistence.', data: null };
		}

		const scanId = identity.scanId ?? newInspectionId();
		let sessionRecord = session;
		let sessionId = null;

		// 0. Phase 14 kill switch (rollback lever §9.1) — before ANY connection
		// AND before the try/finally teardown scope: no session created, no
		// sweep/quit side effects, no run fabricated, honest envelope.
		const killGate = await envKillSwitchGate('a11y-run');
		if (killGate) return killGate;

		try {
			// 1. Connection (honest environment_not_available when no endpoint).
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
					controller: null
				});
				if (created?.ok === false) return created;
				if (created?.data?.record) sessionRecord = created.data.record;
				else if (created?.id) sessionRecord = created;
			}
			sessionId = sessionRecord?.id ?? null;

			// 3. Facade + navigation.
			const factory = await resolveFacadeFactory();
			const facade = await webDriverManager.execute('create-page-facade', (driver) => {
				return factory({ driver, targetUrl, logger, ...safariUrlGuardFacadeOptions({ targetUrl, runStore, logger }) });
			});
			if (!facade) {
				return { ok: false, status: 'initialization_failed', reason: 'The page facade could not be created on the live driver.', data: null };
			}
			const navigated = await facade.goto(targetUrl);
			if (navigated?.ok === false) {
				return { ok: false, status: navigated.status, reason: navigated.reason, data: null };
			}

			// 4. Full accessibility scan (per-check honest statuses).
			//    The live driver powers REAL WebDriver key events; when the
			//    manager cannot expose one, keyboard checks stay Blocked.
			let liveDriver = null;
			try {
				liveDriver = await webDriverManager.execute('a11y-driver', (driver) => driver);
			} catch { liveDriver = null; }

			const scan = await runSafariA11yScan({
				driver: liveDriver,
				facade,
				pageUrl: identity.pageUrl ?? targetUrl,
				projectId: identity.projectId ?? '',
				opts
			});
			if (!scan || scan.status === 'failed') {
				return { ok: false, status: 'partially_supported', reason: scan?.reason ?? 'Safari accessibility scan failed.', data: { scan } };
			}

			// 5. Report (§7 schema, three statuses, no-conformance claim).
			const report = buildSafariA11yReport({
				executionId: scanId,
				projectId: identity.projectId ?? '',
				runId: identity.runId,
				pageUrl: identity.pageUrl ?? targetUrl,
				browser: 'Safari',
				safariVersion: sessionRecord?.runtimeFacts?.brandedBinary?.version ?? null,
				scan
			});

			// 6. Persistence: the runStore 'dom-inspection' seam, phase 7
			//    tagged so store reads can separate a11y scans. Phase 3
			//    (#25116): the commit carries the SESSION (the store's
			//    contract is commit(session, type, payload) — the previous
			//    single-argument call was a bug: the payload never landed on
			//    any run, so inspectionStore.phase7() always read null) and
			//    the scan payload is stashed in the session shape phase7()
			//    reads (session.safariA11yScans + safariA11yInspections),
			//    bounded to the last 5 scans. The findings also ride the run's
			//    bug-detection harvest channel (domIntelPhaseReports.safariA11y)
			//    in candidate-input shape so EDGE-11/spine dedupe applies.
			let persistence = null;
			try {
				const sessionInfo = sessionRecord?.runtimeFacts?.brandedBinary?.version;
				const scanPayload = {
					inspectionId: scanId,
					version: 'phase-7',
					kind: 'accessibility-scan',
					phase: 7,
					pageUrl: report.page_url,
					summary: scan.summary,
					checks: scan.checks,
					findings: scan.findings,
					report,
					wcagNotes: scan.wcagNotes ?? [],
					identity: { browser: 'Safari', launchedEngine: 'safari' },
					finishedAt: new Date().toISOString(),
					safariVersion: sessionInfo ?? null
				};
				persistence = runStore.commit(sessionRecord, 'dom-inspection', {
					checkpoint: {
						id: `safari-a11y-${scanId}`,
						label: 'safari-a11y-scan',
						url: report.page_url,
						finishedAt: new Date().toISOString()
					},
					inspection: scanPayload
				});
				// Stash in the exact shape inspectionStore.phase7() reads.
				if (sessionRecord && typeof sessionRecord === 'object') {
					if (!Array.isArray(sessionRecord.safariA11yScans)) sessionRecord.safariA11yScans = [];
					sessionRecord.safariA11yScans.push({ scanId, ts: scanPayload.finishedAt });
					if (sessionRecord.safariA11yScans.length > 5) sessionRecord.safariA11yScans.shift();
					if (!sessionRecord.safariA11yInspections || typeof sessionRecord.safariA11yInspections !== 'object') sessionRecord.safariA11yInspections = {};
					sessionRecord.safariA11yInspections[scanId] = scanPayload;
					const ids = Object.keys(sessionRecord.safariA11yInspections);
					if (ids.length > 5) delete sessionRecord.safariA11yInspections[ids[0]];
					// Phase 3 (#25116): route the scan's findings into the
					// bug-detection harvest channel (candidate-input shape,
					// engine's a11y fingerprint as the merge key — same
					// semantics as the QA executor path; merge is the
					// spine's job). Additive: only when findings exist.
					const a11yRows = (scan.findings ?? []).map(f => ({
						source: 'a11y',
						detector: f?.detector ?? (f?.rule ? `a11y.${f.rule}` : 'a11y.safari-phase7'),
						category: 'accessibility',
						severity: ['critical', 'high', 'medium', 'low', 'info'].includes(f?.severity) ? f.severity : 'medium',
						confidence: Number.isFinite(Number(f?.confidence)) ? Number(f.confidence) : 0.7,
						title: f?.title ?? f?.rule ?? 'accessibility finding',
						url: f?.url ?? report.page_url ?? null,
						selector: f?.elementMapping?.element?.cssSelector ?? f?.selector ?? undefined,
						actual: f?.actual ?? undefined,
						expected: f?.expected ?? undefined,
						evidence: f?.evidence ?? undefined,
						fix: f?.fix ?? undefined,
						data: {
							...(f?.data ?? {}),
							key: f?.fingerprint ?? f?.data?.a11yFingerprint ?? `${f?.detector ?? f?.rule}|${f?.elementMapping?.element?.domFingerprint ?? 'unmapped'}`,
							ignoreSelector: true,
						},
					})).filter(row => row.detector && row.title);
					if (a11yRows.length) {
						sessionRecord.domIntelPhaseReports = {
							...(sessionRecord.domIntelPhaseReports ?? {}),
							safariA11y: [{ findings: a11yRows }]
						};
					}
				}
			} catch (error) {
				logger.event('a11y.persist-failed', 'partially_supported', { scanId, error: String(error?.message ?? error) });
				persistence = { mode: 'none', committed: false, error: String(error?.message ?? error) };
			}

			// 7. Evidence artifact (honest Safari identity sidecar).
			let evidence = null;
			try {
				evidence = artifactStore.save(
					sessionRecord ?? { id: identity.runId, runtimeFacts: { brandedBinary: { brand: 'Safari' }, launchedEngineId: 'safari' } },
					{
						type: 'a11y-scan',
						label: `safari-a11y-${scanId}`,
						bytes: Buffer.from(JSON.stringify(report), 'utf8'),
						contentType: 'application/json',
						identity: { browser: 'Safari', launchedEngine: 'safari' }
					}
				);
			} catch (error) {
				logger.event('a11y.evidence-failed', 'partially_supported', { scanId, error: String(error?.message ?? error) });
			}

			return {
				ok: true,
				status: 'initialized',
				data: { scanId, scan, report, persistence, evidence: evidence ? { artifactId: evidence.artifactId ?? null } : null }
			};
		} finally {
			// 8. Bounded teardown.
			try {
				if (sessionId && typeof sessionManager.terminate === 'function') {
					await sessionManager.terminate(sessionId, 'a11y scan complete');
				}
				if (typeof sessionManager.sweepOrphaned === 'function') {
					await sessionManager.sweepOrphaned();
				}
				await webDriverManager.quit();
			} catch (error) {
				logger.event('a11y.teardown-failed', 'partially_supported', { sessionId, error: String(error?.message ?? error) });
			}
		}
	}

	return { run };
}
