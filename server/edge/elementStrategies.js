/**
 * Edge DOM Phase 08 · locator strategy vocabulary (ticket #24490).
 *
 * The REQUIRED priority ladder from the Phase 08 request (§ locator
 * service): accessible role+name → label → placeholder → stable test
 * ids → unique id → stable CSS → text → XPath (last resort). Order is
 * enforced when a definition offers several descriptors.
 */

/** All supported locator strategies (single source of truth). */
export const EDGE_LOCATOR_STRATEGIES = Object.freeze([
	'role',        // accessible role + accessible name (getByRole)
	'label',       // associated label (getByLabel)
	'placeholder', // placeholder text (getByPlaceholder)
	'test-id',     // data-testid / data-test / data-qa (stable test ids)
	'id',          // unique id attribute
	'css',         // authored/stable CSS selector
	'text',        // visible text (getByText)
	'xpath',       // XPath — LAST RESORT only
]);

/** Required priority order (ladder). */
export const EDGE_LOCATOR_LADDER = Object.freeze([
	'role',
	'label',
	'placeholder',
	'test-id',
	'id',
	'css',
	'text',
	'xpath',
]);

/** Result envelope for locator calls (honest, never a bare throw). */
export function locatorResult(status, extra = {}) {
	return { ok: status === 'resolved', status, ...extra };
}
