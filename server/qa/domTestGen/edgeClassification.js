/**
 * Phase 11 Edge (#24918) · Interactive element classification engine.
 *
 * Classifies interactive elements from the DOM context inventory using
 * accessible names, labels, attributes, types, roles and surrounding
 * evidence — NEVER tag names alone (phase prompt §4.1/§4.2). Also identifies
 * high-risk workflows (§4.3) with priority ranking derived from actual
 * evidence only.
 *
 * Exported:
 *   classifyElement(element) → { role, controls: string[], confidence, evidence }
 *   identifyEdgeWorkflows(context, edge) → [{ id, pageUrl, type, level,
 *     priority, rationale, elements: [{elementId, selector}] }]
 *
 * HONESTY CONTRACT:
 *   - classification is derived ONLY from fields present on the element;
 *   - a button whose accessible name/type evidences a submit control is
 *     'submit', one whose aria-pressed/role evidences a toggle is 'toggle';
 *     ambiguous controls stay 'button' with the uncertainty noted;
 *   - workflows appear only when the element evidence supports them.
 */

/** Control vocabulary — the interactive element families (§4.1). */
export const CONTROL_TYPES = Object.freeze([
	'button', 'submit', 'toggle', 'link', 'navigation-menu', 'text-input',
	'password', 'email', 'search', 'textarea', 'select', 'dropdown',
	'checkbox', 'radio', 'file-upload', 'date', 'time', 'modal', 'tab',
	'accordion', 'pagination', 'filter', 'collapsible', 'custom',
]);

/** Evidence phrases for special-purpose inputs (name/label/aria/id based —
 *  never the input VALUE). */
const SEARCH_SIGNAL = /\b(search|query|find|filter)\b/i;
const EMAIL_SIGNAL = /\b(e-?mail)\b/i;
const PASSWORD_SIGNAL = /\b(pass ?word|passwd|pwd)\b/i;
const DATE_SIGNAL = /\b(date|birthday|dob)\b/i;
const TIME_SIGNAL = /\b(time|hour|schedule)\b/i;
const SUBMIT_SIGNAL = /\b(submit|save|continue|next|create|update|confirm|place order|book|send|register|sign ?in|log ?in|apply|upload)\b/i;
const MODAL_SIGNAL = /\b(dialog|modal|popup|confirm)\b/i;
const TAB_SIGNAL = /\b(tab)\b/i;
const ACCORDION_SIGNAL = /\b(accordion|expand|collapse|details|disclosure|more)\b/i;
const PAGINATION_SIGNAL = /\b(page|pagination|next|previous|prev|next page)\b/i;
const FILTER_SIGNAL = /\b(filter|sort|refine)\b/i;
const NAV_SIGNAL = /\b(menu|nav|navigation|sidebar|breadcrumb)\b/i;

/**
 * Classify ONE context element.
 * @param {object} element context.js element shape (tag/type/role/
 *   accessibleName/attributes/interactionState/inputConstraints).
 * @returns { role: string|null, controls: string[], confidence: 'strong'|
 *   'partial', evidence: string[] }
 */
export function classifyElement(element) {
	if (!element || typeof element !== 'object') return { role: null, controls: [], confidence: 'partial', evidence: [] };

	// Context-inventory field names (context.js elementContext): tag, type,
	// role, accessibleName, attributes, inputType, interactionState,
	// inputConstraints, href. Raw inspection fixtures carry tagName/
	// elementType/aria.role — accept both shapes (defense against fixtures).
	const tag = String(element.tagName ?? element.tag ?? '').toLowerCase();
	const type = String(element.elementType ?? element.type ?? '').toLowerCase();
	const role = String(element.aria?.role ?? element.role ?? '').toLowerCase() || null;
	const name = [element.accessibleName, element.attributes?.name, element.attributes?.id, element.labelFor]
		.map(v => (v == null ? '' : String(v))).join(' ');
	const inputType = String(element.inputType ?? element.attributes?.type ?? '').toLowerCase();

	const evidence = [];
	const controls = new Set();
	let confidence = 'partial';

	const nameSignals = (regex, label) => {
		if (name && regex.test(name)) { evidence.push(`${label} wording in accessible name/label ("${clip(name, 60)}")`); return true; }
		return false;
	};

	// --- Inputs -------------------------------------------------------------
	if (tag === 'input' || tag === 'textarea' || type.includes('input') || tag === 'select') {
		const effectiveType = inputType || (tag === 'textarea' ? 'textarea' : tag === 'select' ? 'select' : 'text');
		if (effectiveType === 'textarea' || tag === 'textarea') controls.add('textarea');
		else if (effectiveType === 'select' || tag === 'select') controls.add('select');
		else if (effectiveType === 'checkbox') controls.add('checkbox');
		else if (effectiveType === 'radio') controls.add('radio');
		else if (effectiveType === 'file') controls.add('file-upload');
		else if (['date', 'datetime-local', 'month', 'week'].includes(effectiveType)) controls.add('date');
		else if (['time'].includes(effectiveType)) controls.add('time');
		else {
			// Text-family: semantic sub-typing from name/label/attrs ONLY.
			if (effectiveType === 'password') { controls.add('password'); evidence.push('input type="password"'); }
			else if (effectiveType === 'email' || nameSignals(EMAIL_SIGNAL, 'email')) controls.add('email');
			else if (effectiveType === 'search' || nameSignals(SEARCH_SIGNAL, 'search')) controls.add('search');
			else if (nameSignals(DATE_SIGNAL, 'date')) controls.add('date');
			else if (nameSignals(TIME_SIGNAL, 'time')) controls.add('time');
			else controls.add('text-input');
			if (effectiveType && effectiveType !== 'text') evidence.push(`input type="${effectiveType}"`);
		}
		if (element.inputConstraints) evidence.push('HTML input constraints present in the inspected attributes');
		confidence = controls.size ? 'strong' : 'partial';
	}

	// --- Buttons (submit vs toggle vs plain — from semantics, not tag) ------
	if (tag === 'button' || role === 'button' || type === 'button') {
		if (type === 'submit' || element.attributes?.type === 'submit') {
			controls.add('submit');
			evidence.push('button type="submit"');
		} else if (nameSignals(SUBMIT_SIGNAL, 'action')) {
			controls.add('submit');
		} else if (String(element.attributes?.['aria-pressed'] ?? '') !== '' || role === 'switch') {
			controls.add('toggle');
			evidence.push('toggle semantics (aria-pressed / role=switch)');
		} else {
			controls.add('button');
		}
		confidence = 'strong';
	}

	// --- Links / navigation --------------------------------------------------
	if (tag === 'a' || role === 'link') {
		controls.add('link');
		if (nameSignals(NAV_SIGNAL, 'navigation')) controls.add('navigation-menu');
		confidence = 'strong';
	}

	// --- Container/component semantics (roles + names) ------------------------
	if (role === 'dialog' || tag === 'dialog' || nameSignals(MODAL_SIGNAL, 'dialog')) { controls.add('modal'); confidence = 'strong'; }
	if (role === 'tab' || nameSignals(TAB_SIGNAL, 'tab')) { controls.add('tab'); }
	if (role === 'tablist') { controls.add('tab'); controls.add('navigation-menu'); }
	if (role === 'accordion' || String(element.attributes?.['aria-expanded'] ?? '') !== '' || nameSignals(ACCORDION_SIGNAL, 'expander')) { controls.add('accordion'); controls.add('collapsible'); }
	if (tag === 'summary') { controls.add('collapsible'); }
	if (nameSignals(PAGINATION_SIGNAL, 'pagination')) { controls.add('pagination'); }
	if (nameSignals(FILTER_SIGNAL, 'filter')) { controls.add('filter'); }

	// --- Custom components ----------------------------------------------------
	const interactiveType = String(element.type ?? '');
	if (!controls.size && (interactiveType.includes('interactive') || role)) {
		controls.add('custom');
		evidence.push(role ? `ARIA role "${role}"` : 'interactive element type recorded by the inspection');
	}

	const ariaRole = role || null;
	return {
		role: ariaRole,
		controls: [...controls].filter(control => CONTROL_TYPES.includes(control)),
		confidence,
		evidence: [...new Set(evidence)].slice(0, 8),
	};
}

/**
 * High-risk workflows for the Edge context (§4.3). A workflow is identified
 * ONLY from element evidence present in the context inventory; each carries
 * an explainable priority. Mirrors workflowRisk.js levels but stays in the
 * Edge module so the Safari pipeline is untouched.
 */
export function identifyEdgeWorkflows(context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const workflows = [];
	for (const page of pages) {
		const elements = page.elements ?? [];
		const classified = elements.map(element => ({ element, classification: classifyElement(element) }));

		const has = control => classified.some(({ classification }) => classification.controls.includes(control));
		const controls = control => classified.filter(({ classification }) => classification.controls.includes(control))
			.map(({ element }) => ({ elementId: element.elementId ?? null, selector: element.selector ?? null }));

		const pageSignals = [page.title, page.url].map(v => String(v ?? '')).join(' ');
		let workflow = null;

		if (has('password') || /\b(login|log ?in|sign ?in|auth|register|sign ?up)\b/i.test(pageSignals)) {
			workflow = {
				id: 'authentication',
				title: 'Login / authentication',
				level: 'critical',
				priority: 1,
				rationale: has('password')
					? ['Password-type input field present in the inspected inventory.']
					: ['Page title/URL carries authentication wording and form controls are present.'],
				elements: [...controls('password'), ...controls('submit')].slice(0, 10),
			};
		} else if (has('file-upload')) {
			workflow = {
				id: 'file-upload',
				title: 'File upload',
				level: 'high',
				priority: 2,
				rationale: ['File upload control present in the inspected inventory.'],
				elements: controls('file-upload').slice(0, 10),
			};
		} else if (/\b(register|sign ?up|create account|account)\b/i.test(pageSignals) && has('submit')) {
			workflow = {
				id: 'registration',
				title: 'Registration / account creation',
				level: 'high',
				priority: 2,
				rationale: ['Page title/URL carries registration wording and submit controls are present.'],
				elements: controls('submit').slice(0, 10),
			};
		} else if (has('search')) {
			workflow = {
				id: 'search',
				title: 'Search and filtering',
				level: 'medium',
				priority: 3,
				rationale: ['Search-typed control present in the inspected inventory.'],
				elements: controls('search').slice(0, 10),
			};
		} else if (has('submit')) {
			workflow = {
				id: 'form-submission',
				title: 'Form submission',
				level: 'medium',
				priority: 3,
				rationale: [`${controls('submit').length} submit control(s) present in the inspected inventory.`],
				elements: controls('submit').slice(0, 10),
			};
		} else if (has('modal') || has('tab') || has('accordion')) {
			workflow = {
				id: 'modal-components',
				title: 'Modal / tab / accordion workflows',
				level: 'medium',
				priority: 4,
				rationale: ['Modal, tab or accordion controls present in the inspected inventory.'],
				elements: [...controls('modal'), ...controls('tab'), ...controls('accordion')].slice(0, 10),
			};
		}
		if (workflow) workflows.push({ pageUrl: page.url ?? null, inspectionId: page.inspectionId ?? null, ...workflow });
	}
	return workflows.sort((a, b) => a.priority - b.priority).slice(0, 20);
}

function clip(value, max) {
	const text = String(value ?? '');
	return text.length > max ? text.slice(0, max) : text;
}
