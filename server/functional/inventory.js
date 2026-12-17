/**
 * Interactive element inventory (Phase 7.1).
 *
 * Pure, read-only: CONSUMES the Phase 3 `runDomInspection` element records
 * and keeps exactly the elements that are legitimately interactive — by
 * semantic HTML, ARIA role or control behavior — never by guessing that a
 * click handler makes a div a control (Requirement 1).
 */
import { classifyElement } from '../dom/classify.js';
import { valueMustBeRedacted } from '../dom/properties.js';

/**
 * Tags that are interactive by HTML semantics. A bare <a> with no href is a
 * JS control, not a navigation link — it stays interactive (it can act) but
 * is not classified as a navigation link (Phase 7 link testing sorts this
 * out; a non-href control is never "automatically broken").
 */
const INTERACTIVE_TAGS = new Set(['a', 'area', 'button', 'input', 'select', 'textarea', 'summary', 'option', 'label']);

/** ARIA roles that make an otherwise-generic element a real control. */
const INTERACTIVE_ROLES = new Set([
	'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
	'checkbox', 'radio', 'switch', 'tab', 'treeitem', 'menuitem',
	'menuitemcheckbox', 'menuitemradio', 'slider', 'spinbutton',
]);

/** Roles that expand/collapse or open a dialog (expandable/dialog-control). */
const EXPANDABLE_ROLES = new Set(['tab', 'treeitem', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'switch']);

/**
 * Fine-grained functional element type — the descriptor the scenario
 * generator switches on. Distinct from Phase 3's coarse elementType on
 * purpose: Phase 3 classifies the tree, Phase 7 classifies the INTERACTION.
 */
export function functionalType({ tagName = '', role = '', attributes = {} } = {}) {
	const tag = String(tagName).toLowerCase();
	const explicitRole = String(role || '').toLowerCase().trim();
	const type = String(attributes.type || '').toLowerCase();

	if (tag === 'input') {
		if (type === 'checkbox') return 'checkbox';
		if (type === 'radio') return 'radio';
		if (type === 'password') return 'password-input';
		if (type === 'search') return 'search-field';
		if (type === 'submit' || type === 'button' || type === 'reset' || type === 'image') return 'button';
		if (type === 'file') return 'file-input';
		if (type === 'hidden') return null; // never interactive, never a control
		return 'text-input';
	}
	if (tag === 'textarea') return 'textarea';
	if (tag === 'select') return 'select';
	if (tag === 'button') return 'button';
	if (tag === 'a') return attributes.href !== undefined ? 'link' : 'link-button';
	if (tag === 'area') return 'link';
	if (tag === 'summary') return 'expandable';
	if (tag === 'details') return 'expandable';
	if (tag === 'form') return 'form';
	if (tag === 'option') return 'option';
	if (explicitRole === 'tab') return 'tab';
	if (explicitRole === 'menu' || explicitRole === 'menubar') return 'menu';
	if (explicitRole === 'menuitem') return 'menu-item';
	if (explicitRole === 'dialog' || explicitRole === 'alertdialog') return 'dialog-control';
	if (explicitRole === 'checkbox' || explicitRole === 'switch') return 'checkbox';
	if (explicitRole === 'radio') return 'radio';
	if (explicitRole === 'menuitemradio') return 'radio';
	if (explicitRole === 'menuitemcheckbox') return 'checkbox';
	if (explicitRole === 'combobox' || explicitRole === 'listbox') return 'select';
	if (explicitRole === 'textbox' || explicitRole === 'searchbox') return tag === 'input' || tag === 'textarea' ? (explicitRole === 'searchbox' ? 'search-field' : 'text-input') : 'custom-input';
	if (explicitRole === 'button') return 'button';
	if (explicitRole === 'link') return 'link';
	if (explicitRole === 'option') return 'option';
	if (explicitRole === 'slider' || explicitRole === 'spinbutton') return 'custom-input';
	if (EXPANDABLE_ROLES.has(explicitRole)) return 'expandable';
	// Nothing above and no semantics → NOT a control. This is the whole point
	// of Requirement 1: an onclick div without semantics is not inventory.
	if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(explicitRole)) return 'custom-interactive';
	return null;
}

function confidenceOf(selectorReliability, elementType) {
	if (!selectorReliability) return 'low';
	if (selectorReliability.score === 'high') return 'high';
	if (selectorReliability.score === 'medium') return 'medium';
	// A low-reliability selector on a typed native control is still a typed
	// native control — the classification stands, the locator is the risk.
	if (selectorReliability.score === 'low') {
		if (selectorReliability.reason === 'invalid') return 'low';
		return 'medium';
	}
	return 'low';
}

/**
 * Builds the interactive inventory from a Phase 3 inspection payload.
 * Returns { inventory, excluded } — `excluded` records why non-interactive
 * elements were left out (honesty, never silent drops).
 */
export function buildInteractiveInventory(inspection, options = {}) {
	if (!inspection || typeof inspection !== 'object') {
		throw Object.assign(new Error('The functional inventory needs a Phase 3 inspection payload.'), { code: 'FUNCTIONAL_NO_INSPECTION' });
	}
	const elements = Array.isArray(inspection.elements) ? inspection.elements : [];
	const descriptorFor = options.descriptorFor ?? defaultDescriptorFor;
	const inventory = [];
	const excluded = [];
	for (const record of elements) {
		if (!record || typeof record !== 'object') continue;
		const attributes = record.attributes ?? {};
		const role = String(record.attributes?.role ?? record.aria?.role ?? '');
		const type = functionalType({ tagName: record.tagName, role, attributes });
		if (!type) {
			excluded.push({ elementId: record.elementId, tagName: record.tagName, reason: 'not-interactive (no control semantics)' });
			continue;
		}
		const descriptor = descriptorFor({ record, type });
		if (descriptor) inventory.push(descriptor);
		else excluded.push({ elementId: record.elementId, tagName: record.tagName, reason: 'descriptor-incomplete' });
	}
	return { inventory, excluded };
}

/** The full Requirement-1 descriptor, assembled from the Phase 3 record. */
export function defaultDescriptorFor({ record, type }) {
	if (!record.elementId || !record.tagName) return null;
	const attributes = record.attributes ?? {};
	const interactionState = record.interactionState ?? {};
	const sensitive = valueMustBeRedacted({ inputType: attributes.type, name: attributes.name, attributeName: 'value' });
	return {
		elementId: record.elementId,
		tagName: record.tagName,
		elementType: type,
		role: record.attributes?.role ?? record.aria?.role ?? null,
		accessibleName: record._accessibleName ?? record.aria?.label ?? null,
		cssSelector: record.cssSelector || null,
		xpathSelector: record.xpathSelector || null,
		parentElementId: record.parentElementId ?? null,
		childElementIds: record.childElementIds ?? [],
		pageUrl: record.pageUrl ?? null,
		frameId: record.frameId ?? 'main',
		shadowHostSelector: record.shadowHostSelector ?? null,
		visibilityState: record.visibilityState ?? 'visible',
		inViewport: record.inViewport ?? null,
		covered: record.covered ?? null,
		enabled: interactionState.enabled !== false,
		disabled: Boolean(interactionState.disabled),
		readonly: Boolean(interactionState.readonly),
		required: Boolean(interactionState.required),
		checkedOrSelected: interactionState.checked ?? interactionState.selected ?? null,
		confidence: confidenceOf(record.selectorReliability, type),
		// Sensitive values never enter the inventory (Phase 3 redaction preserved).
		value: sensitive ? null : (record.value ?? null),
		attributes: record.attributes ?? {},
		text: record.text ?? '',
		inputType: attributes.type ?? null,
		// Phase 08 A (#22634): carry <option> inventory for selects so the
		// engine can choose a REAL option value (never a guessed string).
		options: Array.isArray(record.options)
			? record.options.map(o => (typeof o === 'string' ? o : (o?.value ?? o?.label)))
				.filter(v => v !== undefined && v !== null && v !== '')
			: (record.tagName === 'select'
				? (Array.isArray(record.childOptions) ? record.childOptions
					.map(o => (typeof o === 'string' ? o : (o?.value ?? o?.label)))
					.filter(v => v !== undefined && v !== null && v !== '') : null)
				: null),
		raw: record,
	};
}

/** Count of elements whose locators are strong enough to act on. */
export function actionableCount(inventory) {
	return inventory.filter(element => element.cssSelector || element.xpathSelector || element.shadowHostSelector).length;
}
