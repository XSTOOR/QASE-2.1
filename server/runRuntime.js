/**
 * Run runtime plan: how a QA, SQA or Founder run executes the device and
 * browser the user selected.
 *
 * One resolver for all three modes, so a selection behaves the same whichever
 * mode runs it:
 *   - the ENGINE follows the selected browser (Chrome/Edge/Opera/Brave →
 *     Chromium, Firefox → Gecko, Safari → WebKit). On iPhone and iPad every
 *     browser is a WebKit wrapper (an App Store rule), so they all run WebKit.
 *   - a combination no runtime can execute (DuckDuckGo, a real device with no
 *     device farm configured) is refused before the run starts, never run on
 *     another browser behind the user's back;
 *   - a locally emulated device sends that device's real user agent (an
 *     iPhone gets an iPhone Safari/CriOS/FxiOS string, Windows Edge an Edg
 *     string), not desktop Chrome's;
 *   - an installed branded binary (real Chrome, Edge, Brave, Opera) is used
 *     when the registry verified one; a device farm is used when configured.
 */
import { resolveEngine, isEngineId } from './browserEngines.js';
import { resolveExecution, engineForBrowser } from './browserstackProvider.js';
import { userAgentFor, platformRuntimeProfile, resolveExecutionLevel } from './deviceRuntimeProfiles.js';
import { verifyRuntimeIdentity } from './runtimeIdentity.js';

const APPLE_MOBILE = new Set(['ios', 'ipados']);

/** UCB-04: the local registry probe for the branded Edge binary (never throws). */
async function edgeRegistryPath() {
	try {
		const { localBrowserEntry } = await import('./localBrowserRegistry.js');
		const entry = await localBrowserEntry('edge');
		if (entry?.status === 'present' && entry.executablePath) return { path: entry.executablePath, version: entry.version ?? null };
	} catch { /* honest null below */ }
	return { path: null, version: null };
}

/**
 * P13-2 (#24990): channel-aware Edge executable resolution. Reuses the Edge
 * channel discovery's candidate paths (server/edge/channels.js is launcher-free
 * for this constant) so a channel-pinned Edge run resolves the executable of
 * the SELECTED channel. Honest failure when that channel is not installed —
 * never a silent fallback to another channel or Chromium.
 *
 * @param {string|undefined} channel — selected channel NAME ('stable'|'beta'|'dev'|'canary'); undefined = env default (stable-equivalent registry probe)
 * @returns {Promise<{path: string|null, version: string|null, channel: string|null, channelId: string|null}>}
 */
async function edgeChannelPath(channel) {
	const { EDGE_CHANNEL_CANDIDATES, EDGE_CHANNEL_IDS } = await import('./edge/channels.js');
	const { existsSync } = await import('node:fs');
	const name = channel ?? 'stable';
	const channelId = EDGE_CHANNEL_IDS[name];
	if (channelId) {
		for (const candidate of EDGE_CHANNEL_CANDIDATES[name] ?? []) {
			if (existsSync(candidate)) return { path: candidate, version: null, channel: name, channelId };
		}
		// Channel-pinned and not found by path: honest miss for THAT channel
		// (the registry only tracks stable, so beta/dev/canary with no
		// filesystem evidence are NOT_INSTALLED).
		if (channel && name !== 'stable') return { path: null, version: null, channel: name, channelId };
	}
	// Unpinned (env default) or stable: registry evidence counts — the exact
	// pre-P13-2 behavior.
	const registry = await edgeRegistryPath();
	return { path: registry.path, version: registry.version, channel: registry.path || channel === 'stable' ? 'stable' : null, channelId: registry.path || channel === 'stable' ? EDGE_CHANNEL_IDS.stable : null };
}

/** The engine a selected environment really runs on, or null without one. */
export function engineForEnvironment(environment) {
	if (!environment) return null;
	if (APPLE_MOBILE.has(String(environment.platform ?? '').toLowerCase())) return 'webkit';
	return engineForBrowser(environment.browserCode);
}

export class RuntimeUnavailableError extends Error {
	constructor(message, code = 'RUNTIME_UNAVAILABLE', details = {}) {
		super(message);
		this.code = code;
		Object.assign(this, details);
	}
}

/** Permission names the scenario allows and the platform's browsers understand. */
function grantablePermissions(scenario, platform) {
	if (!scenario || typeof scenario !== 'object') return [];
	const supported = platformRuntimeProfile(platform)?.chromiumPermissions ?? [];
	return Object.entries(scenario).filter(([name, decision]) => decision === 'allow' && supported.includes(name)).map(([name]) => name);
}

/**
 * Resolve the plan for one run. Throws RuntimeUnavailableError when the
 * selection cannot execute here, with a reason the user can act on.
 */
export async function resolveRunRuntime({ environment, engine, engineOverride, permissionScenario, browserChannel } = {}, {
	executionResolver = resolveExecution, engineResolver = resolveEngine
} = {}) {
	const execution = await executionResolver(environment);
	if (execution.mode === 'blocked') {
		throw new RuntimeUnavailableError(execution.reason ?? 'No runtime can execute this environment.');
	}
	const platform = String(environment?.platform ?? '').toLowerCase();
	// #23844 / Prompt C RCA-001: a caller that DELIBERATELY set an engine
	// (the cross-browser fan-out's per-engine sub-executions) takes
	// precedence over the environment's default mapping — the fan-out
	// session carries the environmentSnapshot for emulation (viewport/UA)
	// but must still launch its own engine. Without this, every sub-execution
	// launched Chromium under its engine's label (run fa92562a evidence).
	const engineId = isEngineId(engineOverride) ? engineOverride
		: engineForEnvironment(environment) ?? execution.executionEngine ?? (isEngineId(engine) ? engine : 'chromium');
	const remote = execution.mode === 'environment';
	// UCB-04 (#24463): engine 'edge' launches the REAL branded Microsoft Edge
	// binary — engineId stays 'edge' (honest identity), but the launch type
	// is Chromium-family, so the branded path mechanism applies. The path comes
	// from the LOCAL BROWSER REGISTRY probe directly (resolveEngine's source);
	// this probe is edge-layer-gated only in server/edge/realAvailability.js,
	// and the engine id must not depend on that layer being enabled.
	const edgeBranded = !remote && engineId === 'edge';
	// P13-2 (#24990): channel-aware Edge resolution. browserChannel is only
	// ever set for engine 'edge' (validated at admission); remote Edge runs
	// are farm-launched and ignore the local channel pin.
	const edgeChannel = edgeBranded
		? await edgeChannelPath(isEngineId(browserChannel) ? undefined : browserChannel)
		: null;
	// A desktop branded binary is never an iPhone/iPad browser.
	const brandedExecutablePath = edgeBranded
		? edgeChannel.path
		: (!remote && engineId === 'chromium' && !APPLE_MOBILE.has(platform) ? execution.brandedExecutablePath ?? null : null);
	if (!remote && !brandedExecutablePath && engineId !== 'edge') {
		const runtime = await engineResolver(engineId);
		if (!runtime.available) throw new RuntimeUnavailableError(`The ${engineId} engine is not available: ${runtime.reason}`, 'ENGINE_UNAVAILABLE', { engineId, reason: runtime.reason });
	}
	// UCB-04: engine 'edge' with no branded binary — honest failure, never a
	// silent Chromium relabel. (When the binary exists the branded path above
	// already set brandedExecutablePath and this block is skipped.)
	// P13-2: a channel-pinned Edge run whose CHANNEL is not installed fails
	// naming the channel explicitly — no fallback to stable or Chromium.
	if (!remote && engineId === 'edge' && !brandedExecutablePath) {
		if (edgeChannel?.channel && browserChannel) {
			throw new RuntimeUnavailableError(
				`The Microsoft Edge "${browserChannel}" channel is not installed on this host. No other channel or Chromium is substituted automatically — install the channel or start the run without a channel selection.`,
				'CHANNEL_UNAVAILABLE', { engineId, channel: browserChannel });
		}
		const runtime = await engineResolver('edge');
		if (!runtime.available) throw new RuntimeUnavailableError(runtime.reason ?? 'The branded Microsoft Edge binary is not available.', 'ENGINE_UNAVAILABLE', { engineId, reason: runtime.reason });
	}
	const userAgent = environment && execution.mode === 'emulated'
		? userAgentFor(environment.platform, environment.osVersion, environment.browserCode, environment.browserVersion)
		: null;
	return {
		mode: execution.mode,
		engineId,
		remote,
		connectOptions: remote ? execution.connectOptions : null,
		brandedExecutablePath,
		// P13-2 (#24990): the resolved Edge channel (name + Playwright id) when
		// a branded Edge binary will run; null otherwise.
		browserChannel: edgeBranded ? edgeChannel.channel : null,
		browserChannelId: edgeBranded ? edgeChannel.channelId : null,
		// Phase 09 Edge (#24365): the requested brand code when a branded
		// binary will run (null otherwise) — brand-honest identity consumers
		// (connectionResult, dynamic engine) read this instead of guessing.
		browserCode: brandedExecutablePath ? (environment?.browserCode ?? null) : null,
		userAgent,
		executionLevel: resolveExecutionLevel({ mode: remote ? 'browserstack' : execution.mode }),
		label: execution.label,
		permissions: grantablePermissions(permissionScenario ?? environment?.permissionScenario, platform),
		engineEquivalent: Boolean(execution.browserSupport?.engineEquivalent)
	};
}

/** Launch-time check for a run's selection; returns the engine to store on the session. */
export async function preflightRunRuntime(input, dependencies, label = 'The run') {
	try {
		return (await resolveRunRuntime(input, dependencies)).engineId;
	} catch (error) {
		if (error instanceof RuntimeUnavailableError) {
			const hint = error.code === 'ENGINE_UNAVAILABLE'
				? ' Install this browser on the QASE server (npm run install-browser) or select another browser.'
				: ' Choose an available test environment.';
			throw Object.assign(new Error(`${label} cannot start: ${error.message}${hint}`), { code: error.code, status: 422 });
		}
		throw error;
	}
}

/**
 * Compare what the browser really reported with the selection. Returns the
 * facts to store and a plain-language note when they disagree.
 */
export function checkRuntimeIdentity(environment, facts) {
	if (!environment || !facts) return { ok: true, note: null };
	const result = verifyRuntimeIdentity({ runtimeFacts: facts, environment });
	if (result.ok) return { ok: true, note: null, identity: result.identity };
	return { ok: false, identity: result.identity, note: `The browser that ran does not fully match the selected ${environment.device ?? 'device'} · ${environment.browser ?? environment.browserCode ?? 'browser'}: ${result.mismatches.join('; ')}.` };
}

const ENGINE_LABELS = { chromium: 'Chromium', firefox: 'Gecko', webkit: 'WebKit' };

/** How the conversation names the browser: the selected one, with the engine that runs it. */
export function runtimeName(environment, browser) {
	const major = String(browser?.version ?? '').split('.')[0];
	if (!environment?.browser) return browser?.engine === 'chromium' ? `Chrome ${major}` : `${browser?.engine} ${browser?.version}`;
	const engine = ENGINE_LABELS[browser?.engine] ?? browser?.engine;
	const level = browser?.plan?.remote ? 'device farm' : 'emulated';
	return `${environment.browser} ${environment.browserVersion ?? ''} on ${environment.os ?? environment.platform} ${environment.osVersion ?? ''} (${engine} engine, ${level})`.replace(/\s+/g, ' ').replace(' )', ')');
}
