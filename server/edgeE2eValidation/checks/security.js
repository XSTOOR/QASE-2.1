/**
 * PROMPT B · Phase 5 (#25019/#25126) — security validation checks.
 *
 * SEC-004: the validation suite's OWN records are scanned for secrets —
 * no cookies, tokens, passwords, or session secrets may ride a scenario
 * record, evidence object, or browser fact. Positive with a known-seed
 * control: a deliberately planted marker must be caught (proves the scan
 * is real, not vacuously green).
 *
 * The remaining security surface (SEC-001..003: closed shadow DOM never
 * inspected, cross-origin frames never inspected, redaction of sensitive
 * DOM attributes) is validated by the phase 03/04 checks in the runner.
 */
import { redactAttributes, valueMustBeRedacted } from '../../dom/properties.js';

export const SECURITY_CHECKS_VERSION = '1.0.0';

/** Known-secret markers that must NEVER appear in a validation record. */
const SECRET_PATTERNS = [
	/api[-_]?key\s*[:=]\s*['"]?[A-Za-z0-9_\-]{16,}/i,
	/authorization\s*[:=]\s*['"]?Bearer\s+[A-Za-z0-9._\-]{10,}/i,
	/session[-_]?token\s*[:=]\s*['"]?[A-Za-z0-9._\-]{12,}/i,
	/password\s*[:=]\s*['"]?[^'"\s,}]{4,}/i,
	/cookie\s*[:=]\s*['"]?[^'"\n]{20,}/i,
];

/** Deep-scan a value for secret-shaped strings. */
function findSecrets(value, path = '$', hits = [], depth = 0) {
	if (depth > 12) return hits;
	if (typeof value === 'string') {
		for (const pattern of SECRET_PATTERNS) {
			const match = pattern.exec(value);
			if (match) hits.push({ path, sample: match[0].slice(0, 60) });
		}
		return hits;
	}
	if (value && typeof value === 'object') {
		for (const [key, child] of Object.entries(value)) {
			findSecrets(child, `${path}.${key}`, hits, depth + 1);
		}
	}
	return hits;
}

/**
 * E2E-SEC-004 — no secrets in validation artifacts.
 * Positive control: a planted secret in a scratch record MUST be flagged;
 * only then is the clean scan meaningful.
 * Scans every scenario record AND the suite-level records the caller passes
 * (browser facts, teardown evidence, report metadata) — the full artifact
 * surface, not just per-scenario evidence.
 */
export async function checkNoSecretsInArtifacts({ scenarios = [], extraRecords = [] } = {}) {
	const started = Date.now();
	const failures = [];
	const evidence = { scannedScenarioRecords: scenarios.length, scannedExtraRecords: extraRecords.length, secretHits: [], positiveControl: null };

	// Positive control first — the scan must catch a planted secret.
	const planted = findSecrets({ url: 'https://x.example', detail: 'api_key=abcdefabcdefabcdef123456' });
	const controlWorks = planted.length > 0;
	evidence.positiveControl = { plantedDetected: controlWorks, hits: planted.length };
	if (!controlWorks) failures.push('secret scan failed its positive control (planted api_key not detected)');

	// The real scan over every scenario record (status, reason, evidence).
	for (const scenario of scenarios) {
		const hits = findSecrets(scenario ?? {});
		for (const hit of hits) {
			evidence.secretHits.push({ scenarioId: scenario?.id, ...hit });
			failures.push(`${scenario?.id} ${hit.path}: ${hit.sample}`);
		}
	}
	// Suite-level records (browser facts, teardown evidence, and anything
	// else that ships in the report) ride the same scan.
	for (const extra of extraRecords) {
		const hits = findSecrets(extra ?? {});
		for (const hit of hits) {
			evidence.secretHits.push({ record: 'suite', ...hit });
			failures.push(`suite record ${hit.path}: ${hit.sample}`);
		}
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.slice(0, 5).join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/**
 * E2E-SEC-003 companion (unit-level) — sensitive DOM attribute redaction on
 * the production redaction path, verified with seeded shapes.
 */
export async function checkSensitiveRedaction() {
	const started = Date.now();
	const failures = [];
	const evidence = { cases: [] };

	const cases = [
		{ name: 'password input value', attributes: { name: 'userPassword', value: 'hunter2', inputType: 'password' }, mustRedact: 'value' },
		{ name: 'token attribute key', attributes: { token: 'abc123' }, mustRedact: 'token' },
		{ name: 'hidden csrf input', attributes: { name: 'csrf', value: 'xyz789', inputType: 'hidden' }, mustRedact: 'value' },
		{ name: 'plain text input', attributes: { name: 'email', value: 'a@example.com', inputType: 'email' }, mustRedact: null },
	];

	for (const c of cases) {
		const redacted = redactAttributes(c.attributes, { inputType: c.attributes.inputType });
		let ok;
		if (c.mustRedact === null) {
			ok = !Object.values(redacted).includes('••••••••');
		} else {
			ok = redacted[c.mustRedact] === '••••••••';
		}
		evidence.cases.push({ name: c.name, redactedKeys: Object.keys(redacted).filter(k => redacted[k] === '••••••••'), ok });
		if (!ok) failures.push(`${c.name}: sensitive value not redacted (${JSON.stringify(redacted)})`);
	}

	return {
		status: failures.length === 0 ? 'Passed' : 'Failed',
		reason: failures.length ? failures.join('; ') : null,
		evidence: { ...evidence, durationMs: Date.now() - started },
	};
}

/**
 * E2E-SEC-002 companion (unit-level) — the launch flags QASE uses never
 * disable security controls (checked against the runner's own launch args).
 */
export async function checkLaunchFlagSafety({ launchArgs = [] } = {}) {
	const started = Date.now();
	const DANGEROUS = /^--(disable-web-security|allow-file-access-from-files|ignore-certificate-errors|disable-site-isolation-trials|disable-features=IsolateOrigins)/;
	const dangerous = launchArgs.filter(arg => DANGEROUS.test(String(arg)));
	return {
		status: dangerous.length === 0 ? 'Passed' : 'Failed',
		reason: dangerous.length ? `security-control-disabling flags present: ${dangerous.join(', ')}` : null,
		evidence: { launchArgs, durationMs: Date.now() - started },
	};
}
