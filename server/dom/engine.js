/**
 * DOM Inspection Engine orchestration (Phase 3.5).
 *
 * Ties Phases 3.1–3.4 into one reusable, read-only inspection service:
 * settle → extract → classify → properties → filter → selectors +
 * validation → diagnostics → frames/shadow recursion → status computation →
 * storage. Persists structured inspection records associated with the
 * session's project + run via the records adapter, and emits run activities
 * (category 'dom'). Does NOT modify QA/SQA/Founder workflows — it is
 * additive, invoked only by its own entry point.
 *
 * Security boundary: a final redactAndValidate pass re-checks every stored
 * value (extraction already redacts; storage re-checks — belt and braces).
 * The engine never reads cookies/localStorage/auth headers at all.
 */
import { createOperationalLogger } from '../operationalLogger.js';
import { extractDomHierarchy } from './extract.js';
import { filterInventory } from './filter.js';
import { buildCssSelector, buildXPath, validateSelectors, selectorReliability } from './selectors.js';
import { identificationDiagnostics } from './diagnostics.js';
import { enumerateFrames, inspectFrame } from './frames.js';
import { inspectShadowDom } from './shadow.js';
import { inspectAfterSettle } from './settle.js';
import { computeStatus, skippedStatus } from './status.js';
import { createInspectionRecord, createInspectionSummary, newInspectionId, INSPECTION_VERSION } from './inspection.js';
import { redactAttributes, REDACTED, valueMustBeRedacted } from './properties.js';
import { persistInspection } from './records.js';
import { classifyElement } from './classify.js';

const logger = createOperationalLogger({ component: 'dom-engine' });

const DEFAULT_LIMITS = Object.freeze({ maxNodes: 20000, maxDepth: 32, quietMs: 300, sample: null });

/**
 * @param {object} input
 *   { session, runStore, bridge, page, url, env, limits, signal }
 *   `bridge` is the QA engine browser layer; `page` is a bridge-opened page
 *   already navigated to `url`.
 */
export async function runDomInspection({ session, runStore, bridge, page, url, limits = {}, env = process.env, signal } = {}) {
	const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
	const startedAt = new Date();
	const projectId = session?.projectId;
	const runId = session?.id;
	if (!projectId || !runId) {
		throw Object.assign(new Error('DOM inspection needs a session with projectId and id.'), { code: 'DOM_INSPECTION_NO_SESSION' });
	}
	const events = [];
	const note = (kind, detail) => { events.push({ kind, detail, ts: new Date().toISOString() }); };

	let criticalFailure;
	let extraction;
	try {
		// 1. Dynamic settle + extraction (bounded, honest about churn).
		const { records, dynamic, counts, stopped } = await inspectAfterSettle(page, { quietMs: effectiveLimits.quietMs, extractor: (p, options) => extractDomHierarchy(p, { ...options, maxDepth: effectiveLimits.maxDepth, limit: effectiveLimits.maxNodes }) });
		extraction = { records, dynamic, counts, stopped };
		note('settled', `settled=${dynamic.settled} mutations=${dynamic.mutations} reinspected=${dynamic.reinspected}`);
	} catch (error) {
		criticalFailure = `The page could not be inspected: ${error.message}`;
		note('extraction-failed', criticalFailure);
	}

	// 2. Frames + shadow recursion (each failure is honest, never fatal unless main extraction died).
	const frameResults = { iframes: [], skipped: [], records: [] };
	const shadowResults = { shadowTrees: [], failed: false };
	if (!criticalFailure && page) {
		try {
			const frames = await enumerateFrames(page);
			frameResults.skipped = frames.skipped;
			frameResults.iframes = frames.iframes;
			for (const entry of frames.iframes) {
				const frame = page.frames?.().find(f => f.url() === entry.frameUrl);
				if (frame) {
					const records = await inspectFrame(frame, { frameId: entry.frameId }).catch(error => {
						frameResults.skipped.push({ kind: 'frame-inspection-failed', reason: `Frame ${entry.frameUrl} could not be inspected: ${String(error?.message).slice(0, 120)}`, frameElementId: entry.frameElementRecord?.elementId, url: entry.frameUrl });
						return [];
					});
					frameResults.records.push(...records);
				}
			}
			note('frames', `${frameResults.iframes.length} inspected, ${frameResults.skipped.length} skipped`);
		} catch (error) {
			frameResults.skipped.push({ kind: 'frame-enumeration-failed', reason: String(error?.message).slice(0, 200) });
		}
		try {
			const shadow = await inspectShadowDom(page);
			shadowResults.shadowTrees = shadow.shadowTrees;
			shadowResults.failed = Boolean(shadow.failed);
			note('shadow', `${shadow.shadowTrees.length} open shadow trees`);
		} catch (error) {
			shadowResults.failed = true;
		}
	}

	// 3. Inventory filter + selectors + validation + diagnostics.
	const inventory = criticalFailure ? null : filterInventory(extraction.records);
	// 3a. Selector generation happens BEFORE validation so the counts reflect
	// the selectors actually stored on the records. Without this step the
	// validation pass had nothing to count (records carry no cssSelector from
	// extraction) and every element was left "unvalidated" — a real gap that
	// hid ambiguous/duplicate-selector diagnostics.
	if (!criticalFailure && inventory) {
		const duplicateIds = new Set();
		const idOwners = new Map();
		for (const record of inventory.inventory) {
			const id = record.attributes?.id;
			if (!id) continue;
			const owners = idOwners.get(id) ?? [];
			owners.push(record.elementId);
			idOwners.set(id, owners);
		}
		for (const [id, owners] of idOwners) if (owners.length > 1) duplicateIds.add(id);
		const siblingCounts = new Map();
		for (const record of inventory.inventory) {
			record.cssSelector = buildCssSelector(record, { duplicateIds, siblingCounts }).selector;
			record.xpathSelector = buildXPath(record, { duplicateIds, siblingCounts })?.selector ?? '';
		}
	}
	const validation = criticalFailure ? new Map() : await validateSelectors(page, inventory?.inventory ?? [], { sample: effectiveLimits.sample }).catch(() => new Map());
	const diagnostics = criticalFailure ? [] : identificationDiagnostics(extraction.records, validation);

	// 4b. Inventory counts belong to the summary, not to traversal honesty.
	if (!criticalFailure && inventory) {
		note('inventory', `fullTree=${inventory.fullTreeCount} inventory=${inventory.inventoryCount} excluded=${inventory.excluded} (${JSON.stringify(inventory.reasons)})`);
	}
	const failures = [];
	if (shadowResults?.failed) failures.push({ reason: 'Shadow DOM inspection could not run (the page context was unavailable).' });
	if (extraction && !extraction.dynamic?.settled) frameResults.skipped.push({ kind: 'dynamic-churn', reason: extraction.dynamic?.settleReason ?? 'The DOM kept changing during inspection.' });
	// 4c. Status computation: honest aggregation of everything above.
	const status = criticalFailure
		? computeStatus({ counts: { discovered: 0, inspected: 0, uninspected: 0 }, criticalFailure })
		: computeStatus({ counts: extraction.counts ?? { discovered: extraction.records.length, inspected: extraction.records.length, uninspected: 0 }, skipped: frameResults.skipped, failures });

	// 5. Assemble + persist the structured record set.
	const inspectionId = newInspectionId(runId, seqOf(session));
	const inventoryRecords = criticalFailure ? [] : inventory.inventory;
	// Shadow-DOM records join the element set (they are real visible elements,
	// linked to their host) — with a host lookup by selector so linkage survives.
	const shadowRecords = criticalFailure ? [] : flattenShadowRecords(shadowResults.shadowTrees, extraction.records);
	const elementRecords = [...inventoryRecords, ...shadowRecords].map((record, index) => assembleElementRecord({
		record, projectId, runId, pageUrl: url, frameId: record.frameId ?? 'main', inspectionId, seq: index + 1, validation,
	}));
	const summary = criticalFailure ? null : createInspectionSummary({
		projectId, runId, pageUrl: url, frameId: 'main', inspectionId,
		inspectionStatus: status.inspectionStatus,
		timestamp: startedAt.toISOString(),
		elementCount: elementRecords.length,
		counts: countByStatus(elementRecords),
	});

	// Security boundary: the final re-check before storage.
	const redaction = redactAndValidate({ elementRecords, frameRecords: frameResults.records });
	const payload = {
		inspectionVersion: INSPECTION_VERSION,
		inspectionId,
		pageUrl: url,
		startedAt: startedAt.toISOString(),
		finishedAt: new Date().toISOString(),
		status,
		summary,
		elements: redaction.elementRecords,
		frames: {
			inspected: frameResults.iframes.map(entry => ({ frameId: entry.frameId, frameUrl: entry.frameUrl, elementCount: frameResults.records.filter(r => r.frameId === entry.frameId).length })),
			skipped: frameResults.skipped,
			elements: redaction.frameRecords,
		},
		shadow: shadowResults.shadowTrees.map(tree => ({ hostSelector: tree.hostSelector, hostId: tree.hostId, elementCount: tree.records.length })),
		diagnostics,
		dynamic: extraction?.dynamic ?? null,
		events,
	};

	let persisted = null;
	if (runStore) {
		try {
			persisted = await persistInspection({ session, runStore, payload });
			runStore.addActivity?.(session, { category: 'dom', action: 'inspect', title: `DOM inspection ${status.inspectionStatus}`, detail: `${elementRecords.length} elements inspected on ${String(url).slice(0, 80)}; ${status.reasons.length} reason(s).`, data: { inspectionId, status: status.inspectionStatus } });
		} catch (error) {
			criticalFailure = `The inspection result could not be persisted: ${String(error?.message).slice(0, 200)}`;
			status.inspectionStatus = 'failed';
			status.reasons = [criticalFailure];
			note('persist-failed', criticalFailure);
		}
	}

	return { ...payload, persisted, criticalFailure };
}

function inventoryCountsOf(inventory) {
	return { discovered: inventory?.fullTreeCount ?? 0, inspected: inventory?.inventoryCount ?? 0, uninspected: (inventory?.fullTreeCount ?? 0) - (inventory?.inventoryCount ?? 0) };
}

function countByStatus(records) {
	const counts = {};
	for (const record of records) counts[record.inspectionStatus] = (counts[record.inspectionStatus] || 0) + 1;
	return counts;
}

/**
 * Shadow-DOM records join the inventory element set, with host linkage by
 * selector: the shadow script reports the host's css selector, which we
 * resolve back to the in-inspection element id via the extracted records.
 * Closed roots are never present (their content is invisible by design).
 */
function flattenShadowRecords(shadowTrees, extractedRecords) {
	const bySelector = new Map();
	for (const record of extractedRecords) {
		const selector = record.attributes?.id ? `#${record.attributes.id}` : null;
		if (selector && !bySelector.has(selector)) bySelector.set(selector, record);
	}
	const out = [];
	for (const tree of shadowTrees) {
		const host = bySelector.get(tree.hostSelector) ?? null;
		for (const record of tree.records) {
			out.push({
				...record,
				elementType: classifyElement({ tagName: record.tagName, role: record.attributes?.role, attributes: record.attributes }),
				elementId: `${tree.hostId}:${record.elementId}`,
				shadowHostElementId: host ? host.elementId : null,
				shadowHostSelector: tree.hostSelector,
				// Shadow content is never validated by the light-DOM selector pass;
				// the in-tree selector is what we saw at collection time.
				cssSelector: `${tree.hostSelector} >>> ${record.elementId}`,
				visibilityState: 'visible',
				interactionState: {},
			});
		}
	}
	return out;
}

function seqOf(session) {
	// One inspection id per run, sequenced by the run's existing inspection count.
	const prior = Array.isArray(session.domInspections) ? session.domInspections.length : 0;
	return prior + 1;
}

function assembleElementRecord({ record, projectId, runId, pageUrl, frameId, inspectionId, seq, validation }) {
	const css = buildCssSelector(record, { duplicateIds: new Set(), siblingCounts: new Map() });
	const xpath = buildXPath(record, { duplicateIds: new Set(), siblingCounts: new Map() });
	const reliability = selectorReliability(record, validation.get(record.elementId), css.strategy);
	return createInspectionRecord({
		projectId, runId, pageUrl, frameId,
		inspectionId,
		elementId: record.elementId,
		parentElementId: record.parentElementId ?? null,
		tagName: record.tagName,
		elementType: record.elementType,
		attributes: record.attributes ?? {},
		text: String(record.text ?? ''),
		cssSelector: reliability.score === 'low' && reliability.reason === 'invalid' ? '' : (record.cssSelector ?? css.selector),
		xpathSelector: xpath?.selector ?? '',
		rect: record.rect ?? {},
		visibilityState: record.visibilityState ?? 'visible',
		interactionState: record.interactionState ?? {},
		selectorReliability: { ...reliability, strategy: css.strategy },
		inspectionStatus: 'completed',
		timestamp: new Date().toISOString(),
		_depth: record.depth,
		_accessibleName: record.accessibleName,
		value: record.value, // sensitive values are re-scrubbed by redactAndValidate below
		...(record.shadowHostElementId !== undefined ? { shadowHostElementId: record.shadowHostElementId } : {}),
		...(record.shadowHostSelector ? { shadowHostSelector: record.shadowHostSelector } : {}),
		...(record.frameId && record.frameId !== 'main' ? { frameId: record.frameId } : {}),
		// Req 3/5 extras: child references and the visibility distinctions.
		...(record.childElementIds ? { childElementIds: record.childElementIds } : {}),
		...(record.inViewport ? { inViewport: record.inViewport } : {}),
		...(record.covered ? { covered: true } : {}),
	});
}

/**
 * Storage-boundary redaction re-check: no password/token/credential-shaped
 * value may appear in any record (string, attribute, or field) that is
 * persisted. Extraction already redacts; this is the second gate.
 */
export function redactAndValidate({ elementRecords = [], frameRecords = [] } = {}) {
	const scrub = records => records.map(record => {
		const attributes = redactAttributes(record.attributes ?? {});
		const sensitive = valueMustBeRedacted({ inputType: record.inputType, name: attributes.name });
		const scrubbed = { ...record, attributes, value: sensitive ? undefined : record.value, text: sensitive ? '' : record.text };
		// The accessible name is value-derived for unlabeled inputs: scrub it too.
		if (sensitive && '_accessibleName' in scrubbed) scrubbed._accessibleName = '';
		if (sensitive && scrubbed.aria?.label) scrubbed.aria = { ...scrubbed.aria, label: '' };
		return scrubbed;
	});
	return { elementRecords: scrub(elementRecords), frameRecords: scrub(frameRecords) };
}
