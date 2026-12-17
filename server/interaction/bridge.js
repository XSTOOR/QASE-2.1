/**
 * Unified DOM Interaction Testing — run-orchestration bridge (#25103 Phase 2).
 *
 * Copies the functionalBridge wiring contract EXACTLY:
 *   - attachInteractionMonitor returns null when the mode gate is off
 *   - hooks are fire-and-guarded: never throw into the run loop, never
 *     change run outcomes/findings — the interaction report is
 *     observation-only
 *   - everything is additive; teardown in the run's finally
 *
 * What the bridge does when enabled: builds a unified step list from the
 * run's LIVE inspection inventory (buildInteractiveInventory — the same
 * source the functional engine uses, never a parallel scenario generator),
 * converts it to the canonical unified step shape, and executes it through
 * the Phase 1 run service with the REAL functional actor
 * (server/functional/actions.js createActor — no fake).
 *
 * Read-mode constraints: SQA/Founder never authorize destructive actions
 * (authorization stays {} exactly like their functional bridges); QA
 * inherits the same default. The run-service guards still refuse
 * unauthorized destructive verbs at dispatch.
 */
'use strict';

import { runInteractionCycle } from './engine.js';
import { resolveInteractionConfig, resolveInteractionModeGate } from './config.js';

const INTERACTION_BRIDGE_VERSION = '1.0.0';

export function attachInteractionMonitor({
	enabled = false,
	session,
	runStore,
	browser,
	env = process.env,
	artifactStore = null,
	repository = null,
	mode = 'qa',
	options = {}
} = {}) {
	if (!enabled) return null;

	const state = {
		reports: [],
		steps: 0,
		refused: 0,
		unavailable: 0
	};

	/** One interaction cycle against a live page. Fire-and-guarded. */
	async function captureInteraction({ page, url } = {}) {
		if (!page) return null;
		try {
			const report = await runInteractionCycle({
				session, runStore, browser, page,
				url: url ?? page.url?.(),
				env, artifactStore, repository, mode, options
			});
			state.reports.push(report);
			state.steps += report?.summary?.stepsExecuted ?? 0;
			state.refused += (report?.summary?.refused ?? 0);
			if (report?.status === 'environment_not_available') state.unavailable += 1;
			return report;
		} catch (error) {
			// Never throw into the run loop — honest failed report instead.
			const report = {
				interactionVersion: INTERACTION_BRIDGE_VERSION,
				status: 'failed',
				error: String(error?.message ?? error).slice(0, 200),
				steps: [],
				summary: { stepsExecuted: 0, passed: 0, failed: 0, error: 0, refused: 0, skipped: 0, blocked: 0, unavailable: 0 }
			};
			state.reports.push(report);
			return report;
		}
	}

	function stats() {
		return {
			version: INTERACTION_BRIDGE_VERSION,
			cycles: state.reports.length,
			steps: state.steps,
			refused: state.refused,
			unavailable: state.unavailable
		};
	}

	function reports() {
		return [...state.reports];
	}

	async function dispose() {
		return stats();
	}

	return { captureInteraction, stats, reports, dispose };
}

/** Reads the per-mode gate the way functionalEnabled does (literal 'true'). */
export function interactionEnabled(env = process.env, mode = 'qa') {
	return resolveInteractionModeGate(mode, env).enabled;
}
