/**
 * Phase 14 P14-6 (#25133) — Edge production configuration validation.
 *
 * Startup validation for the Edge-required posture (QASE_EDGE_REQUIRED=true):
 * executable resolution, channel selection, and policy-env coherence are
 * validated honestly — a missing Edge binary under the required posture is a
 * HARD validation failure (release gates also fail closed, P14-7), never a
 * Chromium substitution and never a silent pass.
 *
 * When QASE_EDGE_REQUIRED is unset/other: the validation still REPORTS the
 * facts (executable resolution, channel, coherence) but every Edge-specific
 * finding is advisory — recorded, not fatal. This mirrors the readiness
 * contract: unavailable → degraded-not-unhealthy unless required.
 */

import { localBrowserEntry } from '../localBrowserRegistry.js';

export const EDGE_PRODUCTION_CONFIG_VERSION = '1.0.0';

/** Keys whose combination is validated for coherence. */
export const EDGE_POLICY_ENV_KEYS = Object.freeze([
	'QASE_EDGE_ENABLED',
	'QASE_EDGE_REQUIRED',
	'QASE_EDGE_CHANNEL',
	'QASE_EDGE_EXECUTABLE_PATH',
	'QASE_EDGE_MAX_CONCURRENT',
	'QASE_LOCAL_BROWSERS_ROOT',
	'QASE_BROWSER_POLICY_VERDICT_TTL_MS',
	'QASE_BROWSER_ALLOWED_PRIVATE_HOSTS',
	'QASE_CLEANUP_WATCHER',
]);

/**
 * Validate the Edge production posture. Read-only — never launches a
 * browser; executable resolution uses the registry's presence/version
 * probe only. Never throws; every finding is honest and cited.
 *
 * @param {object} input { env, registryEntry?, logger? }
 * @returns {{ ok: boolean, required: boolean, checks: object[] }}
 */
export async function validateEdgeProductionConfig({
	env = process.env,
	registryEntry = defaultRegistryEntry,
	logger = () => {},
} = {}) {
	const required = String(env.QASE_EDGE_REQUIRED ?? '').toLowerCase() === 'true';
	const enabled = String(env.QASE_EDGE_ENABLED ?? '').toLowerCase() === 'true';
	const checks = [];

	// 1. Executable resolution (registry presence probe; no launch).
	const entry = await registryEntry('edge');
	checks.push({
		id: 'edge-executable',
		status: entry?.executablePath ? 'ok' : (required ? 'failed' : 'degraded'),
		required,
		detail: entry?.executablePath
			? `real Edge binary resolved: ${entry.executablePath} (version ${entry.version ?? 'unknown'})`
			: 'no branded Microsoft Edge binary resolved by the local browser registry',
		executablePath: entry?.executablePath ?? null,
		version: entry?.version ?? null,
	});

	// 2. Explicit executable override coherence.
	const override = String(env.QASE_EDGE_EXECUTABLE_PATH ?? '').trim();
	if (override) {
		checks.push({
			id: 'edge-executable-override',
			status: 'ok',
			required,
			detail: `explicit executable override configured (${override}); registry resolution is bypassed by design`,
		});
	}

	// 3. Channel selection coherence.
	const channel = String(env.QASE_EDGE_CHANNEL ?? 'msedge').trim();
	if (!['msedge', 'msedge-beta', 'msedge-dev', 'msedge-canary'].includes(channel)) {
		checks.push({
			id: 'edge-channel',
			status: required ? 'failed' : 'degraded',
			required,
			detail: `unknown Edge channel "${channel}" — expected msedge|msedge-beta|msedge-dev|msedge-canary; launch will report honestly`,
		});
	} else {
		checks.push({ id: 'edge-channel', status: 'ok', required, detail: `Edge channel "${channel}" recognized` });
	}

	// 4. Required-but-disabled is an incoherent posture.
	if (required && !enabled) {
		checks.push({
			id: 'edge-required-but-disabled',
			status: 'failed',
			required,
			detail: 'QASE_EDGE_REQUIRED=true but QASE_EDGE_ENABLED is not "true" — the Edge layer would never start; fix the posture before deploying',
		});
	}

	// 5. Concurrency cap sanity (bounded positive integer).
	const cap = Number(env.QASE_EDGE_MAX_CONCURRENT);
	if (env.QASE_EDGE_MAX_CONCURRENT !== undefined
		&& (!Number.isInteger(cap) || cap < 1 || cap > 16)) {
		checks.push({
			id: 'edge-max-concurrent',
			status: required ? 'failed' : 'degraded',
			required,
			detail: `QASE_EDGE_MAX_CONCURRENT must be an integer 1..16; got "${env.QASE_EDGE_MAX_CONCURRENT}"`,
		});
	} else {
		checks.push({ id: 'edge-max-concurrent', status: 'ok', required, detail: `concurrency cap ${Number.isInteger(cap) && cap >= 1 ? cap : '2 (default)'} coherent` });
	}

	// 6. Verdict TTL coherence (P14-4): unbounded (0) under the required
	// posture widens the TOCTOU window — advisory, never silently hidden.
	const ttl = env.QASE_BROWSER_POLICY_VERDICT_TTL_MS;
	if (ttl !== undefined && Number(ttl) === 0 && required) {
		checks.push({
			id: 'edge-verdict-ttl',
			status: 'degraded',
			required,
			detail: 'QASE_BROWSER_POLICY_VERDICT_TTL_MS=0 keeps verdicts for the browser lifetime — widening the DNS-rebinding window under the required posture; prefer the 2-minute default',
		});
	}

	// 7. Dev-only bypass keys must never be set in the required posture.
	if (String(env.QASE_ALLOW_PRIVATE_NETWORK ?? '').toLowerCase() === 'true') {
		const devOnly = String(env.NODE_ENV ?? '') === 'development';
		checks.push({
			id: 'edge-private-network-bypass',
			status: required && !devOnly ? 'failed' : (devOnly ? 'ok' : 'degraded'),
			required,
			detail: devOnly
				? 'QASE_ALLOW_PRIVATE_NETWORK=true acknowledged in development only (ignored outside NODE_ENV=development)'
				: 'QASE_ALLOW_PRIVATE_NETWORK=true is development-only and ignored here; remove it from production configuration',
		});
	}

	// 8. Debug-config leak: NODE_ENV must not be a debug value under required.
	const nodeEnv = String(env.NODE_ENV ?? '').toLowerCase();
	if (required && ['dev', 'development', 'test', 'debug'].includes(nodeEnv)) {
		checks.push({
			id: 'edge-node-env',
			status: 'failed',
			required,
			detail: `QASE_EDGE_REQUIRED=true with NODE_ENV="${env.NODE_ENV}" — debug configuration leaking into the production posture`,
		});
	}

	const ok = checks.every(check => check.status !== 'failed');
	const summary = { ok, required, enabled, checks };
	logger({ event: 'edge-production-config-validated', ok, required, checks: checks.length });
	return Object.freeze(summary);
}

async function defaultRegistryEntry(code) {
	return localBrowserEntry(code);
}

/**
 * Literal-only required-posture flag: only the exact string "true" (any case)
 * arms the hard-failure posture; every other value is advisory.
 */
export function edgeRequiredFlag(env = process.env) {
	return String(env.QASE_EDGE_REQUIRED ?? '').toLowerCase() === 'true';
}

/** Render the safe-defaults documentation table (deliverable: doc table). */
export function renderEdgeConfigDefaultsTable(envKeys = EDGE_POLICY_ENV_KEYS) {
	const defaults = {
		QASE_EDGE_ENABLED: 'false — Edge layer off unless deliberately armed',
		QASE_EDGE_REQUIRED: 'unset — Edge absence is a warning, not a failure',
		QASE_EDGE_CHANNEL: 'msedge (stable channel)',
		QASE_EDGE_EXECUTABLE_PATH: 'unset — registry resolution (QASE_LOCAL_BROWSERS_ROOT)',
		QASE_EDGE_MAX_CONCURRENT: '2 concurrent Edge sessions',
		QASE_LOCAL_BROWSERS_ROOT: '/workspace/.local-browsers (mount the Edge volume here in production, P14-3)',
		QASE_BROWSER_POLICY_VERDICT_TTL_MS: '120000 (2-minute verdict revalidation, P14-4)',
		QASE_BROWSER_ALLOWED_PRIVATE_HOSTS: 'empty — private destinations blocked in production',
		QASE_CLEANUP_WATCHER: 'unset — runtime cleanup watcher off (zero cost; P14-5)',
	};
	const lines = ['# Edge Production Configuration — Safe Defaults (Phase 14 P14-6, #25133)', '',
		'Defaults are fail-safe: every Edge capability is OFF or bounded unless deliberately armed. Dev/staging may run with the same defaults; production additionally requires QASE_EDGE_REQUIRED=true posture coherence (validated at startup by server/edge/productionConfig.js).', '',
		'| Key | Safe default | Notes |', '| --- | --- | --- |'];
	for (const key of envKeys) {
		lines.push(`| ${key} | ${defaults[key] ?? 'see .env.example'} | validated by validateEdgeProductionConfig |`);
	}
	lines.push('', 'Dev/staging/prod separation: NODE_ENV marks the posture; QASE_ALLOW_PRIVATE_NETWORK and other development-only bypasses are ignored outside NODE_ENV=development, and startup validation FAILS them under QASE_EDGE_REQUIRED=true. No debug configuration is honored in the production posture — see the debug-leak test (productionConfig.test.js).');
	return lines.join('\n');
}
