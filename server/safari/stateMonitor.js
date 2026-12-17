/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · interactive state
 * monitoring (ticket #23806).
 *
 * Emits state-change records in the comparison change-stream vocabulary from
 * snapshot records' interactive fields: enabled↔disabled, checkbox/radio
 * selection, input value (runtime property vs HTML attribute — they are
 * reported separately), dropdown selection, expanded/collapsed, modal/popup
 * visibility (role=dialog + visibility), element visibility state.
 *
 * Pure: operates on decoded snapshot records — no browser access, fully
 * unit-testable. Comparison-vocabulary change types come from
 * dom/compare.js CHANGE_TYPES ('state-change', 'visibility-change').
 */

const STATE_CHANGE_FIELDS = Object.freeze([
	'checked', 'selected', 'disabled', 'readonly', 'required', 'expanded', 'multiple',
]);

function interactiveKey(element) {
	return element.fingerprint?.primary ?? `${element.nodeName}[${element.nodeIndex}]`;
}

function stateOf(element) {
	const state = element.state ?? {};
	const out = {};
	for (const field of STATE_CHANGE_FIELDS) {
		if (state[field] !== undefined) out[field] = state[field] === true;
	}
	return out;
}

function modalVisibilityOf(element) {
	const role = element.role ?? element.attributes?.role ?? '';
	const dialog = role === 'dialog' || role === 'alertdialog' || element.nodeName === 'DIALOG';
	const visible = element.visibilityState === 'visible';
	return { dialog, visible, open: dialog ? visible : undefined };
}

/**
 * Diff the interactive state of two snapshots' records. Returns change
 * records: { changeType: 'state-change' | 'visibility-change', element
 * fingerprint reference, field, previousValue, newValue, kind (semantic
 * label), at }.
 */
export function diffInteractiveState(previous, current) {
	if (!previous || !current) return { status: 'failed', reason: 'state diff requires both snapshots', changes: [] };
	const changes = [];
	const previousByKey = new Map();
	for (const document of previous.documents ?? []) {
		for (const element of document.elements ?? []) previousByKey.set(`${document.frameId}|${interactiveKey(element)}`, element);
	}
	for (const document of current.documents ?? []) {
		for (const element of document.elements ?? []) {
			const key = `${document.frameId}|${interactiveKey(element)}`;
			const before = previousByKey.get(key);
			if (!before) continue; // added/removed elements are the comparator's job
			// 1. State field changes (checked/selected/disabled/…).
			const stateBefore = stateOf(before);
			const stateAfter = stateOf(element);
			for (const field of STATE_CHANGE_FIELDS) {
				if (stateBefore[field] !== undefined || stateAfter[field] !== undefined) {
					if (stateBefore[field] !== stateAfter[field]) {
						changes.push(makeChange('state-change', element, document.frameId, {
							field,
							previousValue: stateBefore[field] ?? null,
							newValue: stateAfter[field] ?? null,
							kind: semanticKindOf(field, stateAfter[field]),
						}));
					}
				}
			}
			// 2. Input value: runtime property vs attribute reported separately.
			const valueBefore = before.inputValue ?? null;
			const valueAfter = element.inputValue ?? null;
			if (valueBefore !== valueAfter) {
				changes.push(makeChange('state-change', element, document.frameId, {
					field: 'value',
					previousValue: valueBefore,
					newValue: valueAfter,
					kind: 'value-change (runtime property; the HTML attribute never updates)',
					attributeValue: element.valueAttribute ?? null,
				}));
			}
			// 3. Dropdown selection change (SELECT via childOptions/selected state).
			if (element.nodeName === 'SELECT' || before.nodeName === 'SELECT') {
				const selectionBefore = selectedValuesOf(before);
				const selectionAfter = selectedValuesOf(element);
				if (JSON.stringify(selectionBefore) !== JSON.stringify(selectionAfter)) {
					changes.push(makeChange('state-change', element, document.frameId, {
						field: 'selection',
						previousValue: selectionBefore,
						newValue: selectionAfter,
						kind: 'dropdown-selection-change',
					}));
				}
			}
			// 4. Modal/popup visibility.
			const modalBefore = modalVisibilityOf(before);
			const modalAfter = modalVisibilityOf(element);
			if (modalAfter.dialog && modalBefore.open !== modalAfter.open) {
				changes.push(makeChange('visibility-change', element, document.frameId, {
					field: 'modal-open',
					previousValue: modalBefore.open,
					newValue: modalAfter.open,
					kind: modalAfter.open ? 'modal-opened' : 'modal-closed',
				}));
			}
			// 5. Element visibility state.
			if (before.visibilityState !== element.visibilityState) {
				changes.push(makeChange('visibility-change', element, document.frameId, {
					field: 'visibilityState',
					previousValue: before.visibilityState,
					newValue: element.visibilityState,
					kind: 'visibility-change',
				}));
			}
		}
	}
	return { status: 'completed', changes };
}

function selectedValuesOf(element) {
	const options = element.childOptions ?? [];
	const selected = options.filter(option => option.selected === true).map(option => option.value);
	return selected.length ? selected : (element.inputValue ? [element.inputValue] : []);
}

function semanticKindOf(field, newValue) {
	switch (field) {
		case 'disabled': return newValue ? 'disabled' : 'enabled';
		case 'checked': return newValue ? 'checked' : 'unchecked';
		case 'selected': return newValue ? 'selected' : 'deselected';
		case 'expanded': return newValue ? 'expanded' : 'collapsed';
		default: return `${field}-change`;
	}
}

function makeChange(changeType, element, frameId, detail) {
	return Object.freeze({
		changeType,
		frameId,
		fingerprint: element.fingerprint ?? null,
		element: { nodeName: element.nodeName, tag: element.tagName, nodeIndex: element.nodeIndex },
		at: new Date().toISOString(),
		...detail,
	});
}

export { STATE_CHANGE_FIELDS, interactiveKey };
