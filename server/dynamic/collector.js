/**
 * Node-side mutation collection (Phase 8.2).
 *
 * Drains the in-page recorder (`__qaseMutRec.read()`), converts raw records
 * into the structured dynamic-event record shape, dedups rapid identical
 * attribute flips, and enforces honest read caps.
 */

import { readRecorder } from './recorder.js';

export const DEFAULT_DYNAMIC_LIMITS = Object.freeze({
	/** Max mutation records accepted per read; excess is dropped and counted. */
	maxMutationRecords: 2000,
	/** Max characters for any string field in a record. */
	maxFieldLength: 200,
});

/**
 * Converts one raw recorder record into the structured record shape.
 * Pure; no DOM access.
 */
export function toMutationRecord(raw, { pageUrl, runId, testStepId, frameId = 'main', maxFieldLength = DEFAULT_DYNAMIC_LIMITS.maxFieldLength } = {}) {
	if (!raw) return null;
	const descriptor = raw.target || null;
	const changedNode = raw.added || raw.removed || null;
	const record = {
		runId: runId ?? null,
		projectId: null, // filled by the orchestrator (8.6) from session
		pageUrl: pageUrl ?? null,
		frameId,
		testStepId: testStepId ?? null,
		documentKey: raw.documentKey ?? null,
		batchId: raw.batch ?? null,
		timestamp: raw.timestamp ?? null,
		mutationType: raw.mutationType ?? null,
		target: descriptor ? summarizeDescriptor(descriptor, maxFieldLength) : null,
		changed: changedNode ? summarizeDescriptor(changedNode, maxFieldLength) : null,
		attributeName: raw.attributeName ?? null,
		oldValue: truncate(raw.oldValue, maxFieldLength),
		/** Current value is filled by the collector when it can (attribute records). */
		currentValue: null,
		previousSibling: raw.previousSibling ? summarizeDescriptor(raw.previousSibling, maxFieldLength) : null,
		nextSibling: raw.nextSibling ? summarizeDescriptor(raw.nextSibling, maxFieldLength) : null,
		classification: null, // Phase 8.6 fills
		groupingKind: null, // Phase 8.2 grouping fills
		noiseRulesApplied: [],
	};
	return record;
}

function truncate(value, max) {
	if (value === null || value === undefined) return null;
	const text = String(value);
	if (text.length <= max) return text;
	return text.slice(0, max) + `...[truncated ${text.length - max}]`;
}

/** Descriptor summarization: keep the identifying fields, drop bulk. */
function summarizeDescriptor(descriptor, maxFieldLength) {
	if (!descriptor || typeof descriptor !== 'object') return null;
	const out = {
		nodeType: descriptor.nodeType ?? null,
		tag: descriptor.tag ?? null,
		id: descriptor.id ?? null,
		classes: Array.isArray(descriptor.classes) ? descriptor.classes.slice(0, 20) : [],
		role: descriptor.role ?? null,
		text: truncate(descriptor.text, 80),
		fingerprint: descriptor.fingerprint ? truncate(descriptor.fingerprint, maxFieldLength) : null,
	};
	if (Array.isArray(descriptor.attributes) && descriptor.attributes.length) {
		out.attributes = descriptor.attributes.slice(0, 40).map(([name, value]) => [name, truncate(value, maxFieldLength)]);
	}
	if (descriptor.parent) out.parent = summarizeParent(descriptor.parent);
	if (descriptor.nodeValue !== undefined) out.nodeValue = truncate(descriptor.nodeValue, maxFieldLength);
	return out;
}

function summarizeParent(parent) {
	if (!parent || typeof parent !== 'object') return null;
	return {
		tag: parent.tag ?? null,
		id: parent.id ?? null,
		classes: Array.isArray(parent.classes) ? parent.classes.slice(0, 10) : [],
		fingerprint: parent.fingerprint ? String(parent.fingerprint).slice(0, 200) : null,
	};
}

/**
 * Dedups rapid attribute flips on the same element+attribute inside the same
 * read window: a sequence of flips collapses to the FINAL surviving record
 * (the last one in the window), with an occurrence count. Different
 * attributes and different elements never collapse.
 */
export function dedupeAttributeFlips(records, { windowMs = 300 } = {}) {
	if (!Array.isArray(records) || records.length === 0) return { records: [], occurrences: {} };
	const sequenceKey = record => [record.target?.fingerprint, record.attributeName].join('\u0000');
	const survivors = [];
	const occurrences = {};
	let i = 0;
	while (i < records.length) {
		const record = records[i];
		if (record.mutationType !== 'attribute') { survivors.push(record); i += 1; continue; }
		// Collect the maximal run of same element+attribute flips within the window.
		let j = i + 1;
		let last = record;
		while (j < records.length) {
			const next = records[j];
			if (next.mutationType !== 'attribute' || sequenceKey(next) !== sequenceKey(record)) break;
			if (next.timestamp - last.timestamp > windowMs) break;
			last = next;
			j += 1;
		}
		const runLength = j - i;
		const key = sequenceKey(record);
		if (runLength > 1) {
			survivors.push({ ...last, occurrenceCount: runLength });
			occurrences[key] = runLength;
		} else {
			survivors.push({ ...record, occurrenceCount: 1 });
			if (!occurrences[key]) occurrences[key] = 1;
		}
		i = j;
	}
	return { records: survivors, occurrences };
}

/**
 * Collects mutations from a page. Returns an honest result object:
 * { status, records, droppedRecorder, droppedCollector, batches, documentKey }.
 * Never throws into the caller; recorder absence is reported as skipped.
 */
export async function collectMutations({ page, session, limits = {} } = {}) {
	const effective = { ...DEFAULT_DYNAMIC_LIMITS, ...limits };
	if (!page) return { status: 'skipped', reason: 'No page to collect from.', records: [], droppedRecorder: 0, droppedCollector: 0, batches: 0 };
	let drained;
	try {
		drained = await readRecorder(page);
	} catch (error) {
		return { status: 'failed', reason: `Mutation recorder read failed: ${String(error?.message).split('\n')[0].slice(0, 200)}`, records: [], droppedRecorder: 0, droppedCollector: 0, batches: 0 };
	}
	if (!drained) return { status: 'skipped', reason: 'No mutation recorder installed on this document.', records: [], droppedRecorder: 0, droppedCollector: 0, batches: 0 };

	const pageUrl = safe(() => page.url());
	const runId = session?.runId ?? session?.id ?? null;
	const testStepId = session?.currentStepId ?? null;

	const converted = [];
	let droppedCollector = 0;
	for (const raw of drained.records) {
		const record = toMutationRecord(raw, { pageUrl, runId, testStepId, maxFieldLength: effective.maxFieldLength });
		if (record) converted.push(record);
	}
	// Enforce the per-read cap honestly.
	let records = converted;
	if (converted.length > effective.maxMutationRecords) {
		droppedCollector = converted.length - effective.maxMutationRecords;
		records = converted.slice(0, effective.maxMutationRecords);
	}

	const { records: deduped, occurrences } = dedupeAttributeFlips(records, { windowMs: effective.attributeWindowMs ?? 300 });
	// Fill current values for attribute records when the surviving record's
	// target still carries the attribute.
	for (const record of deduped) {
		if (record.mutationType === 'attribute' && record.target?.attributes) {
			const current = record.target.attributes.find(([name]) => name === record.attributeName);
			record.currentValue = current ? current[1] : null;
		}
	}

	return {
		status: (drained.dropped > 0 || droppedCollector > 0) ? 'partially completed' : 'completed',
		records: deduped,
		droppedRecorder: drained.dropped ?? 0,
		droppedCollector,
		batches: drained.batches ?? 0,
		documentKey: drained.documentKey ?? null,
		occurrenceCounts: occurrences,
	};
}

function safe(fn) { try { return fn(); } catch { return null; } }
