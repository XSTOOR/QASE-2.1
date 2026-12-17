/**
 * DOM Phase Execution Controller — Phase B (#23201): dependency + environment validation.
 *
 * Prompt 01 §Phase 04: dependency management with statuses
 *   Satisfied · Incomplete · Failed · Missing · Requires Revalidation ·
 *   Environment Unavailable
 * and NEVER auto-implementing a missing prerequisite — the phase is marked
 * Blocked and waits for authorization.
 *
 * Rules (binding, from the controller spec):
 *  - a dependency is Satisfied only when its recorded state is Completed or
 *    Verified on all three tracks (implementation, integration, testing — N/A
 *    counts as satisfied for that track);
 *  - any Incomplete/Not Started dependency → "Dependency Incomplete" and the
 *    phase is Blocked with the exact prerequisite named;
 *  - any Failed dependency → "Dependency Failed" (Blocked);
 *  - a dependency number not present in the registry state → "Dependency
 *    Missing" (Blocked);
 *  - dependency in Requires Revalidation → "Dependency Requires Revalidation";
 *  - the environment probe (real Safari / W3C WebDriver endpoint) gates
 *    phases that declare browserGated or whose notes reference the macOS
 *    endpoint — honest "Environment Unavailable", never fabricated.
 *
 * Cycle detection lives in phaseCatalog.js (DAG validated at definition); the
 * validator still re-checks on every report because the registry is a store
 * and a corrupt write must never reintroduce a cycle silently.
 */

import { DEPENDENCY_STATUS_VOCABULARY, findCycles } from './phaseCatalog.js';

/** Track-level satisfaction: Completed/Verified count; N/A counts as satisfied. */
function trackSatisfied(status) {
	return status === 'Completed' || status === 'Verified' || status === 'N/A';
}

/**
 * Extra environment evidence fields carried through to the report (Edge track:
 * detected edgeVersion / executablePath; harmless for any other probe).
 */
function extraEnvironmentFields(probed) {
	const extra = {};
	if (probed.edgeVersion) extra.edgeVersion = probed.edgeVersion;
	if (probed.executablePath) extra.executablePath = probed.executablePath;
	return extra;
}

/**
 * Status of one dependency given its registry row.
 * Returns one of the DEPENDENCY_STATUS_VOCABULARY values plus evidence.
 */
export function dependencyStatusFor(dependencyRow) {
	if (!dependencyRow) {
		return { status: 'Dependency Missing', satisfied: false, evidence: 'No registry row exists for this dependency.' };
	}
	const { implementationStatus, integrationStatus, testingStatus, primaryStatus } = dependencyRow;
	if (primaryStatus === 'Failed'
		|| implementationStatus === 'Failed' || integrationStatus === 'Failed' || testingStatus === 'Failed') {
		return {
			status: 'Dependency Failed',
			satisfied: false,
			evidence: `Dependency phase ${dependencyRow.phaseNumber} (${dependencyRow.phaseName}) is Failed; last error: ${dependencyRow.lastError ?? 'not recorded'}.`,
		};
	}
	if (primaryStatus === 'Requires Revalidation'
		|| implementationStatus === 'Requires Revalidation' || integrationStatus === 'Requires Revalidation' || testingStatus === 'Requires Revalidation') {
		return {
			status: 'Dependency Requires Revalidation',
			satisfied: false,
			evidence: `Dependency phase ${dependencyRow.phaseNumber} (${dependencyRow.phaseName}) requires revalidation before this phase can run.`,
		};
	}
	const tracks = [implementationStatus, integrationStatus, testingStatus];
	if (tracks.every(trackSatisfied)) {
		return {
			status: 'Dependency Satisfied',
			satisfied: true,
			evidence: `Dependency phase ${dependencyRow.phaseNumber} (${dependencyRow.phaseName}) completed tracks: implementation=${implementationStatus}, integration=${integrationStatus}, testing=${testingStatus}.`,
		};
	}
	return {
		status: 'Dependency Incomplete',
		satisfied: false,
		evidence: `Dependency phase ${dependencyRow.phaseNumber} (${dependencyRow.phaseName}) is not complete: implementation=${implementationStatus}, integration=${integrationStatus}, testing=${testingStatus}. Complete this prerequisite first — it is never implemented automatically.`,
	};
}

/**
 * Environment availability for the SAFARI track (unchanged behavior — the
 * Edge track injects its own probe through `environmentProbe`, see
 * validatePhaseDependencies). Delegates to a Safari capability probe when one
 * is provided (production wiring: server/safari capabilities detection); with
 * no probe it answers honestly from the platform facts it can verify: real
 * Safari automation requires a remote macOS W3C WebDriver endpoint.
 */
export function safariEnvironmentProbe({ env = process.env, platform = process.platform, probe } = {}) {
	if (typeof probe === 'function') {
		const probed = probe();
		return Boolean(probed && probed.available) ? probed : { available: false, status: probed?.status ?? 'environment_not_available', reason: probed?.reason ?? 'Safari probe reported unavailability.' };
	}
	const endpoint = (env.QASE_SAFARI_WEBDRIVER_URL ?? '').trim();
	if (endpoint) return true;
	// No endpoint: honest answer — macOS could host safaridriver; this host cannot.
	if (platform === 'darwin') {
		return { available: false, status: 'webdriver_not_available', reason: 'No WebDriver endpoint configured (QASE_SAFARI_WEBDRIVER_URL unset) on a macOS host; a local safaridriver path must be configured.' };
	}
	return {
		available: false,
		status: 'environment_not_available',
		reason: 'Real Safari automation requires a remote macOS WebDriver endpoint (QASE_SAFARI_WEBDRIVER_URL) — this host cannot run Safari natively.',
	};
}

/**
 * Validate one phase's dependencies against the current registry state.
 *
 * @param {object} phase    Catalog phase entry (phaseNumber, dependencies, …).
 * @param {Map|object} rowsByNumber Registry rows keyed by phase number.
 * @param {object} [options] { env, platform, probe, dependencyStatusOverride }
 * @returns full validation report (never throws — validation failures are data).
 */
export async function validatePhaseDependencies(phase, rowsByNumber, options = {}) {
	const getRow = number => (rowsByNumber instanceof Map ? rowsByNumber.get(number) : rowsByNumber?.[number] ?? null);
	const rows = [];
	for (const dep of phase.dependencies ?? []) {
		const row = getRow(dep);
		const status = (typeof options.dependencyStatusOverride === 'function')
			? options.dependencyStatusOverride(dep, row)
			: dependencyStatusFor(row);
		rows.push({
			phaseNumber: dep,
			phaseName: row?.phaseName ?? `Phase ${dep}`,
			dependencyStatus: status.status,
			satisfied: Boolean(status.satisfied),
			evidence: status.evidence,
		});
	}

	// Environment gate. Track semantics:
	//  - `environmentProbe` option: an injectable probe function for ANY track
	//    (the Edge track passes edgeEnvironmentProbe — a real-msedge binary/
	//    launch verdict; tests inject fakes). Takes precedence over the legacy
	//    safariEnvironmentProbe path below.
	//  - legacy (no environmentProbe): the original Safari gating — Safari
	//    roadmap phases 02+ need a real macOS WebDriver endpoint. The hard-coded
	//    `phaseNumber >= 2` is preserved VERBATIM so Safari behavior is
	//    byte-identical; catalog-declared `browserGated` is the forward-looking
	//    declaration the Edge track relies on.
	const needsEnvironment = typeof options.environmentProbe === 'function'
		? (phase.browserGated === true)
		: (phase.phaseNumber >= 2);
	let environment = null;
	if (needsEnvironment) {
		let probed;
		if (typeof options.environmentProbe === 'function') {
			probed = await options.environmentProbe(options);
		} else {
			probed = safariEnvironmentProbe(options);
		}
		if (probed === true) {
			environment = { available: true, status: 'ready' };
		} else if (probed && probed.available === true) {
			environment = { available: true, status: probed.status ?? 'ready', ...extraEnvironmentFields(probed) };
		} else if (probed && typeof probed === 'object') {
			environment = { available: false, status: probed.status, reason: probed.reason };
		} else {
			environment = { available: false, status: 'environment_not_available', reason: String(probed?.reason ?? 'Safari environment probe reported unavailability.') };
		}
	}

	const unsatisfied = rows.filter(row => !row.satisfied);
	const blockedReasons = [];
	for (const row of unsatisfied) {
		blockedReasons.push(`${row.dependencyStatus}: phase ${row.phaseNumber} (${row.phaseName}). ${row.evidence}`);
	}
	if (environment && !environment.available) {
		blockedReasons.push(`Dependency Environment Unavailable: ${environment.reason}`);
	}

	const overall = unsatisfied.length === 0 && (!environment || environment.available)
		? 'Satisfied'
		: (blockedReasons.some(reason => reason.startsWith('Dependency Failed')) ? 'Failed'
			: (blockedReasons.some(reason => reason.startsWith('Dependency Missing')) ? 'Missing'
				: (blockedReasons.some(reason => reason.startsWith('Dependency Requires Revalidation')) ? 'Requires Revalidation'
					: (blockedReasons.some(reason => reason.startsWith('Dependency Environment Unavailable')) ? 'Environment Unavailable'
						: 'Incomplete'))));

	return {
		phaseNumber: phase.phaseNumber,
		phaseId: phase.phaseId,
		phaseName: phase.phaseName,
		dependencies: rows,
		environment,
		overallDependencyStatus: overall,
		readyToExecute: overall === 'Satisfied',
		blockedReasons,
		instruction: overall === 'Satisfied'
			? 'All dependencies are satisfied. Execution may proceed under authorization.'
			: `Phase ${phase.phaseNumber} is Blocked. ${blockedReasons.join(' ')} The controller never implements dependencies automatically — complete the prerequisite first and re-validate.`,
	};
}

/** Registry-wide cycle check (defense against a corrupt registry write). */
export function registryHasCycles(rowsByNumber) {
	const list = rowsByNumber instanceof Map ? [...rowsByNumber.values()] : Object.values(rowsByNumber ?? {});
	return findCycles(list.map(row => ({ phaseNumber: row.phaseNumber, dependencies: row.dependencies ?? [] }))).length > 0;
}

export { DEPENDENCY_STATUS_VOCABULARY };
