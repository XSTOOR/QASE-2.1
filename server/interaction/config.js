/**
 * Unified DOM Interaction Testing — configuration (#25073 Phase 1).
 *
 * One config family for the unified interaction layer at server/interaction/.
 * Mirrors server/safari/interactionConfig.js parsing conventions exactly:
 *   - unset key → default (no note)
 *   - non-integer for an int key → invalid[] entry + default
 *   - below/above limits → invalid[] note + clamped[]
 *   - booleans accept only literal 'true'/'false' (case-insensitive) — strict
 *     parser, same as the Safari family (service scripts force-export 'true')
 *   - enums validated against INTERACTION_SCREENSHOT_MODES / FAILURE_POLICIES
 *
 * Master gate: QASE_INTERACTION_ENABLED (literal 'true' enables). Per-mode
 * gates live with the orchestration wiring (Phase 2): QASE_{QA|SQA|FOUNDER}_
 * INTERACTION_TESTS. This module also exposes a legacy resolver that maps the
 * Safari/Edge families into the unified shape WITHOUT changing their behavior
 * (read-only mapping — legacy engines keep reading their own keys).
 */
'use strict';

export const INTERACTION_CONFIG_VERSION = 'interaction-config-1';

export const INTERACTION_SCREENSHOT_MODES = Object.freeze(['off', 'failures', 'always']);
export const INTERACTION_FAILURE_POLICIES = Object.freeze(['continue', 'abort']);

/**
 * Catalogue: one row per QASE_INTERACTION_* key. Defaults match the Safari
 * engine defaults the live service already runs (MAX_STEPS 200, STEP_TIMEOUT_MS
 * 10000, POLL_INTERVAL_MS 250, RETRIES 1, KEY_BUDGET 25, MIN_INTERVAL_MS 1000,
 * RETENTION 50, SCREENSHOT always, ALLOW_EXTERNAL_NAVIGATION false) plus the
 * run-service duration cap (120000).
 */
export const INTERACTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_INTERACTION_ENABLED', default: false, type: 'boolean', description: 'Master gate for the unified interaction engine (literal "true").' },
	{ key: 'QASE_INTERACTION_MAX_STEPS', default: 200, type: 'int', min: 1, max: 1000, description: 'Maximum steps per interaction run (excess truncated honestly).' },
	{ key: 'QASE_INTERACTION_STEP_TIMEOUT_MS', default: 10000, type: 'int', min: 500, max: 120000, description: 'Per-step timeout in milliseconds.' },
	{ key: 'QASE_INTERACTION_POLL_INTERVAL_MS', default: 250, type: 'int', min: 50, max: 5000, description: 'Condition-wait poll interval in milliseconds.' },
	{ key: 'QASE_INTERACTION_RETRIES', default: 1, type: 'int', min: 0, max: 3, description: 'Retries for idempotent-only actions (never destructive/submit-class).' },
	{ key: 'QASE_INTERACTION_KEY_BUDGET', default: 25, type: 'int', min: 1, max: 200, description: 'Maximum distinct keys sent to the page per run.' },
	{ key: 'QASE_INTERACTION_MIN_INTERVAL_MS', default: 1000, type: 'int', min: 0, max: 10000, description: 'Minimum interval between consecutive interactions.' },
	{ key: 'QASE_INTERACTION_RETENTION_PER_RUN', default: 50, type: 'int', min: 1, max: 500, description: 'FIFO retention cap of stored interaction runs per run id.' },
	{ key: 'QASE_INTERACTION_SCREENSHOT_MODE', default: 'always', type: 'enum', values: INTERACTION_SCREENSHOT_MODES, description: 'Screenshot evidence mode.' },
	{ key: 'QASE_INTERACTION_MAX_DURATION_MS', default: 120000, type: 'int', min: 5000, max: 600000, description: 'Wall-clock duration cap for one interaction run.' },
	{ key: 'QASE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', default: false, type: 'boolean', description: 'Allow interaction-driven navigation to origins outside the target (default refused).' },
	{ key: 'QASE_INTERACTION_FAILURE_POLICY', default: 'continue', type: 'enum', values: INTERACTION_FAILURE_POLICIES, description: 'Default failure policy (continue|abort).' }
]);

function parseBool(raw, key, invalid) {
	if (raw === undefined || raw === null || raw === '') return undefined; // unset → default
	const value = String(raw).toLowerCase();
	if (value !== 'true' && value !== 'false') {
		invalid.push({ key, value: String(raw).slice(0, 80), reason: `boolean keys accept only "true"/"false" (case-insensitive); got "${String(raw).slice(0, 80)}"` });
		return undefined;
	}
	return value === 'true';
}

function parseIntKey(raw, key, spec, invalid, clamped) {
	if (raw === undefined || raw === null || raw === '') return undefined; // unset → default
	const num = Number(raw);
	if (!Number.isInteger(num)) {
		invalid.push({ key, value: String(raw).slice(0, 80), reason: `expected an integer; got "${String(raw).slice(0, 80)}"` });
		return undefined;
	}
	if (num < spec.min) {
		invalid.push({ key, value: String(raw).slice(0, 80), reason: `below minimum ${spec.min}; clamped` });
		clamped.push({ key, from: num, to: spec.min });
		return spec.min;
	}
	if (num > spec.max) {
		invalid.push({ key, value: String(raw).slice(0, 80), reason: `above maximum ${spec.max}; clamped` });
		clamped.push({ key, from: num, to: spec.max });
		return spec.max;
	}
	return num;
}

function parseEnum(raw, key, spec, invalid) {
	if (raw === undefined || raw === null || raw === '') return undefined; // unset → default
	const value = String(raw).toLowerCase();
	if (!spec.values.includes(value)) {
		invalid.push({ key, value: String(raw).slice(0, 80), reason: `expected one of ${spec.values.join('|')}; got "${String(raw).slice(0, 80)}"` });
		return undefined;
	}
	return value;
}

/**
 * Resolve the unified interaction config from an env object (defaults to
 * process.env). Always returns a fully-populated, clamped, honest record —
 * never throws, never fabricates.
 */
export function resolveInteractionConfig(env = process.env) {
	const invalid = [];
	const clamped = [];
	const out = { version: INTERACTION_CONFIG_VERSION };
	for (const spec of INTERACTION_ENV_KEYS) {
		const raw = env[spec.key];
		let value;
		if (spec.type === 'boolean') value = parseBool(raw, spec.key, invalid);
		else if (spec.type === 'int') value = parseIntKey(raw, spec.key, spec, invalid, clamped);
		else value = parseEnum(raw, spec.key, spec, invalid);
		const camel = spec.key
			.slice('QASE_INTERACTION_'.length)
			.toLowerCase()
			.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
		out[camel] = value === undefined ? spec.default : value;
	}
	out.invalid = invalid;
	out.clamped = clamped;
	return out;
}

/**
 * Per-mode gate resolution for orchestration wiring (Phase 2 reads this;
 * exposed now so the API/service can report honest gate state).
 * Literal 'true' only, mirroring QASE_SAFARI_INTERACTION_ENABLE semantics.
 */
export function resolveInteractionModeGate(mode, env = process.env) {
	const allowed = ['qa', 'sqa', 'founder'];
	const normalized = String(mode ?? '').toLowerCase();
	if (!allowed.includes(normalized)) {
		return { mode: normalized || null, enabled: false, gate: null, reason: `unknown mode "${String(mode ?? '')}"` };
	}
	const gate = `QASE_${normalized.toUpperCase()}_INTERACTION_TESTS`;
	const raw = env[gate];
	return {
		mode: normalized,
		gate,
		enabled: String(raw ?? '') === 'true',
		reason: String(raw ?? '') === 'true' ? 'enabled' : `gate "${gate}" is not literal "true"`
	};
}

/**
 * Legacy mapping: project the Safari/Edge interaction env families into the
 * unified shape (read-only). Used ONLY for reporting/compat views — the
 * legacy engines keep resolving their own keys; behavior never changes here.
 */
export function mapLegacyInteractionEnv(env = process.env) {
	const mapped = { ...env };
	const pairs = [
		['QASE_SAFARI_INTERACTION_ENABLE', 'QASE_INTERACTION_ENABLED'],
		['QASE_SAFARI_INTERACTION_MAX_STEPS', 'QASE_INTERACTION_MAX_STEPS'],
		['QASE_SAFARI_INTERACTION_STEP_TIMEOUT_MS', 'QASE_INTERACTION_STEP_TIMEOUT_MS'],
		['QASE_SAFARI_INTERACTION_POLL_INTERVAL_MS', 'QASE_INTERACTION_POLL_INTERVAL_MS'],
		['QASE_SAFARI_INTERACTION_RETRIES', 'QASE_INTERACTION_RETRIES'],
		['QASE_SAFARI_INTERACTION_KEY_BUDGET', 'QASE_INTERACTION_KEY_BUDGET'],
		['QASE_SAFARI_INTERACTION_MIN_INTERVAL_MS', 'QASE_INTERACTION_MIN_INTERVAL_MS'],
		['QASE_SAFARI_INTERACTION_RETENTION', 'QASE_INTERACTION_RETENTION_PER_RUN'],
		['QASE_SAFARI_INTERACTION_SCREENSHOT_MODE', 'QASE_INTERACTION_SCREENSHOT_MODE'],
		['QASE_SAFARI_INTERACTION_ALLOW_EXTERNAL_NAVIGATION', 'QASE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION'],
		['QASE_EDGE_INTERACTION_MAX_STEPS', 'QASE_INTERACTION_MAX_STEPS'],
		['QASE_EDGE_INTERACTION_STEP_TIMEOUT_MS', 'QASE_INTERACTION_STEP_TIMEOUT_MS']
	];
	let carried = 0;
	for (const [from, to] of pairs) {
		if (env[from] !== undefined && env[to] === undefined) {
			mapped[to] = env[from];
			carried += 1;
		}
	}
	return { env: mapped, carried };
}
