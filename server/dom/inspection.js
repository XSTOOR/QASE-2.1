/**
 * Inspection record model for the DOM Inspection Engine (Phase 3.1).
 *
 * The shared shape every later phase writes: one record per inspected
 * element, the fields the request's §12 table lists, a frozen status
 * taxonomy and a version stamp so stored records stay interpretable.
 */
export const INSPECTION_VERSION = '1.0.0';

/** Frozen status enum (the request's own taxonomy). */
export const INSPECTION_STATUS = Object.freeze({
	COMPLETED: 'completed',
	PARTIAL: 'partially completed',
	FAILED: 'failed',
	SKIPPED: 'skipped',
	// Phase 03 (#22429): lifecycle states that a record can carry when the
	// inspection ended before validation (cancelled) or the element class is
	// structurally out of reach (unsupported, e.g. closed shadow roots).
	CANCELLED: 'cancelled',
	UNSUPPORTED: 'unsupported',
	// Phase 04 (#22498): context-derived record statuses — an element whose
	// context was access-restricted (cross-origin/sandboxed frame, closed
	// shadow root) or which was detached mid-inspection.
	RESTRICTED: 'restricted',
	DETACHED: 'detached',
});

const STATUSES = Object.freeze(new Set(Object.values(INSPECTION_STATUS)));

const FIELD_TYPES = Object.freeze({
	projectId: 'string',
	runId: 'string',
	pageUrl: 'string',
	frameId: 'string',
	inspectionId: 'string',
	elementId: 'string',
	parentElementId: ['string', 'null'],	tagName: 'string',
	elementType: 'string',
	attributes: 'object',
	text: 'string',
	cssSelector: 'string',
	xpathSelector: 'string',
	// Phase 03 (#22427): stable multi-property element identity (never CDP
	// node IDs); null when the engine fingerprint pass could not run.
	fingerprint: ['string', 'null'],
	fingerprintConfidence: ['string', 'null'],
	rect: 'object',
	visibilityState: 'string',
	interactionState: 'object',
	selectorReliability: 'object',
	// Phase 03 (#22428): the six-status validation vocabulary
	// (valid-unique / valid-multiple / invalid / unstable / unsupported /
	// not-verified) for the CSS and XPath selectors plus the combined view.
	selectorStatuses: 'object',
	// Phase 08 A (#22634): real <option> inventory for select controls.
	childOptions: 'object',
	// Phase 04 (#22498): context tree membership. Required fields — the engine
	// is the only record producer and always stamps them (page/frame/shadow
	// context id); legacy-style payloads without them are rejected, not defaulted.
	contextId: 'string',
	parentContextId: ['string', 'null'],
	inspectionStatus: 'string',
	timestamp: 'string',
});

const REQUIRED = Object.freeze(Object.keys(FIELD_TYPES).filter(f => f !== 'childOptions'));

/** Monotonic-ish record ids: 0.<run-slug>.<seq> */
export function newInspectionId(runId = 'unknown', seq = 0) {
	const slug = String(runId).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 24) || 'run';
	return `0.${slug}.${seq}`;
}

function labelOf(type) { return Array.isArray(type) ? type.join(' or ') : type; }

/**
 * Validates and freezes an inspection record. Unknown statuses and missing /
 * mistyped fields are rejected so partial data is stored honestly as PARTIAL
 * records, never silently dropped fields.
 */
export function createInspectionRecord(record) {
	for (const field of REQUIRED) {
		const type = FIELD_TYPES[field];
		const value = record[field];
		const ok = Array.isArray(type)
			? type.some(option => option === 'null' ? value === null : typeof value === option)
			: typeof value === type;
		if (!ok) throw Object.assign(new Error(`The inspection record field ${field} must be ${labelOf(type)} (got ${value === null ? 'null' : typeof value}).`), { code: 'DOM_INSPECTION_INVALID_RECORD' });
	}
	if (!STATUSES.has(record.inspectionStatus)) {
		throw Object.assign(new Error(`Unknown inspection status "${record.inspectionStatus}"; expected one of ${[...STATUSES].join(', ')}.`), { code: 'DOM_INSPECTION_INVALID_STATUS' });
	}
	return Object.freeze({ ...record, inspectionVersion: INSPECTION_VERSION });
}

/** Page-level summary record (one per inspected page): honest counts. */
export function createInspectionSummary(summary) {
	const required = ['projectId', 'runId', 'pageUrl', 'frameId', 'inspectionId', 'inspectionStatus', 'timestamp'];
	for (const field of required) {
		if (typeof summary[field] !== 'string') throw Object.assign(new Error(`The inspection summary field ${field} must be string.`), { code: 'DOM_INSPECTION_INVALID_RECORD' });
	}
	if (!STATUSES.has(summary.inspectionStatus)) {
		throw Object.assign(new Error(`Unknown inspection status "${summary.inspectionStatus}".`), { code: 'DOM_INSPECTION_INVALID_STATUS' });
	}
	if (typeof summary.elementCount !== 'number' || !Number.isInteger(summary.elementCount) || summary.elementCount < 0) {
		throw Object.assign(new Error('The inspection summary field elementCount must be a non-negative integer.'), { code: 'DOM_INSPECTION_INVALID_RECORD' });
	}
	if (!summary.counts || typeof summary.counts !== 'object' || Array.isArray(summary.counts)) {
		throw Object.assign(new Error('The inspection summary field counts must be an object of per-status counts.'), { code: 'DOM_INSPECTION_INVALID_RECORD' });
	}
	for (const [status, count] of Object.entries(summary.counts)) {
		if (!STATUSES.has(status) || !Number.isInteger(count) || count < 0) {
			throw Object.assign(new Error(`The inspection summary count ${status} must be a documented status with a non-negative integer count.`), { code: 'DOM_INSPECTION_INVALID_RECORD' });
		}
	}
	return Object.freeze({ ...summary, elementCount: Number(summary.elementCount) || 0, counts: Object.freeze({ ...summary.counts }), inspectionVersion: INSPECTION_VERSION });
}
