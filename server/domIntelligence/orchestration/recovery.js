/**
 * DOM Intelligence — Phase 12: error & recovery manager (#22122).
 *
 * Bounded, safe retry policy:
 *   - Read-only (passive) modules may retry up to a small bound with
 *     exponential backoff, when the error is transient (network/timeout).
 *     Interaction modules NEVER retry — a click that failed midway cannot
 *     be assumed to be idempotent.
 *   - Destructive/interaction attempts are never re-dispatched.
 *   - A module failure marks that module 'failed' and the execution
 *     CONTINUES (isolation) — optional dependents become skipped.
 *   - Teardown always runs; recovery never blocks cancellation.
 */
export const RECOVERY_VERSION = '1.0.0';

const TRANSIENT_RE = /timeout|timed out|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|net::ERR|target closed|session closed|detached/i;

export const RETRY_POLICY = Object.freeze({
	passiveMaxRetries: 2,
	backoffBaseMs: 250,
	interactionMaxRetries: 0,
});

export function isTransientError(error) {
	return TRANSIENT_RE.test(String(error?.message ?? error));
}

export function classifyError(error) {
	const message = String(error?.message ?? error).slice(0, 300);
	if (error?.name === 'AbortError' || /abort/i.test(message)) return { kind: 'cancelled', transient: false, retryable: false, message };
	if (error?.policyBlocked) return { kind: 'policy', transient: false, retryable: false, message };
	if (error?.code === 'ECONNREFUSED' || error?.code === 'ECONNRESET' || error?.code === 'EPIPE') return { kind: 'network', transient: true, retryable: true, message };
	if (isTransientError(error)) return { kind: 'transient', transient: true, retryable: true, message };
	return { kind: 'permanent', transient: false, retryable: false, message };
}

/**
 * Runs fn under the recovery policy.
 * @param {object} opts { safeParallel: boolean (passive?), maxRetries?, signal, onRetry }
 */
export async function withRecovery(fn, { safeParallel = true, maxRetries, signal, onRetry, label = 'module' } = {}) {
	const bound = maxRetries ?? (safeParallel ? RETRY_POLICY.passiveMaxRetries : RETRY_POLICY.interactionMaxRetries);
	let attempt = 0;
	for (;;) {
		if (signal?.aborted) throw Object.assign(new Error('cancelled before start'), { name: 'AbortError' });
		try {
			return await fn(attempt);
		} catch (error) {
			const info = classifyError(error);
			if (info.kind === 'cancelled') throw error;
			if (!info.retryable || attempt >= bound) {
				throw Object.assign(error ?? new Error('module failed'), { recovery: info, attempts: attempt + 1 });
			}
			attempt++;
			const backoff = RETRY_POLICY.backoffBaseMs * 2 ** (attempt - 1);
			if (onRetry) onRetry({ label, attempt, backoffMs: backoff, error: info.message });
			await new Promise(resolve => {
				const t = setTimeout(resolve, backoff);
				signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
			});
			if (signal?.aborted) throw Object.assign(new Error(`cancelled during retry backoff of ${label}`), { name: 'AbortError' });
		}
	}
}
