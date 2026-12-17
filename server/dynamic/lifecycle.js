/**
 * Element lifecycle tracking (Phase 8.2).
 *
 * Derives lifecycle events from grouped mutation records and (when
 * available) DOM-state snapshots: created / removed / replaced / became-visible
 * / became-hidden / enabled / disabled / moved-parent / detached-during-test /
 * interactive-state-change.
 */

export const LIFECYCLE_EVENTS = Object.freeze([
	'created',
	'removed',
	'replaced',
	'became-visible',
	'became-hidden',
	'enabled',
	'disabled',
	'moved-parent',
	'detached-during-test',
	'interactive-state-change',
]);

const VISIBLE_HINTS = /hidden|visually-hidden|sr-only|collapse|fade-out/i;
const HIDDEN_CLASS_HINTS = /(^|\s)(hidden|is-hidden|collapsed|fade-out)(\s|$)/i;
const ENABLE_TOKENS = /(^|[\s_-])(disabled)([\s_-]|$)/i;

/**
 * Derives lifecycle events for one element from a mutation group.
 * `stateBefore`/`stateAfter` are optional DOM-state reads
 * ({ visible, enabled }) taken by the collector/orchestrator.
 */
export function deriveLifecycleEvent(group, { stateBefore = null, stateAfter = null, pageUrl = null, runId = null, testStepId = null, timestamp = null } = {}) {
	if (!group || !Array.isArray(group.records) || group.records.length === 0) return null;
	const records = group.records;
	const fingerprint = records[0]?.target?.fingerprint ?? records[0]?.changed?.fingerprint ?? null;
	const descriptor = records[0]?.target ?? records[0]?.changed ?? null;

	const events = [];
	const kinds = new Set(records.map(r => r.mutationType));
	const removedRecord = records.find(r => r.mutationType === 'removed');
	const addedRecord = records.find(r => r.mutationType === 'added');
	const attrRecords = records.filter(r => r.mutationType === 'attribute');

	// The core identity: an element that appears in `changed` (added or
	// removed child) is the element whose lifecycle we track.
	const element = removedRecord?.removed ?? addedRecord?.added ?? descriptor;

	const result = {
		runId,
		projectId: null,
		pageUrl,
		testStepId,
		timestamp: timestamp ?? records[0]?.timestamp ?? null,
		groupId: group.groupId,
		elementFingerprint: element?.fingerprint ?? fingerprint,
		element: element ? { ...element } : null,
		parentBefore: removedRecord?.target ?? null,
		parentAfter: addedRecord?.target ?? null,
		events,
	};

	// created / removed / replaced
	if (addedRecord && !removedRecord) {
		events.push({ type: 'created', evidence: addedRecord });
	} else if (removedRecord && !addedRecord) {
		// Distinguish removed-from-DOM vs hidden-via-CSS vs moved-parent.
		const classNameChange = attrRecords.find(r => r.attributeName === 'class');
		if (classNameChange && HIDDEN_CLASS_HINTS.test(String(classNameChange.currentValue ?? ''))) {
			events.push({ type: 'became-hidden', evidence: classNameChange });
		} else if (stateBefore?.visible === true && stateAfter?.visible === false) {
			events.push({ type: 'became-hidden', evidence: null, note: 'visibility state transition observed' });
		} else {
			events.push({ type: 'removed', evidence: removedRecord });
		}
	} else if (addedRecord && removedRecord && records.length >= 2) {
		const removedFingerprint = removedRecord.removed?.fingerprint;
		const addedFingerprint = addedRecord.added?.fingerprint;
		if (removedFingerprint && addedFingerprint && removedFingerprint === addedFingerprint) {
			events.push({ type: 'replaced', evidence: [removedRecord, addedRecord] });
		} else {
			// Same container, different content → a re-render; if the element
			// fingerprint matches a group member's target it's a move.
			const targetFingerprint = descriptor?.fingerprint;
			if (targetFingerprint && (removedFingerprint === targetFingerprint || addedFingerprint === targetFingerprint)) {
				events.push({ type: 'moved-parent', evidence: [removedRecord, addedRecord] });
			} else if (kinds.has('removed') && kinds.has('added')) {
				events.push({ type: 'replaced', evidence: [removedRecord, addedRecord], note: 'container content replaced' });
			}
		}
	}

	// Attribute-derived state transitions.
	for (const attr of attrRecords) {
		const name = String(attr.attributeName ?? '').toLowerCase();
		if (name === 'class') {
			const before = String(attr.oldValue ?? '');
			const after = String(attr.currentValue ?? '');
			if (!HIDDEN_CLASS_HINTS.test(before) && HIDDEN_CLASS_HINTS.test(after)) events.push({ type: 'became-hidden', evidence: attr });
			if (HIDDEN_CLASS_HINTS.test(before) && !HIDDEN_CLASS_HINTS.test(after)) events.push({ type: 'became-visible', evidence: attr });
			if (!ENABLE_TOKENS.test(before) && ENABLE_TOKENS.test(after)) events.push({ type: 'disabled', evidence: attr });
			if (ENABLE_TOKENS.test(before) && !ENABLE_TOKENS.test(after)) events.push({ type: 'enabled', evidence: attr });
			if (/hidden|visible|disabled|enabled/.test(String(attr.attributeName))) continue;
		} else if (name === 'disabled' || name === 'aria-disabled') {
			// For the boolean `disabled` attribute: null oldValue = the attribute
			// did not exist = enabled before. Values "true"/"disabled" = disabled.
			// An empty currentValue on a REMOVED attribute = enabled after.
			const isDisabledValue = (value, name) => value === 'true' || value === 'disabled' || (name === 'disabled' && value === '');
			const before = attr.oldValue === null || attr.oldValue === undefined ? null : String(attr.oldValue);
			let after = attr.currentValue === null || attr.currentValue === undefined ? null : String(attr.currentValue);
			if (after === null) {
				const present = attr.target?.attributes?.find(([n]) => n.toLowerCase() === name);
				// A present attribute with an empty string value still counts for
				// boolean attributes; a fully absent one means removal.
				after = present ? String(present[1]) : '';
			}
			const disabledBefore = before !== null && isDisabledValue(before, name);
			const disabledAfter = after !== null && isDisabledValue(after, name);
			if (!disabledBefore && disabledAfter) events.push({ type: 'disabled', evidence: attr });
			if (disabledBefore && !disabledAfter) events.push({ type: 'enabled', evidence: attr });
		} else if (name === 'hidden') {
			const before = String(attr.oldValue ?? '');
			const after = String(attr.currentValue ?? '');
			if (before === '' && after !== '') events.push({ type: 'became-hidden', evidence: attr });
			if (before !== '' && after === '') events.push({ type: 'became-visible', evidence: attr });
		} else if (name === 'aria-expanded' || name === 'aria-checked' || name === 'aria-selected' || name === 'aria-busy' || name === 'value') {
			events.push({ type: 'interactive-state-change', evidence: attr, property: name, previous: attr.oldValue ?? null, current: attr.currentValue ?? null });
		}
	}

	// Visibility state transitions from DOM-state reads.
	if (stateBefore && stateAfter) {
		if (stateBefore.visible === true && stateAfter.visible === false && !events.some(e => e.type === 'became-hidden')) {
			events.push({ type: 'became-hidden', evidence: null, note: 'state reads: visible → not visible' });
		}
		if (stateBefore.visible === false && stateAfter.visible === true && !events.some(e => e.type === 'became-visible')) {
			events.push({ type: 'became-visible', evidence: null, note: 'state reads: not visible → visible' });
		}
	}

	// detached-during-test: the element was the recorder's target and is
	// removed while a test step is active.
	if (removedRecord && testStepId && events.length === 1 && events[0].type === 'removed') {
		// keep 'removed' as the primary; detached-during-test is a refinement
		// the orchestrator marks when the interactive inventory referenced it.
	}

	if (events.length === 0) return null;
	return result;
}

/**
 * Batch derivation over grouped records. Returns lifecycle records for every
 * group that yields at least one lifecycle event.
 *
 * Phase 09 B (#22715): a post-pass correlates REMOVED and ADDED records of the
 * same element fingerprint across DIFFERENT groups within the correlation
 * window — a remove in group A followed by an add of the same fingerprint in
 * group B is the classic "moved between containers" (reparent / reorder)
 * signature that per-group derivation cannot see. The heuristic is labeled:
 * each move event carries heuristic: 'cross-group-fingerprint-pair' and both
 * evidence records.
 */
export function deriveLifecycleEvents(groups, context = {}) {
	const out = [];
	if (!Array.isArray(groups)) return out;
	for (const group of groups) {
		const record = deriveLifecycleEvent(group, context);
		if (record) out.push(record);
	}
	// Cross-group move correlation (Phase 09 B).
	const moveWindowMs = Number.isFinite(context?.moveWindowMs) ? context.moveWindowMs : 2000;
	const removals = new Map(); // fingerprint → { group, record, timestamp }
	for (const group of groups) {
		for (const record of group?.records ?? []) {
			if (record.mutationType !== 'removed') continue;
			// The removed/added node descriptor is mapped into `changed` by
			// toMutationRecord; `removed`/`added` are the raw recorder names.
			const fp = record.changed?.fingerprint ?? record.removed?.fingerprint ?? null;
			if (!fp) continue;
			if (!removals.has(fp)) removals.set(fp, { group, record, timestamp: record.timestamp ?? group.startedAt ?? null });
		}
	}
	const claimed = new Set(); // groups already paired — never double-derive
	for (const group of groups) {
		for (const record of group?.records ?? []) {
			if (record.mutationType !== 'added') continue;
			const fp = record.changed?.fingerprint ?? record.added?.fingerprint ?? null;
			if (!fp) continue;
			const removal = removals.get(fp);
			if (!removal) continue;
			if (removal.group === group) continue; // same group handled above
			if (claimed.has(group.groupId) || claimed.has(removal.group.groupId)) continue;
			const removeTs = removal.timestamp ?? 0;
			const addTs = record.timestamp ?? group.startedAt ?? 0;
			if (removeTs && addTs && addTs - removeTs > moveWindowMs) continue; // too far apart: not a move
			claimed.add(group.groupId);
			claimed.add(removal.group.groupId);
			out.push({
				runId: context.runId ?? null,
				projectId: null,
				pageUrl: context.pageUrl ?? null,
				testStepId: context.testStepId ?? null,
				timestamp: addTs || null,
				groupId: group.groupId,
				elementFingerprint: fp,
				element: record.changed ? { ...record.changed } : null,
				parentBefore: removal.record?.target ?? null,
				parentAfter: record?.target ?? null,
				events: [{
					type: 'moved-parent',
					heuristic: 'cross-group-fingerprint-pair',
					evidence: [removal.record, record],
				}],
			});
		}
	}
	return out;
}
