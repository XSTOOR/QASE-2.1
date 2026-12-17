/**
 * Safari DOM Intelligence Engine — Phase 03 · record assembly & validation.
 * (Safari DOM Phase 03, ticket #23532.)
 *
 * Server-side pure assembly of raw in-page extraction output onto the FULL
 * 26-field element-record contract of server/dom/inspection.js FIELD_TYPES:
 * fingerprints (inspectionFingerprint.js), hierarchy linking (real
 * parentElementId + childElementIds from the extraction tree), context
 * trees (dom/contextService.js — contextId/parentContextId, no path
 * strings), classification (classify.js), redaction (properties.js),
 * interaction state and per-element summary.
 *
 * Pure data layer: no browser access at all — every browser touch happens
 * through the page facade (see inspectionRunner.js). No CDP, no Chromium
 * APIs, never Playwright WebKit branded as Safari.
 *
 * HONESTY: runs entirely against labeled fakes in tests. Live Safari
 * validation is deferred until a real macOS WebDriver endpoint exists
 * (deviation authorized 2026-12-08).
 */
import { createInspectionRecord, createInspectionSummary, INSPECTION_VERSION, newInspectionId } from '../dom/inspection.js';
import { classifyElement } from '../dom/classify.js';
import { redactAttributes, accessibleName, interactionState } from '../dom/properties.js';
import { fingerprintInspectionRecords } from '../dom/inspectionFingerprint.js';
import { createDomContextService, MAIN_FRAME_ID, CONTEXT_KIND, CONTEXT_STATUS } from '../dom/contextService.js';

const EMPTY = Object.freeze({});

const INSPECTION_STATUS_COMPLETED = 'completed';
const INSPECTION_STATUS_RESTRICTED = 'restricted';

/** A record-shaped node that inspectionFingerprint.js understands. */
function toFingerprintNode(raw, documentUrl) {
	const attributes = raw.attributes ?? {};
	return {
		nodeName: String(raw.tagName ?? 'div').toUpperCase(),
		tagName: String(raw.tagName ?? 'div').toLowerCase(),
		attributes: redactAttributes(attributes),
		text: raw.text ?? '',
		elementId: raw.elementId,
		parentElementId: raw.parentElementId ?? null,
		childElementIds: raw.childElementIds,
		documentUrl
	};
}

/**
 * Assembles a full 26-field record from a raw node.
 * @param {object} node raw extraction node (fields per the in-page script)
 * @param {object} identity { projectId, runId, pageUrl, inspectionId, frameId, timestamp }
 * @param {object} context { contextId, parentContextId }
 * @param {object} [stamp] { fingerprint, fingerprintConfidence, selectorStatuses, selectorReliability, childOptions }
 */
export function assembleElementRecord(node, identity, context, stamp = {}) {
	const attributes = redactAttributes(node.attributes ?? {}, { inputType: node.elementType ?? '' });
	const elementType = stamp.elementType ?? classifyElement({ tagName: node.tagName, role: node.role ?? '', attributes: node.attributes ?? {} });
	return createInspectionRecord({
		projectId: identity.projectId,
		runId: identity.runId,
		pageUrl: identity.pageUrl,
		frameId: identity.frameId,
		inspectionId: identity.inspectionId,
		elementId: node.elementId,
		parentElementId: node.parentElementId ?? null,
		tagName: node.tagName,
		elementType,
		attributes,
		text: String(node.text ?? ''),
		cssSelector: node.cssSelector ?? '',
		xpathSelector: node.xpathSelector ?? '',
		fingerprint: stamp.fingerprint ?? null,
		fingerprintConfidence: stamp.fingerprintConfidence ?? null,
		rect: node.rect ?? EMPTY,
		visibilityState: node.visibilityState ?? 'visible',
		interactionState: stamp.interactionState ?? interactionState({
			visible: (node.visibilityState ?? 'visible') === 'visible',
			disabled: Boolean((node.attributes ?? {}).disabled) || node.disabled === true,
			readonly: Boolean((node.attributes ?? {}).readonly) || node.readonly === true,
			required: Boolean((node.attributes ?? {}).required) || node.required === true,
			checked: node.checked,
			selected: node.selected,
			multiple: Boolean((node.attributes ?? {}).multiple)
		}),
		selectorReliability: stamp.selectorReliability ?? EMPTY,
		selectorStatuses: stamp.selectorStatuses ?? EMPTY,
		childOptions: node.childOptions ?? EMPTY,
		...(node.childElementIds ? { childElementIds: node.childElementIds } : {}),
		contextId: context.contextId,
		parentContextId: context.parentContextId ?? null,
		inspectionStatus: stamp.inspectionStatus ?? INSPECTION_STATUS_COMPLETED,
		timestamp: identity.timestamp
	});
}

/**
 * Fingerprints one document's raw nodes (records carry null fingerprints
 * before this pass; validated records are stamped after).
 * Collisions degrade confidence honestly (identity too weak to distinguish).
 * @returns {Map<elementId, {fingerprint, confidence}>}
 */
export function fingerprintRawNodes(rawNodes, { frameId = MAIN_FRAME_ID } = {}) {
	const documents = new Map();
	for (const node of rawNodes) {
		const key = node.documentUrl ?? node.frameId ?? MAIN_FRAME_ID;
		const list = documents.get(key) ?? [];
		list.push(node);
		documents.set(key, list);
	}
	const fingerprints = new Map();
	for (const [documentKey, nodes] of documents) {
		const nodesForFingerprint = nodes.map(node => toFingerprintNode(node, documentKey));
		const { fingerprints: docFingerprints, collisions } = fingerprintInspectionRecords(nodesForFingerprint, { frameId: documentKey });
		for (const [elementId, entry] of docFingerprints) fingerprints.set(elementId, entry);
		for (const collision of collisions) {
			for (const elementId of collision.affected) {
				const existing = fingerprints.get(elementId);
				if (existing) fingerprints.set(elementId, { ...existing, confidence: 'low' });
			}
		}
	}
	return fingerprints;
}

function kindOfSegment(segment) {
	if (segment === 'document') return CONTEXT_KIND.PAGE;
	if (/^shadow/.test(segment)) return CONTEXT_KIND.SHADOW;
	if (/^frame/.test(segment)) return CONTEXT_KIND.FRAME;
	return null;
}

/**
 * Builds the context-service registry from the raw extraction payload:
 * page context, frame contexts (same-origin walked), shadow contexts (open
 * roots), and restricted entries for cross-origin frames / closed shadow
 * hosts. Path-string contextIds (e.g. 'document/framefoo/shadow') are
 * mapped onto registry contextIds (ctx-page-1, ctx-frame-1, ctx-shadow-1).
 * @returns {{ service, contextByRawId: Map, restrictions: object[] }}
 */
export function buildContextRegistry(payload) {
	const service = createDomContextService({ pageUrl: payload.documentUrl ?? null });
	const contextByRawId = new Map();
	const restrictions = [...(payload.restrictions ?? [])];

	const pageContextId = service.registerPage({ pageUrl: payload.documentUrl ?? null });
	contextByRawId.set('document', { contextId: pageContextId, parentContextId: null, kind: CONTEXT_KIND.PAGE, status: CONTEXT_STATUS.PENDING });

	const seenChains = new Set();
	for (const node of payload.records ?? []) {
		const rawContextId = String(node.contextId ?? 'document');
		if (!rawContextId || rawContextId === 'document' || seenChains.has(rawContextId)) continue;
		seenChains.add(rawContextId);
		const segments = rawContextId.split('/').filter(Boolean);
		let parentContextId = pageContextId;
		let previousSegment = 'document';
		for (let index = 0; index < segments.length; index++) {
			const segment = segments[index];
			const kind = kindOfSegment(segment);
			if (!kind) continue;
			let contextId;
			if (kind === CONTEXT_KIND.SHADOW) {
				contextId = service.registerShadow({ hostId: previousSegment, hostSelector: null, parentContextId, nested: previousSegment !== 'document' });
			} else if (kind === CONTEXT_KIND.FRAME) {
				contextId = service.registerFrame({ frameId: segment, parentContextId, frameUrl: null, frameName: null, attributes: {} });
			} else {
				continue;
			}
			const chain = segments.slice(0, index + 1).join('/');
			contextByRawId.set(chain, { contextId, parentContextId, kind });
			parentContextId = contextId;
			previousSegment = segment;
		}
	}

	// Restricted entries from the raw restrictions ledger (cross-origin frames,
	// closed shadow hosts) — mapped onto the registry, never silently skipped.
	for (const restriction of payload.restrictions ?? []) {
		const reason = String(restriction.reason ?? 'restricted');
		const target = String(restriction.contextId ?? restriction.frame ?? 'document');
		const entry = contextByRawId.get(target) ?? contextByRawId.get('document');
		if (!entry) continue;
		service.markRestricted(entry.contextId, reason);
		contextByRawId.set(target, { ...entry, status: CONTEXT_STATUS.RESTRICTED });
	}

	return { service, contextByRawId, restrictions };
}

/**
 * Page-level summary from assembled records. Counts come from the ACTUAL
 * records (never guessed).
 */
export function createSafariInspectionSummary(identity, records, { pageStatus = INSPECTION_STATUS_COMPLETED } = {}) {
	const counts = {};
	for (const record of records) {
		counts[record.inspectionStatus] = (counts[record.inspectionStatus] ?? 0) + 1;
	}
	return createInspectionSummary({
		projectId: identity.projectId,
		runId: identity.runId,
		pageUrl: identity.pageUrl,
		frameId: identity.frameId,
		inspectionId: identity.inspectionId,
		inspectionStatus: pageStatus,
		elementCount: records.length,
		counts,
		timestamp: identity.timestamp
	});
}

export { newInspectionId, INSPECTION_VERSION, MAIN_FRAME_ID, CONTEXT_KIND, CONTEXT_STATUS, INSPECTION_STATUS_COMPLETED, INSPECTION_STATUS_RESTRICTED };
