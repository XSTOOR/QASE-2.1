/**
 * Mutation grouping (Phase 8.2).
 *
 * Batches of records that fall inside a time window AND share an ancestor
 * container become ONE UI update event. Records are never discarded — only
 * grouped; every group keeps its full member list.
 */

export const DEFAULT_GROUPING_OPTIONS = Object.freeze({
	/** Records within this many ms belong to the same candidate group. */
	windowMs: 150,
	/** Same element within this window still merges (element churn). */
	elementWindowMs: 300,
	/** Max records per group before the group is labeled a storm. */
	stormThreshold: 200,
});

/** Group kind heuristics from the grouped record set. */
function inferGroupKind(records) {
	const types = new Set(records.map(r => r.mutationType));
	if (types.size === 1 && types.has('attribute')) {
		const names = new Set(records.map(r => r.attributeName).filter(Boolean));
		if ([...names].every(n => n === 'class')) return 'attribute-toggle';
		return 'attribute-update';
	}
	if (types.has('added') && types.has('removed') && records.length >= 3) return 'component-render';
	if (types.has('added') && !types.has('removed')) return 'content-update';
	if (types.has('removed') && !types.has('added')) return 'content-removal';
	if (types.has('characterData')) return 'text-update';
	return 'dom-update';
}

/**
 * The container of a mutation record: the element the change happened TO
 * (the target — e.g. the list a node was appended to). Falls back to the
 * target's parent fingerprint when the target itself has none.
 */
function containerOf(record) {
	return record?.target?.fingerprint || record?.target?.parent?.fingerprint || null;
}

/** The shared ancestor descriptor across records (their common container). */
function sharedContainer(records) {
	const containers = records.map(containerOf).filter(Boolean);
	if (!containers.length) return null;
	const first = containers[0];
	return containers.every(c => c === first) ? first : null;
}

/**
 * Groups records into UI update events. Records arrive in document/batch
 * order; the algorithm walks a sliding window: a new record joins the current
 * group when its timestamp is within windowMs of the group's last record and
 * it shares the group's container (or either side has no container).
 */
export function groupMutations(records, { windowMs = 150, elementWindowMs = 300, stormThreshold = 200 } = DEFAULT_GROUPING_OPTIONS) {
	if (!Array.isArray(records) || records.length === 0) return [];
	const sorted = [...records].sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0));
	const groups = [];
	let current = null;

	const startNewGroup = (record) => {
		current = {
			groupId: `grp-${groups.length + 1}`,
			startedAt: record.timestamp ?? null,
			endedAt: record.timestamp ?? null,
			container: sharedContainer([record]),
			records: [record],
			memberCount: 1,
		};
		groups.push(current);
	};

	for (const record of sorted) {
		if (!current) { startNewGroup(record); continue; }
		const withinWindow = current.endedAt !== null && record.timestamp !== null
			&& (record.timestamp - current.endedAt) <= windowMs;
		const recordContainer = sharedContainer([record]);
		const sameContainer = containersMatch(current.container, recordContainer);
		const sameElement = record.target?.fingerprint && current.records[0]?.target?.fingerprint === record.target?.fingerprint;
		const elementChurn = current.endedAt !== null && record.timestamp !== null
			&& (record.timestamp - current.endedAt) <= elementWindowMs;
		if ((withinWindow && sameContainer) || (sameElement && elementChurn)) {
			current.records.push(record);
			current.memberCount += 1;
			current.endedAt = record.timestamp ?? current.endedAt;
			if (recordContainer) current.container = containersMatch(current.container, recordContainer) ? current.container : null;
		} else {
			startNewGroup(record);
		}
	}

	return groups.map(group => ({
		groupId: group.groupId,
		startedAt: group.startedAt,
		endedAt: group.endedAt,
		container: group.container,
		kind: inferGroupKind(group.records),
		memberCount: group.memberCount,
		isStorm: group.memberCount >= stormThreshold,
		records: group.records,
	}));
}

function containersMatch(a, b) {
	if (a === null && b === null) return true; // both unknown → treat as matching (time window alone governs)
	if (a === null || b === null) return false;
	return a === b;
}
