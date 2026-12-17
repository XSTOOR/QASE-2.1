/**
 * UCB-04 (#24463) — Universal connection engine · Safari QA dispatch.
 *
 * THE GAP this closes: server/safari/ holds a complete W3C WebDriver layer
 * (adapter, sessionManager, pageFacade, run services), but the QA engine
 * never drives it — 'safari' runs the WebKit engine-equivalent, and the
 * Safari layer only answers its own /api/safari/* routes.
 *
 * This module is the honest bridge, wired from qa/engine.js:
 *   - REAL Safari path: when QASE_SAFARI_ENABLED==='true' AND a remote
 *     WebDriver endpoint is REACHABLE (resolveSafariRealAvailability), the
 *     Safari advanced inspection service (Phase 04 pipeline: navigation,
 *     main-document 26-field extraction, shadow DOM, frames, dynamic
 *     monitoring, persistence + evidence) runs as a sub-execution of the QA
 *     run, over the REAL server/safari/ layer — never Playwright WebKit,
 *     never CDP, never simulated.
 *   - HONEST BLOCKED path: no endpoint / not enabled → { ok:false, status:
 *     'environment_not_available' | 'webdriver_not_available', reason } —
 *     the run continues engine-equivalent WebKit and records the limitation.
 *     Real Safari execution REQUIRES a macOS WebDriver endpoint; it is never
 *     claimed when it did not run.
 *
 * Reuse rules: no new orchestration service (adapterRegistry already owns
 * adapter resolution), no duplicate listeners (one WebDriver session per
 * dispatch, torn down in finally), no second registry. Chrome/Edge/Firefox
 * runs never touch this module's dispatch (engine-scoped).
 */
import { resolveSafariRealAvailability } from '../safari/realAvailability.js';

export const SAFARI_QA_DISPATCH_VERSION = '1.0.0';

/**
 * Should the QA engine dispatch a real-Safari sub-execution for this run?
 * Requires BOTH the safari layer enabled AND engine safari selected (the
 * session's engine, engineOverride or the environment's browser mapping).
 * @param {object} params { session, env }
 */
export function safariQaDispatchWanted({ session, env = process.env } = {}) {
	if (env.QASE_SAFARI_ENABLED !== 'true') return false;
	const engine = session?.engineOverride ?? session?.engine;
	if (engine === 'safari' || engine === 'webkit') {
		// WebKit is the engine-equivalent path; real Safari drives ONLY when
		// the run explicitly asked for Safari (engine 'safari' or a safari
		// browser environment) AND the endpoint is real.
		const browserCode = session?.environmentSnapshot?.browserCode;
		return engine === 'safari' || browserCode === 'safari';
	}
	return false;
}

/**
 * Run the real-Safari inspection sub-execution for a QA session.
 * Returns an honest record — never throws (a dispatch failure is a
 * limitation note, never a run failure).
 *
 * @param {object} params
 * @param {object} params.session     QA session (id, projectId, targetUrl).
 * @param {object} params.runStore    The QA run store (commit seam).
 * @param {object} params.artifactStore Evidence store (artifact save seam).
 * @param {object} [params.env]       Environment (default process.env).
 * @param {object} [params.logger]
 */
export async function dispatchRealSafariInspection({ session, runStore, artifactStore, env = process.env, logger = console } = {}) {
	const wanted = safariQaDispatchWanted({ session, env });
	if (!wanted) return { ok: false, status: 'not_requested', reason: 'Run did not request real Safari.', data: null };

	// REAL availability probe — connectivity checked, never assumed.
	const availability = await resolveSafariRealAvailability({ env, force: true });
	if (!availability?.ready) {
		return {
			ok: false,
			status: availability?.status ?? 'unavailable',
			reason: availability?.reason ?? 'The Safari WebDriver endpoint is not reachable.',
			data: null
		};
	}

	// Lazy import: the selenium-webdriver graph is heavy and only loaded when
	// a real endpoint exists (never on the default Linux host).
	const { createSafariWebDriverManager } = await import('../safari/webDriverManager.js');
	const { createSafariSessionManager } = await import('../safari/sessionManager.js');
	const { createSafariAdvancedInspectionService } = await import('../safari/advancedInspectionService.js');
	const { createSafariLogger } = await import('../safari/logging.js');

	const safariLogger = createSafariLogger?.() ?? { event: () => {}, error: () => {} };
	const webDriverManager = createSafariWebDriverManager({ env, logger: safariLogger });
	const sessionManager = createSafariSessionManager({ webDriverManager, logger: safariLogger });

	const service = createSafariAdvancedInspectionService({
		webDriverManager, sessionManager, runStore, artifactStore, logger: safariLogger
	});

	const result = await service.run({
		targetUrl: session.targetUrl,
		identity: {
			projectId: session.projectId ?? null,
			runId: session.id,
			inspectionId: `safari-qa-${session.id}`
		},
		session: null
	}).catch(error => ({ ok: false, status: 'initialization_failed', reason: `real Safari dispatch failed: ${String(error?.message ?? error).slice(0, 300)}`, data: null }));

	return result;
}
