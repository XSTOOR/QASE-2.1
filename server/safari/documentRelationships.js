/**
 * Safari DOM Intelligence Engine — Phase 04 · Unified document relationship
 * model (ticket #23656, §1 of 3).
 *
 * A unified, serializable hierarchy of documents (main + iframe docs) and
 * shadow roots: unique identifiers, parent-child links, kinds distinguished
 * (document / iframe-document / shadow-root), original DOM order preserved,
 * recursive traversal, circular-reference-proof serialization (seen-set +
 * depth cap), and consistent references across repeated inspections (ids
 * sourced from the frame registry + context registry).
 *
 * HONESTY: unit tests run against LABELED FAKES. Live Safari validation
 * deferred (deviation authorized 2026-12-08).
 */

export const DOCUMENT_KIND = Object.freeze({
	DOCUMENT: 'document',
	IFRAME_DOCUMENT: 'iframe-document',
	SHADOW_ROOT: 'shadow-root',
});

const MAX_NODES = 5000;
const MAX_DEPTH = 30;

/**
 * Builds the relationship model from inspection results.
 *
 * @param {object} input
 * @param {string} input.mainDocumentUrl
 * @param {object[]} [input.frameResults] frame inspection results (accessStatus, frameKey, frameId, parentFrameKey, documentUrl, elementCount)
 * @param {object[]} [input.shadowHosts] shadow host records (hostElementId, hostContextId, shadowContextId, nested)
 * @param {object[]} [input.records] flat element records (parentElementId chain)
 */
export function buildDocumentRelationships({
	mainDocumentUrl = null,
	frameResults = [],
	shadowHosts = [],
	records = []
} = {}) {
	const nodes = new Map();
	const dangling = [];

	function ensureNode(id, kind, attributes) {
		if (nodes.has(id)) return nodes.get(id);
		const node = {
			id, kind, ...attributes,
			parentId: null,
			children: []
		};
		nodes.set(id, node);
		return node;
	}

	function link(parentId, childId) {
		const parent = nodes.get(parentId);
		const child = nodes.get(childId);
		if (!parent) { dangling.push({ childId, missingParent: parentId }); return; }
		if (!child) { dangling.push({ childId: parentId, missingChild: childId }); return; }
		if (child.parentId !== null && child.parentId !== parentId) return; // first link wins, never re-linked
		child.parentId = parentId;
		if (!parent.children.includes(childId)) parent.children.push(childId);
	}

	// Main document.
	ensureNode('main-document', DOCUMENT_KIND.DOCUMENT, { documentUrl: mainDocumentUrl, label: 'Main Document' });

	// Frame documents (from frame results), keyed by frameKey → stable node id.
	const frameNodeIdByKey = new Map();
	for (const frame of frameResults) {
		const nodeId = `frame:${frame.frameKey}`;
		frameNodeIdByKey.set(frame.frameKey, nodeId);
		ensureNode(nodeId, DOCUMENT_KIND.IFRAME_DOCUMENT, {
			frameId: frame.frameId,
			frameKey: frame.frameKey,
			documentUrl: frame.documentUrl ?? null,
			accessStatus: frame.accessStatus,
			reason: frame.reason ?? null,
			elementCount: frame.elementCount ?? 0,
			label: `Frame ${frame.frameId}`
		});
		const parentKey = frame.parentFrameKey;
		const parentNodeId = parentKey ? (frameNodeIdByKey.get(parentKey) ?? `frame:${parentKey}`) : 'main-document';
		link(parentNodeId, nodeId);
	}

	// Shadow roots: one node per host, parent = the document/iframe node that
	// owns the host's context ('document' → main; 'document/frame0' → that frame).
	for (const host of shadowHosts) {
		const nodeId = `shadow:${host.shadowContextId}`;
		ensureNode(nodeId, DOCUMENT_KIND.SHADOW_ROOT, {
			hostElementId: host.hostElementId ?? null,
			shadowContextId: host.shadowContextId,
			nested: host.nested === true,
			elementCount: host.elementCount ?? 0,
			label: `Shadow Root ${host.shadowContextId}`
		});
		const ownerContext = String(host.hostContextId ?? 'document');
		let parentNodeId = 'main-document';
		const frameEntry = frameNodeIdByKey.get(ownerContext);
		if (frameEntry) parentNodeId = frameEntry;
		else {
			// Host context inside another frame chain ('document/frame0/…').
			const frameKeys = [...frameNodeIdByKey.keys()];
			const owningFrame = frameKeys.find(key => ownerContext.startsWith(`${key}/`));
			if (owningFrame) parentNodeId = frameNodeIdByKey.get(owningFrame);
		}
		link(parentNodeId, nodeId);
		// Nested shadow host (host inside another shadow root): parent is the
		// OUTER shadow node when hostContextId itself is a shadow chain.
		const parentShadowMatch = [...nodes.values()].find(node =>
			node.kind === DOCUMENT_KIND.SHADOW_ROOT && ownerContext.startsWith(`${node.shadowContextId}/`));
		if (parentShadowMatch) link(parentShadowMatch.id, nodeId);
	}

	// Bounding.
	const bounded = nodes.size > MAX_NODES;
	const serialized = serializeTree(nodes, bounded);

	return {
		rootId: 'main-document',
		nodes: serialized.nodes,
		nodeCount: serialized.nodes.length,
		truncated: bounded || serialized.depthCapped,
		danglingReferences: dangling.slice(0, 50),
	};
}

/**
 * Serialization: flat node list (stable order), each node carrying its
 * `childrenIds` (string ids) — no nested object copies, no cycles possible.
 * A seen-set + depth cap bound the walk; orphaned nodes (corrupt parent
 * links) are still serialized and flagged.
 */
function serializeTree(nodes, preTruncated) {
	const seen = new Set();
	let depthCapped = false;
	const nodesOut = [];

	function visit(nodeId, depth, parentId) {
		if (seen.has(nodeId)) return; // circular reference cut
		if (depth > MAX_DEPTH) { depthCapped = true; return; }
		const node = nodes.get(nodeId);
		if (!node) return;
		seen.add(nodeId);
		const childrenIds = node.children.filter(childId => {
			if (seen.has(childId)) return false;
			return nodes.has(childId);
		});
		nodesOut.push({
			id: node.id,
			kind: node.kind,
			label: node.label,
			parentId: node.parentId,
			childrenIds: [...childrenIds],
			documentUrl: node.documentUrl ?? null,
			frameId: node.frameId ?? null,
			frameKey: node.frameKey ?? null,
			accessStatus: node.accessStatus ?? null,
			reason: node.reason ?? null,
			elementCount: node.elementCount ?? null,
			hostElementId: node.hostElementId ?? null,
			shadowContextId: node.shadowContextId ?? null,
			nested: node.nested ?? null
		});
		for (const childId of childrenIds) visit(childId, depth + 1, node.id);
	}

	for (const node of nodes.values()) {
		if (node.parentId === null) visit(node.id, 0, null);
	}
	// Orphans: referenced children never visited (corrupt data) — serialized
	// honestly, flagged.
	for (const node of nodes.values()) {
		if (!seen.has(node.id)) {
			seen.add(node.id);
			nodesOut.push({
				id: node.id, kind: node.kind, label: node.label,
				parentId: node.parentId, childrenIds: [...node.children],
				documentUrl: node.documentUrl ?? null, frameId: node.frameId ?? null,
				frameKey: node.frameKey ?? null, accessStatus: node.accessStatus ?? null,
				reason: node.reason ?? null, elementCount: node.elementCount ?? null,
				hostElementId: node.hostElementId ?? null, shadowContextId: node.shadowContextId ?? null,
				nested: node.nested ?? null, orphaned: true
			});
		}
	}
	return { nodes: nodesOut, depthCapped };
}

/**
 * Text hierarchy view (the §2.9 expected-hierarchy shape, rendered as nested
 * lines) — used in reports and drawer rendering.
 */
export function renderRelationshipTree(model, { indent = '  ' } = {}) {
	const byId = new Map(model.nodes.map(node => [node.id, node]));
	const lines = [];
	const seen = new Set();

	function render(nodeId, depth) {
		if (seen.has(nodeId)) { lines.push(`${indent.repeat(depth)}↻ ${nodeId} (circular — cut)`); return; }
		seen.add(nodeId);
		const node = byId.get(nodeId);
		if (!node) return;
		const suffix = node.kind === DOCUMENT_KIND.IFRAME_DOCUMENT && node.accessStatus === 'cross-origin-restricted'
			? ' → Cross-Origin Boundary (Content Not Accessible)'
			: '';
		lines.push(`${indent.repeat(depth)}${node.label ?? node.id}${suffix}`);
		for (const childId of node.childrenIds ?? node.children ?? []) render(childId, depth + 1);
	}

	render(model.rootId, 0);
	return lines.join('\n');
}
