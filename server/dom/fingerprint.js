/**
 * Stable multi-property element fingerprints (Phase 4.2).
 *
 * Requirement: never rely on temporary CDP node IDs — backendNodeId changes
 * across navigations and cannot be used for identity. A fingerprint is a
 * composite of STABLE properties only: id (when unique in its document),
 * stable attributes, role+accessible name, text slice, parent chain, sibling
 * ordinal, frame context.
 */
import { createHash } from 'node:crypto';

/** Attribute names that are stable identity carriers. */
const IDENTITY_ATTRS = new Set(['id', 'name', 'type', 'placeholder', 'aria-label', 'aria-labelledby', 'aria-describedby', 'data-testid', 'data-test', 'data-qa', 'href', 'src', 'for', 'alt', 'title', 'value', 'action', 'rel']);
/** Value-shape noise that must not fingerprint (generated hashes). */
const GENERATED_VALUE = /^(css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRIMARY_ATTRS = ['id', 'data-testid', 'data-test', 'data-qa', 'name'];
const ROLE_ATTRS = ['role', 'aria-role', 'type'];

/**
 * Builds the fingerprint for one element record against its document.
 * `documentIndex` maps nodeIndex -> element record for parent-chain walks.
 *
 * Returns `{ primary, secondary, hash, confidence }`:
 *  - primary: stable selector-ish key (`#id`, `[name=x]`, `tag[name="…"]`,
 *    `tag[aria-label="…"]`, else null)
 *  - secondary: `tag|text|attrs|parent-chain`
 *  - hash: sha256 of primary+secondary+frame
 *  - confidence: high (unique id), medium (name/testid), low (structural)
 */
export function elementFingerprint(node, documentIndex = null, { frameId = 'main', maxParentDepth = 8 } = {}) {
	const tag = String(node?.nodeName ?? '').toUpperCase();
	const attributes = node?.attributes ?? {};
	const text = textSlice(node);

	const identity = {};
	for (const [name, value] of Object.entries(attributes)) {
		const key = name.toLowerCase();
		if (IDENTITY_ATTRS.has(key) && !GENERATED_VALUE.test(String(value ?? ''))) identity[key] = String(value ?? '');
	}

	// PRIMARY — stable, human-readable key in priority order.
	let primary = null;
	let confidence = 'low';
	if (identity.id && !documentIndex?.duplicateIds?.has(identity.id)) {
		primary = `#${identity.id}`;
		confidence = 'high';
	} else if (identity['data-testid'] || identity['data-test'] || identity['data-qa']) {
		primary = `${tag}[data-testid="${identity['data-testid'] ?? identity['data-test'] ?? identity['data-qa']}"]`;
		confidence = 'medium';
	} else if (identity.name && tag !== 'FORM') {
		primary = `${tag}[name="${identity.name}"]`;
		confidence = 'medium';
	} else if (identity['aria-label']) {
		primary = `${tag}[aria-label="${identity['aria-label'].slice(0, 60)}"]`;
		confidence = 'medium';
	} else if (tag === 'A' && identity.href && identity.href.slice(0, 120)) {
		primary = `A[href="${identity.href.slice(0, 120)}"]`;
		confidence = 'low';
	}

	// SECONDARY — structural: tag, text, stable attrs, parent chain, ordinal.
	const parentChain = buildParentChain(node, documentIndex, { maxParentDepth });
	const ordinal = siblingOrdinal(node, documentIndex);
	const stableAttrs = Object.entries(identity)
		.filter(([key]) => key !== 'value')
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([key, value]) => `${key}=${value}`)
		.join(';');
	const secondary = [tag, text, stableAttrs, parentChain, ordinal].join('|');

	const hash = createHash('sha256')
		.update([frameId, primary ?? '', secondary].join('§'))
		.digest('hex')
		.slice(0, 32);

	return Object.freeze({ primary, secondary, hash, confidence: primary ? confidence : 'low' });
}

/**
 * Bulk fingerprinting: adds `fingerprint` to every element of every document
 * and a per-document `duplicateIds` set (primary keys degrade honestly when
 * ids repeat — Phase 3 diagnostics precedent).
 */
export function fingerprintSnapshot(snapshot) {
	const documents = (snapshot?.documents ?? []).map(document => {
		const elements = [...(document?.elements ?? [])];
		const idCounts = new Map();
		for (const element of elements) {
			const id = element?.attributes?.id;
			if (id) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
		}
		const duplicateIds = new Set([...idCounts.entries()].filter(([, count]) => count > 1).map(([id]) => id));
		const index = new Map(elements.map((element, i) => [element.nodeIndex ?? i, element]));
		const withFingerprints = elements.map((element, i) => {
			const fingerprint = elementFingerprint(element, { elements, index, duplicateIds }, { frameId: document.frameId });
			return Object.freeze({ ...element, nodeIndex: element.nodeIndex ?? i, fingerprint });
		});
		return Object.freeze({ ...document, elements: Object.freeze(withFingerprints), duplicateIds: Object.freeze(duplicateIds) });
	});
	return Object.freeze({ ...snapshot, documents: Object.freeze(documents) });
}

function buildParentChain(node, documentIndex, { maxParentDepth }) {
	const parts = [];
	let current = node;
	let depth = 0;
	const seen = new Set();
	while (current && depth < maxParentDepth) {
		if (seen.has(current)) break; // cycle-safe
		seen.add(current);
		const parentIndex = current.parentIndex;
		if (parentIndex === null || parentIndex === undefined || parentIndex === -1) break;
		const parent = documentIndex?.index?.get(parentIndex) ?? documentIndex?.elements?.[parentIndex];
		if (!parent) break;
		parts.push(String(parent.nodeName ?? '').toUpperCase());
		if (parent.attributes?.id) parts.push(`#${parent.attributes.id}`);
		current = parent;
		depth++;
	}
	return parts.join('/');
}

function siblingOrdinal(node, documentIndex) {
	const parentIndex = node?.parentIndex;
	if (parentIndex === null || parentIndex === undefined || parentIndex === -1) return 'root';
	const isText = node.nodeType === 3 || node.nodeType === 8;
	// Ordinals are computed within the node's own class: text nodes rank
	// among text nodes, elements among elements. (An element filter here
	// once gave every #text node the same `#TEXT[?]` ordinal, making text
	// children of different parents cross-match in compare pass 3.)
	const siblings = (documentIndex?.elements ?? []).filter(candidate =>
		candidate.parentIndex === parentIndex
		&& ((candidate.nodeType === 3 || candidate.nodeType === 8) === isText));
	const tag = String(node?.nodeName ?? '').toUpperCase();
	const sameTag = siblings.filter(candidate => String(candidate.nodeName ?? '').toUpperCase() === tag);
	const position = sameTag.indexOf(node);
	return position === -1 ? `${tag}?` : `${tag}[${position}/${sameTag.length}]`;
}

function textSlice(node) {
	const source = node?.textValue ?? node?.nodeValue ?? node?.inputValue ?? '';
	const text = String(source ?? '').replace(/\s+/g, ' ').trim();
	return text.slice(0, 80);
}
