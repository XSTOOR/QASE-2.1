/**
 * Edge DOM Intelligence Engine — CDP domain probe catalogue
 * (PROMPT 00, ticket #24334).
 *
 * The domains Edge initialization-level capability detection probes via
 * enable-attempt. Mirrors the engine's CDP_DOMAINS vocabulary
 * (server/qa/cdp/domains.js) — the Edge-specific inspection areas the 14
 * phases will rely on. Capability detection is per-Edge-version: presence in
 * this catalogue claims nothing; only a successful enable attempt does.
 *
 * Dependency ordering matters for enable-attempt probing: CSS.enable
 * requires DOM.enable to be active on the same session. Probing runs in
 * order, DOM first, with CSS probed immediately after DOM so the dependency
 * is satisfied — matching the Chromium CDP protocol requirements the Edge
 * build inherits.
 */
export const EDGE_CDP_DOMAINS_TO_PROBE = Object.freeze([
	'DOM',
	'CSS',        // requires DOM enabled on the same session — probes directly after DOM
	'DOMSnapshot',
	'Runtime',
	'Page',
	'Network',
	'Log',
	'Accessibility',
	'Animation',
	'Overlay',
]);

/**
 * Ordered enable plan for probing: pairs of (domain, prerequisite domain).
 * A domain whose prerequisite failed is marked reason: 'prerequisite domain
 * not enabled' — honest, not a fake unsupported.
 */
export const EDGE_CDP_DOMAIN_PREREQUISITES = Object.freeze({
	CSS: 'DOM', // CSS.enable requires an active DOM agent
});
