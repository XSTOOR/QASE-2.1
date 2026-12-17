/**
 * Edge DOM inspection core — PHASE 03 prerequisite (#24452).
 *
 * Minimal honest Phase 03 for the Edge track: the catalog row is "DOM
 * structural inspection on real Edge through the shared engine-independent
 * core (server/dom/) plus the Edge adapter contract". This module is exactly
 * that wiring — NO new extraction engine:
 *
 *   - server/dom/extract.js extractDomHierarchy  (the TreeWalker walk)
 *   - server/dom/settle.js settleDom             (dynamic-churn settle)
 *   - server/dom/contextService.js               (page/shadow/frame contexts)
 *   - server/dom/properties.js redactAttributes  (record redaction)
 *
 * It deliberately EXCLUDES dom/shadow.js and dom/frames.js — those are the
 * Phase 04 tickets (#24453/#24454). Phase 03 output is the standard record
 * shape with Edge provenance (real-microsoft-edge-playwright) attached from
 * the Phase 02 session layer.
 *
 * Honesty contract: statuses COMPLETED / PARTIALLY_COMPLETED / FAILED with
 * real counts from the actual walk; no fabricated records.
 */
import { extractDomHierarchy, probeDocument } from '../dom/extract.js';
import { settleDom } from '../dom/settle.js';
import { createDomContextService, MAIN_FRAME_ID, CONTEXT_STATUS } from '../dom/contextService.js';
import { redactAttributes } from '../dom/properties.js';
import { identificationDiagnostics } from '../dom/diagnostics.js';
import { INTERACTIVE_TYPES } from '../dom/classify.js';
import { maskUrl } from '../runtime/collector.js';
import { newInspectionId } from '../dom/inspection.js';

export const EDGE_DOM_INSPECTION_VERSION = '1.0.0';

/**
 * The prompt's 9-state visibility vocabulary (#24449 spec) mapped onto the
 * shared engine's record fields. Every state carries HOW it was determined
 * (detection-method evidence), never just the label.
 */
export const EDGE_VISIBILITY_STATES = Object.freeze({
	VISIBLE: 'VISIBLE',
	HIDDEN: 'HIDDEN',
	NOT_RENDERED: 'NOT_RENDERED',
	ZERO_SIZE: 'ZERO_SIZE',
	OFFSCREEN: 'OFFSCREEN',
	OCCLUDED_OR_POTENTIALLY_OBSCURED: 'OCCLUDED_OR_POTENTIALLY_OBSCURED',
	DISABLED: 'DISABLED',
	READ_ONLY: 'READ_ONLY',
	UNKNOWN: 'UNKNOWN',
});

/**
 * Maps a shared-engine record to the prompt's visibility vocabulary with
 * detection-method evidence. Pure, browser-independent, honest: where the
 * shared record gives no signal (e.g. no rect), the state is UNKNOWN, not
 * guessed.
 */
export function edgeVisibilityState(record) {
	const computed = record.computed || {};
	const rect = record.rect || {};
	const state = record.visibilityState;
	const method = [];

	if (computed.display === 'none' || computed.visibility === 'hidden') {
		method.push('computed-style');
		return { state: computed.display === 'none' ? EDGE_VISIBILITY_STATES.NOT_RENDERED : EDGE_VISIBILITY_STATES.HIDDEN, method: method.join('+') };
	}
	// A record with no rect at all carries no geometry signal — UNKNOWN, not
	// a guessed zero-size. A present-but-zero rect is the honest ZERO_SIZE.
	const hasRect = record.rect && typeof record.rect.width === 'number';
	if (!hasRect) {
		method.push('no-signal');
		return { state: EDGE_VISIBILITY_STATES.UNKNOWN, method: method.join('+') };
	}
	if ((rect.width ?? 0) <= 0 || (rect.height ?? 0) <= 0) {
		method.push('rect');
		// A zero rect with a non-visibility reason is ZERO_SIZE, distinct from
		// HIDDEN (display:none/visibility:hidden).
		return { state: EDGE_VISIBILITY_STATES.ZERO_SIZE, method: method.join('+') };
	}
	if (record.inViewport === false) {
		method.push('rect');
		return { state: EDGE_VISIBILITY_STATES.OFFSCREEN, method: method.join('+') };
	}
	if (record.covered === true) {
		method.push('hit-test');
		return { state: EDGE_VISIBILITY_STATES.OCCLUDED_OR_POTENTIALLY_OBSCURED, method: method.join('+') };
	}
	if (record.interactionState?.disabled) {
		method.push('attribute');
		return { state: EDGE_VISIBILITY_STATES.DISABLED, method: 'attribute' };
	}
	if (record.interactionState?.readonly) {
		method.push('attribute');
		return { state: EDGE_VISIBILITY_STATES.READ_ONLY, method: 'attribute'  };
	}
	if (state === 'visible') {
		method.push('computed-style', 'rect');
		return { state: EDGE_VISIBILITY_STATES.VISIBLE, method: method.join('+') };
	}
	if (state === 'hidden' || state === 'partial') {
		method.push('computed-style');
		// 'partial' is the shared engine's honest label when signals conflict;
		// mapped to UNKNOWN with the evidence recorded rather than guessed.
		return { state: state === 'hidden' ? EDGE_VISIBILITY_STATES.HIDDEN : EDGE_VISIBILITY_STATES.UNKNOWN, method: method.join('+') };
	}
	method.push('no-signal');
	return { state: EDGE_VISIBILITY_STATES.UNKNOWN, method: method.join('+') };
}

/**
 * Dynamic capture: a second traversal after a configurable delay, reporting
 * added/removed elements honestly. Detection only — no interaction, no
 * MutationObserver subscription (Phase 09 owns streaming changes).
 */
async function captureDynamicDiff(page, extraction, { delayMs = 1500 } = {}) {
	if (delayMs <= 0) return null;
	const beforeIds = new Set(extraction.records.map(r => r.elementId));
	let status = 'not-compared';
	let addedIds = [];
	let removedIds = [];
	let afterCount = 0;
	const events = [];
	const beforeCount = beforeIds.size;
	try {
		await delay(delayMs);
		const second = await extractDomHierarchy(page, { limit: 20000, maxDepth: 32 });
		const afterIds = new Set(second.records.map(r => r.elementId));
		addedIds = [...afterIds].filter(id => !beforeIds.has(id));
		removedIds = [...beforeIds].filter(id => !afterIds.has(id));
		afterCount = afterIds.size;
		status = 'compared';
	} catch (error) {
		events.push({ kind: 'dynamic-diff-failed', detail: String(error?.message ?? error).slice(0, 200) });
		status = 'failed';
	}
	return { status, delayMs, beforeCount, afterCount, addedIds, removedIds, events };
}

async function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Default limits (aligned with the shared engine's DEFAULT_LIMITS). */
const DEFAULT_LIMITS = Object.freeze({ maxNodes: 20000, maxDepth: 32, quietMs: 300 });

/**
 * Run the shared DOM hierarchy extraction on an Edge session's page.
 *
 * @param {object} options
 * @param {object} options.page live Playwright page from an Edge session (sessionManager data.page)
 * @param {string} [options.sessionId] Edge session id for provenance
 * @param {string} [options.url] requested URL (defaults to page.url())
 * @param {object} [options.limits] { maxNodes, maxDepth, quietMs } overrides
 * @param {object} [options.sessionInfo] session metadata snapshot (browserName/browserVersion/channel/headless)
 * @param {() => boolean} [options.signal] cooperative cancellation between phases
 * @returns {Promise<object>} Edge DOM inspection payload (standard record shape + edge metadata)
 */
export async function runDomInspectionForEdge(options = {}) {
	const { page, sessionId = null, limits = {}, sessionInfo = null, signal = null } = options;
	if (!page || typeof page.evaluate !== 'function') {
		return failure('inspection_failed', 'Edge DOM inspection needs a live Edge session page (Phase 02 sessionManager data.page).');
	}
	const url = options.url ?? (typeof page.url === 'function' ? safeUrl(page.url()) : null) ?? 'about:blank';
	const effectiveLimits = { ...DEFAULT_LIMITS, ...limits };
	const aborted = () => Boolean(signal?.aborted);
	const events = [];
	const note = (kind, detail) => { events.push({ kind, detail, ts: new Date().toISOString() }); };
	const startedAt = new Date().toISOString();

	// Context registry — one service per execution (shared model, Edge-seeded).
	const contextService = createDomContextService({ pageUrl: url });
	const pageContextId = contextService.registerPage({ pageUrl: url });

	// Phase 0 — document probe (doctype/title/readyState/url). Never fatal: a
	// failed probe is recorded, the walk still runs.
	let documentFacts = null;
	try {
		documentFacts = await probeDocument(page);
		note('probed', `readyState=${documentFacts?.readyState} title=${documentFacts?.title ? 'present' : 'absent'}`);
	} catch (error) {
		note('probe-failed', String(error?.message ?? error).slice(0, 200));
	}

	// Phase 1 — settle (dynamic churn) — a failure is recorded, never fatal to the walk itself.
	let dynamic = null;
	try {
		dynamic = await settleDom(page, { quietMs: effectiveLimits.quietMs });
		if (dynamic && dynamic.settled === false && dynamic.mutations === -1) {
			note('settle-failed', dynamic.reason ?? 'The settle probe could not run.');
		} else {
			note('settled', `settled=${dynamic.settled} mutations=${dynamic.mutations}`);
		}
	} catch (error) {
		note('settle-failed', String(error?.message ?? error).slice(0, 200));
	}

	// Phase 2 — the shared extraction walk over the Edge page.
	let extraction = null;
	let criticalFailure = null;
	try {
		extraction = await extractDomHierarchy(page, { limit: effectiveLimits.maxNodes, maxDepth: effectiveLimits.maxDepth });
		note('extracted', `records=${extraction.counts.inspected}/${extraction.counts.discovered} stopped=${extraction.stopped}`);
	} catch (error) {
		criticalFailure = String(error?.message ?? error).split('\n')[0].slice(0, 300);
		note('extraction-failed', criticalFailure);
	}

	if (aborted()) {
		note('cancelled', 'inspection cancelled after the extraction phase; partial records are preserved');
		contextService.setStatus(pageContextId, CONTEXT_STATUS.CANCELLED, { note: 'cancelled after extraction' });
	}

	// Phase 3 — redaction of every element record (security boundary before storage).
	const records = extraction?.records?.map((record) => ({
		...record,
		attributes: redactAttributes(record.attributes ?? {}),
		frameId: MAIN_FRAME_ID,
		contextId: pageContextId,
	})) ?? [];

	// Honest status: COMPLETED only when the walk finished unbounded and uncancelled;
	// PARTIALLY_COMPLETED when the walk hit a limit or cancellation; FAILED when the walk itself died.
	let inspectionStatus;
	let reasons = [];
	if (criticalFailure) {
		inspectionStatus = 'failed';
		reasons = [`The Edge page could not be inspected: ${criticalFailure}`];
	} else if (aborted()) {
		inspectionStatus = 'cancelled';
		reasons = ['Inspection was cancelled; the reported records are the partial set collected before cancellation.'];
	} else if (extraction?.stopped === 'limit' || extraction?.stopped === 'depth-limit') {
		inspectionStatus = 'partially-completed';
		reasons = [`The walk stopped early (${extraction.stopped}); uninspected=${extraction.counts.uninspected}.`];
	} else if (dynamic && dynamic.settled === false) {
		inspectionStatus = 'partially-completed';
		reasons = [extraction?.dynamic?.settleReason ?? 'The DOM kept changing during inspection.'];
	} else {
		inspectionStatus = 'completed';
	}
	contextService.setElementCount(pageContextId, records.length);
	contextService.completeContext(pageContextId, {
		elementCount: records.length,
		partial: inspectionStatus !== 'completed',
	});

	// Phase 3 — visibility vocabulary mapping + summary diagnostics (#24449):
	// map each record to the prompt's 9-state vocabulary with method evidence.
	for (const record of records) {
		const mapped = edgeVisibilityState(record);
		record.visibility = mapped;
	}
	const visibilityTally = { ...EDGE_VISIBILITY_STATES };
	for (const key of Object.keys(visibilityTally)) visibilityTally[key] = 0;
	for (const record of records) visibilityTally[record.visibility.state] = (visibilityTally[record.visibility.state] ?? 0) + 1;

	// Phase 4 — dynamic capture (only when a delay is configured and the walk
	// succeeded): a second traversal, honest added/removed diff, no interaction.
	let dynamicDiff = null;
	if (extraction && !criticalFailure && !aborted()) {
		dynamicDiff = await captureDynamicDiff(page, extraction, { delayMs: effectiveLimits.dynamicDelayMs ?? 0 });
		if (dynamicDiff) {
			note('dynamic-diff', `status=${dynamicDiff.status} added=${dynamicDiff.addedIds.length} removed=${dynamicDiff.removedIds.length}`);
		}
	}

	const inspectionId = newInspectionId(sessionId ?? 'edge-inspection', ++inspectionIdSeq);
	let inspectionIdCounter = 0;

	// Error records with the full association chain (spec: errors never
	// terminate the whole-page inspection, and carry sessionId/page/frame).
	const errors = [];
	if (criticalFailure) {
		errors.push({
			errorId: `err-${(inspectionIdCounter++).toString(36)}`,
			inspectionId, sessionId, pageId: pageContextId, frameId: MAIN_FRAME_ID,
			operation: 'extractDomHierarchy', category: 'extraction-failed',
			message: criticalFailure, timestamp: new Date().toISOString(),
			recovery: 'no-recovery; the shared walk failed for this page',
		});
	}
	if (documentFacts?.error) {
		errors.push({
			errorId: `err-${(inspectionIdCounter++).toString(36)}`,
			inspectionId, sessionId, pageId: pageContextId, frameId: MAIN_FRAME_ID,
			operation: 'probeDocument', category: 'document-probe-error',
			message: String(documentFacts.error).slice(0, 200), timestamp: new Date().toISOString(),
			recovery: 'recorded; inspection proceeded without document facts',
		});
	}
	for (const event of events) {
		if (event.kind === 'settle-failed' || event.kind === 'dynamic-diff-failed') {
			errors.push({
				errorId: `err-${(inspectionIdCounter++).toString(36)}`,
				inspectionId, sessionId, pageId: pageContextId, frameId: MAIN_FRAME_ID,
				operation: event.kind, category: event.kind, message: String(event.detail).slice(0, 200),
				timestamp: event.ts, recovery: 'recorded; inspection continued',
			});
	}
	}

	// Summary + reused diagnostics (informational, never executed, never
	// auto-classified as security issues).
	const diagnostics = identificationDiagnostics(records);
	const summary = {
		interactiveElements: records.filter(r => INTERACTIVE_TYPES.has(r.elementType)).length,
		visibleElements: visibilityTally.VISIBLE,
		hiddenElements: visibilityTally.HIDDEN + visibilityTally.NOT_RENDERED,
		disabledElements: records.filter(r => r.interactionState?.disabled).length,
		readOnlyElements: records.filter(r => r.interactionState?.readonly).length,
		duplicateIds: diagnostics.filter(d => d.kind === 'duplicate-id').length,
		offscreen: visibilityTally.OFFSCREEN,
		occluded: visibilityTally.OCCLUDED_OR_POTENTIALLY_OBSCURED,
		frameCount: 1, // Phase 03: main frame only; Phase 04 adds frames/shadow traversal.
		inspectionErrors: errors.length,
	};

	return {
		inspectionId,
		inspectionVersion: EDGE_DOM_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_03',
		sessionId,
		pageUrl: maskUrl(url),
		document: documentFacts,
		edge: {
			provenance: 'real-microsoft-edge-playwright',
			...(sessionInfo?.browserName ? { browserName: sessionInfo.browserName } : {}),
			...(sessionInfo?.browserVersion ? { browserVersion: sessionInfo.browserVersion } : {}),
			...(sessionInfo?.browserChannel ? { browserChannel: sessionInfo.browserChannel } : {}),
			...(sessionInfo?.edgeStrategy ? { edgeStrategy: sessionInfo.edgeStrategy } : {}),
			...(sessionInfo?.headless !== undefined ? { headless: sessionInfo.headless } : {}),
		},
		startedAt,
		finishedAt: new Date().toISOString(),
		status: { inspectionStatus, reasons },
		counts: extraction?.counts ?? { discovered: 0, inspected: 0, excluded: 0, uninspected: 0 },
		records,
		contexts: { tree: contextService.tree(), counts: contextService.counts(), generation: contextService.generation },
		dynamic,
		dynamicDiff,
		errors,
		diagnostics,
		summary,
		events,
	};
}

/** Monotonic per-module sequence for inspection ids (module-scoped, honest: ids are unique per process, not per run). */
let inspectionIdSeq = 0;

function failure(status, reason) {
	return {
		inspectionVersion: EDGE_DOM_INSPECTION_VERSION,
		inspectionPhase: 'PHASE_03',
		sessionId: null,
		status: { inspectionStatus: status, reasons: [reason] },
		counts: { discovered: 0, inspected: 0, excluded: 0, uninspected: 0 },
		records: [],
		contexts: null,
		events: [{ kind: 'failure', detail: reason, ts: new Date().toISOString() }],
	};
}

function safeUrl(value) {
	try { return String(value).slice(0, 500); } catch { return null; }
}
