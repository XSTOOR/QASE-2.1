/**
 * Edge orchestration execution modes (PROMPT A §5.3, ticket #24973).
 *
 * The five modes over the O2 planner + O4 scheduler:
 *   sequential — pure dependency order, one module at a time (concurrency 1)
 *   parallel   — every independent module concurrently (bounded by QASE_EDGE_ORCH_CONCURRENCY), shared page via the lock
 *   hybrid     (default) — one concurrent wave of safeParallel passive modules + serial page-changing modules + EDGE-10 after inputs + EDGE-11 last
 *   selective  — user selection → planner auto-includes required deps (O2); scheduled like hybrid
 *   conditional— planner declarative conditions evaluated against LIVE context; skips are honest (recorded, with reason)
 *
 * Mode resolution never silently substitutes: an unknown mode throws.
 */
import { planEdgeExecution } from './edgePlanner.js';
import { createEdgeScheduler, resolveConcurrency } from './edgeScheduler.js';
import { runWithRecovery } from './edgeRecovery.js';

export const EDGE_MODES_VERSION = '1.0.0';

export const EXECUTION_MODES = Object.freeze(['sequential', 'parallel', 'hybrid', 'selective', 'conditional']);

export function resolveExecutionMode(requested, env = process.env) {
	const mode = requested ?? env?.QASE_EDGE_ORCH_MODE ?? 'hybrid';
	if (!EXECUTION_MODES.includes(mode)) {
		throw Object.assign(new Error(`unknown execution mode '${mode}' (supported: ${EXECUTION_MODES.join(', ')})`), { code: 'UNKNOWN_MODE' });
	}
	return mode;
}

/**
 * Default live-context conditional rules (§5.3 conditional mode).
 * Conditions are evaluated against facts modules have ALREADY produced
 * (dependencyOutputs); a rule never guesses.
 */
export function defaultConditionalRules() {
	return [
		{
			moduleId: 'EDGE-03',
			action: 'skip',
			reason: 'DOM inspection recorded zero shadow roots — shadow/frame walk is unnecessary',
			when: (context) => {
				const inspection = context?.dependencyOutputs?.['EDGE-02'] ?? context?.inspection ?? null;
				const shadowRootCount = inspection?.shadowRootCount ?? inspection?.shadowRoots?.length ?? null;
				return shadowRootCount === 0;
			},
		},
		{
			moduleId: 'EDGE-09',
			action: 'not-supported',
			reason: 'no CDP session available on the shared browser — network collection is Not Supported, honestly',
			when: (context) => context?.cdpAvailable === false,
		},
	];
}

/**
 * Execute one plan under a mode.
 *
 * @param {object} opts
 * @param {object} opts.plan - output of planEdgeExecution (O2)
 * @param {function} opts.runModule - async (moduleId, { executionMode, isRerun }) => outcome
 * @param {string} opts.mode - one of EXECUTION_MODES (already resolved)
 * @param {object} [opts.env]
 * @param {function} [opts.log]
 * @param {object} [opts.context] - live context for conditional rules (grows as modules finish)
 * @param {Array} [opts.conditions] - conditional rules (defaults: defaultConditionalRules())
 */
export async function executeByMode(opts = {}) {
	const { plan, runModule, mode = 'hybrid' } = opts;
	if (!plan) throw new Error('executeByMode: plan required');
	if (typeof runModule !== 'function') throw new Error('executeByMode: runModule required');
	const resolvedMode = resolveExecutionMode(mode, opts.env);
	const env = opts.env ?? process.env;
	const log = opts.log ?? (() => {});
	const context = opts.context ?? {};

	// Conditional mode: re-plan with the live context before scheduling.
	let effectivePlan = plan;
	if (resolvedMode === 'conditional') {
		const conditions = opts.conditions ?? defaultConditionalRules();
		effectivePlan = planEdgeExecution({
			selected: [...plan.requested],
			isEnabled: () => true, // gate view already baked into the incoming plan
			conditions,
			context,
		});
		log({ event: 'edge-mode-conditional', conditionals: effectivePlan.conditionals.map(c => `${c.moduleId}:${c.action}`) });
	}

	const moduleIds = [...effectivePlan.willExecute];
	if (!moduleIds.length) {
		return { mode: resolvedMode, plan: effectivePlan, snapshot: null, note: 'empty plan — nothing to execute (honest)' };
	}

	const concurrency = resolvedMode === 'sequential' ? 1 : resolveConcurrency(env);

	// runModule wrapper: mode-specific execution semantics + O4 recovery.
	const wrapRun = (moduleId, { executionMode }) => runWithRecovery(
		moduleId,
		() => runModule(moduleId, { executionMode, context }),
		{ env, session: context?.session ?? null, log: undefined },
	).then(recovery => {
		if (recovery.ok) return recovery.result ?? { status: 'Passed', moduleId };
		const status = recovery.timedOut ? 'Timed Out' : 'Errored';
		const err = recovery.error;
		return {
			moduleId,
			status,
			startedAt: new Date().toISOString(),
			completedAt: new Date().toISOString(),
			executionMode,
			errors: [String(err?.message ?? err)],
			retryHistory: recovery.retryHistory,
			failureClass: recovery.failureClass?.class ?? null,
			summary: `module ${moduleId} failed after ${recovery.attempts} attempt(s)${recovery.timedOut ? ' (timeout)' : ''}`,
		};
	});

	const scheduler = createEdgeScheduler({
		moduleIds,
		runModule: wrapRun,
		concurrency,
		env,
		log,
	});

	// Parallel mode: every module is submitted for readiness scheduling with
	// the full concurrency budget; safeParallel/pageChanging metadata inside
	// the scheduler and the page lock still prevent unsafe overlap.
	const schedulerMode = resolvedMode === 'parallel' ? 'parallel' : (resolvedMode === 'sequential' ? 'sequential' : 'hybrid');
	const snapshot = await scheduler.drain(schedulerMode, { signal: opts.signal ?? null });

	return { mode: resolvedMode, plan: effectivePlan, scheduler, snapshot };
}
