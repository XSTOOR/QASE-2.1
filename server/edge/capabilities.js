/**
 * Edge DOM Intelligence Engine — capability detection
 * (PROMPT 00, ticket #24334; mirrors server/safari/capabilities.js).
 *
 * Detect BEFORE executing any Edge-specific operation. Each capability area
 * resolves to an honest report with a state from the PROMPT 00 vocabulary:
 * SUPPORTED | UNSUPPORTED | UNKNOWN | NOT_CONFIGURED | BLOCKED.
 *
 * Honesty rules:
 *  - Never report an unsupported or untested capability as supported:
 *    areas that were not probed report UNKNOWN with a reason, not SUPPORTED.
 *  - No browser connection → environment-level states, never fabricated.
 *  - CDP capabilities are detected per Edge version (enable-attempt in
 *    cdpCapabilities.js); a domain that failed detection degrades the
 *    related area honestly.
 *
 * withCapability() is the enforcement gate: operations run only when the
 * capability state is SUPPORTED; otherwise a structured
 * capability_unsupported result carrying the reason and next action is
 * returned — never a silent skip.
 */
export const EDGE_CAPABILITY_STATES = Object.freeze([
	'SUPPORTED',
	'UNSUPPORTED',
	'UNKNOWN',
	'NOT_CONFIGURED',
	'BLOCKED',
]);

/** The capability areas required by PROMPT 00 (§4 Browser Capability Detection). */
export const EDGE_CAPABILITY_IDS = Object.freeze([
	'browser_identity',
	'browser_version',
	'executable_availability',
	'playwright_version',
	'connection_status',
	'cdp_domains',
	'cdp_methods',
	'screenshots',
	'dom_inspection',
	'network_monitoring',
	'runtime_diagnostics',
	'headless_execution',
]);

/**
 * Validate a single capability report shape (Safari contracts.js pattern).
 */
export function validateEdgeCapabilityReport(report) {
	if (!report || typeof report !== 'object') throw new TypeError('capability report must be an object');
	if (!EDGE_CAPABILITY_IDS.includes(report.capability)) {
		throw new TypeError(`unknown Edge capability "${String(report.capability).slice(0, 60)}"`);
	}
	if (!EDGE_CAPABILITY_STATES.includes(report.state)) {
		throw new TypeError(`invalid capability state "${String(report.state).slice(0, 40)}"`);
	}
	if ((report.state === 'UNSUPPORTED' || report.state === 'BLOCKED') && !report.reason) {
		throw new Error(`capability "${report.capability}" in state ${report.state} requires a reason`);
	}
	return { ...report };
}

function report(capability, state, reason = null, evidence = null) {
	return validateEdgeCapabilityReport({
		capability,
		state,
		supported: state === 'SUPPORTED',
		...(reason ? { reason } : {}),
		...(evidence ? { evidence } : {}),
	});
}

/**
 * Detect Edge capabilities.
 *
 * @param {object} [options]
 * @param {object} [options.env]        process-style env (QASE_EDGE_ENABLED, QASE_EDGE_*).
 * @param {object} [options.launchResult] Result of a resolved Edge launch:
 *   { ok, status, data: { version, strategy, executablePath, registryVersion } }
 *   — null when no launch was attempted (then browser-dependent areas are UNKNOWN).
 * @param {object} [options.cdpResult]  Result of CDP capability detection
 *   (cdpCapabilities.js detectEdgeCdpCapabilities): { domains: {<Domain>: {enabled, reason?, unsupported?}} }
 *   — null when CDP detection did not run (areas UNKNOWN, never assumed).
 * @param {object} [options.playwrightVersion] Version string of the installed Playwright (or null).
 * @param {object} [options.headlessVerified] Boolean when headless was actually exercised.
 * @returns {{ reports: object[], overallStatus: string, summary: string }}
 */
export function detectEdgeCapabilities(options = {}) {
	const env = options.env ?? process.env;
	const launchResult = options.launchResult ?? null;
	const cdpResult = options.cdpResult ?? null;
	const playwrightVersion = options.playwrightVersion ?? null;
	const headlessVerified = options.headlessVerified ?? null;

	const enabled = String(env?.QASE_EDGE_ENABLED ?? '') === 'true';
	const launched = launchResult?.ok === true;
	const reports = [];

	// --- Environment-level honesty first ---
	if (!enabled) {
		for (const capability of EDGE_CAPABILITY_IDS) {
			reports.push(report(capability, 'NOT_CONFIGURED', 'The Edge layer is not enabled (QASE_EDGE_ENABLED is not "true"); default-off.'));
		}
		return { reports, overallStatus: 'NOT_CONFIGURED', summary: 'Edge layer disabled — no capability claims.' };
	}

	// --- Static / environment-independent areas ---
	reports.push(report('browser_identity', 'SUPPORTED', null, 'Microsoft Edge (Chromium-family, Playwright automation).'));
	reports.push(report(
		'executable_availability',
		launchResult ? (launched ? 'SUPPORTED' : 'BLOCKED') : 'UNKNOWN',
		launched ? null : (launchResult?.reason ?? 'No launch was attempted; executable availability unverified.'),
		launched ? { strategy: launchResult.data?.strategy, executablePath: launchResult.data?.executablePath ?? null } : null
	));
	reports.push(report(
		'playwright_version',
		playwrightVersion ? 'SUPPORTED' : 'UNKNOWN',
		playwrightVersion ? null : 'Playwright version was not supplied to capability detection.',
		playwrightVersion ? { version: playwrightVersion } : null
	));
	reports.push(report(
		'browser_version',
		launchResult?.data?.version ? 'SUPPORTED' : (launchResult ? 'UNKNOWN' : 'UNKNOWN'),
		launchResult?.data?.version ? null : 'Version not resolved (no successful launch, or version() failed).',
		launchResult?.data?.version ? { version: launchResult.data.version, registryVersion: launchResult.data?.registryVersion ?? null } : null
	));
	reports.push(report(
		'connection_status',
		launchResult ? (launched ? 'SUPPORTED' : 'BLOCKED') : 'UNKNOWN',
		launched ? null : (launchResult?.reason ?? 'No browser connection was established or attempted.'),
		launched ? { status: 'ready_for_next_phase', strategy: launchResult.data?.strategy } : null
	));
	reports.push(report(
		'headless_execution',
		headlessVerified === null ? 'UNKNOWN' : (headlessVerified ? 'SUPPORTED' : 'UNSUPPORTED'),
		headlessVerified === null ? 'Headless mode was not exercised in this detection run.' : (headlessVerified ? null : 'Headless launch failed in this detection run.')
	));

	// --- CDP-dependent areas: detected per Edge version, never assumed ---
	const cdpDomains = cdpResult?.domains ?? null;
	const cdpDomainStates = cdpDomains
		? Object.fromEntries(Object.entries(cdpDomains).map(([domain, r]) => [domain, r?.enabled === true ? 'SUPPORTED' : (r?.unsupported ? 'UNSUPPORTED' : 'UNKNOWN')]))
		: null;

	reports.push(report(
		'cdp_domains',
		cdpDomainStates ? 'SUPPORTED' : 'UNKNOWN',
		cdpDomainStates ? 'Detected by enable-attempt against this Edge build; per-domain states in evidence.' : 'CDP domain detection did not run — no domain claims made.',
		cdpDomainStates ? { domains: cdpDomainStates, failures: cdpResult?.failures ?? {} } : null
	));
	reports.push(report(
		'cdp_methods',
		cdpResult?.methodsProbed ? 'SUPPORTED' : 'UNKNOWN',
		cdpResult?.methodsProbed
			? 'Method availability discovered where possible; unsupported commands are handled gracefully per-command.'
			: 'CDP method availability was not probed — Edge version differences make per-method claims unverified.',
		cdpResult?.methodsProbed ? { note: 'per-method support is not universally enumerable; commands degrade honestly at call time' } : null
	));

	// --- Playwright-API areas: available whenever a real Edge connection exists ---
	// (CDP is optional enrichment — these areas never depend on it.)
	const pwState = launched ? 'SUPPORTED' : (launchResult ? 'BLOCKED' : 'UNKNOWN');
	const pwReason = launched ? null : (launchResult?.reason ?? 'No Edge browser connection — Playwright API availability unverified.');
	reports.push(report('screenshots', pwState, pwReason));
	reports.push(report('dom_inspection', pwState, pwReason));
	reports.push(report(
		'network_monitoring',
		launched ? (cdpDomainStates?.Network === 'SUPPORTED' ? 'SUPPORTED' : 'UNKNOWN') : (launchResult ? 'BLOCKED' : 'UNKNOWN'),
		launched
			? (cdpDomainStates?.Network === 'SUPPORTED' ? null : 'CDP Network domain not verified on this Edge build; Playwright route interception remains a partial fallback — unverified here, reported honestly.')
			: pwReason
	));
	reports.push(report(
		'runtime_diagnostics',
		launched ? (cdpDomainStates?.Runtime === 'SUPPORTED' ? 'SUPPORTED' : 'UNKNOWN') : (launchResult ? 'BLOCKED' : 'UNKNOWN'),
		launched
			? (cdpDomainStates?.Runtime === 'SUPPORTED' ? null : 'CDP Runtime domain not verified on this Edge build; Playwright console/pageerror events remain a partial fallback — unverified here.')
			: pwReason
	));

	// --- Overall status ---
	const states = new Set(reports.map(r => r.state));
	let overallStatus;
	if (states.has('BLOCKED')) overallStatus = 'BLOCKED';
	else if (states.has('NOT_CONFIGURED')) overallStatus = 'NOT_CONFIGURED';
	else if (states.has('SUPPORTED') && (states.size === 1)) overallStatus = 'SUPPORTED';
	else if (states.has('SUPPORTED')) overallStatus = 'PARTIALLY_SUPPORTED';
	else overallStatus = 'UNKNOWN';

	const supported = reports.filter(r => r.state === 'SUPPORTED').length;
	return {
		reports,
		overallStatus,
		summary: `Edge capability detection: ${supported}/${reports.length} areas SUPPORTED, overall ${overallStatus}. Untested areas report UNKNOWN — never SUPPORTED.`,
	};
}

/**
 * Enforcement gate (Safari withCapability pattern): run `op` only when the
 * capability report shows SUPPORTED; otherwise a structured
 * capability_unsupported result carrying the reason. NEVER silently skipped.
 *
 * @param {object[]} reports Capability reports from detectEdgeCapabilities.
 * @param {string} capability Capability id to gate on.
 * @param {() => any} op Operation to run when supported.
 */
export async function withEdgeCapability(reports, capability, op) {
	const found = (reports ?? []).find(r => r.capability === capability);
	if (!found) {
		return {
			ok: false,
			status: 'capability_unsupported',
			reason: `Capability "${capability}" is not in the Edge capability report — refusing to run without detection (never silent).`,
			data: { capability },
		};
	}
	if (found.state !== 'SUPPORTED') {
		return {
			ok: false,
			status: 'capability_unsupported',
			reason: `Capability "${capability}" is ${found.state}${found.reason ? `: ${found.reason}` : ''}`,
			data: { capability, state: found.state, reason: found.reason ?? null },
		};
	}
	const value = await Promise.resolve().then(op);
	return { ok: true, status: 'initialized', data: { value } };
}
