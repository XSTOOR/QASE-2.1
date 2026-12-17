/**
 * Edge unified nested DOM hierarchy — Phase 04 (#24457).
 *
 * Composes the three Phase 04 services into ONE explicit hierarchy:
 *   - main document nodes (Phase 03 shared extraction core);
 *   - shadow hosts + open/nested shadow roots (shadowInspection #24453);
 *   - iframe elements + frame documents + nested frames (frameInspection
 *     #24454, reusing the shared enumeration core);
 *   - dynamic nodes / inaccessible boundaries (frameLifecycle #24455),
 *     marked INACCESSIBLE_CLOSED_SHADOW_ROOT / BLOCKED_BY_BROWSER_SECURITY.
 *
 * Node metadata adapts the existing QASE contracts: nodeId, parentNodeId,
 * frameId, documentId, shadowRootId, nodeType, tagName, attributes,
 * textContent, visibility, inspectionStatus, source, depth, children.
 * Partial inspection is clearly distinguished from complete inspection.
 */
import { runDomInspectionForEdge } from './domInspection.js';
import { inspectEdgeShadowDom, CLOSED_SHADOW_BOUNDARY_STATUS } from './shadowInspection.js';
import { inspectEdgeFrames, FRAME_INSPECTION_STATUS } from './frameInspection.js';

export const EDGE_UNIFIED_HIERARCHY_VERSION = '1.0.0';

const NODE_SOURCE = Object.freeze({
	MAIN_DOCUMENT: 'main-document',
	SHADOW_ROOT: 'shadow-root',
	FRAME_ELEMENT: 'frame-element',
	FRAME_DOCUMENT: 'frame-document',
	DYNAMIC: 'dynamic',
	INACCESSIBLE_BOUNDARY: 'inaccessible-boundary',
});

/**
 * Runs the unified Phase 04 hierarchy inspection on a live Edge page.
 *
 * @param {object} options
 * @param {object} options.page live Playwright page from an Edge session
 * @param {string} [options.sessionId]
 * @param {object} [options.cdp] optional CDP session (passed to shadow service)
 * @param {object} [options.limits] per-service limits
 * @returns {Promise<object>} unified hierarchy result
 */
export async function inspectEdgeUnifiedHierarchy(options = {}) {
	const { page, sessionId = null, cdp = null, limits = {} } = options;
	const startedAt = new Date().toISOString();
	const events = [];

	if (!page || typeof page.evaluate !== 'function') {
		return unifiedFailure('inspection_failed', 'The unified hierarchy needs a live Edge session page.');
	}

	// ── 1. Main document (Phase 03 core — shared extraction engine) ──
	const mainInspection = await runDomInspectionForEdge({ page, sessionId, limits });
	for (const ev of mainInspection.events ?? []) events.push({ scope: 'main', ...ev });

	// ── 2. Shadow DOM (open roots + closed boundaries) ──
	const shadowInspection = await inspectEdgeShadowDom({ page, cdp, sessionId, limits: limits.shadow });
	for (const ev of shadowInspection.events ?? []) events.push({ scope: 'shadow', ...ev });

	// ── 3. Frames (hierarchy + documents) ──
	const frameInspection = await inspectEdgeFrames({ page, sessionId, limits: limits.frames });
	for (const ev of frameInspection.events ?? []) events.push({ scope: 'frames', ...ev });

	// ── 4. Compose the unified tree ──
	const tree = composeUnifiedTree({ mainInspection, shadowInspection, frameInspection });

	const counts = {
		totalNodes: countNodes(tree),
		mainDocumentNodes: mainInspection.counts?.inspected ?? 0,
		shadowHosts: shadowInspection.counts?.shadowHosts ?? 0,
		shadowElements: shadowInspection.counts?.shadowElements ?? 0,
		closedShadowBoundaries: shadowInspection.counts?.closedBoundaries ?? 0,
		totalFrames: frameInspection.counts?.totalFrames ?? 0,
		inspectedFrames: frameInspection.counts?.inspected ?? 0,
		blockedFrames: frameInspection.counts?.blockedByBrowserSecurity ?? 0,
		frameElementTotal: frameInspection.counts?.elementTotal ?? 0,
		inaccessibleBoundaries: (shadowInspection.counts?.closedBoundaries ?? 0) + (frameInspection.counts?.blockedByBrowserSecurity ?? 0),
		partialScopes: countPartialScopes({ mainInspection, shadowInspection, frameInspection }),
	};

	const status = resolveUnifiedStatus({ mainInspection, shadowInspection, frameInspection });

	return {
		inspectionVersion: EDGE_UNIFIED_HIERARCHY_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId,
		startedAt,
		finishedAt: new Date().toISOString(),
		status,
		tree,
		counts,
		scopeStatuses: {
			main: mainInspection.status,
			shadow: shadowInspection.status,
			frames: frameInspection.status,
		},
		methodProvenance: {
			main: 'shared-dom-extraction-core',
			shadow: shadowInspection.methodProvenance,
			frames: 'playwright-frame-evaluate',
		},
		events,
	};
}

/** Composes the main tree + shadow subtrees + frame subtrees into one. */
function composeUnifiedTree({ mainInspection, shadowInspection, frameInspection }) {
	// Index the main document records by elementId for host/iframe linking.
	const byElementId = new Map((mainInspection.records ?? []).map(r => [r.elementId, r]));

	// ── shadow subtrees attach to their host nodes ──
	const shadowByHostSelector = new Map((shadowInspection.hosts ?? []).map(h => [h.hostSelector, h]));

	// ── frame elements attach to iframe nodes in the main records ──
	const framesByElementId = new Map();
	for (const frame of frameInspection.frames ?? []) {
		if (frame.frameElementId) framesByElementId.set(frame.frameElementId, frame);
	}

	// Build the main-document node tree first.
	const childrenOf = new Map();
	const roots = [];
	for (const record of mainInspection.records ?? []) {
		const parent = record.parentElementId;
		if (parent && byElementId.has(parent)) {
			childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), record]);
		} else {
			roots.push(record);
		}
	}

	const nodeOf = (record) => {
		const node = {
			nodeId: `main:${record.elementId}`,
			parentNodeId: record.parentElementId ? `main:${record.parentElementId}` : null,
			frameId: record.frameId ?? 'main',
			documentId: 'main-document',
			shadowRootId: null,
			nodeType: 'element',
			tagName: record.tagName,
			attributes: record.attributes ?? {},
			textContent: record.text ?? null,
			visibility: record.visibilityState ?? null,
			inspectionStatus: 'INSPECTED',
			source: NODE_SOURCE.MAIN_DOCUMENT,
			depth: record.depth ?? 0,
			children: (childrenOf.get(record.elementId) ?? []).map(nodeOf),
		};

		// Shadow host: attach the shadow subtree under this node.
		const hostSelector = hostSelectorForRecord(record);
		const host = hostSelector ? shadowByHostSelector.get(hostSelector) : null;
		if (host) {
			node.shadowRootId = host.hostId;
			node.hasOpenShadowRoot = true;
			node.children.push(shadowBoundaryNode(host));
		} else if (record.hasShadowRoot) {
			// The extraction flagged a shadow root but the shadow service did
			// not record a host for it — honest UNKNOWN boundary.
			node.hasOpenShadowRoot = true;
			node.children.push({
				nodeId: `${node.nodeId}:shadow-root:unknown`,
				parentNodeId: node.nodeId,
				shadowRootId: 'unknown',
				nodeType: 'shadow-root',
				inspectionStatus: 'UNKNOWN',
				source: NODE_SOURCE.INACCESSIBLE_BOUNDARY,
				depth: (record.depth ?? 0) + 1,
				children: [],
				note: 'The extraction flagged a shadow root here, but the shadow inspection did not record it. Its contents are unknown, not fabricated.',
			});
		}

		// Iframe element: attach the frame document subtree under this node.
		const frame = framesByElementId.get(record.elementId);
		if (frame) {
			node.frameReference = {
				frameId: frame.frameId,
				originClassification: frame.originClassification,
				sandboxed: frame.sandboxed,
			};
			node.children.push(frameDocumentNode(frame, node));
		}
		return node;
	};

	return roots.map(nodeOf);
}

function hostSelectorForRecord(record) {
	const id = record.attributes?.id;
	return id ? `#${id}` : null;
}

function shadowBoundaryNode(host) {
	return {
		nodeId: `shadow:${host.hostId}`,
		parentNodeId: null, // linked via the host node's children
		shadowRootId: host.hostId,
		frameId: 'main',
		documentId: 'main-document',
		nodeType: 'shadow-root',
		tagName: host.hostTag,
		inspectionStatus: host.status,
		source: NODE_SOURCE.SHADOW_ROOT,
		depth: (host.depth ?? 0) + 1,
		nested: Boolean(host.nested),
		methodProvenance: host.methodProvenance,
		children: [],
		note: host.nested
			? 'A nested shadow root; its children are reported by the shadow inspection service.'
			: 'An open shadow root; its contents are reported by the shadow inspection service.',
	};
}

function frameDocumentNode(frame, parentNode) {
	const base = {
		nodeId: `frame:${frame.frameId}`,
		parentNodeId: parentNode.nodeId,
		frameId: frame.frameId,
		documentId: `frame-document:${frame.frameId}`,
		shadowRootId: null,
		nodeType: 'frame-document',
		inspectionStatus: frame.status,
		source: NODE_SOURCE.FRAME_DOCUMENT,
		depth: 0,
		originClassification: frame.originClassification,
		sandboxed: frame.sandboxed,
		children: [],
	};
	// Accessible frames carry their element records as children.
	if (frame.elements?.length) {
		const frameChildrenOf = new Map();
		const frameById = new Map(frame.elements.map(e => [e.elementId, e]));
		const frameRoots = [];
		for (const e of frame.elements) {
			if (e.parentElementId && frameById.has(e.parentElementId)) {
				frameChildrenOf.set(e.parentElementId, [...(frameChildrenOf.get(e.parentElementId) ?? []), e]);
			} else {
				frameRoots.push(e);
			}
		}
		const frameNodeOf = (e) => ({
			nodeId: `frame:${frame.frameId}:${e.elementId}`,
			parentNodeId: e.parentElementId ? `frame:${frame.frameId}:${e.parentElementId}` : base.nodeId,
			frameId: frame.frameId,
			documentId: `frame-document:${frame.frameId}`,
			shadowRootId: null,
			nodeType: 'element',
			tagName: e.tagName,
			attributes: e.attributes ?? {},
			textContent: e.text ?? null,
			visibility: e.visibilityState ?? null,
			inspectionStatus: frame.status,
			source: NODE_SOURCE.FRAME_DOCUMENT,
			depth: (e.depth ?? 0) + 1,
			children: (frameChildrenOf.get(e.elementId) ?? []).map(frameNodeOf),
		});
		base.children = frameRoots.map(frameNodeOf);
	} else {
		base.note = frame.reason ?? (frame.status === FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY
			? 'Cross-origin frame document: browser security restricts content access. Not an application defect.'
			: null);
		if (frame.status === FRAME_INSPECTION_STATUS.BLOCKED_BY_BROWSER_SECURITY) base.source = NODE_SOURCE.INACCESSIBLE_BOUNDARY;
	}
	return base;
}

function countNodes(tree) {
	let total = 0;
	const walk = (nodes) => {
		for (const node of nodes) {
			total += 1;
			walk(node.children ?? []);
		}
	};
	walk(tree);
	return total;
}

function countPartialScopes({ mainInspection, shadowInspection, frameInspection }) {
	let partial = 0;
	const mainStatus = mainInspection.status?.inspectionStatus ?? mainInspection.status;
	if (String(mainStatus).includes('partial') || String(mainStatus).includes('PARTIALLY')) partial += 1;
	if (String(shadowInspection.status).includes('PARTIALLY')) partial += 1;
	if (String(frameInspection.status).includes('PARTIALLY')) partial += 1;
	return partial;
}

function resolveUnifiedStatus({ mainInspection, shadowInspection, frameInspection }) {
	const mainStatus = mainInspection.status?.inspectionStatus ?? mainInspection.status;
	const statuses = [mainStatus, shadowInspection.status, frameInspection.status];
	if (statuses.every(s => String(s).includes('failed'))) return 'INSPECTION_FAILED';
	if (statuses.some(s => String(s).includes('partial') || String(s).includes('PARTIALLY'))) return 'PARTIALLY_INSPECTED';
	if (statuses.some(s => String(s).includes('failed'))) return 'PARTIALLY_INSPECTED';
	return 'INSPECTED';
}

function unifiedFailure(status, reason) {
	return {
		inspectionVersion: EDGE_UNIFIED_HIERARCHY_VERSION,
		inspectionPhase: 'PHASE_04',
		sessionId: null,
		status,
		tree: [],
		counts: {
			totalNodes: 0, mainDocumentNodes: 0, shadowHosts: 0, shadowElements: 0,
			closedShadowBoundaries: 0, totalFrames: 0, inspectedFrames: 0, blockedFrames: 0,
			frameElementTotal: 0, inaccessibleBoundaries: 0, partialScopes: 0,
		},
		scopeStatuses: { main: status, shadow: 'NOT_APPLICABLE', frames: 'NOT_APPLICABLE' },
		methodProvenance: { main: null, shadow: null, frames: null },
		events: [{ kind: 'failure', detail: reason, ts: new Date().toISOString() }],
	};
}
