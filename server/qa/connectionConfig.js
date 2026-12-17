/**
 * Browser connection configuration for the DOM Intelligence Engine
 * (Phase 02 · ticket #22408).
 *
 * Parses the QASE_* connection/retry/health environment keys with the
 * orchestration/config.js positiveInt convention: unset → fallback,
 * invalid → fallback + reported invalid name, over-max → clamped.
 * Nothing here can produce an unlimited timeout (every key has a max).
 *
 * With no environment overrides the resolved values are byte-identical to
 * the constants that were previously hardcoded in connectionManager.js.
 */

export const CONNECTION_CONFIG_VERSION = '1.0.0';

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 * min 0 allows "disabled" semantics only where documented (health interval).
 */
export const CONNECTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_CDP_COMMAND_TIMEOUT_MS', default: 8000, min: 500, max: 60000,
		description: 'Per-command timeout for CDP session commands (ms).' },
	{ key: 'QASE_CDP_MAX_RETRIES', default: 2, min: 0, max: 5,
		description: 'Maximum bounded retry attempts for CDP command recovery.' },
	{ key: 'QASE_CDP_RETRY_BASE_DELAY_MS', default: 250, min: 50, max: 5000,
		description: 'Base delay (ms) for exponential CDP retry backoff.' },
	{ key: 'QASE_CDP_MAX_SESSIONS', default: 24, min: 1, max: 64,
		description: 'Maximum concurrent CDP sessions per run browser.' },
	{ key: 'QASE_BROWSER_HEALTH_INTERVAL_MS', default: 0, min: 0, max: 600000,
		description: 'Browser health probe interval in ms; 0 (default) disables the health poll.' },
	{ key: 'QASE_BROWSER_HEALTH_TIMEOUT_MS', default: 3000, min: 250, max: 30000,
		description: 'Timeout (ms) for one browser health probe before marking unresponsive.' },
	{ key: 'QASE_BROWSER_SHUTDOWN_TIMEOUT_MS', default: 10000, min: 1000, max: 120000,
		description: 'Timeout (ms) allowed for browser shutdown during cleanup.' }
]);

/**
 * @param {object} env process-style env object (injectable for tests).
 * @returns {{version: string, commandTimeoutMs: number, maxRetries: number,
 *   retryBaseDelayMs: number, maxSessions: number, healthIntervalMs: number,
 *   healthTimeoutMs: number, shutdownTimeoutMs: number,
 *   invalid: string[], clamped: string[]}}
 */
export function resolveConnectionConfig(env = process.env) {
	const invalid = [];
	const clamped = [];

	function int(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n)) {
			invalid.push(`${name} is not an integer; default ${fallback} used`);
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
		version: CONNECTION_CONFIG_VERSION,
		commandTimeoutMs: int('QASE_CDP_COMMAND_TIMEOUT_MS', 8000, 500, 60000),
		maxRetries: int('QASE_CDP_MAX_RETRIES', 2, 0, 5),
		retryBaseDelayMs: int('QASE_CDP_RETRY_BASE_DELAY_MS', 250, 50, 5000),
		maxSessions: int('QASE_CDP_MAX_SESSIONS', 24, 1, 64),
		healthIntervalMs: int('QASE_BROWSER_HEALTH_INTERVAL_MS', 0, 0, 600000),
		healthTimeoutMs: int('QASE_BROWSER_HEALTH_TIMEOUT_MS', 3000, 250, 30000),
		shutdownTimeoutMs: int('QASE_BROWSER_SHUTDOWN_TIMEOUT_MS', 10000, 1000, 120000),
		invalid,
		clamped
	};
}
