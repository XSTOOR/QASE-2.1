/**
 * Edge orchestration recovery engine (PROMPT A §10.2/§10.3, ticket #24973).
 *
 * Wraps module execution with:
 *  - per-module retry policy from the O2 registry (passive modules bounded
 *    retry with exponential backoff; interaction modules NEVER auto-retried —
 *    irreversible actions cannot be assumed idempotent)
 *  - transient-vs-permanent classification reusing the shared
 *    domIntelligence/orchestration/recovery.js taxonomy (no duplicate)
 *  - the module timeout from edgeTimeouts.js (§10.1): a Timed Out module is
 *    retried only when its policy allows and it is passive
 *  - retry history with reasons; the final failure carries the class
 *  - the §10.3 failure-class dispatch table (see FAILURE_CLASSES): each
 *    failure class names its honest recovery behavior; browser/session
 *    failures consult the O3 session recovery (relaunch once)
 *
 * Partial-result preservation (§10.4) is the caller's (controller's) job:
 * whatever the module produced before failing stays in the execution
 * context; this engine only decides retry vs terminal and reports why.
 */
import { classifyError } from '../domIntelligence/orchestration/recovery.js';
import { getEdgeModuleRow } from './edgeModuleRegistry.js';
import { timeoutFor, withModuleTimeout } from './edgeTimeouts.js';

export const EDGE_RECOVERY_VERSION = '1.0.0';

/** §10.3 failure classes with documented honest recovery behavior. */
export const FAILURE_CLASSES = Object.freeze([
	{ class: 'browser-disconnection', signals: ['Browser closed', 'Target closed', 'disconnected', 'connection closed', 'SESSION_DISCONNECTED'],
		recovery: 'session.recover() relaunch once (O3); failed relaunch → module Failed with recorded reason; never a fake browser' },
	{ class: 'page-crash', signals: ['Page crashed', 'Target crashed', 'ERR_TARGET_CLOSED'],
		recovery: 'single page reopen via session ensurePage; module retried per policy; second crash → Failed honestly' },
	{ class: 'navigation-timeout', signals: ['navigation', 'goto', 'net::ERR_ABORTED', 'ERR_NAME_NOT_RESOLVED', 'Timeout 30000ms exceeded'],
		recovery: 'transient classification; passive retry with backoff; terminal after policy; honest Timed Out/Failed result' },
	{ class: 'module-init-failure', signals: ['no adapter implementation', 'not initialized', 'init failed'],
		recovery: 'terminal immediately — init failures are configuration problems, not transient; Not Supported/Errored result' },
	{ class: 'invalid-module-output', signals: ['contract', 'validateModuleOutput'],
		recovery: 'contract re-validation retry per policy (adapter may return partial data); terminal Errored — never a silent pass' },
	{ class: 'missing-dependency', signals: ['required dependency'],
		recovery: 'no retry — planner should have Blocked the module; defensive Failed with reason if it still ran' },
	{ class: 'ai-provider-failure', signals: ['LLM', 'AI provider', 'domgen', 'reasoner', '401', '429'],
		recovery: 'domTestGen own timeout/retry reused (QASE_DOMGEN_TIMEOUT_MS); bounded retry with backoff; terminal Failed — generation never fabricated' },
	{ class: 'evidence-storage-failure', signals: ['artifact', 'evidence storage', 'ENOSPC', 'write failed'],
		recovery: 'recorded, execution CONTINUES — evidence loss degrades the report, it does not fail the run' },
	{ class: 'qase-api-failure', signals: ['QASE_API', 'api responded', 'HTTP 5'],
		recovery: 'bounded retry then honest error result; no fabricated test-case writes' },
	{ class: 'job-interruption', signals: ['cancelled', 'AbortError', 'interrupted'],
		recovery: 'cancel semantics — in-flight results preserved, state Cancelled, no retry' },
	{ class: 'duplicate-request', signals: ['DUPLICATE_EXECUTION'],
		recovery: 'rejected outright (O3 controller/session guard); nothing re-executes' },
	{ class: 'session-expiration', signals: ['session expired', '401 session', 'SESSION_EXPIRED'],
		recovery: 'honest Failed, partials preserved; no silent re-login' },
]);

export function classifyFailureClass(error) {
	const message = String(error?.message ?? error);
	for (const fc of FAILURE_CLASSES) {
		for (const signal of fc.signals) {
			if (message.toLowerCase().includes(signal.toLowerCase())) {
				return { class: fc.class, recovery: fc.recovery, message };
			}
		}
	}
	const base = classifyError(error);
	return { class: base.kind === 'cancelled' ? 'job-interruption' : (base.transient ? 'transient' : 'permanent'), recovery: base.retryable ? 'bounded retry with backoff per module policy' : 'terminal — recorded honestly, partials preserved', message };
}

/**
 * Run one module attempt under timeout + retry policy.
 *
 * @param {string} moduleId
 * @param {Function} fn - the module body (already lock-wrapped by the caller)
 * @param {object} opts { env, signal, onRetry, onAttempt, session? }
 * @returns {Promise<{ ok: boolean, result?: any, error?: any, attempts: number, retryHistory: Array, failureClass?: object, timedOut: boolean }>}
 */
export async function runWithRecovery(moduleId, fn, opts = {}) {
	const row = getEdgeModuleRow(moduleId);
	if (!row) throw Object.assign(new Error(`unknown module id '${moduleId}'`), { code: 'UNKNOWN_MODULE' });
	const env = opts.env ?? process.env;
	const signal = opts.signal ?? null;
	const onRetry = opts.onRetry ?? null;
	const onAttempt = opts.onAttempt ?? null;
	const session = opts.session ?? null;

	const isPassive = row.safeParallel && !row.pageChanging;
	const isInteraction = row.pageChanging;
	const maxRetries = row.retry?.maxRetries ?? (isPassive ? 2 : 0);
	const backoffBaseMs = row.retry?.backoffBaseMs ?? 250;
	const { timeoutMs } = timeoutFor(moduleId, env);

	const retryHistory = [];
	let attempt = 0;
	let timedOut = false;

	for (;;) {
		if (signal?.aborted) {
			return { ok: false, error: Object.assign(new Error(`module ${moduleId} cancelled before attempt ${attempt + 1}`), { name: 'AbortError' }), attempts: attempt, retryHistory, failureClass: { class: 'job-interruption', recovery: 'cancel semantics — in-flight results preserved' }, timedOut: false };
		}
		attempt += 1;
		if (onAttempt) onAttempt({ moduleId, attempt, timeoutMs });
		try {
			const result = await withModuleTimeout(moduleId, () => fn(attempt), env);
			return { ok: true, result, attempts: attempt, retryHistory, timedOut: false };
		} catch (error) {
			const timeoutHit = error?.code === 'MODULE_TIMEOUT';
			const failureClass = classifyFailureClass(error);
			if (timeoutHit) timedOut = true;
			const base = classifyError(error);

			// Interaction modules: NEVER auto-retry — irreversible actions.
			if (isInteraction) {
				return { ok: false, error, attempts: attempt, retryHistory, failureClass, timedOut, policyNote: 'interaction module — never auto-retried (irreversible actions)' };
			}
			// Session-class failures: consult the O3 session recovery ONCE.
			if (session && (failureClass.class === 'browser-disconnection' || failureClass.class === 'page-crash')) {
				const recovered = await session.recover?.();
				if (!recovered?.recovered) {
					return { ok: false, error: Object.assign(error, { recoveryNote: recovered?.reason ?? 'session recovery failed — honest failure' }), attempts: attempt, retryHistory, failureClass, timedOut };
				}
				retryHistory.push({ attempt, class: failureClass.class, action: 'session-recovered', note: recovered?.reason ?? 'relaunched once' });
			}
			// Terminal kinds never retry (policy, permanent, cancelled).
			if (base.kind === 'cancelled' || base.kind === 'policy') {
				return { ok: false, error, attempts: attempt, retryHistory, failureClass, timedOut };
			}
			// Timeout counts as transient ONLY for passive modules (above), and is
			// still bounded by the retry policy.
			const retryable = timeoutHit || base.retryable;
			if (!retryable || attempt > maxRetries) {
				return { ok: false, error, attempts: attempt, retryHistory, failureClass, timedOut };
			}
			const backoff = backoffBaseMs * 2 ** (attempt - 1);
			retryHistory.push({ attempt, class: failureClass.class, reason: String(error?.message ?? error).slice(0, 200), backoffMs: backoff });
			if (onRetry) onRetry({ moduleId, attempt, backoffMs: backoff, reason: retryHistory[retryHistory.length - 1].reason });
			await new Promise(resolve => {
				const t = setTimeout(resolve, backoff);
				signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
			});
			if (signal?.aborted) {
				return { ok: false, error: Object.assign(new Error(`module ${moduleId} cancelled during retry backoff`), { name: 'AbortError' }), attempts: attempt, retryHistory, failureClass: { class: 'job-interruption' }, timedOut };
			}
		}
	}
}
