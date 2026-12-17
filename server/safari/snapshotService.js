/**
 * Safari DOM Snapshot & Change Detection — Phase 05 · capture service
 * (ticket #23805).
 *
 * DOMSnapshotService: captures DOM snapshots through the Safari WebDriver
 * page facade and decodes them into the SAME record shape
 * dom/compare.js::compareSnapshots consumes (the Chrome path's
 * snapshotModel contract + fingerprint.js fingerprints).
 *
 * Capture flow (all browser access via facade.evaluate — the ONLY seam):
 *   1. pre structural digest (mutation-during-capture detector)
 *   2. SAFARI_DOM_SNAPSHOT_SCRIPT (bounded walk, shadow/iframe recursion)
 *   3. post structural digest — mismatch → honestly partial
 *   4. decode: raw records → compare-compatible element records with
 *      parentIndex/nodeIndex/attributes/textValue/state, redacted,
 *      fingerprinted via dom/fingerprint.js (pure, engine-agnostic)
 *   5. snapshotRecord via dom/snapshotModel.js (SNAPSHOT_STATUS honest)
 *
 * HONESTY: unit tests run against labeled fake drivers. Live WebKit
 * validation via QASE_WEBKIT_TESTS=1; real Safari deferred to a macOS
 * WebDriver endpoint.
 */
import { buildSafariSnapshotScript, SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT, SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT } from './snapshotScript.js';
import { safariResult } from './errors.js';
import { createSafariLogger } from './logging.js';
import { redactAttributes, valueMustBeRedacted } from '../dom/properties.js';
import { SNAPSHOT_STATUS, SNAPSHOT_CODES, SNAPSHOT_VERSION, createSnapshotRecord, createSnapshotSummary, newSnapshotId } from '../dom/snapshotModel.js';
import { fingerprintSnapshot } from '../dom/fingerprint.js';

const MAX_TEXT = 4000;

/** Creates the Safari DOM snapshot capture service. */
export function createSafariSnapshotService(options = {}) {
	const facade = options.facade ?? null;
	const logger = options.logger ?? createSafariLogger();
	const config = options.config ?? { maxElements: 20000, maxDepth: 60 };

	if (!facade) {
		throw Object.assign(new Error('createSafariSnapshotService requires a page facade.'), { code: 'SNAPSHOT_SERVICE_NO_FACADE' });
	}

	/** Evaluates a script, normalizing facade/driver result envelopes. */
	async function runScript(script) {
		const result = await facade.evaluate(script);
		const envelope = result?.ok !== undefined ? result : { ok: true, status: 'initialized', value: result };
		if (envelope.ok === false || ['capability_unsupported', 'failed'].includes(String(envelope.status))) {
			return { ok: false, reason: String(envelope.reason ?? envelope.error ?? 'evaluate rejected the script'), code: envelope.code ?? 'SAFARI_SNAPSHOT_EVALUATE_FAILED', data: envelope.data ?? null };
		}
		return { ok: true, value: envelope.value ?? envelope.data?.value ?? envelope };
	}

	/** Structural digest (cheap pre/post DOM mutation detector). */
	async function structuralDigest() {
		const out = await runScript(SAFARI_DOM_STRUCTURE_DIGEST_SCRIPT);
		if (!out.ok) return null;
		const value = out.value;
		return { digest: String(value?.digest ?? ''), elements: Number(value?.elements ?? 0) };
	}

	/**
	 * Captures a snapshot. context: { projectId, runId, pageUrl, sequenceNumber,
	 * testStep, checkpoint, readinessState, sessionId, executionId }.
	 */
	async function captureSnapshot(context = {}) {
		const timestamp = new Date().toISOString();
		const base = {
			projectId: context.projectId ?? 'unknown-project',
			runId: context.runId ?? 'unknown-run',
			pageUrl: context.pageUrl ?? 'about:blank',
			sequenceNumber: context.sequenceNumber ?? 0,
			testStep: context.testStep ?? null,
			checkpoint: context.checkpoint ?? null,
			readinessState: context.readinessState ?? null,
			sessionId: context.sessionId ?? null,
			executionId: context.executionId ?? null,
			timestamp,
			limits: { maxElements: config.maxElements, maxDepth: config.maxDepth },
			snapshotEngine: 'safari-webdriver',
		};

		const preDigest = await structuralDigest();
		const script = buildSafariSnapshotScript({ maxElements: config.maxElements, maxDepth: config.maxDepth });
		const captured = await runScript(script);
		if (!captured.ok) {
			return makeResult(base, SNAPSHOT_STATUS.FAILED, captured.reason, captured.code);
		}
		const payload = captured.value;
		if (!payload || !Array.isArray(payload.records)) {
			return makeResult(base, SNAPSHOT_STATUS.FAILED, 'The capture script returned no records array — refusing to fabricate a snapshot.', 'SAFARI_SNAPSHOT_EMPTY_PAYLOAD');
		}
		const postDigest = await structuralDigest();

		const decoded = decodeSafariSnapshotPayload(payload, { limits: base.limits });
		// A genuinely empty DOM (zero elements discovered) is an honest failure:
		// an empty snapshot is indistinguishable from "nothing was captured".
		if (decoded.counts.discovered === 0) {
			return makeResult(base, SNAPSHOT_STATUS.FAILED, 'The capture script discovered zero elements — refusing to fabricate an empty snapshot (blank page, wrong frame, or navigation in flight).', 'SAFARI_SNAPSHOT_EMPTY_DOCUMENT');
		}
		const fingerprinted = fingerprintSnapshot({ documents: decoded.documents });
		const mutationDuringCapture = Boolean(
			preDigest && postDigest && (preDigest.digest !== postDigest.digest || preDigest.elements !== postDigest.elements)
		);

		// Honest status resolution: FAILED never silently masked.
		const truncated = decoded.limitHit;
		const restrictionCount = decoded.restrictions.length;
		let status = SNAPSHOT_STATUS.COMPLETED;
		let reason = null;
		let code = null;
		if (mutationDuringCapture) {
			status = SNAPSHOT_STATUS.PARTIAL;
			reason = 'DOM changed during capture (pre/post structural digests differ): snapshot reflects a mid-mutation state and may be inconsistent.';
			code = 'SAFARI_SNAPSHOT_MUTATED_DURING_CAPTURE';
		} else if (truncated) {
			status = SNAPSHOT_STATUS.PARTIAL;
			reason = `Snapshot exceeded limits (elements: ${decoded.counts.discovered}/${config.maxElements}); truncated at the limit with the reason stated.`;
			code = 'SAFARI_SNAPSHOT_LIMIT_HIT';
		} else if (restrictionCount > 0 && decoded.restrictions.some(r => /cross-origin|closed shadow|max-depth/.test(String(r.reason)))) {
			// Cross-origin frames and closed shadow roots are restrictions, not
			// failures — but limits and depth truncation make the snapshot partial.
			status = SNAPSHOT_STATUS.PARTIAL;
			reason = 'Snapshot covers the main document and accessible frames; restrictions recorded for cross-origin frames / closed shadow roots / depth-truncated subtrees.';
			code = 'SAFARI_SNAPSHOT_RESTRICTED_COVERAGE';
		}

		return makeResult(base, status, reason, code, {
			documents: fingerprinted.documents,
			counts: decoded.counts,
			restrictions: decoded.restrictions,
			decodeNotes: decoded.decodeNotes,
			documentTitle: payload.documentTitle ?? null,
			documentUrl: payload.documentUrl ?? null,
			capturedAt: payload.capturedAt ?? timestamp,
			preDigest,
			postDigest,
		});
	}

	/** Settle probe for the readiness trigger. */
	async function settle() {
		const out = await runScript(SAFARI_DOM_SNAPSHOT_SETTLE_SCRIPT);
		return out.ok ? out.value : null;
	}

	return { captureSnapshot, settle, __runScript: runScript };
}

/**
 * Decodes a raw Safari capture payload into compare-compatible records.
 * Pure — no browser access; fully unit-testable.
 *
 * Raw record (snapshotScript.js) → decoded element record
 * (dom/compare.js fingerprint/compare conventions):
 *   nodeIndex (stable per document), frameId (contextId), nodeName (upper),
 *   nodeType 1, parentIndex (elementId → index), attributes (redacted),
 *   textValue (normalized directText), inputValue (runtime property,
 *   redacted for sensitive inputs), inputChecked, state, rect → bounds.
 *
 * Contexts map to documents: each distinct contextId path with a frame
 * segment becomes its own document ('document' main; 'document/frameX';
 * shadow contexts fold into their frame's document with the shadow context
 * noted — compareSnapshots fingerprints per-document).
 */
export function decodeSafariSnapshotPayload(payload, { limits = { maxElements: 20000, maxDepth: 60 } } = {}) {
	const records = Array.isArray(payload?.records) ? payload.records : [];
	const restrictions = Array.isArray(payload?.restrictions) ? payload.restrictions.map(Object.freeze) : [];
	const decodeNotes = [];
	const counts = { documents: 0, elements: 0, discovered: records.length, excluded: 0, decodeNotes: 0, interactive: 0 };
	const seen = new Map(); // elementId → nodeIndex
	const parents = new Map(); // elementId → parentElementId

	const outDocuments = [];
	const documentsByContext = new Map();
	let elementsBudget = limits.maxElements;
	let serverLimitHit = false;
	for (const record of records) {
		const contextId = String(record.contextId ?? 'document');
		const segments = contextId.split('/').filter(Boolean);
		const frameSegments = segments.filter(segment => /^frame/.test(segment));
		const documentKey = ['document', ...frameSegments].join('/');
		const list = documentsByContext.get(documentKey) ?? [];
		list.push(record);
		documentsByContext.set(documentKey, list);
	}

	for (const [documentKey, docRecords] of documentsByContext) {
		const frameId = documentKey;
		const elements = [];
		const capped = docRecords.length > elementsBudget ? docRecords.slice(0, elementsBudget) : docRecords;
		if (capped.length < docRecords.length) {
			serverLimitHit = true;
			decodeNotes.push(`Document ${documentKey}: truncated at ${capped.length}/${docRecords.length} records (element limit ${limits.maxElements}); the page total is reported honestly in counts.discovered.`);
		}
		elementsBudget -= capped.length;
		// index map for parentIndex resolution
		const indexByElementId = new Map(capped.map((record, index) => [String(record.elementId), index]));
		for (let i = 0; i < capped.length; i++) {
			const raw = capped[i];
			const tagName = String(raw.tagName ?? 'div');
			const attributes = redactAttributes(raw.attributes ?? {}, { inputType: String(raw.elementType ?? '').toLowerCase() });
			const parentElementId = raw.parentElementId ?? null;
			const parentIndex = parentElementId && indexByElementId.has(String(parentElementId)) ? indexByElementId.get(String(parentElementId)) : null;

			const node = {
				nodeIndex: i,
				frameId,
				parentIndex,
				nodeName: tagName.toUpperCase(),
				nodeType: 1,
				attributes,
				textValue: cap(normalizeText(raw.directText || raw.text)),
				inputValue: sensitiveInput(raw) ? undefined : cap(raw.valueProperty ?? raw.valueAttribute ?? null),
				inputChecked: raw.state?.checked === true ? true : null,
				bounds: raw.rect ?? null,
				nodeId: raw.elementId ?? null,
				childElementIds: raw.childElementIds ?? [],
				contextId: String(raw.contextId ?? 'document'),
				interactive: raw.interactive === true,
				visibilityState: raw.visibilityState ?? 'visible',
				state: raw.state ?? null,
				valueAttribute: sensitiveInput(raw) ? null : (raw.valueAttribute ?? null),
				classes: raw.classes ?? [],
				accessibleName: raw.accessibleName ?? null,
				role: raw.role ?? null,
				tagName,
			};
			elements.push(Object.freeze(node));
			counts.elements++;
			if (node.interactive) counts.interactive++;
		}
		counts.documents++;
		outDocuments.push(Object.freeze({
			frameId,
			documentURL: String(documentKey) === 'document' ? (payload?.documentUrl ?? null) : documentKey,
			title: String(documentKey) === 'document' ? (payload?.documentTitle ?? null) : null,
			elements: Object.freeze(elements),
		}));
	}

	counts.decodeNotes = decodeNotes.length;
	const limitHit = serverLimitHit || records.length >= limits.maxElements;
	return {
		documents: Object.freeze(outDocuments),
		restrictions: Object.freeze(restrictions),
		decodeNotes: Object.freeze(decodeNotes),
		counts: Object.freeze(counts),
		limitHit,
	};
}

function sensitiveInput(raw) {
	const inputType = String(raw.elementType ?? (raw.attributes ?? {}).type ?? '').toLowerCase();
	const name = String((raw.attributes ?? {}).name ?? '');
	return valueMustBeRedacted({ inputType, name });
}

function normalizeText(text) {
	const value = String(text ?? '').replace(/\s+/g, ' ').trim();
	return value;
}

function cap(value) {
	if (value === null || value === undefined) return null;
	const text = String(value);
	return text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) + '…' : text;
}

function makeResult(base, status, reason, code, extra = {}) {
	const snapshotId = newSnapshotId(base.runId, base.sequenceNumber);
	const record = createSnapshotRecord({
		...base,
		snapshotId,
		snapshotStatus: status,
		reason,
		code: code ?? null,
	});
	const summary = createSnapshotSummary({
		snapshotId,
		sequenceNumber: base.sequenceNumber,
		snapshotStatus: status,
		documents: extra.counts?.documents ?? 0,
		elements: extra.counts?.elements ?? 0,
		approxBytes: extra.approxBytes ?? 0,
		truncated: status === SNAPSHOT_STATUS.PARTIAL,
		reason: reason ?? null,
	});
	return Object.freeze({ ...record, ...extra, snapshotVersion: SNAPSHOT_VERSION, snapshotStatus: status, summary });
}

export { SNAPSHOT_STATUS, SNAPSHOT_CODES };
