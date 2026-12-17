/**
 * Safari DOM Intelligence Engine — Phase 08 · interaction configuration
 * (ticket #24033; Prompt 08 §2.1/§9 performance requirements).
 *
 * Parses the QASE_SAFARI_INTERACTION_* environment keys following the exact
 * conventions of server/safari/snapshotConfig.js (mirrors connectionConfig):
 * unset → fallback, invalid → fallback + reported invalid name, over/under
 * limits → clamped with a note. Every numeric key has a minimum and a
 * maximum — nothing here can produce an unbounded run or an unretried
 * destructive action.
 *
 * Master gate defaults OFF (adapter default-off convention). Retries apply
 * to IDEMPOTENT actions only — never to form submissions or any action
 * labeled destructive (refusal happens before dispatch in
 * interactionActions.js).
 */

export const SAFARI_INTERACTION_CONFIG_VERSION = '1.0.0';

/** Screenshot evidence modes. */
export const SAFARI_SCREENSHOT_MODES = Object.freeze(['off', 'failures', 'always']);

/** Failure policies for the run service. */
export const SAFARI_INTERACTION_FAILURE_POLICIES = Object.freeze(['continue', 'abort']);

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 * Backend env-key ids 57527–57536 (registered at /workspace/.env).
 */
export const SAFARI_INTERACTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_SAFARI_INTERACTION_ENABLED', default: false,
		description: "Master gate ('true' to arm the Safari interaction engine; default off — Safari adapter default-off convention)." },
	{ key: 'QASE_SAFARI_INTERACTION_MAX_STEPS', default: 200, min: 1, max: 1000,
		description: 'Maximum interaction steps per run; exceeding stops the run honestly (never an unbounded loop).' },
	{ key: 'QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS', default: 10000, min: 500, max: 120000,
		description: 'Per-step timeout for dispatched WebDriver actions and wait conditions (ms).' },
	{ key: 'QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS', default: 250, min: 50, max: 5000,
		description: 'Condition-wait polling interval (ms) — explicit waits, never fixed sleeps.' },
	{ key: 'QASE_SAFARI_INTERACTION_RETRIES', default: 1, min: 0, max: 3,
		description: 'Retry budget for IDEMPOTENT actions only; destructive/non-idempotent actions are never retried.' },
	{ key: 'QASE_SAFARI_INTERACTION_RETENTION_PER_RUN', default: 50, min: 2, max: 500,
		description: 'Maximum interaction runs retained per run; older ones are FIFO-evicted.' },
	{ key: 'QASE_SAFARI_INTERACTION_SCREENSHOT_MODE', default: 'failures',
		description: `Screenshot evidence mode: ${SAFARI_SCREENSHOT_MODES.join(' | ')}.` },
	{ key: 'QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', default: false,
		description: "Allow following external links during interaction runs (safety default off — external navigation is refused without this)." },
	{ key: 'QASE_SAFARI_INTERACTION_KEY_BUDGET', default: 25, min: 1, max: 500,
		description: 'Maximum keyboard events per keyboard test step (bounded dispatch).' },
	{ key: 'QASE_SAFARI_INTERACTION_MIN_INTERVAL_MS', default: 1000, min: 0, max: 60000,
		description: 'Minimum interval between interaction steps (rate limit, ms).' },
]);

/**
 * Resolve the Safari interaction configuration from an env object.
 * Invalid values are reported by key name (SAF-CON honesty convention):
 * callers surface `invalid` entries; nothing is silently ignored.
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, enabled: boolean, maxSteps: number, stepTimeoutMs: number,
 *   pollIntervalMs: number, retries: number, retentionPerRun: number,
 *   screenshotMode: string, allowExternalNavigation: boolean, keyBudget: number,
 *   minIntervalMs: number, invalid: string[], clamped: string[]}}
 */
export function resolveSafariInteractionConfig(env = process.env) {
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

	function bool(name, fallback) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const normalized = String(raw).trim().toLowerCase();
		if (normalized === 'true') return true;
		if (normalized === 'false') return false;
		invalid.push(`${name} "${raw}" is not "true" or "false"; default ${fallback} used`);
		return fallback;
	}

	function mode(name, fallback) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const normalized = String(raw).trim().toLowerCase();
		if (SAFARI_SCREENSHOT_MODES.includes(normalized)) return normalized;
		invalid.push(`${name} "${raw}" is not one of ${SAFARI_SCREENSHOT_MODES.join(', ')}; default "${fallback}" used`);
		return fallback;
	}

	return {
		version: SAFARI_INTERACTION_CONFIG_VERSION,
		enabled: bool('QASE_SAFARI_INTERACTION_ENABLED', false),
		maxSteps: int('QASE_SAFARI_INTERACTION_MAX_STEPS', 200, 1, 1000),
		stepTimeoutMs: int('QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS', 10000, 500, 120000),
		pollIntervalMs: int('QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS', 250, 50, 5000),
		retries: int('QASE_SAFARI_INTERACTION_RETRIES', 1, 0, 3),
		retentionPerRun: int('QASE_SAFARI_INTERACTION_RETENTION_PER_RUN', 50, 2, 500),
		screenshotMode: mode('QASE_SAFARI_INTERACTION_SCREENSHOT_MODE', 'failures'),
		allowExternalNavigation: bool('QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', false),
		keyBudget: int('QASE_SAFARI_INTERACTION_KEY_BUDGET', 25, 1, 500),
		minIntervalMs: int('QASE_SAFARI_INTERACTION_MIN_INTERVAL_MS', 1000, 0, 60000),
		invalid,
		clamped,
	};
}
