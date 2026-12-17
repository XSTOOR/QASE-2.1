/**
 * Scenario generation (Phase 7.1).
 *
 * One functional test scenario per (element, applicable interaction) pair —
 * derived from the element's ACTUAL DOM properties, never invented. Where
 * the expected outcome is not derivable from the DOM (most actions' real
 * effect), the scenario is marked requiresValidation: true and the oracle
 * layer (Phase 7.3) decides from observed evidence. No fabricated expected
 * results, no irrelevant test types.
 */

/** Per-type applicable scenario templates. `expected` null ⇒ requires validation from observation. */
const TEMPLATES = Object.freeze({
	button: [
		{ interaction: 'click', title: 'Click response', expected: null },
		{ interaction: 'enable-disable', title: 'Enable/disable conditions', expected: { kind: 'state', state: 'enabled' } },
		{ interaction: 'focus', title: 'Focusable and focus management', expected: { kind: 'state', state: 'focusable' } },
	],
	link: [
		{ interaction: 'click', title: 'Destination and navigation', expected: { kind: 'navigation', hrefAttribute: true } },
	],
	'link-button': [
		{ interaction: 'click', title: 'JS control response', expected: null },
	],
	'text-input': [
		{ interaction: 'type', title: 'Input acceptance', expected: { kind: 'value', accepted: true } },
		{ interaction: 'type-invalid', title: 'Invalid input rejection', expected: null },
		{ interaction: 'readonly-disabled', title: 'Readonly and disabled behavior', expected: null },
	],
	'password-input': [
		{ interaction: 'type', title: 'Input acceptance (synthetic password, never recorded)', expected: { kind: 'value', accepted: true } },
	],
	'search-field': [
		{ interaction: 'type', title: 'Search input acceptance', expected: { kind: 'value', accepted: true } },
		{ interaction: 'search-submit', title: 'Search results update', expected: null },
	],
	textarea: [
		{ interaction: 'type', title: 'Input acceptance', expected: { kind: 'value', accepted: true } },
	],
	select: [
		{ interaction: 'select', title: 'Option list and selection', expected: { kind: 'selection', changed: true } },
		{ interaction: 'default-selection', title: 'Default selection', expected: null },
	],
	checkbox: [
		{ interaction: 'check-uncheck', title: 'Check and uncheck', expected: { kind: 'state', toggles: true } },
	],
	radio: [
		{ interaction: 'radio-group', title: 'Group exclusive selection', expected: { kind: 'selection', exclusive: true } },
	],
	form: [
		{ interaction: 'validation', title: 'Required and format validation', expected: null },
	],
	tab: [
		{ interaction: 'content-switch', title: 'Tab panel switch', expected: null },
	],
	expandable: [
		{ interaction: 'open-close', title: 'Expand and collapse', expected: null },
	],
	'menu-item': [
		{ interaction: 'open-close', title: 'Menu open and close', expected: null },
	],
	menu: [
		{ interaction: 'open-close', title: 'Menu open and close', expected: null },
	],
	'dialog-control': [
		{ interaction: 'open-close', title: 'Dialog open and close', expected: null },
	],
	option: [
		{ interaction: 'select', title: 'Option selection', expected: null },
	],
	'custom-interactive': [
		{ interaction: 'click', title: 'Custom control response', expected: null },
	],
	'custom-input': [
		{ interaction: 'type', title: 'Custom input acceptance', expected: null },
	],
	'file-input': [
		{ interaction: 'readonly-disabled', title: 'File input presence and state', expected: null },
	],
	// Phase 08 B (#22635): navigation interaction scenarios. These are
	// PAGE-level (no per-element target): generated once per page when the
	// page-level features exist (history entries / a form to reload around).
	// They are emitted by generateNavigationScenarios(), not per element —
	// listed here only for documentation.
});

/**
 * Phase 08 B (#22635): page-level navigation interaction scenarios. Unlike
 * element templates these act on the PAGE (history back/forward, reload),
 * so they cannot be attached to an inventory element. Only emitted when the
 * page actually has something to navigate (a previous history entry —
 * `hasHistory`), otherwise they would be guaranteed no-ops and padding.
 */
export function generateNavigationScenarios({ hasHistory = false, hasForm = false } = {}) {
	const scenarios = [];
	if (hasHistory) {
		scenarios.push({
			scenarioId: `fs-nav-${scenarios.length + 1}`,
			elementId: '__page__',
			elementType: 'page',
			accessibleName: null,
			cssSelector: null,
			xpathSelector: null,
			frameId: 'main',
			pageUrl: null,
			interactionType: 'navigate-back-forward',
			title: 'Back/forward history navigation',
			expected: null,
			expectedSource: 'observation',
			requiresValidation: true,
			applicability: null,
			testCaseId: null,
			attributes: {},
			inputType: null,
			options: null,
			visibilityState: 'visible',
		});
	}
	if (hasForm) {
		scenarios.push({
			scenarioId: `fs-nav-${scenarios.length + 1}`,
			elementId: '__page__',
			elementType: 'page',
			accessibleName: null,
			cssSelector: null,
			xpathSelector: null,
			frameId: 'main',
			pageUrl: null,
			interactionType: 'navigate-reload',
			title: 'Page reload preserves state contract',
			expected: null,
			expectedSource: 'observation',
			requiresValidation: true,
			applicability: null,
			testCaseId: null,
			attributes: {},
			inputType: null,
			options: null,
			visibilityState: 'visible',
		});
	}
	return scenarios;
}

let scenarioSeq = 0;

/**
 * generateScenarios(inventory, { testCases }) → scenario list.
 * `testCases` (optional): approved QASE test cases / plan items that supply
 * trusted expected outcomes; matched by selector or accessible name. Only
 * an approved expectation may set expected with source 'test-case'.
 */
export function generateScenarios(inventory, { testCases = [] } = {}) {
	if (!Array.isArray(inventory)) {
		throw Object.assign(new Error('Scenario generation needs the interactive inventory array.'), { code: 'FUNCTIONAL_NO_INVENTORY' });
	}
	const cases = Array.isArray(testCases) ? testCases : [];
	// matchTestCase runs inside newScenario; the cases travel via this ref.
	const scenarios = [];
	for (const element of inventory) {
		const templates = TEMPLATES[element.elementType];
		if (!templates) {
			// Honest, not silent: element type with no interaction profile yet.
			scenarios.push(newScenario(element, { interaction: 'inventory-only', title: 'No applicable interaction', expected: null }, { reason: `No interaction template for ${element.elementType}.` }));
			continue;
		}
		for (const template of templates) {
			const applicable = applicableTo(element, template.interaction);
			if (!applicable.reasons.length) {
				scenarios.push(newScenario(element, template, { cases }));
				continue;
			}
			if (applicable.hard) {
				// Phase 08 D (#22637): hard-blocked scenarios are still
				// recorded as SKIPPED-with-reason steps (honest "blocked by
				// policy/element state", never silently dropped) — except the
				// pre-existing disabled/readonly hard cases which the engine
				// classifies through state scenarios.
				if (applicable.reasons.some(r => /external destination/.test(r))) {
					scenarios.push(newScenario(element, { ...template, interaction: 'blocked-external-navigation', title: 'External link destination (static validation only)', expected: null }, { applicability: applicable.reasons, cases }));
				}
				continue;
			}
			scenarios.push(newScenario(element, template, { applicability: applicable.reasons, cases }));
		}
	}
	return scenarios;
}

/**
 * Which reasons keep a scenario from being generated. `hard: true` reasons
 * mean the interaction is impossible for this element (disabled controls
 * still get state checks — that IS the test).
 */
function applicableTo(element, interaction) {
	const reasons = [];
	let hard = false;
	if (element.disabled && interaction === 'click' && element.elementType !== 'button') {
		// Disabled non-buttons are still click-tested (no-response is the point).
	} else if (element.disabled && ['type', 'type-invalid', 'select', 'check-uncheck', 'radio-group'].includes(interaction)) {
		reasons.push('control is disabled: interaction scenarios are not applicable, state is');
		hard = true;
	}
	if (element.readonly && ['type', 'type-invalid'].includes(interaction)) {
		reasons.push('control is readonly: typing is not applicable');
		hard = true;
	}
	if (element.elementType === 'link' && !element.attributes?.href) {
		// a bare <a>: link-button path already handled by functionalType.
	}
	// Phase 08 D (#22637): external-destination links are NEVER dispatched
	// to — the engine may not leave the authorized origin set (no
	// unapproved external navigation). The destination is validated
	// statically (S05) instead: the href is well-formed and recorded as
	// blocked-with-reason, which is honest — "not tested, by policy".
	if (element.elementType === 'link' && interaction === 'click') {
		const href = String(element.attributes?.href ?? '');
		if (/^https?:\/\//i.test(href) && !sameOriginAs(href, element.pageUrl)) {
			reasons.push(`external destination (${href.slice(0, 120)}): dispatch blocked by navigation authorization policy — validated statically instead`);
			hard = true;
		}
	}
	return { reasons, hard };
}

function sameOriginAs(href, pageUrl) {
	try {
		return new URL(href).origin === new URL(pageUrl).origin;
	} catch {
		return false;
	}
}

function newScenario(element, template, { reason, applicability, cases = [] } = {}) {
	scenarioSeq += 1;
	const approved = matchTestCase(element, cases);
	const expected = approved?.expected ?? template.expected ?? null;
	return {
		scenarioId: `fs-${scenarioSeq}`,
		elementId: element.elementId,
		elementType: element.elementType,
		accessibleName: element.accessibleName,
		cssSelector: element.cssSelector,
		xpathSelector: element.xpathSelector,
		frameId: element.frameId,
		pageUrl: element.pageUrl,
		interactionType: template.interaction,
		title: template.title,
		expected,
		expectedSource: approved ? 'test-case' : (template.expected ? 'dom-derived' : 'observation'),
		requiresValidation: expected === null || expected === undefined,
		applicability: reason ?? applicability ?? null,
		testCaseId: approved?.id ?? null,
		visibilityState: element.visibilityState,
		enabled: element.enabled,
		readonly: element.readonly,
		required: element.required,
		// Phase 08 A (#22634) FIX: carry the inventory descriptors' REAL
		// facts through, so the engine's consumer layer actually receives
		// them (previously dropped here, making constraint-aware testdata
		// and real-option selects unreachable end-to-end).
		attributes: element.attributes ?? {},
		inputType: element.inputType ?? element.attributes?.type ?? null,
		options: Array.isArray(element.options) ? element.options : null,
		checkedOrSelected: element.checkedOrSelected ?? null,
		shadowHostSelector: element.shadowHostSelector ?? null,
	};
}

/**
 * Matches an inventory element against the supplied test cases (Phase 10:
 * approved DOM-generated cases carry a domTarget anchor; classic cases
 * match by accessible name). Returns the matched case or null.
 */
function matchTestCase(element, cases) {
	for (const record of cases) {
		if (!record) continue;
		const target = record.domTarget;
		if (target?.cssSelector && target.cssSelector === (element.cssSelector ?? '')) return record;
		if (target?.accessibleName && target.tagName === element.tagName
			&& String(target.accessibleName).toLowerCase() === String(element.accessibleName ?? '').toLowerCase()) return record;
	}
	// Classic plan items: title/expected anchored to the accessible name.
	for (const record of cases) {
		if (!record?.title || record.domTarget) continue;
		if (element.accessibleName && record.title.toLowerCase().includes(String(element.accessibleName).toLowerCase())
			&& record.expected) {
			return record;
		}
	}
	return null;
}
