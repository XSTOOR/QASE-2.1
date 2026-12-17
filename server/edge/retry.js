/**
 * Edge DOM Intelligence Engine — bounded retry (PHASE 02, ticket #24435;
 * Prompt 02 §8).
 *
 * Controlled backoff (linear: attempt × backoffMs), recorded attempts,
 * preserved error details, NO duplicate browser processes (each attempt is
 * the caller's operation — the retry wrapper never launches anything
 * itself), no retry of PERMANENT errors, never a silent channel switch or
 * Chromium substitution (the caller decides recovery; the wrapper records).
 *
 * Configuration comes from the validated connection config
 * (QASE_EDGE_RETRY_MAX default 2 clamp 0–5, QASE_EDGE_RETRY_BACKOFF_MS
 * default 500 clamp 0–10000).
 */

export const EDGE_RETRY_VERSION = '1.0.0';

/**
 * Error classification: PERMANENT errors are never retried. Root-cause
 * statuses that mark the operation unrecoverable on this host/config.
 */
const PERMANENT_STATUS_ROOTS = new Set([
	'edge_not_available',        // no Edge installed — retrying cannot install it
	'not_installed',
	'not_configured',            // QASE_EDGE_ENABLED / channel misconfiguration
	'channel_unavailable',       // selected channel missing — never substituted
	'unsupported_version',
	'permission_denied',
	'session_limit_reached',     // bounded concurrency — a retry would also hit it
	'not_found',
	'unsupported_operation',
]);

export function isPermanentEdgeFailure(result) {
	if (!result || typeof result !== 'object') return false;
	if (result.permanent === true) return true;
	if (result.retryable === false) return true;
	if (result.ok === true) return false;
	return PERMANENT_STATUS_ROOTS.has(result.status);
}

/**
 * @param {object} [options]
 * @param {number} [options.retryMax] maximum attempts (0 = try once, no retry).
 * @param {number} [options.backoffMs] linear backoff base (ms).
 * @param {object} [options.diagnostics] createEdgeDiagnostics() result.
 * @param {() => number} [options.now] injectable clock (ms).
 * @param {(ms: number) => Promise<void>} [options.sleep] injectable sleep.
 */
export function createEdgeRetry(options = {}) {
	const retryMax = Number.isInteger(options.retryMax) ? Math.max(0, Math.min(5, options.retryMax)) : 2;
	const backoffMs = Number.isInteger(options.backoffMs) ? Math.max(0, Math.min(10000, options.backoffMs)) : 500;
	const diagnostics = options.diagnostics ?? null;
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms) => new Promise(resolve => setTimeout(resolve, ms)));

	/**
	 * Run `operation` with bounded retry.
	 * @param {() => Promise<object>} operation returns a structured Edge result ({ok, status, reason?, ...}).
	 * @param {object} [context] {category, operationName} for diagnostics.
	 * @returns {Promise<{result: object, attempts: number, attemptLog: Array, retriedStatuses: string[]}>}
	 *   The final result plus the honest attempt record.
	 */
	async function run(operation, context = {}) {
		const category = context.category ?? 'BROWSER_CONNECTION';
		const operationName = context.operationName ?? 'edge-operation';
		const attemptLog = [];
		const retriedStatuses = [];
		let attempts = 0;
		let result = null;

		while (attempts <= retryMax) {
			attempts++;
			const attemptStartedAt = now();
			try {
				result = await operation();
			} catch (error) {
				result = { ok: false, status: 'operation_threw', reason: String(error?.message ?? error).split('\n')[0].slice(0, 300) };
			}
			const attemptMs = now() - attemptStartedAt;
			attemptLog.push({
				attempt: attempts,
				status: result?.status ?? 'unknown',
				ok: result?.ok === true,
				reason: result?.reason ? String(result.reason).slice(0, 200) : null,
				durationMs: attemptMs,
				attemptedAt: new Date(attemptStartedAt).toISOString(),
			});

			if (result?.ok === true) {
				return { result, attempts, attemptLog, retriedStatuses };
			}

			// Permanent errors: stop immediately — no retry (Prompt 02 §8).
			if (isPermanentEdgeFailure(result)) {
				diagnostics?.event?.(category, 'edge_retry_permanent_failure', {
					operation: operationName,
					attempts,
					status: result.status,
				});
				return { result: { ...result, permanent: true }, attempts, attemptLog, retriedStatuses };
			}

			if (attempts > retryMax) break;

			// Controlled linear backoff BEFORE the next attempt.
			const delay = backoffMs * attempts;
			retriedStatuses.push(result?.status ?? 'unknown');
			diagnostics?.event?.(category, 'edge_retry_scheduled', {
				operation: operationName,
				attempt: attempts,
				nextAttempt: attempts + 1,
				delayMs: delay,
				lastStatus: result?.status,
			});
			if (delay > 0) await sleep(delay);
		}

		diagnostics?.event?.(category, 'edge_retry_exhausted', {
			operation: operationName,
			attempts,
			finalStatus: result?.status,
		});
		return { result, attempts, attemptLog, retriedStatuses };
	}

	return {
		version: EDGE_RETRY_VERSION,
		run,
		retryMax,
		backoffMs,
		isPermanentEdgeFailure,
	};
}
