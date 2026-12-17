/**
 * P13-2 (#24990): browserChannel selection for Edge QA runs.
 *
 * Phase 13 lets a New QA Run choose the Microsoft Edge release channel
 * (stable/beta/dev/canary) the run executes on. Validation lives here so the
 * route, both session stores, and the frontend share ONE normalization rule:
 *
 *  - The channel may arrive as a human name ('stable') or the Playwright
 *    channel id ('msedge'); both normalize to the NAME.
 *  - A channel is only legal for engine 'edge' — anything else is refused
 *    honestly at admission (before a session exists), never silently dropped.
 *  - Absent channel on an Edge run means "env default applies"
 *    (QASE_EDGE_CHANNEL, default msedge) — the run is not channel-pinned.
 *  - No invented channels: unknown values are rejected.
 *
 * The Edge channel vocabulary is the server-side one
 * (server/edge/channels.js EDGE_CHANNEL_IDS/EDGE_CHANNEL_NAMES) re-declared
 * here as a frozen mirror to keep this module launcher-free (same convention
 * as runRepository.js's runEngine allowlist).
 */

export const EDGE_RUN_CHANNEL_NAMES = Object.freeze(['stable', 'beta', 'dev', 'canary']);

/** Playwright channel id → human channel name (mirror of EDGE_CHANNEL_IDS). */
export const EDGE_RUN_CHANNEL_IDS = Object.freeze({
	msedge: 'stable',
	'msedge-beta': 'beta',
	'msedge-dev': 'dev',
	'msedge-canary': 'canary',
});

/**
 * Normalize a run's browserChannel selection.
 *
 * @param {string|undefined|null} raw — the requested channel (name or id)
 * @param {{engine?: string}} context — the run's engine
 * @returns {string|undefined} normalized channel NAME, or undefined when the
 *   run is not channel-pinned (env default applies)
 * @throws {TypeError} on an unknown channel or a channel for a non-Edge engine
 */
export function normalizeBrowserChannelSelection(raw, { engine } = {}) {
	const isEdge = engine === 'edge';
	if (raw === undefined || raw === null || raw === '') {
		// Not pinned: Edge runs fall back to QASE_EDGE_CHANNEL server-side;
		// other engines simply have no channel concept.
		return undefined;
	}
	if (typeof raw !== 'string') {
		throw new TypeError('Run creation received an invalid browser channel selection.');
	}
	const name = EDGE_RUN_CHANNEL_NAMES.includes(raw) ? raw : EDGE_RUN_CHANNEL_IDS[raw];
	if (!name) {
		throw new TypeError(`Run creation received an unknown Edge channel "${raw}". Choose stable, beta, dev, or canary.`);
	}
	if (!isEdge) {
		throw new TypeError(`A browser channel is only supported for Microsoft Edge runs (engine "edge"), not "${engine ?? 'chromium'}".`);
	}
	return name;
}
