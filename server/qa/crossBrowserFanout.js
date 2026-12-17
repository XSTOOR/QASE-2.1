/**
 * Phase XB2 (#23154) — Cross-Engine Execution Fan-Out coordinator.
 *
 * One QA session can execute the DOM Intelligence detection cycles on MORE
 * than one engine: the primary run executes exactly as before on the selected
 * engine (byte-identical when the fan-out is off); after the primary
 * completes, this coordinator runs the standalone DOM detection cycles
 * (inspection / functional / dynamic / layout) once per ADDITIONAL engine,
 * recording one sub-execution per engine with real runtime facts
 * (browser name/version/executionId/sessionId/viewport/DPR/timestamp).
 *
 * Honest reporting, never simulation:
 *   - an engine that cannot run here is recorded as BLOCKED with its real
 *     reason from the engine registry;
 *   - a failing cycle is recorded as FAILED with the error message, and the
 *     OTHER engines are unaffected (per-engine isolation);
 *   - findings from every engine carry the XB1 engine dimension and flow
 *     through the same candidate funnel, so correlation can merge
 *     cross-engine agreement.
 *
 * Resource bounds: engines limited to QASE_CROSS_BROWSER_ENGINES (default
 * 'chromium,firefox,webkit'), max-engines QASE_CROSS_BROWSER_MAX_ENGINES
 * (default 3, bounded 1..4 — UCB-04 raised the cap so edge can join the
 * fan-out), sequential execution (one browser at a time — the QA process
 * already owns one live browser; parallel engine launches would multiply
 * memory). 'edge' is a legal fan-out engine (branded Microsoft Edge binary).
 */
import { resolveEngine, ENGINE_IDS } from '../browserEngines.js';

const SUB_EXECUTION_LIMIT = 8;

/** Parse + bound the configured engine list. Invalid ids are dropped. */
export function resolveCrossBrowserEngines(env = process.env) {
	const raw = String(env.QASE_CROSS_BROWSER_ENGINES ?? 'chromium,firefox,webkit');
	const requested = raw.split(',').map(item => item.trim()).filter(id => ENGINE_IDS.includes(id));
	const list = [...new Set(requested)];
	const max = positive(env.QASE_CROSS_BROWSER_MAX_ENGINES, 3, 1, 4);
	return list.slice(0, max);
}

function positive(value, fallback, min, max) {
	const n = Number(value);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Sub-execution record for one engine (BLOCKED, FAILED or COMPLETED). */
function newSubExecution(engineId, sessionId) {
	return {
		executionId: `xb-${engineId}-${Math.random().toString(16).slice(2, 8)}`,
		sessionId,
		engine: engineId,
		status: 'blocked', // blocked | running | completed | failed
		reason: null,
		runtimeFacts: null,
		cycles: {},
		startedAt: null,
		finishedAt: null
	};
}

/**
 * Create the fan-out coordinator. `runCycle(engineId)` must perform the real
 * detection cycles on the given engine and return
 * { runtimeFacts, cycles: { inspection: {...}, functional: {...} } }.
 * `onCandidates(items, engineId)` funnels the engine's findings into the
 * shared stream (XB1 engine dimension).
 *
 * UCB-05 (#24464): a per-run engine selection (session.crossBrowserEngines,
 * set from the launcher payload) OVERRIDES the env default when present;
 * the env list stays the default for legacy runs. The per-run list is
 * normalized by the launcher route (whitelisted engine ids, deduped, capped
 * 4) — the same bound as the env list.
 */
export function createCrossBrowserFanout({ session, env = process.env, engineRegistry = resolveEngine, runCycle, onCandidates = () => {}, enginesOverride = null } = {}) {
	const perRunEngines = Array.isArray(enginesOverride)
		? enginesOverride.filter(id => typeof id === 'string' && ENGINE_IDS.includes(id))
		: (Array.isArray(session?.crossBrowserEngines)
			? session.crossBrowserEngines.filter(id => typeof id === 'string' && ENGINE_IDS.includes(id))
			: null);
	const engines = perRunEngines?.length
		? [...new Set(perRunEngines)].slice(0, positive(env.QASE_CROSS_BROWSER_MAX_ENGINES, 3, 1, 4))
		: resolveCrossBrowserEngines(env);

	/** Fan-out is OFF unless explicitly enabled AND there is at least one
	 *  ADDITIONAL engine to run. For env-configured runs an additional
	 *  engine is any list entry OTHER than the primary's engine — a list of
	 *  only the primary is a no-op (byte-identical single-engine run), but
	 *  a single named NON-primary engine is a valid one-engine fan-out.
	 *  A per-run selection of even ONE engine is always an explicit
	 *  additional-engine request on top of the primary. */
	const enabled = env.QASE_CROSS_BROWSER === 'true'
		&& (perRunEngines?.length ? additionalCandidates().length > 0 : engines.some(id => id !== 'chromium'));

	/** Engines that still need a sub-execution (the fan-out engine list minus
	 *  the primary run's engine — the primary already ran its cycles). */
	function additionalEngines(primaryEngineId) {
		const primary = ENGINE_IDS.includes(primaryEngineId) ? primaryEngineId : 'chromium';
		return engines.filter(id => id !== primary);
	}

	/** Pre-check for the enabled gate: would ANY engine run beyond the
	 *  (unknown) primary? For env runs, engines.length > 1 guarantees at
	 *  least one additional for any primary; for per-run selections, every
	 *  selected engine is additional by intent (the primary's engine may
	 *  not even be in the list). */
	function additionalCandidates() {
		return engines;
	}

	/**
	 * Run the fan-out: one additional engine at a time, each fully isolated.
	 * Never throws — every failure is a recorded sub-execution status.
	 * Returns the sub-execution rows (also pushed onto
	 * session.crossBrowser.subExecutions).
	 */
	async function execute(primaryEngineId, signal) {
		const state = session.crossBrowser ?? { engines, subExecutions: [] };
		session.crossBrowser = state;
		if (!enabled) return state.subExecutions;
		for (const engineId of additionalEngines(primaryEngineId)) {
			if (signal?.aborted) break;
			if (state.subExecutions.length >= SUB_EXECUTION_LIMIT) break;
			const sub = newSubExecution(engineId, session.id);
			sub.status = 'running';
			sub.startedAt = new Date().toISOString();
			state.subExecutions.push(sub);
			try {
				const registry = await engineRegistry(engineId);
				if (!registry.available) {
					sub.status = 'blocked';
					sub.reason = registry.reason ?? `The ${engineId} engine is not available on this server.`;
				} else {
					const outcome = await runCycle(engineId, sub, signal);
					sub.runtimeFacts = outcome?.runtimeFacts ?? null;
					sub.cycles = outcome?.cycles ?? {};
					// UCB-07 (#24466): the engine cycle's LAB vitals snapshot
					// rides the sub-execution row (real values or honest
					// null); consumers build the cross-browser performance
					// comparison from these.
					if (outcome?.performanceVitals !== undefined) sub.performanceVitals = outcome.performanceVitals;
					sub.status = 'completed';
					if (outcome?.candidates?.length) onCandidates(outcome.candidates, engineId);
				}
			} catch (error) {
				// One engine failing never aborts the others.
				sub.status = 'failed';
				sub.reason = String(error?.message ?? error).split('\n')[0].slice(0, 300);
			} finally {
				sub.finishedAt = new Date().toISOString();
			}
		}
		return state.subExecutions;
	}

	return { enabled, engines, additionalEngines, execute };
}
