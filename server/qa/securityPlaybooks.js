/**
 * DAE F10 (#24687): security playbooks + tier authorization engine.
 *
 * What exists today (never duplicated here):
 *   - Deterministic detectors: auditOrigin / auditPageSecurity /
 *     probeInjection / probeRedirects (qa/detectors/security.js), the policy
 *     evaluation (securityPolicy.js), ZAP (zapIntegration.js).
 *   - The single run-admission gate: securityAuthorization.confirmed
 *     (appQaSelection.js validateSecurityAuthorization).
 *
 * What this module ADDS (Part 12 of the master prompt):
 *   1. A playbook CATALOG — versioned, advisory-referenced definitions of
 *      NON-DESTRUCTIVE test classes, each bound to the EXISTING probe it
 *      drives (no new payloads, no new execution paths).
 *   2. Tier authorization — passive / active / restricted (migration 077).
 *      A playbook only executes when its tier is granted AND the run's
 *      classic securityAuthorization is confirmed. Ungranted tier → skipped
 *      with a recorded reason, NEVER silent.
 *   3. Feature-driven selection: playbooks run only against DISCOVERED
 *      features (forms, auth routes, admin surfaces) from the run's own
 *      observations — never blanket-run.
 *   4. Access-control validation (restricted tier): two real owner-supplied
 *      accounts, backend-boundary checks (A→B resources denied,
 *      non-admin→admin refused). No second account → honest BLOCKED with
 *      the named dependency (the idor 'unsupported' precedent).
 *
 * HONESTY: nothing here fabricates results. A skipped playbook is recorded
 * as skipped with its reason; an unavailable prerequisite is BLOCKED.
 */
import { candidate } from './findings.js';

export const SECURITY_PLAYBOOKS_VERSION = '1.0.0';

export const SECURITY_TIERS = Object.freeze({
	passive: {
		id: 'passive',
		label: 'Passive observation',
		description: 'Read-only checks: headers, cookies, exposed files, stack traces, redirect inspection. Never sends crafted input.',
		neverAutoGranted: false
	},
	active: {
		id: 'active',
		label: 'Active probing',
		description: 'Non-destructive crafted input: XSS harmless marker, single-quote SQL indicator, CSRF form inspection, injection probes. No DoS, no destructive payloads.',
		neverAutoGranted: true
	},
	restricted: {
		id: 'restricted',
		label: 'Cross-account access control',
		description: 'Privilege-escalation and IDOR probes between two real owner-supplied test accounts at the backend boundary. Requires both accounts and owner approval.',
		neverAutoGranted: true
	}
});

/**
 * The playbook catalog. `probe` names the EXISTING function that executes
 * the class (all live in qa/detectors/security.js unless noted); `features`
 * is the discovered-feature trigger. Advisory references carry source +
 * retrieval timestamp — never auto-updated, never executed without review.
 */
export const SECURITY_PLAYBOOKS = Object.freeze([
	Object.freeze({
		playbookId: 'headers',
		class: 'security-headers',
		tier: 'passive',
		features: ['origin'],
		probe: 'auditOrigin',
		description: 'HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, cookie flags, version disclosure, CORS reflection, HTTPS redirect.',
		references: Object.freeze([
			{ source: 'OWASP Secure Headers Project', retrieved: '2026-12-15' },
			{ source: 'MDN HTTP headers reference', retrieved: '2026-12-15' }
		])
	}),
	Object.freeze({
		playbookId: 'header-policy',
		class: 'security-policy',
		tier: 'passive',
		features: ['origin'],
		probe: 'evaluateSecurityPolicy',
		description: 'Permissions-Policy wide-open/malformed, HSTS max-age floor, nosniff enforcement (deterministic policy evaluation).',
		references: Object.freeze([{ source: 'W3C Permissions Policy spec', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'page-scripts',
		class: 'page-security',
		tier: 'passive',
		features: ['page'],
		probe: 'auditPageSecurity',
		description: 'Mixed content, script sources, insecure form actions on the loaded page.',
		references: Object.freeze([{ source: 'MDN Mixed Content', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'input-validation',
		class: 'injection',
		tier: 'active',
		features: ['form', 'query-params'],
		probe: 'probeInjection',
		description: 'Reflected XSS (harmless <qase-probe> marker), DOM XSS via fragment, error-based SQL indicator (single quote), stack-trace disclosure.',
		references: Object.freeze([{ source: 'OWASP Testing Guide v4.2', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'csrf-forms',
		class: 'csrf',
		// #24687 reviewer round 2: passive. The probe (auditPageSecurity's
		// form pass) is pure DOM inspection — nothing is submitted — so it
		// runs under the classic gate alongside the other page-audit
		// detectors. Classification now matches the engine's actual
		// enforcement (the engine does NOT tier-gate auditPageSecurity).
		tier: 'passive',
		features: ['form'],
		probe: 'auditPageSecurity',
		description: 'State-changing forms without CSRF tokens (inspected via the existing auditPageSecurity form pass; nothing is submitted).',
		references: Object.freeze([{ source: 'OWASP CSRF Prevention Cheat Sheet', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'open-redirect',
		class: 'redirects',
		tier: 'active',
		features: ['auth-route', 'redirect'],
		probe: 'probeRedirects',
		description: 'Open-redirect probes on the target and discovered sign-in-like routes (safe crafted redirect targets).',
		references: Object.freeze([{ source: 'OWASP Unvalidated Redirects', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'zap-baseline',
		class: 'external-scanner',
		tier: 'active',
		features: ['origin'],
		probe: 'runZapScan',
		description: 'OWASP ZAP baseline/active scan (env-gated QASE_ZAP_ACTIVE + ZAP configured; fail-closed).',
		references: Object.freeze([{ source: 'OWASP ZAP', retrieved: '2026-12-15' }])
	}),
	Object.freeze({
		playbookId: 'access-control',
		class: 'authorization',
		tier: 'restricted',
		features: ['auth', 'admin-surface'],
		probe: 'accessControlProbes',
		description: 'Backend-boundary authorization: non-admin → admin routes, user A → user B resources, role-change attempts. Two real accounts required.',
		references: Object.freeze([{ source: 'OWASP Authorization Testing Guide v4.2', retrieved: '2026-12-15' }])
	})
]);

const BY_ID = new Map(SECURITY_PLAYBOOKS.map(playbook => [playbook.playbookId, playbook]));

/**
 * Select playbooks for a run: a playbook matches when its tier is granted
 * (or auto-eligible: passive with the classic gate confirmed) AND at least
 * one of its trigger features was discovered. Unmatched/ungranted playbooks
 * are returned as `skipped` with the honest reason — never silently dropped.
 */
export function selectPlaybooks({ features = [], grants = { passive: false, active: false, restricted: false }, classicAuthorizationConfirmed = false }) {
	const discovered = new Set(Array.isArray(features) ? features.map(feature => String(feature)) : []);
	const selected = [];
	const skipped = [];
	for (const playbook of SECURITY_PLAYBOOKS) {
		const granted = Boolean(grants[playbook.tier]);
		const tierEligible = playbook.tier === 'passive' ? (granted || classicAuthorizationConfirmed) : granted;
		const featureMatch = playbook.features.some(feature => discovered.has(feature));
		if (tierEligible && featureMatch) {
			selected.push({ playbookId: playbook.playbookId, tier: playbook.tier, probe: playbook.probe, class: playbook.class });
		} else {
			const reason = !tierEligible
				? `tier '${playbook.tier}' not granted${playbook.tier === 'passive' ? ' and classic authorization not confirmed' : ''}`
				: `no matching discovered feature (${playbook.features.join('/')})`;
			skipped.push({ playbookId: playbook.playbookId, reason });
		}
	}
	return { selected, skipped, version: SECURITY_PLAYBOOKS_VERSION };
}

/**
 * Derive discovered feature tags from the run's own observations (the QA
 * engine's appGraph/pages state — passed in, never re-crawled).
 * Recognized inputs: forms inventory, links, auth routes, admin paths.
 */
export function deriveFeatures({ forms = [], links = [], authRoutes = [], pages = [] } = {}) {
	const features = new Set(['origin']);
	if (Array.isArray(forms) && forms.length) features.add('form');
	if (Array.isArray(links) && links.some(link => /[?&][^=]+=/i.test(String(link)))) features.add('query-params');
	if (Array.isArray(authRoutes) && authRoutes.length) features.add('auth-route');
	if (Array.isArray(links) && links.some(link => /redirect|out|goto|url=/i.test(String(link)))) features.add('redirect');
	if (Array.isArray(pages) && pages.some(page => /admin|manage|internal/i.test(String(page)))) features.add('admin-surface');
	if ((Array.isArray(pages) && pages.length) || (Array.isArray(links) && links.length)) { features.add('auth'); features.add('page'); }
	return [...features];
}

/**
 * Tier gate for execution: the resolved effective tier for a run given the
 * DB grants + the classic confirmed flag. `neverAutoGranted` tiers (active,
 * restricted) REQUIRE a DB grant even when the classic flag is confirmed.
 */
export function resolveEffectiveTiers({ grants = {}, classicAuthorizationConfirmed = false } = {}) {
	const tiers = {
		passive: Boolean(grants.passive) || classicAuthorizationConfirmed === true,
		active: Boolean(grants.active),
		restricted: Boolean(grants.restricted)
	};
	return {
		tiers,
		gate: {
			classicAuthorizationConfirmed: classicAuthorizationConfirmed === true,
			notes: [
				tiers.passive ? 'passive tier active' : 'passive tier inactive (no grant, classic gate not confirmed)',
				tiers.active ? 'active tier granted' : 'active tier NOT granted (requires explicit approval)',
				tiers.restricted ? 'restricted tier granted' : 'restricted tier NOT granted (never auto-granted)'
			]
		}
	};
}

/**
 * Access-control validation plan for the restricted tier. HONEST BLOCKED:
 * without two named accounts (or without a sign-in capability) the check is
 * blocked with the named dependency — no invented results.
 */
export function planAccessControl({ accounts = null, adminRoutes = [] } = {}) {
	const accountA = accounts?.accountA ?? null;
	const accountB = accounts?.accountB ?? null;
	if (!accountA || !accountB) {
		return {
			status: 'blocked',
			dependency: 'Two owner-supplied test accounts with separate data (restricted-tier grant accountA + accountB).',
			probes: []
		};
	}
	const routes = Array.isArray(adminRoutes) ? adminRoutes.slice(0, 10).map(String) : [];
	const probes = [
		{ id: 'non-admin-admin-route', description: 'Signed in as the NON-admin account, request each admin route; expect 403/404 or a redirect away.', routes },
		{ id: 'cross-user-resource', description: 'Signed in as account A, request account B resources (if resource URLs are known); expect denial.', routes: [] },
		{ id: 'role-change-attempt', description: 'Attempt an unauthorized role change via any role endpoint discovered; expect rejection.', routes }
	];
	return { status: 'planned', probes };
}

/** A blocked access-control plan maps to the honest candidate (idor precedent). */
export function blockedAccessControlCandidate({ url }) {
	return candidate({
		detector: 'security.access_control_blocked',
		category: 'security',
		severity: 'info',
		confidence: 1,
		title: 'Cross-account access-control validation was not run',
		actual: 'The restricted security tier requires two owner-supplied test accounts with separate data; the grant does not carry both.',
		expected: 'Restricted-tier validation runs only with both named accounts and owner approval.',
		url,
		fix: 'Supply two test accounts (accountA and accountB) on the restricted-tier grant to enable IDOR/privilege-escalation probes.'
	});
}
