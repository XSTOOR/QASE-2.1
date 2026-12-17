/**
 * DOM snapshot detail viewer (Phase 13 S6, #23585) — §2.10.
 *
 * Renders the payload of GET /api/sessions/:id/dom-snapshots/:snapshotId
 * as an expandable element hierarchy:
 *  - tags, ids, classes, attributes (redacted server-side already);
 *  - interactive-element highlighting (a, button, input, select, textarea,
 *    [onclick], [role=button], [contenteditable]);
 *  - open Shadow DOM boundaries and iframe documents per document/frame —
 *    CDP DOMSnapshot captures shadow roots as regular subtrees, so a shadow
 *    host's children render as the shadow tree with the host marked;
 *  - CSS (tracked computed properties) and bounds per element;
 *  - cross-origin/closed-shadow limits stated honestly, never shown as
 *    inspected.
 *
 * Pure rendering: data comes from the stored snapshot only — nothing is
 * fetched live, nothing invented.
 */

const INTERACTIVE_TAGS = new Set(['a', 'button', 'input', 'select', 'textarea', 'summary', 'details', 'option', 'label']);
const INTERACTIVE_ROLES = new Set(['button', 'link', 'checkbox', 'radio', 'menuitem', 'textbox', 'combobox', 'tab', 'switch']);
const MAX_TREE_NODES = 4000; // hard render bound — bigger trees show a note
const MAX_CHILDREN_SHOWN = 200;

export function isInteractiveElement(element) {
	if (!element) return false;
	const tag = String(element.nodeName ?? '').toLowerCase();
	if (INTERACTIVE_TAGS.has(tag)) return true;
	const role = String(element.attributes?.role ?? '').toLowerCase();
	if (INTERACTIVE_ROLES.has(role)) return true;
	if ('onclick' in (element.attributes ?? {})) return true;
	const editable = String(element.attributes?.contenteditable ?? '').toLowerCase();
	return editable === 'true';
}

/** Build a parentIndex → children map once per document. */
export function childrenIndex(elements) {
	const children = new Map();
	for (const element of elements ?? []) {
		const parent = element.parentIndex;
		if (parent === null || parent === undefined) continue;
		if (!children.has(parent)) children.set(parent, []);
		children.get(parent).push(element.nodeIndex);
	}
	return children;
}

function elementLabel(element) {
	const tag = String(element.nodeName ?? '?');
	const id = element.attributes?.id ? `#${element.attributes.id}` : '';
	const cls = element.attributes?.class
		? '.' + String(element.attributes.class).trim().split(/\s+/).slice(0, 3).join('.')
		: '';
	return `${tag}${id}${cls}`;
}

function attributeSummary(element, create) {
	const names = Object.keys(element.attributes ?? {});
	if (!names.length) return null;
	const skip = new Set(['id', 'class']);
	const parts = [];
	for (const name of names.slice(0, 8)) {
		if (skip.has(name)) continue;
		const value = String(element.attributes[name] ?? '');
		parts.push(`${name}="${value.slice(0, 60)}"`);
	}
	if (!parts.length) return null;
	return create('small', 'dom-snapshot-attrs', ' ' + parts.join(' '));
}

/**
 * Append the snapshot viewer into a card. `payload` is the decompressed
 * snapshot body ({ documents, strings, counts, … }); `create` is the
 * (tag, className, text) factory.
 */
export function appendDomSnapshotViewer(card, create, payload, { summary = null } = {}) {
	if (!payload || !Array.isArray(payload.documents)) return undefined;
	card.append(create('h3', '', 'DOM snapshot viewer'));

	const counts = payload.counts ?? {};
	const totalNodes = Number(payload.nodeCount ?? counts.discovered ?? 0);
	if (summary?.snapshotId) card.append(create('p', 'qe-notice', `Snapshot ${summary.snapshotId} · ${new Date(summary.capturedAt ?? Date.now()).toLocaleString()}`));
	card.append(create('p', 'qe-notice',
		`${Number(counts.elements ?? 0)} elements decoded from ${Number(counts.documents ?? payload.documents.length)} document(s) · ${totalNodes} nodes discovered${payload.limitHit ? ' · node limit hit — tree is partial' : ''}`));

	for (const document of payload.documents.slice(0, 12)) {
		const elements = Array.isArray(document.elements) ? document.elements : [];
		if (!elements.length) continue;
		const byIndex = new Map(elements.map(element => [element.nodeIndex, element]));
		const childMap = childrenIndex(elements);

		const frameLabel = document.frameId && document.frameId !== 'main' ? `frame ${String(document.frameId).slice(0, 12)}` : 'main document';
		const details = create('details', 'qe-details');
		details.append(create('summary', '', `${frameLabel} · ${document.title ? String(document.title).slice(0, 60) : 'no title'} · ${elements.length} elements`));

		// Iframe honesty: CDP reports frame documents; cross-origin content
		// shows up only as far as the engine captured it — we state the limit
		// rather than implying full inspection.
		if (document.frameId && document.frameId !== 'main') {
			details.append(create('p', 'qe-notice', 'Frame document — cross-origin frame contents may be limited by browser security; only captured elements render.'));
		}

		const roots = elements.filter(element => element.parentIndex === null || element.parentIndex === undefined || !byIndex.has(element.parentIndex));
		let rendered = 0;
		const truncated = { hit: false };

		const renderNode = (element, depth, parent) => {
			if (rendered >= MAX_TREE_NODES) { truncated.hit = true; return; }
			rendered++;
			const li = create('li', 'dom-snapshot-node');
			li.dataset.interactive = isInteractiveElement(element) ? 'true' : 'false';
			li.dataset.tag = String(element.nodeName ?? '').toLowerCase();
			if (element.attributes?.id) li.dataset.elementId = String(element.attributes.id).slice(0, 60);
			const isShadowHost = Boolean(element.attributes?.['shadow-root'] || element.attributes?.shadowrootmode);
			if (isShadowHost) li.dataset.shadowHost = 'true';

			const line = create('span', 'dom-snapshot-line');
			const label = create('code', 'dom-snapshot-tag', elementLabel(element));
			line.append(label);
			const attrs = attributeSummary(element, create);
			if (attrs) line.append(attrs);
			if (element.textValue) line.append(create('small', '', ` "${String(element.textValue).slice(0, 80)}"`));
			if (element.bounds) line.append(create('small', 'dom-snapshot-bounds', ` @${Math.round(element.bounds.width)}×${Math.round(element.bounds.height)}`));
			if (element.styles && Object.keys(element.styles).length) {
				const styleSummary = Object.entries(element.styles).slice(0, 4).map(([k, v]) => `${k}: ${v}`).join('; ');
				line.append(create('small', 'dom-snapshot-style', ` ${styleSummary.slice(0, 80)}`));
			}
			li.append(line);

			// A shadow host's direct element children render as the shadow tree.
			if (isShadowHost) {
				li.append(create('small', 'dom-snapshot-shadow', ' shadow host'));
			}
			const children = childMap.get(element.nodeIndex) ?? [];
			if (children.length) {
				if (isShadowHost) {
					li.append(create('small', 'dom-snapshot-shadow', ' open shadow root below'));
				}
				const childDetails = create('details', 'dom-snapshot-children');
				childDetails.append(create('summary', '', `${children.length} child${children.length === 1 ? '' : 'ren'}`));
				const list = create('ul', 'dom-snapshot-tree');
				for (const childIndex of children.slice(0, MAX_CHILDREN_SHOWN)) {
					const child = byIndex.get(childIndex);
					if (child) renderNode(child, depth + 1, list);
				}
				if (children.length > MAX_CHILDREN_SHOWN) {
					list.append(create('li', 'dom-snapshot-node', `… ${children.length - MAX_CHILDREN_SHOWN} more children not shown`));
				}
				childDetails.append(list);
				li.append(childDetails);
			}
			parent.append(li);
		};

		const tree = create('ul', 'dom-snapshot-tree');
		for (const root of roots.slice(0, MAX_CHILDREN_SHOWN)) renderNode(root, 0, tree);
		if (truncated.hit) tree.append(create('li', 'dom-snapshot-node', `… render limit (${MAX_TREE_NODES} nodes) reached — use the raw payload link for the full tree`));
		details.append(tree);
		card.append(details);
	}

	// Closed shadow DOM / cross-origin honesty note — always stated, never
	// implied to be inspected.
	card.append(create('p', 'qe-notice', 'Closed shadow roots and cross-origin frame contents are not inspectable by any engine — absent elements were never captured, never hidden.'));
	return card;
}
