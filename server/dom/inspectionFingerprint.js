/**
 * Phase 03 (#22427): fingerprints for DOM inspection element records.
 *
 * Reuses the Phase 4 element-fingerprint algorithm SHAPE (stable properties
 * only — identity attrs, text slice, parent chain, sibling ordinal, frame
 * context; never temporary CDP node IDs) but computes over inspection records
 * (extract.js output), whose fields differ from snapshot records: tagName
 * (not nodeName), elementId-based parent links (not parentIndex), text (not
 * textValue). Collision detection and a per-document confidence summary are
 * engine-level, because they need the whole record set.
 */
import { createHash } from 'node:crypto';

const IDENTITY_ATTRS = new Set(['id', 'name', 'type', 'placeholder', 'aria-label', 'aria-labelledby', 'aria-describedby', 'data-testid', 'data-test', 'data-qa', 'href', 'src', 'for', 'alt', 'title', 'action', 'rel']);
/** Value shapes that must not fingerprint (generated hashes / css-module junk). */
const GENERATED_VALUE = /^(css|jsx|chakra|svelte|sc|astro)-[a-z0-9]{4,}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Fingerprint one inspection record against its document set.
 * `context` = { byId: Map<elementId, record>, duplicateIds: Set<string> }.
 * Returns `{ fingerprint, confidence }` — the fingerprint is 32 hex chars.
 */
export function inspectionFingerprint(record, context = {}, { frameId = 'main' } = {}) {
	const tag = String(record?.tagName ?? '').toLowerCase();
	const attributes = record?.attributes ?? {};
	const text = String(record?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80);

	const identity = {};
	for (const [name, value] of Object.entries(attributes)) {
		const key = name.toLowerCase();
		if (IDENTITY_ATTRS.has(key) && key !== 'value' && !GENERATED_VALUE.test(String(value ?? ''))) identity[key] = String(value ?? '');
	}

	// PRIMARY — stable human-readable key, priority order. Generated-looking
	// ids never earn #id confidence (the identity filter already dropped them,
	// so the primary key must read the FILTERED id, not the raw attribute).
	let primary = null;
	let confidence = 'low';
	const id = identity.id;
	if (id && !context.duplicateIds?.has(id)) { primary = `#${id}`; confidence = 'high'; }
	else if (identity['data-testid'] ?? identity['data-test'] ?? identity['data-qa']) {
		primary = `${tag}[data-testid="${identity['data-testid'] ?? identity['data-test'] ?? identity['data-qa']}"]`;
		confidence = 'medium';
	} else if (identity.name && tag !== 'form') { primary = `${tag}[name="${identity.name}"]`; confidence = 'medium'; }
	else if (identity['aria-label']) { primary = `${tag}[aria-label="${identity['aria-label'].slice(0, 60)}"]`; confidence = 'medium'; }

	// SECONDARY — structural: tag, text, stable attrs, parent chain, ordinal.
	const parentChain = parentChainOf(record, context, 8);
	const ordinal = siblingOrdinalOf(record, context);
	const stableAttrs = Object.entries(identity).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join(';');
	const secondary = [tag, text, stableAttrs, parentChain, ordinal].join('|');

	const hash = createHash('sha256').update([frameId, primary ?? '', secondary].join('§')).digest('hex').slice(0, 32);
	return { fingerprint: hash, confidence: primary ? confidence : 'low', primary };
}

/**
 * Fingerprints an entire inspection record set: returns per-element
 * { fingerprint, confidence } plus a collision report (same fingerprint for
 * different elements = identity is too weak to distinguish them).
 */
export function fingerprintInspectionRecords(records, { frameId = 'main' } = {}) {
	const byId = new Map(records.map(r => [r.elementId, r]));
	const duplicateIds = new Set();
	const idOwners = new Map();
	for (const record of records) {
		const id = record.attributes?.id;
		if (!id) continue;
		const owners = idOwners.get(id) ?? [];
		owners.push(record.elementId);
		idOwners.set(id, owners);
	}
	for (const [id, owners] of idOwners) if (owners.length > 1) duplicateIds.add(id);

	const context = { byId, duplicateIds };
	const fingerprints = new Map();
	const counts = new Map();
	for (const record of records) {
		const { fingerprint, confidence } = inspectionFingerprint(record, context, { frameId });
		fingerprints.set(record.elementId, { fingerprint, confidence });
		counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
	}
	const collisions = [...counts.entries()].filter(([, count]) => count > 1).map(([fingerprint, count]) => {
		const affected = [...fingerprints.entries()].filter(([, f]) => f.fingerprint === fingerprint).map(([elementId]) => elementId);
		return { fingerprint, count, affected };
	});
	return {
		fingerprints,
		collisions,
		stats: { records: records.length, uniqueFingerprints: counts.size, collisions: collisions.length }
	};
}

function parentChainOf(record, context, maxDepth) {
	const parts = [];
	let current = record;
	let depth = 0;
	const seen = new Set();
	while (current && depth < maxDepth) {
		if (seen.has(current.elementId)) break; // cycle-safe
		seen.add(current.elementId);
		const parentId = current.parentElementId;
		if (!parentId) break;
		const parent = context.byId?.get(parentId);
		if (!parent) break;
		parts.push(String(parent.tagName ?? '').toLowerCase());
		if (parent.attributes?.id) parts.push(`#${parent.attributes.id}`);
		current = parent;
		depth++;
	}
	return parts.join('/');
}

function siblingOrdinalOf(record, context) {
	const parentId = record?.parentElementId;
	if (!parentId) return 'root';
	const parent = context.byId?.get(parentId);
	if (!parent) return 'root';
	const siblings = (parent.childElementIds ?? []).map(id => context.byId?.get(id)).filter(Boolean);
	const tag = String(record?.tagName ?? '').toLowerCase();
	const sameTag = siblings.filter(candidate => String(candidate.tagName ?? '').toLowerCase() === tag);
	const position = sameTag.findIndex(candidate => candidate.elementId === record.elementId);
	return position === -1 ? `${tag}?` : `${tag}[${position}/${sameTag.length}]`;
}
