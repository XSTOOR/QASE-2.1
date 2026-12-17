/**
 * Edge DOM Intelligence Engine — connection configuration
 * (PROMPT 00, ticket #24333).
 *
 * Strict env-catalogue convention (server/qa/connectionConfig.js pattern):
 *   unset → default; invalid → default + reported invalid name (named
 *   warning); below-min / above-max → clamped + reported. Nothing here can
 *   produce an unbounded timeout (every key has a max).
 *
 * Only GENUINLY Edge-specific keys live here. Headless mode, CDP timeouts,
 * retries and browser health/shutdown timeouts are reused from the existing
 * QASE_* keys (qa/connectionConfig.js) — no duplication.
 *
 * Edge layer is default-off in code (QASE_EDGE_ENABLED === 'true' enables),
 * following the Safari pattern that sidesteps the tool-layer 'true'-literal
 * limitation (infra-audit-19388).
 */
export const EDGE_CONNECTION_CONFIG_VERSION = '1.0.0';

export const EDGE_CONNECTION_ENV_KEYS = Object.freeze([
	{ key: 'QASE_EDGE_CHANNEL', default: 'msedge', min: null, max: null,
		description: 'Playwright browser channel for Microsoft Edge (channel-first launch).' },
	{ key: 'QASE_EDGE_EXECUTABLE_PATH', default: '', min: null, max: null,
		description: 'Explicit Edge executable override; empty = resolve from the local browser registry.' },
	{ key: 'QASE_EDGE_LAUNCH_TIMEOUT_MS', default: 20000, min: 2000, max: 120000,
		description: 'Timeout (ms) for the Edge browser launch attempt.' },
	{ key: 'QASE_EDGE_MAX_CONCURRENT', default: 2, min: 1, max: 8,
		description: 'Maximum concurrent Edge sessions per adapter instance.' },
	// PHASE 02 (#24433): navigation/action timeouts + bounded-retry knobs +
	// channel discovery list. Selection stays with QASE_EDGE_CHANNEL.
	{ key: 'QASE_EDGE_NAVIGATION_TIMEOUT_MS', default: 30000, min: 1000, max: 300000,
		description: 'Default page navigation timeout (ms) for Edge sessions.' },
	{ key: 'QASE_EDGE_ACTION_TIMEOUT_MS', default: 15000, min: 1000, max: 120000,
		description: 'Default action (click/type/wait) timeout (ms) for Edge sessions.' },
	{ key: 'QASE_EDGE_RETRY_MAX', default: 2, min: 0, max: 5,
		description: 'Maximum retry attempts for transient Edge session failures (0 = no retry).' },
	{ key: 'QASE_EDGE_RETRY_BACKOFF_MS', default: 500, min: 0, max: 10000,
		description: 'Backoff base (ms) between Edge session retries (linear: attempt × backoff).' },
	{ key: 'QASE_EDGE_CHANNELS', default: 'stable', min: null, max: null,
		description: 'Comma-separated Edge channels to discover (stable,beta,dev,canary). Discovery only — selection is QASE_EDGE_CHANNEL.' },
]);

/**
 * @param {object} env process-style env object (injectable for tests).
 * @returns {{version: string, channel: string, executablePath: string,
 *   launchTimeoutMs: number, maxConcurrent: number, headless: boolean,
 *   enabled: boolean, navigationTimeoutMs: number, actionTimeoutMs: number,
 *   retryMax: number, retryBackoffMs: number, discoveryChannels: string[],
 *   invalid: string[], clamped: string[]}}
 */
export function resolveEdgeConnectionConfig(env = process.env) {
	const invalid = [];
	const clamped = [];

	function int(name, fallback, min, max) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		const n = Number(raw);
		if (!Number.isInteger(n)) {
			invalid.push(`${name} is not an integer; default ${fallback} used`);
			return fallback;
		}
		if (n < min) {
			invalid.push(`${name} ${n} is below the minimum ${min}; clamped to ${min}`);
			clamped.push(name);
			return min;
		}
		if (n > max) {
			invalid.push(`${name} ${n} is above the maximum ${max}; clamped to ${max}`);
			clamped.push(name);
			return max;
		}
		return n;
	}

	function str(name, fallback) {
		const raw = env?.[name];
		if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
		return String(raw).trim();
	}

	const channel = str('QASE_EDGE_CHANNEL', 'msedge');
	const executablePath = str('QASE_EDGE_EXECUTABLE_PATH', '');
	const launchTimeoutMs = int('QASE_EDGE_LAUNCH_TIMEOUT_MS', 20000, 2000, 120000);
	const maxConcurrent = int('QASE_EDGE_MAX_CONCURRENT', 2, 1, 8);
	const navigationTimeoutMs = int('QASE_EDGE_NAVIGATION_TIMEOUT_MS', 30000, 1000, 300000);
	const actionTimeoutMs = int('QASE_EDGE_ACTION_TIMEOUT_MS', 15000, 1000, 120000);
	const retryMax = int('QASE_EDGE_RETRY_MAX', 2, 0, 5);
	const retryBackoffMs = int('QASE_EDGE_RETRY_BACKOFF_MS', 500, 0, 10000);
	// Discovery channel list: comma-separated, validated against the four
	// known channel names; unknown names dropped with a named warning.
	const validChannelNames = ['stable', 'beta', 'dev', 'canary'];
	const rawChannels = str('QASE_EDGE_CHANNELS', 'stable');
	const discoveryChannels = String(rawChannels)
		.split(',')
		.map(part => part.trim().toLowerCase())
		.filter(part => part !== '');
	const droppedChannels = discoveryChannels.filter(part => !validChannelNames.includes(part));
	for (const dropped of droppedChannels) {
		invalid.push(`QASE_EDGE_CHANNELS entry "${dropped}" is unknown; supported: stable, beta, dev, canary — dropped`);
	}
	const filteredChannels = discoveryChannels.filter(part => validChannelNames.includes(part));
	// Reused (NOT duplicated): headless comes from the existing QASE_HEADLESS key.
	const headless = String(env?.QASE_HEADLESS ?? 'true').toLowerCase() === 'true';
	// Default-off in code (Safari pattern) — unset = disabled.
	const enabled = String(env?.QASE_EDGE_ENABLED ?? '') === 'true';

	return {
		version: EDGE_CONNECTION_CONFIG_VERSION,
		channel,
		executablePath,
		launchTimeoutMs,
		maxConcurrent,
		navigationTimeoutMs,
		actionTimeoutMs,
		retryMax,
		retryBackoffMs,
		discoveryChannels: filteredChannels.length > 0 ? filteredChannels : ['stable'],
		headless,
		enabled,
		invalid,
		clamped,
	};
}
