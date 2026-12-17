/**
 * Safari connection configuration (Phase 02 · ticket #23525).
 *
 * Parses the QASE_SAFARI_* connection/retry/shutdown/health environment
 * keys following the repo's orchestration/config.js positiveInt convention
 * (same shape as server/qa/connectionConfig.js): unset → fallback, invalid →
 * fallback + reported invalid name, over/under limits → clamped with a
 * note. Nothing here can produce an unlimited timeout — every key has a
 * minimum and maximum.
 *
 * With no environment overrides the resolved values are byte-identical to
 * the Safari 00 defaults (command timeout 15s, no retries beyond the single
 * Safari 00 attempt semantics → maxRetries 2 default now governs bounded
 * retry).
 */

export const SAFARI_CONNECTION_CONFIG_VERSION = '1.1.0';

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 * healthIntervalMs min 0 = "disabled" (opt-in polling, default off).
 */
export const SAFARI_CONNECTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_SAFARI_COMMAND_TIMEOUT_MS', default: 15000, min: 250, max: 120000,
		description: 'Per-command timeout for W3C WebDriver commands on the Safari session (ms).' },
	{ key: 'QASE_SAFARI_CONNECT_TIMEOUT_MS', default: 15000, min: 500, max: 120000,
		description: 'Timeout for one WebDriver connect/session-creation attempt (ms).' },
	{ key: 'QASE_SAFARI_SHUTDOWN_TIMEOUT_MS', default: 10000, min: 1000, max: 120000,
		description: 'Timeout allowed for driver quit / browser shutdown during cleanup (ms).' },
	{ key: 'QASE_SAFARI_MAX_RETRIES', default: 2, min: 0, max: 5,
		description: 'Maximum bounded retry attempts for the WebDriver connect phase.' },
	{ key: 'QASE_SAFARI_RETRY_BASE_DELAY_MS', default: 250, min: 50, max: 5000,
		description: 'Base delay (ms) for exponential connect-retry backoff.' },
	{ key: 'QASE_SAFARI_RETRY_MAX_DELAY_MS', default: 5000, min: 100, max: 30000,
		description: 'Ceiling (ms) for a single retry delay after exponential backoff.' },
	{ key: 'QASE_SAFARI_HEALTH_INTERVAL_MS', default: 0, min: 0, max: 600000,
		description: 'Safari connection health probe interval in ms; 0 (default) disables the health poll.' },
	{ key: 'QASE_SAFARI_HEALTH_TIMEOUT_MS', default: 3000, min: 250, max: 30000,
		description: 'Timeout for one Safari health probe before marking the check failed (ms).' },
	{ key: 'QASE_SAFARI_HEALTH_FAILURE_THRESHOLD', default: 2, min: 1, max: 10,
		description: 'Consecutive failed health checks before a session is marked Disconnected.' }
]);

/**
 * Resolve the Safari connection configuration from an env object.
 * Invalid values are reported by key name (SAF-CON-021: validation error
 * naming the offending key — callers surface `invalid` entries; nothing is
 * silently ignored).
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, commandTimeoutMs: number, connectTimeoutMs: number,
 *   shutdownTimeoutMs: number, maxRetries: number, retryBaseDelayMs: number,
 *   retryMaxDelayMs: number, healthIntervalMs: number, healthTimeoutMs: number,
 *   healthFailureThreshold: number, invalid: string[], clamped: string[]}}
 */
export function resolveSafariConnectionConfig(env = process.env) {
	const invalid = [];
	const clamped = [];

	function int(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n)) {
			invalid.push(`${name} "${raw}" is not an integer; default ${fallback} used`);
			return fallback;
		}
		if (n < min) {
			invalid.push(`${name} ${n} is below the minimum ${min}; clamped to ${min}`);
			clamped.push(name);
			return min;
		}
		if (n > max) {
			invalid.push(`${name} ${n} exceeds the maximum ${max}; clamped to ${max}`);
			clamped.push(name);
			return max;
		}
		return n;
	}

	return {
		version: SAFARI_CONNECTION_CONFIG_VERSION,
		commandTimeoutMs: int('QASE_SAFARI_COMMAND_TIMEOUT_MS', 15000, 250, 120000),
		connectTimeoutMs: int('QASE_SAFARI_CONNECT_TIMEOUT_MS', 15000, 500, 120000),
		shutdownTimeoutMs: int('QASE_SAFARI_SHUTDOWN_TIMEOUT_MS', 10000, 1000, 120000),
		maxRetries: int('QASE_SAFARI_MAX_RETRIES', 2, 0, 5),
		retryBaseDelayMs: int('QASE_SAFARI_RETRY_BASE_DELAY_MS', 250, 50, 5000),
		retryMaxDelayMs: int('QASE_SAFARI_RETRY_MAX_DELAY_MS', 5000, 100, 30000),
		healthIntervalMs: int('QASE_SAFARI_HEALTH_INTERVAL_MS', 0, 0, 600000),
		healthTimeoutMs: int('QASE_SAFARI_HEALTH_TIMEOUT_MS', 3000, 250, 30000),
		healthFailureThreshold: int('QASE_SAFARI_HEALTH_FAILURE_THRESHOLD', 2, 1, 10),
		invalid,
		clamped
	};
}
