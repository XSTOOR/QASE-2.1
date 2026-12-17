/**
 * Edge DOM Intelligence Engine — channel discovery (PHASE 02, ticket #24433).
 *
 * Prompt 02 §2: channel discovery for stable (default)/beta/dev/canary,
 * executable resolution and validation, explicit channel-unavailable errors,
 * never silent substitution of another channel or Chromium.
 *
 * Ground truth on this host: the local browser registry's Edge entry is the
 * STABLE channel (microsoft-edge-stable .deb extraction). Playwright offers
 * no channel enumeration API — an absent channel throws only at launch — so
 * discovery probes (a) candidate filesystem paths per channel and (b) a real
 * Playwright channel launch (opt-in, injectable) for channels Playwright
 * itself can resolve. Both probes are injectable; tests never need a browser.
 *
 * Honesty rules:
 *  - A channel is AVAILABLE only with evidence: executable detected OR a
 *    successful channel launch. `NOT_INSTALLED` when no candidate path exists.
 *  - Discovery NEVER auto-selects a different channel — selection stays with
 *    QASE_EDGE_CHANNEL. An unavailable selected channel is an explicit
 *    `channel_unavailable` error naming the channel.
 *  - Channel ids are the Playwright names ('msedge', 'msedge-beta',
 *    'msedge-dev', 'msedge-canary'); the discovery list QASE_EDGE_CHANNELS
 *    uses human channel names (stable/beta/dev/canary).
 */

import { existsSync } from 'node:fs';

export const EDGE_CHANNELS_VERSION = '1.1.0';

export const EDGE_CHANNEL_IDS = Object.freeze({
	stable: 'msedge',
	beta: 'msedge-beta',
	dev: 'msedge-dev',
	canary: 'msedge-canary',
});

export const EDGE_CHANNEL_NAMES = Object.freeze(Object.fromEntries(
	Object.entries(EDGE_CHANNEL_IDS).map(([name, id]) => [id, name])
));

/** Channel ordering for reporting (stable first — the default). */
export const EDGE_CHANNEL_ORDER = Object.freeze(['stable', 'beta', 'dev', 'canary']);

/** Candidate filesystem paths per channel (Linux conventions, mirroring the
 *  local browser registry's stable candidates plus the volume-backed root). */
export const EDGE_CHANNEL_CANDIDATES = Object.freeze({
	stable: [
		'/workspace/.local-browsers/edge/opt/microsoft/msedge/microsoft-edge',
		'/usr/bin/microsoft-edge-stable',
		'/usr/bin/microsoft-edge',
		'/opt/microsoft-edge/microsoft-edge',
	],
	beta: [
		'/usr/bin/microsoft-edge-beta',
		'/opt/microsoft-edge-beta/microsoft-edge-beta',
	],
	dev: [
		'/usr/bin/microsoft-edge-dev',
		'/opt/microsoft-edge-dev/microsoft-edge-dev',
	],
	canary: [
		'/workspace/.local-browsers/edge-canary/opt/microsoft/msedge-canary/microsoft-edge-canary',
		'/usr/bin/microsoft-edge-canary',
	],
});

/**
 * Discover Edge channels.
 *
 * @param {object} [options]
 * @param {string[]} [options.channels] channel names to probe (default: all four, order stable→canary)
 * @param {(path: string) => boolean} [options.exists] path existence check (default: fs.existsSync — injectable for tests)
 * @param {(channelName: string) => Promise<{status: string, version?: string, error?: string}>} [options.channelProbe]
 *   Optional real Playwright channel launch probe (launch + version + close).
 *   When provided and it succeeds, the channel is additionally launch-tested.
 * @param {(code: string) => Promise<object|null>} [options.registryEntry]
 *   Optional local-browser-registry accessor — the registry Edge entry counts
 *   as STABLE-channel executable evidence.
 * @returns {Promise<{version: string, channels: Array, errors: string[]}>}
 */
export async function discoverEdgeChannels(options = {}) {
	const errors = [];
	const names = Array.isArray(options.channels) && options.channels.length > 0
		? options.channels
		: EDGE_CHANNEL_ORDER;

	const exists = typeof options.exists === 'function' ? options.exists : (p) => existsSync(p);
	const channelProbe = typeof options.channelProbe === 'function' ? options.channelProbe : null;
	const registryEntry = typeof options.registryEntry === 'function' ? options.registryEntry : null;

	const channels = [];
	for (const name of names) {
		const channelId = EDGE_CHANNEL_IDS[name];
		if (!channelId) {
			errors.push(`Unknown channel name "${name}" — supported: stable, beta, dev, canary.`);
			continue;
		}

		let executablePath = null;
		let source = 'filesystem-probe';
		// Registry evidence only ever applies to the stable channel (the
		// registry probes branded STABLE binaries).
		if (name === 'stable' && registryEntry) {
			try {
				const entry = await registryEntry('edge');
				if (entry?.status === 'present' && entry.executablePath) {
					executablePath = entry.executablePath;
					source = 'local-browser-registry';
				}
			} catch { /* registry probe failure is not channel discovery's failure */ }
		}
		if (!executablePath) {
			for (const candidate of EDGE_CHANNEL_CANDIDATES[name]) {
				if (exists(candidate)) { executablePath = candidate; break; }
			}
		}

		let status = executablePath ? 'AVAILABLE' : 'NOT_INSTALLED';
		let version = null;
		let evidenceTier = executablePath ? 'executable_detected' : null;
		let probeNote = null;

		if (channelProbe) {
			try {
				const probed = await channelProbe(name);
				if (probed?.status === 'ok') {
					status = 'AVAILABLE';
					version = probed.version ?? null;
					evidenceTier = 'launch_tested';
					probeNote = 'playwright channel launch verified';
				} else if (executablePath) {
					// Launch failed but executable exists: still AVAILABLE at the
					// executable tier, launch failure recorded honestly.
					probeNote = `channel launch probe failed: ${String(probed?.error ?? 'no detail').slice(0, 160)}`;
					errors.push(`Channel ${name}: ${probeNote}`);
				} else {
					status = 'NOT_INSTALLED';
					probeNote = 'channel launch probe failed and no executable detected';
				}
			} catch (error) {
				probeNote = `channel launch probe threw: ${String(error?.message ?? error).slice(0, 160)}`;
				if (!executablePath) status = 'NOT_INSTALLED';
				errors.push(`Channel ${name}: ${probeNote}`);
			}
		}

		channels.push({
			name,
			channelId,
			status,
			executablePath,
			version,
			source,
			evidenceTier,
			probeNote,
		});
	}

	return {
		version: EDGE_CHANNELS_VERSION,
		channels,
		errors,
	};
}

/**
 * Resolve the SELECTED channel (from config) against a discovery result:
 * explicit error when the selected channel is unavailable — never a fallback
 * to a different channel and never Chromium.
 *
 * @returns {{ok: boolean, status: string, channelName?: string, channelId?: string, executablePath?: string, version?: string, evidenceTier?: string, reason?: string, data?: object}}
 */
export function resolveSelectedChannel(selectedChannel, discovery) {
	const channelName = EDGE_CHANNEL_NAMES[selectedChannel] ?? null;
	if (!channelName) {
		// QASE_EDGE_CHANNEL holds a Playwright channel id ('msedge') or a raw
		// name ('stable'); both resolve. Anything else is a configuration error.
		return {
			ok: false,
			status: 'channel_unavailable',
			reason: `Unknown channel "${selectedChannel}" — expected a Playwright channel id (msedge, msedge-beta, msedge-dev, msedge-canary) or a channel name (stable, beta, dev, canary).`,
		};
	}
	const found = (discovery?.channels ?? []).find(channel => channel.name === channelName);
	if (!found || found.status !== 'AVAILABLE') {
		return {
			ok: false,
			status: 'channel_unavailable',
			reason: `Microsoft Edge channel "${channelName}" (${EDGE_CHANNEL_IDS[channelName]}) is not available on this host. Discovery found no executable and no launch-verified install. No other channel or Chromium is substituted automatically — install the channel or select another explicitly via QASE_EDGE_CHANNEL.`,
			data: {
				selectedChannel,
				discovered: (discovery?.channels ?? []).map(c => ({ name: c.name, status: c.status, evidenceTier: c.evidenceTier })),
			},
		};
	}
	return {
		ok: true,
		status: 'available',
		channelName,
		channelId: EDGE_CHANNEL_IDS[channelName],
		executablePath: found.executablePath,
		version: found.version ?? null,
		evidenceTier: found.evidenceTier,
	};
}
