/**
 * Edge DOM Phase 08 · interaction configuration (ticket #24489).
 *
 * Parses the QASE_EDGE_INTERACTION_* environment keys following the exact
 * conventions of server/safari/interactionConfig.js and
 * server/edge/connectionConfig.js: unset → fallback, invalid → fallback +
 * reported invalid name, over/under limits → clamped with a note. Every
 * numeric key has a minimum and a maximum — nothing here can produce an
 * unbounded run or an unretried destructive action.
 *
 * Master gate defaults OFF. The enabled flag requires the EXACT literal
 * 'true' (known env-key tooling issue: the backend env-key tool cannot
 * store a literal 'true' default, so the default stays off in code and the
 * gate is armed only when the user sets the exact value).
 *
 * Retries apply to IDEMPOTENT actions only — never to form submissions or
 * any action labeled destructive (refusal happens before dispatch in
 * interactionActions.js, a later ticket).
 */
import { resolveEdgeConnectionConfig } from './connectionConfig.js';

export const EDGE_INTERACTION_CONFIG_VERSION = '1.0.0';

/** Screenshot evidence modes. */
export const EDGE_SCREENSHOT_MODES = Object.freeze(['off', 'failures', 'all']);

/** Failure policies for the run service. */
export const EDGE_INTERACTION_FAILURE_POLICIES = Object.freeze(['continue', 'abort']);

/** Execution modes (Phase 08 §3). */
export const EDGE_INTERACTION_MODES = Object.freeze([
	'full-scan',
	'selected-category',
	'individual-element',
	'user-defined',
	'regression',
]);

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 * Registered through the backend env-key tool (one row per key) — see
 * infrastructure.md.
 */
export const EDGE_INTERACTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_EDGE_INTERACTION_ENABLED', default: false,
		description: "Master gate ('true' to arm the Edge interaction engine; default off — Edge default-off convention)." },
	{ key: 'QASE_EDGE_INTERACTION_MAX_STEPS', default: 200, min: 1, max: 1000,
		description: 'Maximum interaction steps per run; exceeding stops the run honestly (never an unbounded loop).' },
	{ key: 'QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS', default: 10000, min: 500, max: 120000,
		description: 'Per-step timeout for dispatched Playwright actions and wait conditions (ms).' },
	{ key: 'QASE_EDGE_INTERACTION_POLL_INTERVAL_MS', default: 250, min: 50, max: 5000,
		description: 'Condition-wait polling interval (ms) — explicit waits, never fixed sleeps.' },
	{ key: 'QASE_EDGE_INTERACTION_RETRIES', default: 1, min: 0, max: 3,
		description: 'Retry budget for IDEMPOTENT actions only; destructive/non-idempotent actions are never retried.' },
	{ key: 'QASE_EDGE_INTERACTION_RETENTION_PER_RUN', default: 50, min: 2, max: 500,
		description: 'Maximum interaction runs retained; older ones are FIFO-evicted.' },
	{ key: 'QASE_EDGE_INTERACTION_SCREENSHOT_MODE', default: 'failures',
		description: `Screenshot evidence mode: ${EDGE_SCREENSHOT_MODES.join(' | ')}.` },
	{ key: 'QASE_EDGE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', default: false,
		description: "Allow following external links during interaction runs (safety default off — external navigation is refused without this)." },
	{ key: 'QASE_EDGE_INTERACTION_KEY_BUDGET', default: 25, min: 1, max: 500,
		description: 'Maximum keyboard events per keyboard test step (bounded dispatch).' },
	{ key: 'QASE_EDGE_INTERACTION_MIN_INTERVAL_MS', default: 1000, min: 0, max: 60000,
		description: 'Minimum interval between interaction steps (rate limit, ms).' },
]);

/** Destructive/irreversible label refusal BEFORE dispatch (safety). */
export const EDGE_INTERACTION_SENSITIVE_DEFAULT = Object.freeze({
	dryRun: false,
	confirmationRequired: true,
});

/**
 * Resolve the Edge interaction configuration from an env object.
 * Invalid values are reported by key name (EDG-CON honesty convention):
 * callers surface `invalid` entries; nothing is silently ignored.
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, enabled: boolean, maxSteps: number, stepTimeoutMs: number,
 *   pollIntervalMs: number, retries: number, retentionPerRun: number,
 *   screenshotMode: string, allowExternalNavigation: boolean, keyBudget: number,
 *   minIntervalMs: number, sensitive: object, invalid: string[], clamped: string[]}}
 */
export function resolveEdgeInteractionConfig(env = process.env) {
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

	// Master gate: exact literal 'true' (mirrors QASE_EDGE_ENABLED semantics —
	// 'True'/'1'/'yes' are NOT the exact literal and keep the gate closed).
	function enabledGate(name, fallback) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		if (raw === 'true') return true;
		if (raw === 'false') return false;
		invalid.push(`${name} "${raw}" is not the exact literal "true" or "false"; default ${fallback} used`);
		return fallback;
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
		if (EDGE_SCREENSHOT_MODES.includes(normalized)) return normalized;
		invalid.push(`${name} "${raw}" is not one of ${EDGE_SCREENSHOT_MODES.join(', ')}; default "${fallback}" used`);
		return fallback;
	}

	const sensitive = {
		dryRun: bool('QASE_EDGE_INTERACTION_DRY_RUN', EDGE_INTERACTION_SENSITIVE_DEFAULT.dryRun),
		confirmationRequired: bool('QASE_EDGE_INTERACTION_CONFIRMATION_REQUIRED', EDGE_INTERACTION_SENSITIVE_DEFAULT.confirmationRequired),
	};

	return {
		version: EDGE_INTERACTION_CONFIG_VERSION,
		enabled: enabledGate('QASE_EDGE_INTERACTION_ENABLED', false),
		maxSteps: int('QASE_EDGE_INTERACTION_MAX_STEPS', 200, 1, 1000),
		stepTimeoutMs: int('QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS', 10000, 500, 120000),
		pollIntervalMs: int('QASE_EDGE_INTERACTION_POLL_INTERVAL_MS', 250, 50, 5000),
		retries: int('QASE_EDGE_INTERACTION_RETRIES', 1, 0, 3),
		retentionPerRun: int('QASE_EDGE_INTERACTION_RETENTION_PER_RUN', 50, 2, 500),
		screenshotMode: mode('QASE_EDGE_INTERACTION_SCREENSHOT_MODE', 'failures'),
		allowExternalNavigation: bool('QASE_EDGE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', false),
		keyBudget: int('QASE_EDGE_INTERACTION_KEY_BUDGET', 25, 1, 500),
		minIntervalMs: int('QASE_EDGE_INTERACTION_MIN_INTERVAL_MS', 1000, 0, 60000),
		sensitive: Object.freeze(sensitive),
		invalid,
		clamped,
	};
}

/**
 * Combined readiness view for the interaction engine: it is armed only when
 * the Edge connection itself is enabled AND the interaction master gate is
 * the exact literal 'true'.
 */
export function resolveEdgeInteractionReadiness(env = process.env) {
	const interaction = resolveEdgeInteractionConfig(env);
	const connection = resolveEdgeConnectionConfig(env);
	return {
		version: EDGE_INTERACTION_CONFIG_VERSION,
		connectionEnabled: connection.enabled === true,
		interactionEnabled: interaction.enabled === true,
		armed: connection.enabled === true && interaction.enabled === true,
		connection: { channel: connection.channel, launchTimeoutMs: connection.launchTimeoutMs, maxConcurrent: connection.maxConcurrent },
		interaction: {
			maxSteps: interaction.maxSteps,
			stepTimeoutMs: interaction.stepTimeoutMs,
			retries: interaction.retries,
			screenshotMode: interaction.screenshotMode,
			allowExternalNavigation: interaction.allowExternalNavigation,
		},
		invalid: [...interaction.invalid, ...connection.invalid],
	};
}
