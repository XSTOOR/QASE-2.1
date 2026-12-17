/**
 * Unified DOM Interaction Testing — cycle engine (#25103 Phase 2).
 *
 * runInteractionCycle: identify (reuse the Phase 3 inspection the functional
 * engine uses) → build the interactive inventory → convert to the canonical
 * unified step shape → execute through the Phase 1 run service with the
 * REAL functional actor (server/functional/actions.js createActor) →
 * validator/waiter integration → report.
 *
 * Honest semantics (same as the functional engine):
 *   - never launches its own browser; reuses the run's page + browser bridge
 *   - inspection off/failed → honest failed report, never a fabricated verdict
 *   - read modes (sqa/founder) never authorize destructive actions
 *   - a cycle failure is reported, not thrown into the run loop
 */
'use strict';

import { runDomInspection } from '../dom/engine.js';
import { resolveInspectionMode } from '../dom/inspectionFlags.js';
import { buildInteractiveInventory } from '../functional/inventory.js';
import { createActor } from '../functional/actions.js';
import { createInteractionRunService } from './runService.js';
import { createPlaywrightActionRouter, createSafariWebDriverActionRouter } from './actions.js';
import { resolveInteractionConfig } from './config.js';
import { stepsFromInventory } from './stepSource.js';

const INTERACTION_ENGINE_VERSION = '1.0.0';

/** Read-mode verb constraints: SQA/Founder never mutate page state. */
const READ_ONLY_VERBS = new Set(['click', 'double-click', 'right-click', 'hover', 'focus', 'blur', 'go-back', 'go-forward', 'reload']);

/**
 * #25136 Phase 3: per-step screenshot evidence capture for the unified cycle.
 * Returns { artifactId, kind: 'screenshot' } so the run service stamps
 * step.evidenceReferences; failures resolve null (never fail the step).
 * The artifact rides the run's artifactStore exactly like every other
 * evidence artifact (served via /api/sessions/:id/artifacts/:artifactId).
 */
function createScreenshotEvidenceCapture({ artifactStore, session, page, engine }) {
	return async ({ step }) => {
		try {
			const bytes = await page.screenshot({ type: 'png' });
			if (!bytes?.length) return null;
			const artifact = await artifactStore.save(
				session ?? { id: 'unknown' },
				{
					type: 'interaction-step-screenshot',
					label: `interaction-step-${step?.stepId ?? step?.stepIndex ?? 'x'}`,
					bytes,
					contentType: 'image/png',
					identity: { engine, verb: step?.verb ?? null, stepId: step?.stepId ?? null }
				}
			);
			if (artifact?.artifactId) return { artifactId: artifact.artifactId, kind: 'screenshot' };
			return null;
		} catch {
			return null; // honest absence — evidence failure never fails the step
		}
	};
}

export function runInteractionCycle({
	session,
	runStore,
	browser,
	page,
	url,
	env = process.env,
	artifactStore = null,
	repository = null,
	mode = 'qa',
	options = {}
} = {}) {
	return (async () => {
		const config = resolveInteractionConfig(env);
		const report = {
			interactionVersion: INTERACTION_ENGINE_VERSION,
			projectId: session?.projectId ?? null,
			runId: session?.id ?? null,
			pageUrl: url ?? page?.url?.() ?? null,
			mode,
			engine: browser?.engine ?? session?.engine ?? 'chromium',
			startedAt: new Date().toISOString(),
			status: 'failed',
			steps: [],
			summary: { stepsExecuted: 0, passed: 0, failed: 0, error: 0, refused: 0, skipped: 0, blocked: 0, unavailable: 0 },
			error: null,
			inspectionId: null
		};

		// 1. Master gate — honest disabled envelope, never a fabricated run.
		if (config.enabled !== true) {
			report.status = 'environment_not_available';
			report.error = 'Interaction testing is disabled (QASE_INTERACTION_ENABLED is not literal "true"). No interaction steps were executed — this record is honest, nothing fabricated.';
			return report;
		}

		try {
			// 2. Identify — reuse the Phase 3 inspection (same dependency the
			// functional engine declares). Opt-out degrades honestly.
			const inspectionMode = resolveInspectionMode(env, session?.mode ?? mode);
			if (inspectionMode === 'off') {
				report.error = 'DOM inspection is disabled for this run (QASE_*_DOM_INSPECTION=false); the interaction cycle cannot identify elements without it.';
				return report;
			}
			const inspection = options.inspection ?? await runDomInspection({ session, runStore, bridge: browser, page, url, env, signal: options.signal ?? null });
			report.inspectionId = inspection?.inspectionId ?? null;
			const inspectionFailure = inspection?.criticalFailure ?? null;
			if (inspectionFailure || inspection?.status?.inspectionStatus === 'failed') {
				const reason = inspectionFailure ?? (inspection?.status?.reasons ?? []).join('; ').slice(0, 300);
				report.error = `DOM inspection failed: ${reason || 'unknown cause'}`;
				return report;
			}
			const { inventory } = buildInteractiveInventory(inspection);
			report.inventory = { total: inventory.length };

			// 3. Convert the inventory to canonical unified steps (read-mode
			// constraint applied here: sqa/founder keep only non-mutating verbs).
			const readOnly = mode === 'sqa' || mode === 'founder';
			const steps = stepsFromInventory(inventory, { readOnly, pageUrl: report.pageUrl, maxSteps: config.maxSteps });
			report.inventory.actionable = steps.length;

			// 4. Execute through the Phase 1 run service with the REAL actor.
			const actor = createActor({
				browser: browser ?? { interact: async w => w(), settle: async () => {} },
				page,
				session,
				timeouts: { click: config.stepTimeoutMs, fill: config.stepTimeoutMs, select: config.stepTimeoutMs }
			});
			const router = createPlaywrightActionRouter({
				actor,
				elementResolver: async (step) => step.element ?? null,
				logger: null
			});
			// #25103 Phase 2 — engine router table for the cross-engine
			// fan-out. Only engines THIS cycle can actually drive are
			// registered: the run's own engine (its live browser/page is
			// already attached above) and — when a WebDriver session factory
			// is wired — real Safari. Everything else resolves to an honest
			// environment_not_available fan-out row, never simulated.
			const engineRouters = { [report.engine]: router };
			const safariRouter = createSafariWebDriverActionRouter({ sessionFactory: options.safariSessionFactory ?? null, config });
			if (typeof options.safariSessionFactory === 'function') engineRouters.safari = safariRouter;
			// #25136 Phase 3: per-step evidence capture — screenshots per the
			// config's screenshot mode (always | failures | off). Uses the
			// live page and the run's artifactStore; a capture failure never
			// fails the step (the run service guards this).
			const evidenceCapture = (artifactStore && typeof artifactStore.save === 'function' && typeof page?.screenshot === 'function')
				? createScreenshotEvidenceCapture({ artifactStore, session, page, engine: report.engine })
				: null;
			const service = createInteractionRunService({
				actionRouter: router,
				// Persistence: dual-store via the shared runStore + repository seam.
				storage: null, // report-level persistence below (storage owned by cycle)
				artifactStore,
				evidenceCapture,
				engine: report.engine,
				engineRouters,
				config
			});

			const result = await service.run({
				targetUrl: report.pageUrl,
				identity: { runId: session?.id ?? 'unknown', executionId: `interaction-${session?.id ?? 'x'}` },
				steps,
				session,
				policy: { failurePolicy: 'continue', maxDurationMs: config.maxDurationMs }
			});

			// #25103 Phase 2 — cross-engine fan-out. When QASE_CROSS_BROWSER is
			// on, the same step list runs per additional engine through its
			// registered router; unavailability is honest, never simulated.
			// The primary engine's result stays authoritative for the cycle
			// report; fan-out rows ride report.crossEngine.
			if (env.QASE_CROSS_BROWSER === 'true') {
				const fanOutResult = await service.fanOut({
					targetUrl: report.pageUrl,
					identity: { runId: session?.id ?? 'unknown', executionId: `interaction-${session?.id ?? 'x'}` },
					steps,
					session,
					policy: { failurePolicy: 'continue', maxDurationMs: config.maxDurationMs }
				});
				if (fanOutResult?.engines?.length) report.crossEngine = fanOutResult.engines;
			}

			// #25103 Phase 2 — Safari WebDriver availability is surfaced on
			// every cycle that could use it: the honest probe (env/OS-derived
			// via the adapter wiring seam) is reported, never a fabricated run.
			try {
				const { createAdapterWiring } = await import('../domIntelligence/orchestration/adapterRegistry.js');
				const wiring = createAdapterWiring({ env });
				const safariStatus = await wiring.resolve({ engine: 'safari' });
				if (safariStatus?.blocked || safariStatus?.resolvedAvailability) {
					report.safariWebDriver = {
						requested: false,
						available: !(safariStatus.blocked),
						status: safariStatus.resolvedAvailability?.status ?? safariStatus.status ?? null,
						reason: safariStatus.resolvedAvailability?.reason ?? safariStatus.reason ?? null
					};
				}
			} catch { /* honest absence — no Safari record at all */ }

			if (result.status === 'environment_not_available') {
				report.status = 'environment_not_available';
				report.error = result.reason;
				return report;
			}

			report.status = result.status; // completed | partially completed | aborted
			report.steps = result.data?.steps ?? [];
			report.summary = {
				...report.summary,
				...result.data?.summary ?? {}
			};
			report.restrictions = result.data?.restrictions ?? [];
			report.notes = result.data?.notes ?? [];
			report.interactionRunId = result.data?.interactionRunId ?? null;
			report.timings = {
				startedAt: result.data?.startedAt ?? null,
				finishedAt: result.data?.finishedAt ?? null
			};
		} catch (error) {
			report.error = String(error?.message ?? error).slice(0, 300);
			report.status = 'failed';
		}
		report.completedAt = new Date().toISOString();
		return report;
	})();
}
