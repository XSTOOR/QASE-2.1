/**
 * Safari DOM Intelligence Engine — Phase 03 · inspection runner (ticket #23532).
 *
 * Orchestrates the full 26-field inspection through the Safari page facade:
 * 1. evaluate V2 extraction script (read-only, in-page JS DOM APIs only);
 * 2. map path-string contexts onto the dom contextService registry;
 * 3. link hierarchy (parentElementId/childElementIds already in raw data);
 * 4. fingerprint records (inspectionFingerprint.js);
 * 5. classify + redact + interactionState;
 * 6. assemble validated 26-field records (createInspectionRecord);
 * 7. build honest summary.
 *
 * Every browser touch goes through server/safari/pageFacade.js — no CDP,
 * no Chromium APIs, never Playwright WebKit as Safari.
 *
 * HONESTY: unit tests run this against LABELED FAKES (fakeDriver). Live
 * Safari validation is deferred until a real macOS WebDriver endpoint
 * exists (deviation authorized 2026-12-08). Selector round-trip
 * validation runs in Ticket #23533.
 */
import { SAFARI_DOM_EXTRACTION_SCRIPT_V2, SAFARI_DOM_CLOSED_SHADOW_PROBE } from './inspectionScript.js';
import { wrapTrusted, scriptSource } from './trustedProbe.js';
import { newInspectionId } from '../dom/inspection.js';
import { generateSelectors, validateSelectorsOnFacade, stampSelectorStatuses, safariSelectorSummary } from './inspectionSelectors.js';
import {
	assembleElementRecord,
	fingerprintRawNodes,
	buildContextRegistry,
	createSafariInspectionSummary,
	INSPECTION_STATUS_COMPLETED,
	INSPECTION_STATUS_RESTRICTED,
	MAIN_FRAME_ID
} from './inspectionRecords.js';

const EMPTY = Object.freeze({});

function sanitizeRestrictions(restrictions) {
	return (restrictions ?? []).map(restriction => ({
		contextId: String(restriction.contextId ?? restriction.frame ?? 'document'),
		frame: restriction.frame ?? null,
		reason: String(restriction.reason ?? 'restricted'),
		recordedAt: new Date().toISOString()
	}));
}

/**
 * Runs the full inspection for one page.
 * @param {object} params
 * @param {object} params.facade Safari page facade (the only browser seam)
 * @param {object} params.identity { projectId, runId, pageUrl, frameId?, inspectionId, timestamp? }
 * @param {object} [params.logger] safari logger
 * @returns {Promise<object>} honest safariResult envelope (statuses.js vocabulary)
 */
export async function runDomInspection({ facade, identity, logger = null }) {
	if (!facade) throw new TypeError('safari DOM inspection runner requires a page facade');
	if (!identity || !identity.projectId || !identity.runId || !identity.pageUrl) {
		throw new TypeError('safari DOM inspection runner requires identity { projectId, runId, pageUrl }');
	}
	const log = logger ?? { info() {}, event() { return {}; } };
	log.info?.('safari-dom-inspection:start', { pageUrl: identity.pageUrl, inspectionId: identity.inspectionId });

	const extraction = await facade.evaluate(wrapTrusted`return ${SAFARI_DOM_EXTRACTION_SCRIPT_V2}`);
	if (!extraction || extraction.ok !== true) {
		// Facade-level failures keep their honest status verbatim (e.g.
		// capability_unsupported, connection_failed) — never laundered into
		// initialization_failed. Only payload-shape problems are ours.
		return { ...extraction, reason: extraction?.reason ?? 'extraction script failed on the page facade', data: null };
	}
	const payload = extraction.value;
	if (!payload || typeof payload !== 'object' || !Array.isArray(payload.records)) {
		return { ok: false, status: 'initialization_failed', reason: 'unexpected payload shape from extraction script', data: null };
	}

	// Closed shadow hosts are honestly probed (best-effort heuristic).
	const closedProbe = await facade.evaluate(wrapTrusted`return ${SAFARI_DOM_CLOSED_SHADOW_PROBE}`);
	const closedShadowHosts = Array.isArray(closedProbe?.value?.closedShadowHosts)
		? closedProbe.value.closedShadowHosts
		: [];

	const timestamp = identity.timestamp ?? new Date().toISOString();
	const frameId = identity.frameId ?? MAIN_FRAME_ID;
	const inspectionId = identity.inspectionId ?? newInspectionId();
	const runId = identity.runId ?? newInspectionId();
	const projectId = identity.projectId ?? 'safari-dom-inspection';
	// The in-page script's measured documentUrl is the ground truth for the
	// inspected page — identity.pageUrl is only a caller hint (and about:blank
	// placeholder otherwise).
	const pageUrl = payload.documentUrl ?? identity.pageUrl ?? 'about:blank';

	// Context tree registry (path strings → registry contextIds).
	const { service, contextByRawId } = buildContextRegistry(payload);

	// Fingerprints (grouped per document; collisions degrade confidence honestly).
	const fingerprints = fingerprintRawNodes(payload.records, { frameId });

	// Selector generation (pure dom/selectors.js builders) on the raw tree —
	// BEFORE assembly so records carry their selectors through validation.
	const generated = generateSelectors(payload.records);

	// Passive round-trip validation through the facade (chunked, honest
	// not-verified on failure).
	const validation = await validateSelectorsOnFacade(facade, generated.records);

	// Assemble validated 26-field records.
	const records = [];
	for (const raw of generated.records) {
		const rawContextId = String(raw.contextId ?? 'document');
		const contextEntry = contextByRawId.get(rawContextId) ?? contextByRawId.get('document');
		const context = {
			contextId: contextEntry?.contextId ?? `ctx-page-unknown`,
			parentContextId: contextEntry?.parentContextId ?? null
		};
		const fingerprintEntry = fingerprints.get(raw.elementId);
		// Elements whose context is restricted record as restricted honestly.
		const stamp = {
			fingerprint: fingerprintEntry?.fingerprint ?? null,
			fingerprintConfidence: fingerprintEntry?.confidence ?? null,
			inspectionStatus: contextEntry?.status === 'restricted' ? INSPECTION_STATUS_RESTRICTED : INSPECTION_STATUS_COMPLETED,
			childOptions: raw.childOptions ?? EMPTY
		};
		try {
			records.push(assembleElementRecord(raw, { ...identity, projectId, runId, pageUrl, frameId, inspectionId, timestamp }, context, stamp));
		} catch (error) {
			// Honest per-record failure: record the failure, never fabricate a record.
			log.info?.('safari-dom-inspection:record-failed', { elementId: raw.elementId, error: String(error?.message ?? error) });
			records.push(Object.freeze({
				elementId: raw.elementId,
				tagName: raw.tagName,
				inspectionStatus: 'failed',
				failureReason: String(error?.message ?? error)
			}));
		}
	}

	const restrictions = sanitizeRestrictions(payload.restrictions);

	// Six-status selector vocabulary + reliability stamped onto assembled
	// records from the validation counts (ticket #23533). Records are frozen —
	// stamping returns new objects; keep the same array order.
	const stamped = stampSelectorStatuses(records, validation);
	records.length = 0;
	records.push(...stamped);
	const selectorSummary = safariSelectorSummary(records);

	const pageStatus = restrictions.length || closedShadowHosts.length ? 'partially completed' : INSPECTION_STATUS_COMPLETED;
	const summary = createSafariInspectionSummary({ ...identity, projectId, runId, pageUrl, frameId, inspectionId, timestamp }, records, { pageStatus });

	log.info?.('safari-dom-inspection:done', { elements: records.length, restrictions: restrictions.length });

	return {
		ok: true,
		status: 'initialized',
		data: {
			inspectionId,
			documentUrl: payload.documentUrl ?? identity.pageUrl,
			extractedAt: payload.extractedAt ?? timestamp,
			records,
			restrictions,
			closedShadowHosts,
			contexts: service.list(),
			contextTree: service.tree(),
			selectorSummary,
			summary
		}
	};
}

export { SAFARI_DOM_EXTRACTION_SCRIPT_V2 };
