/**
 * Microsoft Edge DOM Phase Execution Controller — Phase E2 (#24337): the real
 * Microsoft Edge environment probe.
 *
 * Prompt 01 §11 (binding rules):
 *  - Edge-specific validation uses Playwright with the ACTUAL installed
 *    Microsoft Edge browser through the msedge channel (here: the branded
 *    local Edge binary probed by localBrowserRegistry.js — the volume-backed
 *    `/workspace/.local-browsers/edge/...` extraction);
 *  - detect the browser version; verify the connection; capture startup and
 *    execution errors; record browser-specific evidence; release browser
 *    resources after execution;
 *  - when Edge is unavailable: honest BLOCKED ('edge_binary_not_available'),
 *    the missing infrastructure requirement is recorded, Chromium is NEVER
 *    substituted and real-Edge compatibility is NEVER reported as verified.
 *
 * The probe returns a plain verdict object (never throws — unavailability is
 * data, not an error):
 *
 *   { available: true,  status: 'ready', edgeVersion: '124.0.2478.67', executablePath, probe: 'version' | 'launch' }
 *   { available: false, status: 'edge_binary_not_available', reason: '...' }
 *   { available: false, status: 'edge_launch_failed', reason: '<first error line>' }
 *
 * The launch probe (a real Playwright msedge-channel start + close, the
 * localBrowserRegistry playwrightLaunchProbe pattern) is opt-in and
 * injectable: the cheap version probe answers availability instantly; a full
 * execution binds the launch probe for connection verification. All
 * injection seams ({ env, findBinary, versionFor, launch }) exist so tests
 * never need a real browser and never fabricate availability.
 */

import { localBrowserEntry, playwrightLaunchProbe } from '../localBrowserRegistry.js';

/** Candidate paths for the real Edge binary, in probe order. */
export const EDGE_CANDIDATE_PATHS = Object.freeze([
	'/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
	'/usr/bin/microsoft-edge-stable',
	'/usr/bin/microsoft-edge',
	'/opt/microsoft-edge/microsoft-edge',
]);

/**
 * Real Microsoft Edge availability probe.
 *
 * @param {object} [options]
 * @param {object} [options.env]      (unused placeholder for parity with
 *   safariEnvironmentProbe's injectable env; Edge availability is a local
 *   binary fact, not an env-configured remote endpoint.)
 * @param {(code: string, options: object) => Promise<object|null>} [options.browserEntry]
 *   Registry entry accessor (default: localBrowserEntry — the real probe).
 * @param {(path: string) => Promise<{ok: boolean, error?: string}>} [options.launchProbe]
 *   Real launch check (default: null — availability stops at version detection).
 * @returns {Promise<object>} verdict (never throws).
 */
export async function edgeEnvironmentProbe(options = {}) {
	// An injected probe result short-circuits (tests / forced unavailability).
	if (typeof options.probe === 'function') {
		try {
			const probed = await options.probe();
			if (probed === true) return { available: true, status: 'ready', probe: 'injected' };
			if (probed && typeof probed === 'object') return normalizeVerdict(probed);
			return unavailable('edge_binary_not_available', 'Injected Edge probe reported unavailability.');
		} catch (error) {
			return unavailable('edge_probe_failed', error?.message ?? String(error));
		}
	}

	const entryAccessor = options.browserEntry ?? localBrowserEntry;
	let entry = null;
	try {
		entry = await entryAccessor('edge', { launchProbe: options.launchProbe ?? null });
	} catch (error) {
		return unavailable('edge_probe_failed', `Edge binary probe failed: ${error?.message ?? String(error)}`);
	}

	if (!entry || entry.status === 'absent') {
		return unavailable(
			'edge_binary_not_available',
			'No Microsoft Edge binary found on the host (probed: '
				+ EDGE_CANDIDATE_PATHS.join(', ')
				+ '). Real-Edge validation is Blocked — the controller never substitutes Chromium.',
		);
	}

	// Binary present. A recorded failed launch probe is an honest blocker
	// (broken binary ≠ unavailable Chromium fallback).
	if (entry.reason && entry.reason.startsWith('Binary present but failed')) {
		return unavailable('edge_launch_failed', entry.reason);
	}
	if (options.launchProbe && entry.launchVerified === false && entry.reason) {
		return unavailable('edge_launch_failed', entry.reason);
	}

	return {
		available: true,
		status: entry.launchVerified ? 'launch_verified' : 'ready',
		edgeVersion: entry.version ?? 'unknown (detected)',
		executablePath: entry.executablePath ?? null,
		engine: 'edge',
		probe: entry.launchVerified ? 'launch' : 'version',
	};
}

function normalizeVerdict(verdict) {
	if (verdict.available === true) {
		return {
			available: true,
			status: verdict.status ?? 'ready',
			edgeVersion: verdict.edgeVersion ?? null,
			executablePath: verdict.executablePath ?? null,
			probe: verdict.probe ?? 'injected',
		};
	}
	return unavailable(verdict.status ?? 'edge_binary_not_available', verdict.reason ?? 'Edge probe reported unavailability.');
}

function unavailable(status, reason) {
	return { available: false, status, reason };
}

/**
 * Convert a probe verdict to the dependencyValidator environment block.
 * (Same contract safariEnvironmentProbe's result is consumed under.)
 */
export function environmentBlockFor(verdict) {
	if (!verdict) {
		return { available: false, status: 'edge_binary_not_available', reason: 'Edge probe returned no result.' };
	}
	if (verdict === true || verdict.available === true) {
		return {
			available: true,
			status: verdict.status ?? 'ready',
			...(verdict.edgeVersion ? { edgeVersion: verdict.edgeVersion } : {}),
		};
	}
	return {
		available: false,
		status: verdict.status ?? 'edge_binary_not_available',
		reason: verdict.reason ?? 'Microsoft Edge is not available on this host.',
	};
}

/**
 * Launch-verified probe factory for execution wiring: a REAL Playwright
 * launch of the actual Edge binary (connection verification, Prompt 01 §11),
 * releasing the browser afterwards. Uses the shared registry launch probe so
 * Edge evidence comes from the same honest launch path as every other brand.
 */
export function edgeLaunchProbe() {
	return playwrightLaunchProbe();
}
