/**
 * DOM Snapshot & Change Detection Engine (Phase 05.6): workspace card for
 * the QA run view — snapshot history timeline and readable before/after
 * diff summaries. Read-only view over the Phase 05.5 REST surface
 * (GET /api/sessions/:id/dom-snapshots and /dom-diffs).
 *
 * Honest reporting rules (Phase 05 contract):
 *   - ambiguous matches are shown as ambiguous, never as confirmed changes
 *   - unchanged/matched counts are shown next to change counts
 *   - no data → "no snapshots stored" state, never a fabricated timeline
 */
const CHECKPOINT_LABELS = Object.freeze({
	initial: 'Initial page load',
	readiness: 'After readiness',
	'before-action': 'Before interaction',
	'after-action': 'After interaction',
	'after-navigation': 'After navigation',
	'form-submit': 'After form submission',
	'dynamic-wait': 'After dynamic content wait',
	'spa-route': 'After SPA route change',
	checkpoint: 'Explicit checkpoint',
	'end-of-run': 'End of test',
});

export function snapshotTimelineLabel(checkpoint) {
	return CHECKPOINT_LABELS[checkpoint] ?? 'Snapshot';
}

function bytesLabel(size) {
	if (!Number.isFinite(Number(size))) return '';
	const value = Number(size);
	if (value < 1024) return `${value} B`;
	if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
	return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * One line per snapshot entry: "#N · checkpoint · status · size".
 */
export function domSnapshotSummaryLines(snapshot) {
	const parts = [
		`#${snapshot.sequenceNumber ?? '?'}`,
		snapshot.testStep ?? snapshotTimelineLabel(snapshot.checkpoint),
	];
	if (snapshot.snapshotStatus && snapshot.snapshotStatus !== 'completed') parts.push(snapshot.snapshotStatus);
	const size = bytesLabel(snapshot.byteSize);
	if (size) parts.push(size);
	return [parts.join(' · ')];
}

/**
 * Readable diff lines: total, per-category counts, classification counts,
 * ambiguity and unchanged counts — every number the report actually holds.
 */
export function domDiffSummaryLines(diff) {
	const counts = diff?.changeCounts ?? {};
	const lines = [];
	const total = Number(counts.total ?? 0);
	lines.push(`${total} change${total === 1 ? '' : 's'} detected`);
	const categoryLabels = [
		['added', 'added'],
		['removed', 'removed'],
		['modified', 'modified'],
		['text-change', 'text changes'],
		['attribute-change', 'attribute changes'],
		['class-change', 'class changes'],
		['state-change', 'state changes'],
		['computed-style-change', 'style changes'],
		['visibility-change', 'visibility changes'],
		['dimension-position-change', 'position changes'],
		['parent-child-change', 'hierarchy changes'],
		['frame-membership-change', 'frame changes'],
	];
	const categoryParts = [];
	for (const [key, label] of categoryLabels) {
		const value = Number(counts[key] ?? 0);
		if (value > 0) categoryParts.push(`${label} ${value}`);
	}
	if (categoryParts.length) lines.push(categoryParts.join(', '));
	const classificationCounts = diff?.classificationCounts ?? {};
	const classParts = [];
	for (const key of ['expected', 'unexpected', 'informational', 'uncertain']) {
		const value = Number(classificationCounts[key] ?? 0);
		if (value > 0) classParts.push(`${value} ${key}`);
	}
	if (classParts.length) lines.push(classParts.join(', '));
	const ambiguous = Number(counts.ambiguousMatch ?? counts.ambiguous ?? diff?.ambiguousMatchCount ?? 0);
	if (ambiguous > 0) lines.push(`${ambiguous} ambiguous match${ambiguous === 1 ? '' : 'es'}: a reliable element match could not be established.`);
	const unchanged = Number(counts.unchanged ?? diff?.unchangedElementCount ?? 0);
	if (unchanged > 0) lines.push(`${unchanged} matched element${unchanged === 1 ? '' : 's'} unchanged.`);
	return lines;
}

/**
 * Renders the snapshot history card into the QA evidence workspace.
 * Returns undefined (and renders nothing) when there is no snapshot data —
 * the card is purely additive to the existing workspace.
 *
 * @param {Element} card - the card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {object|null} data - { snapshots, diffs } from the REST routes
 * @param {object} [context] - { sessionId } for fetch links
 */
export function appendDomSnapshotCard(card, create, data, { sessionId } = {}) {
	if (!data || (!data.snapshots?.length && !data.diffs?.length && !sessionId)) return undefined;
	card.append(create('h3', '', 'DOM snapshots'));
	const snapshots = data.snapshots ?? [];
	const diffs = data.diffs ?? [];
	if (!snapshots.length && !diffs.length) {
		card.append(create('p', 'qe-notice', 'No DOM snapshots were stored for this run.'));
		return card;
	}
	if (sessionId) {
		// Timeline: newest first (REST order), each entry linking to its payload.
		const timeline = create('ol', 'qe-list');
		for (const snapshot of snapshots.slice(0, 50)) {
			const item = create('li', 'qe-phase');
			const link = create('a', 'qe-link', snapshot.snapshotId);
			link.href = `/api/sessions/${encodeURIComponent(sessionId)}/dom-snapshots/${encodeURIComponent(snapshot.snapshotId)}`;
			link.target = '_blank';
			link.rel = 'noopener';
			item.append(link);
			for (const line of domSnapshotSummaryLines(snapshot)) item.append(create('span', '', ` · ${line}`));
			timeline.append(item);
		}
		if (snapshots.length) {
			card.append(create('p', '', `${snapshots.length} snapshot${snapshots.length === 1 ? '' : 's'} stored`), timeline);
		}
		// Diffs: before/after pairs with readable summaries.
		if (diffs.length) {
			const diffSection = create('details', 'qe-details');
			diffSection.append(create('summary', '', `DOM change diffs (${diffs.length})`));
			for (const diff of diffs.slice(0, 50)) {
				const entry = create('div', 'qe-finding');
				const pairId = `${diff.previousSnapshotId}..${diff.currentSnapshotId}`;
				const link = create('a', 'qe-link', `${diff.previousSnapshotId} → ${diff.currentSnapshotId}`);
				link.href = `/api/sessions/${encodeURIComponent(sessionId)}/dom-diffs/${encodeURIComponent(pairId)}`;
				link.target = '_blank';
				link.rel = 'noopener';
				const head = create('strong', '', '');
				head.append(link);
				entry.append(head);
				for (const line of domDiffSummaryLines(diff)) entry.append(create('p', '', line));
				diffSection.append(entry);
			}
			card.append(diffSection);
		}
	} else {
		// Data without a session id (tests / degraded fetch): text-only honest view.
		for (const snapshot of snapshots.slice(0, 50)) {
			card.append(create('p', '', domSnapshotSummaryLines(snapshot).join(' ')));
		}
		for (const diff of diffs.slice(0, 50)) {
			const head = create('p', '', `${diff.previousSnapshotId} → ${diff.currentSnapshotId}`);
			card.append(head);
			for (const line of domDiffSummaryLines(diff)) card.append(create('p', '', line));
		}
	}
	return card;
}
