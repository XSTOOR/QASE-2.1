/**
 * Edge DOM Intelligence Engine — centralized availability detector
 * (PHASE 02, ticket #24433; Prompt 02 §3).
 *
 * Statuses: AVAILABLE / NOT_INSTALLED / NOT_CONFIGURED / UNSUPPORTED_VERSION /
 * PERMISSION_DENIED / LAUNCH_FAILED / BLOCKED / UNKNOWN.
 *
 * Evidence tiers (Prompt 02 §3 — distinguish, never conflate):
 *   executable_detected  — a file exists at a candidate path
 *   launch_tested        — the binary was really launched and closed
 *   connection_established — a live browser object is connected (CDP/Playwright)
 *   automation_verified  — a page was created and driven (navigate/evaluate)
 *
 * Every verdict is data (never throws); every verdict names what WOULD upgrade
 * it to the next tier (nextAction). Chromium substitution is never offered as
 * a next action.
 */

import { existsSync } from 'node:fs';
import { access } from 'node:fs/promises';

export const EDGE_AVAILABILITY_VERSION = '1.0.0';

export const EDGE_AVAILABILITY_STATUSES = Object.freeze([
	'AVAILABLE',
	'NOT_INSTALLED',
	'NOT_CONFIGURED',
	'UNSUPPORTED_VERSION',
	'PERMISSION_DENIED',
	'LAUNCH_FAILED',
	'BLOCKED',
	'UNKNOWN',
]);

export const EDGE_AVAILABILITY_TIERS = Object.freeze([
	'executable_detected',
	'launch_tested',
	'connection_established',
	'automation_verified',
]);

const MIN_EDGE_MAJOR = 100; // Playwright 1.62 supports Edge ≥ ~100 (Chromium V8 baseline)

/** Highest tier index achieved (−1 = none). */
function tierIndex(tier) {
	const index = EDGE_AVAILABILITY_TIERS.indexOf(tier);
	return index === -1 ? null : index;
}

/** The stronger (later) of two tiers — verified evidence upgrades. */
function betterTier(a, b) {
	const ai = tierIndex(a);
	const bi = tierIndex(b);
	if (ai === null) return b;
	if (bi === null) return a;
	return ai >= bi ? a : b;
}

function verdict({ status, reason = null, evidenceTier = null, channel = null, executablePath = null, version = null, source = null, nextAction = null, details = null }) {
	return {
		status,
		reason,
		evidenceTier,
		channel,
		executablePath,
		version,
		source,
		nextAction,
		details,
		checkedAt: new Date().toISOString(),
	};
}

/**
 * Detect Microsoft Edge availability from layered evidence.
 *
 * @param {object} [options]
 * @param {object} [options.config] resolved Edge connection config
 *   (resolveEdgeConnectionConfig shape — enabled, channel, executablePath, launchTimeoutMs).
 * @param {object|null} [options.registryEntry] local-browser-registry Edge entry
 *   ({status: 'present'|'absent', executablePath, version, launchVerified, reason}).
 * @param {(path: string) => boolean} [options.exists] injectable path-existence check.
 * @param {() => Promise<{ok: boolean, version?: string, error?: string}>} [options.launchProbe]
 *   Real launch probe (launch + version + close). Injected in production,
 *   faked in tests; null = stop at executable detection.
 * @param {{minMajor: number}} [options.versionPolicy] override the minimum supported major.
 * @returns {Promise<object>} availability verdict (never throws).
 */
export async function detectEdgeAvailability(options = {}) {
	const config = options.config ?? null;
	const registryEntry = options.registryEntry ?? undefined; // undefined = not probed; function = accessor to await
	const exists = typeof options.exists === 'function' ? options.exists : (p) => existsSync(p);
	const launchProbe = typeof options.launchProbe === 'function' ? options.launchProbe : null;
	const canExecute = typeof options.canExecute === 'function' ? options.canExecute : null;
	const minMajor = options.versionPolicy?.minMajor ?? MIN_EDGE_MAJOR;

	// Layer 1 — not configured: the Edge layer itself is default-off.
	if (config && config.enabled === false) {
		return verdict({
			status: 'NOT_CONFIGURED',
			reason: 'The Edge layer is disabled (QASE_EDGE_ENABLED is not "true"; default-off).',
			channel: config.channel ?? null,
			nextAction: 'Set QASE_EDGE_ENABLED=true to enable the Edge layer.',
			evidenceTier: null,
		});
	}

	// Layer 2 — executable detection (explicit override > registry > fs candidates).
	let executablePath = null;
	let version = null;
	let source = null;
	if (config?.executablePath) {
		if (exists(config.executablePath)) {
			executablePath = config.executablePath;
			source = 'explicit-override (QASE_EDGE_EXECUTABLE_PATH)';
		} else {
			return verdict({
				status: 'NOT_CONFIGURED',
				reason: `QASE_EDGE_EXECUTABLE_PATH="${config.executablePath}" does not exist on this host.`,
				channel: config.channel ?? null,
				executablePath: config.executablePath,
				source: 'explicit-override',
				nextAction: 'Point QASE_EDGE_EXECUTABLE_PATH at the real Microsoft Edge binary or unset it to fall back to the registry.',
			});
		}
	}
	if (!executablePath && registryEntry !== undefined) {
		// registryEntry here is an async accessor: (code) => entry — call it.
		const regEntry = typeof registryEntry === 'function' ? await registryEntry('edge') : registryEntry;
		if (regEntry?.status === 'present' && regEntry.executablePath) {
			executablePath = regEntry.executablePath;
			version = regEntry.version ?? null;
			source = 'local-browser-registry';
		}
	}
	if (!executablePath) {
		return verdict({
			status: 'NOT_INSTALLED',
			reason: 'No Microsoft Edge binary found (explicit override unset; local browser registry has no Edge entry; no candidate path exists).',
			channel: config?.channel ?? null,
			nextAction: 'Install Microsoft Edge (e.g. extract the microsoft-edge-stable .deb into /workspace/.local-browsers/edge) or set QASE_EDGE_EXECUTABLE_PATH.',
		});
	}

	// Permission check (access X_OK) — honest PERMISSION_DENIED. Injectable
	// (canExecute) so tests can exercise the tier without real binaries.
	let executableAllowed = true;
	if (canExecute) {
		executableAllowed = canExecute(executablePath);
	} else {
		try { await access(executablePath, 0o1); }
		catch { executableAllowed = false; }
	}
	if (!executableAllowed) {
		return verdict({
			status: 'PERMISSION_DENIED',
			reason: `The Edge binary at ${executablePath} is not executable for this process (access X_OK failed).`,
			executablePath,
			version,
			source,
			evidenceTier: 'executable_detected',
			nextAction: 'Fix the executable bit/ownership of the Edge binary (chmod +x) and retry.',
		});
	}

	// Version policy (only when a version is known at this tier).
	if (version && version !== 'unknown (detected)') {
		const major = Number(String(version).split('.')[0]);
		if (Number.isInteger(major) && major < minMajor) {
			return verdict({
				status: 'UNSUPPORTED_VERSION',
				reason: `Edge ${version} is below the supported minimum (major ${minMajor}) for the installed Playwright.`,
				executablePath,
				version,
				source,
				evidenceTier: 'executable_detected',
				nextAction: `Upgrade Microsoft Edge to a major ≥ ${minMajor} build.`,
			});
		}
	}

	let evidenceTier = 'executable_detected';

	// Layer 3 — launch probe (real launch + close), injected in production.
	if (launchProbe) {
		let probed;
		try {
			probed = await launchProbe();
		} catch (error) {
			probed = { ok: false, error: String(error?.message ?? error).split('\n')[0] };
		}
		if (!probed?.ok) {
			const reason = String(probed?.error ?? 'no detail').slice(0, 300);
			const denied = /permission|EACCES|not executable/i.test(reason);
			return verdict({
				status: denied ? 'PERMISSION_DENIED' : 'LAUNCH_FAILED',
				reason: `Edge launch failed from ${executablePath}: ${reason}`,
				executablePath,
				version: probed?.version ?? version,
				source,
				evidenceTier,
				nextAction: denied
					? 'Fix the executable permissions of the Edge binary and retry.'
					: 'Verify the Edge binary and its shared libraries (ldd), and check QASE_EDGE_LAUNCH_TIMEOUT_MS.',
			});
		}
		evidenceTier = 'launch_tested';
		version = probed.version ?? version;
	}

	return verdict({
		status: 'AVAILABLE',
		reason: null,
		channel: config?.channel ?? null,
		executablePath,
		version,
		source,
		evidenceTier,
		nextAction: evidenceTier === 'launch_tested'
			? 'Available. A live session (connection_established / automation_verified) upgrades the evidence tier.'
			: 'Available at the executable tier. A launch probe or live session upgrades the evidence tier.',
	});
}

/**
 * Merge availability verdicts across tiers (registry/executable, launch,
 * live connection, automation) into ONE honest status. Semantics: the
 * HIGHEST verified evidence tier wins (launch upgrades executable-detected,
 * a live connection upgrades launch-tested, automation tops), and a
 * FAILED live launch downgrades the overall verdict honestly.
 *
 * @param {object} layers — { executable: verdict|null, launch: verdict|null, connection: {connected: boolean, version?: string}|null, automation: {verified: boolean}|null }
 * @returns {object} merged verdict.
 */
export function mergeAvailabilityLayers(layers = {}) {
	const { executable = null, launch = null, connection = null, automation = null } = layers;
	// Start from the executable layer (or UNKNOWN when nothing is known).
	let base = executable ?? verdict({ status: 'UNKNOWN', reason: 'No Edge availability evidence was provided.', nextAction: 'Run the availability detector with registry/launch evidence.' });
	if (base.status === 'AVAILABLE') {
		base = { ...base };
		// Launch failure overrides an executable-detected AVAILABLE: the binary
		// exists but cannot start (honest LAUNCH_FAILED).
		if (launch && launch.status === 'LAUNCH_FAILED') {
			base = { ...launch, evidenceTier: base.evidenceTier };
		} else if (launch?.status === 'AVAILABLE' && tierIndex(launch.evidenceTier ?? '') !== null) {
			base.evidenceTier = betterTier(base.evidenceTier, launch.evidenceTier);
			base.version = launch.version ?? base.version;
		}
	}
	if (base.status !== 'AVAILABLE') return base;
	// Live layers.
	if (connection) {
		if (connection.connected) {
			base.evidenceTier = betterTier(base.evidenceTier, 'connection_established');
			base.version = connection.version ?? base.version;
			if (automation?.verified) {
				base.evidenceTier = 'automation_verified';
			}
		} else {
			// A DISCONNECTED live layer never downgrades installed evidence
			// below the executable tier; it's reported in details.
			base = { ...base, details: { ...(base.details ?? {}), liveConnection: 'disconnected' } };
		}
	}
	return base;
}

export { verdict as availabilityVerdict };
