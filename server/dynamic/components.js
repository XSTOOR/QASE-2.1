/**
 * Dynamic component archetype registry and validation (Phase 8.5).
 *
 * Archetypes are DATA: detection patterns (role/aria/tag/class), an
 * appears-when trigger, an expected visible-within window, and a
 * closes-when trigger. Validation reuses the Phase 7 actor (authorized,
 * never force) and validates outcomes via observable evidence, never by
 * guessing handlers.
 */

export const COMPONENT_STATUSES = Object.freeze({
	VISIBLE_IN_TIME: 'visible-in-time',
	LATE: 'late',
	NEVER_APPEARED: 'never-appeared',
	CONTENT_MISSING: 'content-missing',
	NOT_INTERACTIVE: 'not-interactive',
	NEVER_CLOSED: 'never-closed',
	SKIPPED: 'skipped',
});

/** Default window for a component to become visible after its trigger. */
export const DEFAULT_VISIBLE_WITHIN_MS = 1500;

/**
 * The archetype registry. Each entry is plain data; `validatorKind` selects
 * which shared validation behavior runs. Interactive archetypes (menu,
 * dropdown, modal, tooltip, tab, search-suggestions, responsive-nav) get a
 * trigger actor; passive archetypes (notification, loading-indicator,
 * dynamic-form) only get observed.
 */
export const COMPONENT_ARCHETYPES = Object.freeze([
	{
		id: 'menu',
		label: 'Menu',
		validatorKind: 'opens',
		detect: {
			role: ['menu', 'menubar'],
			aria: { popup: 'menu' },
			pattern: /(^|[-_ ])(menu|nav-menu|primary-nav|main-nav)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'trigger-element', describedBy: 'aria-haspopup or aria-controls' },
		closes: { kind: 'escape-or-outside', description: 'Escape key, outside click, or trigger re-activation' },
	},
	{
		id: 'dropdown',
		label: 'Dropdown',
		validatorKind: 'opens',
		detect: {
			role: ['listbox', 'combobox'],
			aria: { expanded: '*' },
			pattern: /(^|[-_ ])(dropdown|select-list|options-list|combo(box)?)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'trigger-element', describedBy: 'aria-expanded or aria-controls' },
		closes: { kind: 'escape-or-selection', description: 'Escape key, selection, or trigger re-activation' },
	},
	{
		id: 'submenu',
		label: 'Submenu',
		validatorKind: 'opens',
		detect: {
			role: ['menuitem'],
			aria: { haspopup: 'menu' },
			pattern: /(^|[-_ ])(submenu|sub-menu|flyout|mega-menu)([-_ ]|$)/i,
		},
		trigger: { kind: 'hover-or-click', on: 'parent-item', describedBy: 'parent menuitem' },
		closes: { kind: 'pointer-leave-or-escape', description: 'Pointer leaving the subtree or Escape' },
	},
	{
		id: 'modal',
		label: 'Modal / dialog',
		validatorKind: 'opens',
		detect: {
			role: ['dialog', 'alertdialog'],
			pattern: /(^|[-_ ])(modal|dialog|popup|overlay|lightbox)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'trigger-element', describedBy: 'trigger button/link' },
		closes: { kind: 'escape-or-close', description: 'Escape key or explicit close control' },
	},
	{
		id: 'tooltip',
		label: 'Tooltip',
		validatorKind: 'opens',
		detect: {
			role: ['tooltip'],
			aria: { describedby: '*' },
			pattern: /(^|[-_ ])(tooltip|hint|tip)([-_ ]|$)/i,
		},
		trigger: { kind: 'hover', on: 'owner-element', describedBy: 'aria-describedby owner' },
		closes: { kind: 'pointer-leave', description: 'Pointer leaving the owner' },
	},
	{
		id: 'expandable-panel',
		label: 'Expandable panel (accordion/disclosure)',
		validatorKind: 'opens',
		detect: {
			role: ['region'],
			aria: { expanded: '*' },
			pattern: /(^|[-_ ])(accordion|accordion-panel|disclosure|collapsible|expander|details-panel)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'trigger-element', describedBy: 'aria-expanded control' },
		closes: { kind: 'trigger-activation', description: 'Trigger re-activation' },
	},
	{
		id: 'tab',
		label: 'Tab panel',
		validatorKind: 'opens',
		detect: {
			role: ['tablist', 'tab', 'tabpanel'],
			pattern: /(^|[-_ ])(tabs?|tab-list|tab-panel)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'tab', describedBy: 'a [role=tab] element' },
		closes: { kind: 'none', description: 'Tabs are persistent; only the active panel changes' },
	},
	{
		id: 'search-suggestions',
		label: 'Search suggestions / autocomplete',
		validatorKind: 'opens',
		detect: {
			role: ['listbox', 'combobox'],
			aria: { autocomplete: '*' },
			pattern: /(^|[-_ ])(autocomplete|suggestions?|combobox-results|search-results)([-_ ]|$)/i,
		},
		trigger: { kind: 'type', on: 'input', describedBy: 'aria-autocomplete input' },
		closes: { kind: 'escape-or-blur', description: 'Escape key or input blur' },
	},
	{
		id: 'notification',
		label: 'Notification / toast',
		validatorKind: 'passive',
		detect: {
			role: ['status', 'alert'],
			pattern: /(^|[-_ ])(toast|notification|snackbar|alert-banner|flash-message)([-_ ]|$)/i,
		},
		trigger: { kind: 'none', on: 'app-event', describedBy: 'appears after app actions — observed, never triggered' },
		closes: { kind: 'timeout-or-dismiss', description: 'Auto-dismiss timeout or dismiss control' },
	},
	{
		id: 'loading-indicator',
		label: 'Loading indicator',
		validatorKind: 'passive',
		detect: {
			aria: { busy: '*' },
			pattern: /(^|[-_ ])(loading|spinner|skeleton|busy|pending|progress)([-_ ]|$)/i,
		},
		trigger: { kind: 'none', on: 'app-event', describedBy: 'appears during data loading — observed, never triggered' },
		closes: { kind: 'data-arrival', description: 'Resolves when data arrives (8.5 network correlation)' },
	},
	{
		id: 'dynamic-form',
		label: 'Dynamic form',
		validatorKind: 'passive',
		detect: {
			role: ['form'],
			pattern: /(^|[-_ ])(dynamic-form|form-section|multi-step-form|wizard-step)([-_ ]|$)/i,
		},
		trigger: { kind: 'none', on: 'user-flow', describedBy: 'rendered/replaced by app logic — observed' },
		closes: { kind: 'submission', description: 'Replaced or confirmed on submission' },
	},
	{
		id: 'responsive-nav',
		label: 'Responsive navigation',
		validatorKind: 'opens',
		detect: {
			pattern: /(^|[-_ ])(mobile-nav|hamburger|nav-toggle|responsive-nav)([-_ ]|$)/i,
		},
		trigger: { kind: 'click', on: 'trigger-element', describedBy: 'hamburger/toggle button' },
		closes: { kind: 'trigger-activation-or-resize', description: 'Toggle re-activation or viewport resize' },
	},
].map(Object.freeze));

const ARCHETYPES_BY_ID = new Map(COMPONENT_ARCHETYPES.map(a => [a.id, a]));

export function getArchetype(id) {
	return ARCHETYPES_BY_ID.get(id) ?? null;
}

/**
 * Pure matcher: does an element descriptor match an archetype's detection?
 * A descriptor is the Phase 3/7 element shape: { tag, id, classes, role,
 * attributes, accessibleName, text }. Never touches the DOM.
 */
export function matchesArchetype(descriptor, archetype) {
	if (!descriptor || !archetype?.detect) return false;
	const d = archetype.detect;
	const role = String(descriptor.role ?? '').toLowerCase();
	if (Array.isArray(d.role) && d.role.length && d.role.includes(role)) return true;
	const attrs = new Map((descriptor.attributes ?? []).map(([name, value]) => [String(name).toLowerCase(), String(value ?? '')]));
	if (d.aria) {
		for (const [name, value] of Object.entries(d.aria)) {
			const attrValue = attrs.get(`aria-${name}`);
			if (attrValue !== undefined && (value === '*' || attrValue === String(value))) return true;
		}
	}
	if (d.pattern) {
		const candidates = [descriptor.id, ...(descriptor.classes ?? [])];
		if (role) candidates.push(role);
		if (descriptor.tag) candidates.push(String(descriptor.tag).toLowerCase());
		for (const candidate of candidates) {
			if (typeof candidate === 'string' && candidate && d.pattern.test(candidate)) return true;
		}
	}
	return false;
}

/**
 * Classifies elements against the registry. Returns per-archetype element
 * lists plus unmatched interactive elements (honest: not everything is a
 * known archetype). Pure.
 */
export function classifyComponents(elements, { archetypes = COMPONENT_ARCHETYPES } = {}) {
	const matches = [];
	const elementMatches = new Map();
	for (const element of Array.isArray(elements) ? elements : []) {
		let best = null;
		for (const archetype of archetypes) {
			if (matchesArchetype(element, archetype)) { best = archetype; break; }
		}
		if (!best) continue;
		const entry = { archetypeId: best.id, archetypeLabel: best.label, validatorKind: best.validatorKind, element };
		matches.push(entry);
		const key = element.fingerprint ?? `${element.tag}#${element.id}`;
		if (!elementMatches.has(key)) elementMatches.set(key, []);
		elementMatches.get(key).push(best.id);
	}
	const byArchetype = {};
	for (const archetype of archetypes) byArchetype[archetype.id] = [];
	for (const entry of matches) byArchetype[entry.archetypeId].push(entry.element);
	return {
		matches,
		byArchetype,
		matchedCount: matches.length,
		elementArchetypes: Object.fromEntries([...elementMatches].map(([key, ids]) => [key, ids])),
	};
}

/**
 * Validates ONE detected component against a trigger outcome.
 *
 * `outcome` is the observable result of the trigger attempt:
 * {
 *   appeared: boolean, appearedAtMs: number|null, triggerDispatched: boolean,
 *   triggerError: string|null, contentPresent: boolean|null,
 *   closed: boolean|null, closedAtMs: number|null
 * }
 * `limits`: { visibleWithinMs }.
 *
 * Returns an honest validation record — never inflates a late/absent
 * component to a pass, never invents a failure the evidence doesn't show.
 */
export function validateComponent({ archetype, element, outcome, limits = {}, context = {} }) {
	const visibleWithinMs = limits.visibleWithinMs ?? DEFAULT_VISIBLE_WITHIN_MS;
	if (!archetype || !outcome) return null;
	const record = {
		componentId: `cmp-${context.sequence ?? 0}`,
		archetypeId: archetype.id,
		archetypeLabel: archetype.label,
		validatorKind: archetype.validatorKind,
		elementFingerprint: element?.fingerprint ?? null,
		element: element ? { tag: element.tag, id: element.id, role: element.role, accessibleName: element.accessibleName ?? null, text: element.text ?? null } : null,
		runId: context.runId ?? null,
		projectId: context.projectId ?? null,
		pageUrl: context.pageUrl ?? null,
		testStepId: context.testStepId ?? null,
		status: null,
		visibleWithinMs,
		responseLatencyMs: null,
		reason: null,
		evidence: { ...outcome },
	};

	if (outcome.triggerDispatched === false) {
		record.status = COMPONENT_STATUSES.NOT_INTERACTIVE;
		record.reason = outcome.triggerError
			? `Trigger could not be performed: ${String(outcome.triggerError).slice(0, 200)}`
			: 'Trigger element not clickable/dispatchable.';
		return record;
	}
	if (outcome.appeared === false || outcome.appearedAtMs === null) {
		record.status = COMPONENT_STATUSES.NEVER_APPEARED;
		record.reason = `Component never appeared within ${visibleWithinMs}ms of the trigger.`;
		return record;
	}
	record.responseLatencyMs = outcome.appearedAtMs - (outcome.triggeredAtMs ?? outcome.appearedAtMs);
	if (outcome.contentPresent === false) {
		record.status = COMPONENT_STATUSES.CONTENT_MISSING;
		record.reason = 'Component appeared but contains no content.';
		return record;
	}
	if (record.responseLatencyMs > visibleWithinMs) {
		record.status = COMPONENT_STATUSES.LATE;
		record.reason = `Component appeared after ${record.responseLatencyMs}ms — beyond the expected ${visibleWithinMs}ms window.`;
		return record;
	}
	if (outcome.closed === false) {
		record.status = COMPONENT_STATUSES.NEVER_CLOSED;
		record.reason = 'Component opened within the window but did not close when its close trigger ran.';
		return record;
	}
	record.status = COMPONENT_STATUSES.VISIBLE_IN_TIME;
	record.reason = `Component appeared in ${record.responseLatencyMs}ms${outcome.closed === true ? ' and closed as designed' : ''}.`;
	return record;
}
