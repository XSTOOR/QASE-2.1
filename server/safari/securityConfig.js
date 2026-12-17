/**
 * Safari DOM Intelligence Engine — Phase 14 · security configuration
 * (ticket #24097; Prompt 14 §3 security hardening, §6.4 env config).
 *
 * Parses the QASE_SAFARI_* Phase 14 environment keys following the exact
 * conventions of interactionConfig.js / snapshotConfig.js (mirrors
 * connectionConfig): unset → fallback, invalid → fallback + reported invalid
 * name, over/under limits → clamped with a note.
 *
 * Master gate defaults OFF (adapter default-off convention): with
 * QASE_SAFARI_SECURITY_ENABLED unset/false the hardening layer changes
 * NOTHING about existing Safari behavior. The kill switch is a separate,
 * ALWAYS-honored lever (rollback lever §9.1) — when QASE_SAFARI_KILL_SWITCH
 * is true every Safari execution is disabled honestly, Chrome untouched.
 *
 * Backend env-key ids 57559–57573 (registered at /workspace/.env).
 */

export const SAFARI_SECURITY_CONFIG_VERSION = '1.0.0';

/** Script-trust modes. 'allowlist' (default): only hash-registered
 * application inspection scripts execute; unknown script text is refused
 * with an honest restriction record. 'off': legacy behavior with a
 * restriction recorded honestly. */
export const SAFARI_SCRIPT_TRUST_MODES = Object.freeze(['allowlist', 'off']);

/**
 * Key catalogue. Order matters for documentation; limits are mandatory.
 * Backend env-key ids 57559–57573 (registered at /workspace/.env).
 */
export const SAFARI_SECURITY_ENV_KEYS = Object.freeze([
	{ key: 'QASE_SAFARI_SECURITY_ENABLED', default: false,
		description: "Phase 14 security-layer master gate ('true' to arm URL guard, session ownership, script trust; default off — Safari adapter default-off convention)." },
	{ key: 'QASE_SAFARI_KILL_SWITCH', default: false,
		description: 'Rollback lever (§9.1): true disables ALL Safari DOM execution instantly — every phase reports disabled honestly; Chrome execution untouched.' },
	{ key: 'QASE_SAFARI_URL_ALLOW_HTTP', default: false,
		description: 'URL guard: allow plain http targets (default https-only; explicit opt-in for controlled test environments).' },
	{ key: 'QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS', default: null,
		description: 'URL guard: comma list of private-network hostnames explicitly authorized (empty → inherit QASE_BROWSER_ALLOWED_PRIVATE_HOSTS).' },
	{ key: 'QASE_SAFARI_URL_REDIRECT_REVALIDATION', default: true,
		description: 'URL guard: revalidate navigation/redirect destinations against the guard before continuing (SSRF/DNS-rebinding defense).' },
	{ key: 'QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS', default: 300000, min: 0, max: 3600000,
		description: 'Browser-session inactivity timeout in ms (0 disables); expired/abandoned sessions terminated by the sweep.' },
	{ key: 'QASE_SAFARI_SESSION_MAX_CONCURRENT', default: 4, min: 1, max: 16,
		description: 'Maximum concurrent Safari browser sessions; creation beyond the cap is refused honestly.' },
	{ key: 'QASE_SAFARI_SCRIPT_TRUST_MODE', default: 'allowlist',
		description: `In-page script trust: ${SAFARI_SCRIPT_TRUST_MODES.join(' | ')}.` },
	{ key: 'QASE_SAFARI_AUDIT_ENABLED', default: true,
		description: 'Security audit logging (session lifecycle, execution requests, authz/URL failures, evidence access, cancellation, config changes). No sensitive values recorded.' },
	{ key: 'QASE_SAFARI_AUDIT_RETENTION_DAYS', default: 90, min: 7, max: 365,
		description: 'Audit-log retention in days; FIFO eviction.' },
	{ key: 'QASE_SAFARI_PERF_ENABLED', default: false,
		description: 'Performance monitoring master gate (default off).' },
	{ key: 'QASE_SAFARI_PERF_MEMORY_WARN_MB', default: 1024, min: 128, max: 16384,
		description: 'Perf monitor: process RSS warning threshold in MB.' },
	{ key: 'QASE_SAFARI_PERF_MEMORY_CRITICAL_MB', default: 2048, min: 256, max: 32768,
		description: 'Perf monitor: process RSS critical threshold in MB.' },
	{ key: 'QASE_SAFARI_EVIDENCE_RETENTION_DAYS', default: 90, min: 7, max: 3650,
		description: 'Evidence retention in days; retention sweep deletes expired evidence with an audit record.' },
	{ key: 'QASE_SAFARI_HEALTH_INTERVAL_MS', default: 0, min: 0, max: 3600000,
		description: 'Periodic Safari health probe interval in ms (0 disables the periodic poll).' },
]);

/**
 * Resolve the Safari security configuration from an env object.
 * Invalid values are reported by key name (SAF-CON honesty convention).
 *
 * @param {object} [env] process-style env object (injectable for tests).
 * @returns {{version: string, enabled: boolean, killSwitch: boolean, urlAllowHttp: boolean,
 *   urlAllowedPrivateHosts: string[], urlRedirectRevalidation: boolean,
 *   sessionInactivityTimeoutMs: number, sessionMaxConcurrent: number,
 *   scriptTrustMode: string, auditEnabled: boolean, auditRetentionDays: number,
 *   perfEnabled: boolean, perfMemoryWarnMb: number, perfMemoryCriticalMb: number,
 *   evidenceRetentionDays: number, healthIntervalMs: number,
 *   invalid: string[], clamped: string[]}}
 */
export function resolveSafariSecurityConfig(env = process.env) {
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

	function mode(name, fallback, allowed) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const normalized = String(raw).trim().toLowerCase();
		if (allowed.includes(normalized)) return normalized;
		invalid.push(`${name} "${raw}" is not one of ${allowed.join(', ')}; default "${fallback}" used`);
		return fallback;
	}

	/** Comma-separated host list → trimmed, deduped, case-normalized array.
	 * A list that parses to zero hostnames after trimming (e.g. " , ,") is
	 * treated as unset (inherit), never an error. */
	function hostList(name, fallback) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const parsed = String(raw).split(',')
			.map((part) => part.trim().toLowerCase())
			.filter(Boolean);
		if (parsed.length === 0) return fallback;
		return [...new Set(parsed)];
	}

	return {
		version: SAFARI_SECURITY_CONFIG_VERSION,
		enabled: bool('QASE_SAFARI_SECURITY_ENABLED', false),
		killSwitch: bool('QASE_SAFARI_KILL_SWITCH', false),
		urlAllowHttp: bool('QASE_SAFARI_URL_ALLOW_HTTP', false),
		urlAllowedPrivateHosts: hostList('QASE_SAFARI_URL_ALLOWED_PRIVATE_HOSTS', []),
		urlRedirectRevalidation: bool('QASE_SAFARI_URL_REDIRECT_REVALIDATION', true),
		sessionInactivityTimeoutMs: int('QASE_SAFARI_SESSION_INACTIVITY_TIMEOUT_MS', 300000, 0, 3600000),
		sessionMaxConcurrent: int('QASE_SAFARI_SESSION_MAX_CONCURRENT', 4, 1, 16),
		scriptTrustMode: mode('QASE_SAFARI_SCRIPT_TRUST_MODE', 'allowlist', SAFARI_SCRIPT_TRUST_MODES),
		auditEnabled: bool('QASE_SAFARI_AUDIT_ENABLED', true),
		auditRetentionDays: int('QASE_SAFARI_AUDIT_RETENTION_DAYS', 90, 7, 365),
		perfEnabled: bool('QASE_SAFARI_PERF_ENABLED', false),
		perfMemoryWarnMb: int('QASE_SAFARI_PERF_MEMORY_WARN_MB', 1024, 128, 16384),
		perfMemoryCriticalMb: int('QASE_SAFARI_PERF_MEMORY_CRITICAL_MB', 2048, 256, 32768),
		evidenceRetentionDays: int('QASE_SAFARI_EVIDENCE_RETENTION_DAYS', 90, 7, 3650),
		healthIntervalMs: int('QASE_SAFARI_HEALTH_INTERVAL_MS', 0, 0, 3600000),
		invalid,
		clamped,
	};
}
