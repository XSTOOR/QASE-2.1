/**
 * Edge DOM Intelligence Engine — launch resolver
 * (PROMPT 00, ticket #24333).
 *
 * Resolution order (honesty rule from the spec):
 *   1. Playwright channel: chromium.launch({ channel }) — the real Edge
 *      install on hosts that have one (Playwright locates msedge itself).
 *   2. Real Edge executable from the local browser registry
 *      (localBrowserRegistry 'edge' brand) or QASE_EDGE_EXECUTABLE_PATH
 *      override, launched via executablePath. Still ACTUAL Microsoft Edge —
 *      never a Chromium substitution.
 *   3. Neither resolves → structured BLOCKED result (edge_not_available)
 *      naming the missing infrastructure. Never falls back to bundled
 *      Chromium for Edge-designated work.
 *
 * Headless follows the existing QASE_HEADLESS (resolved by
 * resolveEdgeConnectionConfig); headed mode on Linux requires the existing
 * Xvfb machinery (browserEngines.ensureXvfb) — injected here, default real.
 */
import { edgeResult } from './errors.js';
import { discoverEdgeChannels, resolveSelectedChannel, EDGE_CHANNEL_NAMES } from './channels.js';

export const EDGE_LAUNCH_RESOLVER_VERSION = '1.1.0';

const DEFAULT_LAUNCH_ARGS = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'];

/**
 * @param {object} options injected for tests
 * @param {() => Promise<Browser>} [options.channelLauncher] — playwright chromium.launch({channel, ...})
 * @param {() => Promise<Browser>} [options.executableLauncher] — playwright chromium.launch({executablePath, ...})
 * @param {(code: string, options?: object) => Promise<object|null>} [options.registryEntry] — localBrowserRegistry.localBrowserEntry
 * @param {() => object} [options.configResolver] — resolveEdgeConnectionConfig(env)
 * @param {(display?: string) => Promise<*>} [options.ensureDisplay] — browserEngines.ensureXvfb
 * @param {object} [options.logger]
 */
export function createEdgeLaunchResolver(options = {}) {
	const configResolver = options.configResolver ?? null;
	const channelLauncher = options.channelLauncher ?? null;
	const executableLauncher = options.executableLauncher ?? null;
	const registryEntry = options.registryEntry ?? null;
	const ensureDisplay = options.ensureDisplay ?? null; // null → skip Xvfb (tests / already-displayed hosts)
	const log = options.logger ?? { event: () => {}, error: () => {} };

	/** Bounded launch: rejects on timeout with a launch-shaped message. */
	async function boundedLaunch(launcher, label, timeoutMs) {
		return await Promise.race([
			launcher(),
			new Promise((_, reject) => setTimeout(() => reject(new EdgeLaunchTimeout(label, timeoutMs)), timeoutMs)),
		]);
	}

	/**
	 * PHASE 02 (#24433): channel-aware pre-launch resolution. Validates the
	 * SELECTED channel (QASE_EDGE_CHANNEL) against discovery before any launch
	 * attempt. Explicit channel_unavailable error naming the channel — never
	 * a silent fallback to another channel or Chromium.
	 * @returns {Promise<object>} { ok, status, channelName?, channelId?, executablePath?, version?, evidenceTier?, reason?, data? }
	 */
	async function resolveChannel() {
		const config = configResolver ? configResolver() : null;
		const channel = config?.channel ?? 'msedge';
		const discovery = await discoverEdgeChannels({
			channels: config?.discoveryChannels,
			registryEntry: registryEntry ?? undefined,
		});
		const selected = resolveSelectedChannel(channel, discovery);
		return {
			...selected,
			discovery: { channels: discovery.channels, errors: discovery.errors },
		};
	}

	/**
	 * Resolve and launch actual Microsoft Edge.
	 * @returns {object} { ok, status, reason?, data?: { browser, strategy, executablePath, version } }
	 */
	async function resolveAndLaunch() {
		const config = configResolver ? configResolver() : null;
		const timeoutMs = config?.launchTimeoutMs ?? 20000;
		const headless = config?.headless ?? true;
		const channel = config?.channel ?? 'msedge';
		const explicitPath = config?.executablePath ?? '';

		// Headed mode on a display-less host needs the existing Xvfb machinery.
		if (!headless && ensureDisplay) {
			try { await ensureDisplay(); }
			catch (error) { log.error?.('edge_launch_resolver_xvfb_failed', { message: String(error?.message ?? error).slice(0, 200) }); }
		}

		// Strategy 1: Playwright channel (real Edge on hosts with a system install).
		if (channelLauncher) {
			try {
				const browser = await boundedLaunch(() => channelLauncher({ channel, headless, args: DEFAULT_LAUNCH_ARGS }), `channel '${channel}'`, timeoutMs);
				return {
					ok: true,
					status: 'ready_for_next_phase',
					data: {
						browser,
						strategy: 'playwright-channel',
						channel,
						channelName: EDGE_CHANNEL_NAMES[channel] ?? null,
						executablePath: null,
						version: await safeVersion(browser),
					},
				};
			} catch (error) {
				log.event?.('edge_channel_launch_unavailable', {
					channel,
					message: String(error?.message ?? error).split('\n')[0].slice(0, 200),
				});
				// Fall through to the executable strategy — never to bundled Chromium.
			}
		}

		// Strategy 2: explicit override, else the local browser registry entry.
		let executablePath = explicitPath;
		let registry = null;
		if (!executablePath && registryEntry) {
			try { registry = await registryEntry('edge'); } catch { registry = null; }
			if (registry?.status === 'present' && registry.executablePath) {
				executablePath = registry.executablePath;
			}
		}

		if (!executablePath) {
			return edgeResult('edge_not_available', {
				reason: 'Microsoft Edge is not available: Playwright channel launch failed and no Edge executable was found (QASE_EDGE_EXECUTABLE_PATH unset; local browser registry has no Edge binary). No Chromium substitution is permitted for Edge-designated work.',
				data: {
					channel,
					registryStatus: registry ? 'absent' : 'unprobed',
					nextAction: 'Install Microsoft Edge (e.g. extract the microsoft-edge-stable .deb into /workspace/.local-browsers/edge) or set QASE_EDGE_EXECUTABLE_PATH.',
				},
			});
		}

		if (!executableLauncher) {
				return edgeResult('initialization_failed', {
					reason: 'Edge executable resolved but no executable launcher is wired (adapter misconfiguration).',
					data: { executablePath },
				});
			}

			try {
				const browser = await boundedLaunch(() => executableLauncher({ executablePath, headless, args: DEFAULT_LAUNCH_ARGS }), 'executable', timeoutMs);
				return {
					ok: true,
					status: 'ready_for_next_phase',
					data: {
						browser,
						strategy: 'executable-path',
						// The registry/override binary is the STABLE channel binary.
						channel: 'msedge',
						channelName: 'stable',
						executablePath,
						registryVersion: registry?.version ?? null,
						version: await safeVersion(browser),
					},
				};
			} catch (error) {
			const message = String(error?.message ?? error).split('\n')[0];
			return edgeResult('launch_failed', {
				reason: `Microsoft Edge failed to launch from ${executablePath}: ${message}`,
				data: { executablePath, nextAction: 'Verify the Edge binary is executable and its shared libraries resolve (ldd); check QASE_EDGE_LAUNCH_TIMEOUT_MS.' },
			});
		}
	}

	/** Version discovery without launching: registry --version probe only (never launches). */
	async function versionOnly() {
		const config = configResolver ? configResolver() : null;
		if (config?.executablePath) return { version: null, executablePath: config.executablePath, source: 'explicit-override' };
		if (!registryEntry) return { version: null, executablePath: null, source: 'no-registry' };
		try {
			const registry = await registryEntry('edge');
			return {
				version: registry?.version ?? null,
				executablePath: registry?.executablePath ?? null,
				source: 'local-browser-registry',
			};
		} catch {
			return { version: null, executablePath: null, source: 'registry-error' };
		}
	}

	return { version: EDGE_LAUNCH_RESOLVER_VERSION, resolveAndLaunch, resolveChannel, versionOnly };
}

/** browser.version() is best-effort; failure is reported, never fatal. */
async function safeVersion(browser) {
	try { return await browser.version(); } catch { return null; }
}

class EdgeLaunchTimeout extends Error {
	constructor(label, timeoutMs) {
		super(`Edge launch via ${label} timed out after ${timeoutMs}ms`);
		this.name = 'EdgeLaunchTimeout';
	}
}
