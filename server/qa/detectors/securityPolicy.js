/**
 * DAE F6 (#24625): configurable deterministic security policy.
 *
 * The deterministic security detectors in security.js report what they
 * OBSERVE (headers, cookie flags). This module turns observations into
 * findings against a configurable policy:
 *
 *   QASE_SECURITY_POLICY — env var holding a JSON override document
 *     (e.g. {"hsts": {"minMaxAge": 15552000}}). Invalid JSON falls back to
 *     the default policy with a warning (never crashes a run).
 *   Default policy lives in code (DEFAULT_POLICY below) — every check
 *     explains the actual security impact of a violation, never
 *     "missing header = vulnerability" alone.
 *
 * New deterministic checks (no LLM anywhere in this module):
 *   - Permissions-Policy: missing (only when required) / overly-broad
 *     (powerful features allowed to any origin) / malformed directive lists.
 *   - HSTS max-age floor: present but below the policy minimum (https only).
 *   - HSTS malformed variant: unparseable header reuses the hsts_missing key
 *     with distinct impact wording, deduped against auditOrigin's finding.
 *
 * Everything here is a pure function over observed headers/cookies — the
 * SAME data auditOrigin already collects — so wiring is observation-driven,
 * never duplicate-fetching.
 */
import { candidate } from '../findings.js';
import { SECURITY_FIX } from './security.js';

export const DEFAULT_SECURITY_POLICY = Object.freeze({
	hsts: { required: true, minMaxAge: 15_522_000 /* 180 days */ },
	csp: { required: true, disallowUnsafe: true },
	nosniff: { required: true },
	referrerPolicy: { required: true },
	permissionsPolicy: { required: false, disallowedWideOpen: buildPermissionsPolicy(['geolocation', 'camera', 'microphone', 'payment', 'usb', 'idle-detection']) }
});

/** Parse the env override into an effective policy document. */
export function resolveSecurityPolicy(env = process.env) {
	const raw = env?.QASE_SECURITY_POLICY;
	if (!raw) return { policy: DEFAULT_SECURITY_POLICY, source: 'default', warnings: [] };
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('policy must be a JSON object');
		// Per-SECTION deep merge (WARN 2 fix): a partial section override
		// (e.g. {"permissionsPolicy":{"required":true}}) keeps the section's
		// other keys (disallowedWideOpen) instead of silently dropping them.
		const policy = { ...DEFAULT_SECURITY_POLICY };
		for (const [section, override] of Object.entries(parsed)) {
			if (override && typeof override === 'object' && !Array.isArray(override)
				&& DEFAULT_SECURITY_POLICY[section] && typeof DEFAULT_SECURITY_POLICY[section] === 'object') {
				policy[section] = { ...DEFAULT_SECURITY_POLICY[section], ...override };
			} else {
				policy[section] = override;
			}
		}
		return { policy, source: 'env', warnings: [] };
	} catch (error) {
		return { policy: DEFAULT_SECURITY_POLICY, source: 'default', warnings: [`QASE_SECURITY_POLICY ignored (${String(error.message).slice(0, 120)}); using the default policy.`] };
	}
}

/** Parse a Permissions-Policy header value into directives. */
export function parsePermissionsPolicy(value) {
	if (typeof value !== 'string') return { directives: [], error: null };
	const directives = [];
	for (const chunk of value.split(',')) {
		const trimmed = chunk.trim();
		if (!trimmed) continue;
		const match = /^([a-zA-Z0-9-]+)\s*(?:=\s*(.+))?$/.exec(trimmed);
		if (!match) { directives.push({ raw: trimmed, feature: null, allowlist: null, malformed: true }); continue; }
		const feature = match[1].toLowerCase();
		const allowlistRaw = match[2] ?? null;
		let allowlist = null;
		if (allowlistRaw) {
			const inner = allowlistRaw.trim();
			if (inner === '*') allowlist = ['*'];
			else if (inner.startsWith('(') && inner.endsWith(')')) {
				allowlist = inner.slice(1, -1).split(/\s+/).map(item => item.replace(/^"|"$/g, '')).filter(Boolean);
				// '()' is a valid disable-everywhere directive
			} else {
				// single origin without parens — tolerated by some parsers, flagged
				directives.push({ raw: trimmed, feature, allowlist: [inner.replace(/^"|"$/g, '')], malformed: true, error: 'allowlist not parenthesized' });
				continue;
			}
		}
		directives.push({ raw: trimmed, feature, allowlist, malformed: false, error: null });
	}
	return { directives, error: null };
}

/** Canonical wide-open powerful-feature list (deduped, lowercase). */
export function buildPermissionsPolicy(featureList) {
	const seen = new Set();
	const features = [];
	for (const feature of featureList ?? []) {
		const normalized = String(feature).trim().toLowerCase();
		if (!normalized || seen.has(normalized)) continue;
		seen.add(normalized);
		features.push(normalized);
	}
	return Object.freeze(features);
}

/** Parse an HSTS header value into { maxAge, includeSubDomains, preload }. */
export function parseHsts(value) {
	if (typeof value !== 'string') return { maxAge: null, includeSubDomains: false, preload: false, error: null };
	const maxAgeMatch = /max-age\s*=\s*(\d+)/i.exec(value);
	const malformed = !maxAgeMatch && !/includeSubDomains|preload/i.test(value);
	return {
		maxAge: maxAgeMatch ? Number(maxAgeMatch[1]) : null,
		includeSubDomains: /includesubdomains/i.test(value),
		preload: /preload/i.test(value),
		error: malformed ? 'no recognizable directive' : null
	};
}

/**
 * Evaluate observed headers/cookies against the policy. Returns an array of
 * *candidate findings* in the same shape security.js produces (integration
 * with the existing addCandidates flow — no new reporting path).
 *
 * @param {object} observation — { url, headers (lowercased map), cookies,
 *   https (boolean) } — the SAME auditOrigin observation shape.
 */
export function evaluateSecurityPolicy(observation, { policy = DEFAULT_SECURITY_POLICY, existingKeys = new Set() } = {}) {
	const out = [];
	const url = observation?.url ?? '(unknown url)';
	const headers = Object.fromEntries(Object.entries(observation?.headers ?? {}).map(([key, value]) => [String(key).toLowerCase(), value]));
	const https = Boolean(observation?.https ?? String(url).startsWith('https:'));
	const add = (kind, fields) => {
		const key = fields.key ?? kind;
		if (existingKeys.has(key)) return; // dedupe against auditOrigin's own findings
		out.push(candidate({ detector: `security.policy.${kind}`, fix: SECURITY_FIX[kind.replace(/^policy\./, '')], url, category: 'security', ...fields, data: { policyCheck: true, key } }));
	};
	const headerEvidence = name => `Response headers for ${url}: ${name}: ${headers[name] ?? '(absent)'}`;

	// --- Permissions-Policy (the F6 gap) ---
	const permissions = headers['permissions-policy'];
	if (!permissions) {
		if (policy.permissionsPolicy?.required) add('permissions_policy_missing', { severity: 'info', confidence: 0.8, title: 'No Permissions-Policy header',
			actual: 'Powerful browser features (camera, geolocation, microphone) stay at the browser default. Nothing is explicitly disabled for this document, but no capability is granted either — impact is defense-in-depth, not an exposed capability.',
			expected: 'A Permissions-Policy restricts powerful features to what the page actually needs.', evidence: headerEvidence('permissions-policy') });
	} else {
		const { directives } = parsePermissionsPolicy(permissions);
		const wideOpen = buildPermissionsPolicy(policy.permissionsPolicy?.disallowedWideOpen);
		const offenders = directives.filter(directive => !directive.malformed && directive.allowlist?.includes('*') && wideOpen.includes(directive.feature));
		if (offenders.length) add('permissions_policy_wide_open', { severity: 'low', confidence: 0.85, title: `Permissions-Policy leaves ${offenders.map(directive => directive.feature).join(', ')} open to any origin`,
			actual: `Permissions-Policy: ${String(permissions).slice(0, 300)}. Third-party content embedded on the page could request these powerful features and browsers would ask the user, not the site owner.`,
			expected: `Powerful features (${wideOpen.join(', ')}) are disabled or restricted to trusted origins.`, evidence: headerEvidence('permissions-policy'), key: `permissions_policy:${offenders.map(directive => directive.feature).join(',')}` });
		const malformed = directives.filter(directive => directive.malformed);
		if (malformed.length) add('permissions_policy_malformed', { severity: 'low', confidence: 0.9, title: 'Permissions-Policy header is malformed and may be ignored by browsers',
			actual: `Unparseable directive(s): ${malformed.map(directive => directive.raw).join('; ').slice(0, 200)}. A browser that fails to parse the policy applies its defaults instead of the intended restrictions.`,
			expected: 'Every directive follows feature=(origin) or feature=() syntax.', evidence: headerEvidence('permissions-policy'), key: 'permissions_policy:malformed' });
	}

	// --- HSTS max-age floor ---
	const hsts = headers['strict-transport-security'];
	if (hsts) {
		const parsed = parseHsts(hsts);
		if (parsed.error) add('hsts_missing', { severity: 'medium', confidence: 0.85, title: 'Strict-Transport-Security header is malformed',
			actual: `HSTS: ${String(hsts).slice(0, 200)} — ${parsed.error}. Browsers ignore an unparseable header, so an HTTP first visit can still be intercepted.`,
			expected: 'A parseable HSTS header with a long max-age.', evidence: headerEvidence('strict-transport-security') });
		else if (https && policy.hsts?.minMaxAge && parsed.maxAge !== null && parsed.maxAge < policy.hsts.minMaxAge) add('hsts_weak', { severity: 'low', confidence: 0.8, title: 'HSTS max-age is below the policy minimum',
			actual: `max-age=${parsed.maxAge}s; the policy requires at least ${policy.hsts.minMaxAge}s. Short windows let an attacker re-introduce plain HTTP after expiry.`,
			expected: `max-age >= ${policy.hsts.minMaxAge}.`, evidence: headerEvidence('strict-transport-security'), key: 'hsts:maxage' });
	}

	return out;
}
