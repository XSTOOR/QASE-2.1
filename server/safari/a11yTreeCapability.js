/**
 * Safari DOM Intelligence Engine — Phase 07 · accessibility-tree capability
 * assessment (ticket #23885, prompt §2.12 + §12 rules).
 *
 * Prompt rule: "accessibility tree inspection only where supported by the
 * Safari automation interface — never claim tree inspection via DOM APIs
 * alone; DOM-based analysis as fallback with documented limitations."
 *
 * Safari WebDriver reality: the W3C WebDriver protocol exposes NO
 * accessibility-tree domain. Chrome's tree access comes from CDP
 * (Accessibility.getFullAXTree), which is Chromium-only and explicitly out
 * of scope for Safari. safaridriver has no equivalent command.
 *
 * Therefore the capability assessment is HONEST: tree inspection is
 * 'not_supported' in Safari automation; the DOM-based static analyses
 * (semantic/ARIA/name checks) are the documented fallback, and their
 * findings never carry an 'accessibility tree' source.
 *
 * Capability probe design: if a future WebDriver build or the macOS endpoint
 * adds a tree surface, assessTreeCapability can be extended — the current
 * contract returns an immutable capability record with the exact
 * limitations, so reports can state them verbatim.
 */
import { safariResult } from './errors.js';

/** Capability record (frozen — this is a documented engine contract). */
export const SAFARI_TREE_CAPABILITY = Object.freeze({
	capability: 'accessibility-tree-inspection',
	support: 'not_supported',
	verifiedAgainst: 'W3C WebDriver protocol (no accessibility domain); safaridriver command set',
	reason: 'Safari WebDriver exposes no accessibility-tree API. The W3C WebDriver protocol has no accessibility domain, and CDP tree access is Chromium-only. QASE does not claim DOM-based analysis as tree inspection.',
	fallback: 'DOM-based structural analysis (semantic HTML, ARIA, accessible-name computation) with documented limitations: it observes the DOM contract, not the AX tree the browser exposes to assistive technology.',
	fallbackLimitations: [
		'Virtual cursor / screen-reader reading order cannot be observed',
		'AX-node properties computed by WebKit (live region politeness state, accessible description derivation) are approximated from DOM attributes',
		'Cross-origin iframe AX subtrees are restricted by the same-origin policy, same as DOM access'
	]
});

/**
 * Assess tree-inspection capability for a session/facade. Currently a
 * constant verdict (honest: no Safari automation surface exists to probe);
 * the facade/driver parameters keep the signature future-proof for the day
 * a real surface appears — the assessment would then run a real probe and
 * would still never fabricate tree data.
 */
export function assessTreeCapability({ driver = null, facade = null } = {}) {
	// No probe command exists in the W3C protocol or safaridriver; the
	// capability verdict is protocol-derived, not session-derived. A null
	// driver (endpoint down) changes NOTHING: 'not_supported' is the truth
	// about the protocol, independent of connectivity.
	return SAFARI_TREE_CAPABILITY;
}

/**
 * The honest fallback declaration for reports: exactly what the DOM-based
 * analysis is and is not. Used by the orchestrator so every report carries
 * this limitation verbatim (prompt §12: never claim tree inspection).
 */
export function treeCapabilityDeclaration() {
	return {
		...SAFARI_TREE_CAPABILITY,
		declaration: 'Accessibility findings in this report are derived from DOM-based analysis and (where a live session exists) real keyboard interactions and axe-core. They are NOT accessibility-tree inspections, and no tree inspection is claimed for Safari.'
	};
}
