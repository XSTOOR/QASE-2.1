/**
 * P13-2 (#24990): Edge channel selection UI logic for the New QA Run dialog.
 *
 * Pure functions — DOM wiring lives in app.js. The rules:
 *  - The channel select is only offered when the run's engine is 'edge'.
 *  - Options come from the Edge capabilities channel discovery
 *    (GET /api/edge/capabilities → channels) — INSTALLED channels only
 *    (status AVAILABLE); NOT_INSTALLED channels are never offered.
 *  - 'Stable (default)' is the first option and the default selection; an
 *    explicitly unavailable stable still shows with an honest disabled note
 *    when Edge is installed via another channel? No — installed-only rule:
 *    a channel that is not installed is simply not selectable.
 *  - Absent capabilities (Edge layer disabled / fetch failed) → the select
 *    hides and the run posts no browserChannel (env default applies).
 */

export const EDGE_CHANNEL_LABELS = Object.freeze({
	stable: 'Stable (default)',
	beta: 'Beta',
	dev: 'Dev',
	canary: 'Canary'
});

export const EDGE_CHANNEL_OPTION_ORDER = Object.freeze(['stable', 'beta', 'dev', 'canary']);

/**
 * Build the option list from an Edge capabilities payload.
 *
 * @param {object|null|undefined} capabilities — GET /api/edge/capabilities response
 * @returns {{options: string[], unavailable: string[]}} installed channel NAMES in
 *   display order, plus the discovered-but-not-installed names (for the hint text)
 */
export function edgeChannelOptions(capabilities) {
	const channels = Array.isArray(capabilities?.channels) ? capabilities.channels : [];
	const installed = [];
	const unavailable = [];
	for (const name of EDGE_CHANNEL_OPTION_ORDER) {
		const row = channels.find(channel => channel?.channel === name || channel?.name === name);
		if (row?.status === 'AVAILABLE' || row?.available === true) installed.push(name);
		else if (row) unavailable.push(name);
	}
	// No discovery rows at all → nothing offered (env default applies).
	return { options: installed, unavailable };
}

/**
 * The channel value to send with the run request.
 *
 * @param {string|null|undefined} selected — the select's value (channel name)
 * @param {object} context — { engine, options } where options is edgeChannelOptions' result
 * @returns {string|undefined} channel NAME, or undefined when the run must not
 *   pin a channel (non-Edge engine, nothing selected, or stable default when
 *   discovery is unavailable — pinning 'stable' with no discovery evidence
 *   would fake knowledge the host may not have)
 */
export function browserChannelForRun(selected, { engine, options } = {}) {
	if (engine !== 'edge') return undefined;
	if (typeof selected !== 'string' || !selected) return undefined;
	if (selected === 'stable') {
		// Stable IS the env default (QASE_EDGE_CHANNEL default 'msedge');
		// pinning it adds nothing, so the request stays unpinned either way.
		return undefined;
	}
	if (!options?.options?.length) return undefined;
	return options.options.includes(selected) ? selected : undefined;
}

/**
 * Whether the channel select should be visible for this run.
 *
 * @param {object} context — { engine, fetchFailed } — hidden for non-Edge
 *   engines; for Edge, visible when at least one channel option exists OR the
 *   discovery failed (honest disabled state with retry) — never fabricated.
 */
export function edgeChannelSelectVisible({ engine, options, fetchFailed } = {}) {
	if (engine !== 'edge') return false;
	return Boolean(fetchFailed) || (options?.options?.length ?? 0) > 0;
}

/** Honest helper text under the select. */
export function edgeChannelHint({ options, fetchFailed } = {}) {
	if (fetchFailed) return 'Edge channels could not be checked. The run will use the server\'s default Edge channel.';
	const count = options?.options?.length ?? 0;
	if (!count) return 'No Edge channels were detected on this server. The run will use the server\'s default Edge channel.';
	const unavailable = options.unavailable ?? [];
	return unavailable.length
		? `${count} installed channel${count === 1 ? '' : 's'} available. Not installed: ${unavailable.join(', ')} — install a channel to test it.`
		: `${count} channel${count === 1 ? '' : 's'} installed on this server.`;
}
