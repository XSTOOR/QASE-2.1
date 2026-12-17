/**
 * Edge Phase 05 · DOM snapshot capture service (ticket #24476).
 *
 * REUSE ONLY — this module does NOT re-implement snapshotting:
 *   - server/dom/snapshot.js captureSnapshot: CDP DOMSnapshot capture,
 *     decode, redaction, size limits, honest partial status.
 *   - server/edge/snapshotCdp.js: contract adapter (edge {ok,result} →
 *     qa-style {status,result}) so the shared engine runs on the Edge
 *     per-session CDP service unchanged.
 *   - server/dom/extract.js extractDomHierarchy: the Playwright evaluate
 *     fallback path (same TreeWalker walk the Phase 03 inspection uses —
 *     one walk, one extraction, no duplicate engine).
 *   - server/dom/settle.js settleDom: readiness quiet-window.
 *   - server/dom/snapshotModel.js: record model + id minting.
 *
 * What this module adds for the Edge track:
 *   - Capture triggers (initial/baseline, before/after-interaction,
 *     after-navigation, after-delay, after-mutations, periodic OFF by
 *     default, after-failed-interaction) with parentSnapshotId lineage.
 *   - Readiness resolution DOM_READY / DOM_CONTENT_LOADED /
 *     PAGE_LOAD_COMPLETE / NETWORK_IDLE / CUSTOM_READINESS_CONDITION /
 *     TIMEOUT_WITH_PARTIAL_SNAPSHOT — NETWORK_IDLE is never the only gate
 *     (the settle quiet-window always gates too).
 *   - Fingerprint-phase normalization to the shared snapshot element
 *     shape so downstream compare.js/fingerprint.js run unchanged.
 *
 * Honesty contract: statuses come from the SHARED vocabulary
 * (completed / 'partially completed' / failed / skipped) — no fabricated
 * completeness, no silent truncation, no invented content.
 */
import { createHash } from 'node:crypto';
import { captureSnapshot as sharedCaptureSnapshot, DEFAULT_SNAPSHOT_LIMITS, DEFAULT_CSS_PROPS } from '../dom/snapshot.js';
import { extractDomHierarchy } from '../dom/extract.js';
import { settleDom } from '../dom/settle.js';
import { maskUrl } from '../runtime/collector.js';
import { createEdgeSnapshotCdpManager } from './snapshotCdp.js';

export const EDGE_SNAPSHOT_SERVICE_VERSION = '1.0.0';

/** Snapshot capture triggers (Phase 05 §3). */
export const EDGE_SNAPSHOT_TRIGGERS = Object.freeze([
	'initial',
	'manual',
	'before-interaction',
	'after-interaction',
	'after-navigation',
	'after-delay',
	'after-mutations',
	'periodic',
	'after-failed-interaction',
	'checkpoint',
]);

/** Readiness conditions (Phase 05 §3). */
export const EDGE_SNAPSHOT_READINESS = Object.freeze({
	DOM_READY: 'DOM_READY',
	DOM_CONTENT_LOADED: 'DOM_CONTENT_LOADED',
	PAGE_LOAD_COMPLETE: 'PAGE_LOAD_COMPLETE',
	NETWORK_IDLE: 'NETWORK_IDLE',
	CUSTOM_READINESS_CONDITION: 'CUSTOM_READINESS_CONDITION',
	TIMEOUT_WITH_PARTIAL_SNAPSHOT: 'TIMEOUT_WITH_PARTIAL_SNAPSHOT',
});

const DEFAULT_OPTIONS = Object.freeze({
	quietMs: 300,
	readiness: 'dom-ready',
	networkIdleTimeoutMs: 3000,
	periodicIntervalMs: 0, // periodic OFF by default (0 = disabled)
	limits: DEFAULT_SNAPSHOT_LIMITS,
	cssProps: DEFAULT_CSS_PROPS,
});

/**
 * Resolves readiness for a capture. Every path includes the bounded settle
 * probe (quiet window) — NETWORK_IDLE is never the only gate. Returns
 * { readiness, ready, reason, settle } where a false `ready` means the
 * capture should be recorded partial with `reason` (honest), never a
 * fabricated complete capture.
 *
 * `readiness` option values: 'dom-ready' (default) | 'load' |
 * 'network-idle' | 'custom'. Custom uses `customCondition` (a
 * () => Promise<{ready, missing?}>) — default waitForReadiness contract.
 */
async function resolveReadiness(page, options) {
	const mode = String(options.readiness ?? 'dom-ready');
	let readiness = EDGE_SNAPSHOT_READINESS.DOM_READY;
	let reason = null;

	if (mode === 'load') {
		readiness = EDGE_SNAPSHOT_READINESS.PAGE_LOAD_COMPLETE;
		try {
			await page.waitForLoadState('load', { timeout: options.networkIdleTimeoutMs ?? 3000 });
		} catch {
			readiness = EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT;
			reason = 'The page did not reach load state within the bounded budget.';
		}
	} else if (mode === 'network-idle') {
		// NETWORK_IDLE never stands alone: bounded wait + settle probe below.
		readiness = EDGE_SNAPSHOT_READINESS.NETWORK_IDLE;
		try {
			await page.waitForLoadState('networkidle', { timeout: options.networkIdleTimeoutMs ?? 3000 });
		} catch {
			// Not fatal: the settle probe still gates; recorded honestly.
			readiness = EDGE_SNAPSHOT_READINESS.DOM_CONTENT_LOADED;
			reason = 'networkidle was not reached within the bounded budget; the settle quiet-window is the fallback gate.';
		}
	} else if (mode === 'custom' && typeof options.customCondition === 'function') {
		readiness = EDGE_SNAPSHOT_READINESS.CUSTOM_READINESS_CONDITION;
		try {
			const custom = await options.customCondition(page);
			if (!custom?.ready) {
				readiness = EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT;
				reason = custom?.reason ?? 'The custom readiness condition was not met.';
			}
		} catch (error) {
			readiness = EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT;
			reason = String(error?.message ?? error).split('\n')[0].slice(0, 200);
		}
	}

	// The settle quiet-window ALWAYS gates (bounded, honest churn report).
	const settle = await settleDom(page, { quietMs: options.quietMs ?? 300 }).catch(() => null);
	if (settle && settle.settled === false) {
		const churnReason = settle.reason ?? 'The DOM kept changing within the bounded quiet window.';
		if (readiness !== EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT) {
			readiness = EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT;
			reason = churnReason;
		}
	}
	return { readiness, ready: readiness !== EDGE_SNAPSHOT_READINESS.TIMEOUT_WITH_PARTIAL_SNAPSHOT, reason, settle };
}

/**
 * Shared-extraction path: runs the CDP engine through the Edge adapter.
 * Returns the shared engine's record (frozen) or null when the CDP path
 * must be skipped (adapter reports skipped/failed) — the caller falls back.
 */
async function captureViaCdp({ page, cdpService, sessionId, context, options, diagnostics }) {
	if (!cdpService) return null;
	const cdpManager = createEdgeSnapshotCdpManager({ cdpService, diagnostics });
	// The shared engine requires a "bridge" — the adapter is the bridge.
	const bridge = cdpManager;
	const record = await sharedCaptureSnapshot({
		bridge,
		page,
		cdp: cdpManager,
		cssProps: options.cssProps,
		limits: options.limits,
		context: { ...context, projectId: context.projectId ?? 'edge', runId: context.runId ?? sessionId ?? 'edge-run' },
	});
	return record;
}

/**
 * Playwright evaluate fallback path. Runs the SAME TreeWalker walk the
 * Phase 03 inspection uses and normalizes the records to the shared
 * snapshot element shape (documents[].elements[] with parentIndex /
 * attributes / textValue) so compare/fingerprint run unchanged.
 * Records `methodProvenance: 'playwright-evaluate'` — honest fallback,
 * never presented as a CDP capture.
 */
async function captureViaEvaluate({ page, limits, context, walkResult = null }) {
	const extraction = walkResult ?? await extractDomHierarchy(page, {
		limit: limits.maxNodes,
		maxDepth: 32,
	});
	const elements = (extraction.records ?? []).map((record, index) => Object.freeze({
		nodeIndex: index,
		frameId: 'main',
		backendNodeId: null,
		parentIndex: record.parentIndex ?? null,
		nodeName: record.tagName ? record.tagName.toUpperCase() : 'UNKNOWN',
		nodeType: 1,
		attributes: record.attributes ?? {},
		nodeValue: null,
		textValue: (record.directText || record.text || null),
		inputValue: record.interactionState?.value,
		inputChecked: record.interactionState?.checked ?? null,
		bounds: record.rect ? Object.freeze({ x: record.rect.x, y: record.rect.y, width: record.rect.width, height: record.rect.height }) : null,
		styles: Object.freeze({
			display: record.computed?.display ?? null,
			visibility: record.computed?.visibility ?? null,
			opacity: record.computed?.opacity ?? null,
			position: record.computed?.position ?? null,
		}),
	}));
	const truncated = extraction.stopped === 'limit' || extraction.stopped === 'depth-limit';
	const approxBytes = JSON.stringify({ documents: [{ elements }] }).length;
	const record = {
		snapshotVersion: '1.0.0',
		snapshotId: null, // minted by the caller
		snapshotStatus: truncated ? 'partially completed' : 'completed',
		reason: truncated ? `The evaluate walk stopped early (${extraction.stopped}); uninspected=${extraction.counts?.uninspected ?? 0}.` : null,
		code: truncated ? 'EDGE_SNAPSHOT_WALK_LIMIT' : null,
		documents: [Object.freeze({
			frameId: 'main',
			documentURL: context.pageUrl ?? 'about:blank',
			title: null,
			elements: Object.freeze(elements),
		})],
		counts: Object.freeze({
			documents: 1,
			elements: elements.length,
			discovered: Number.isFinite(extraction.counts?.discovered) ? extraction.counts.discovered : elements.length,
			excluded: 0,
			decodeNotes: 0,
		}),
		approxBytes,
		methodProvenance: 'playwright-evaluate',
	};
	return record;
}

/** Deep-freeze helper for returned snapshot records. */
function deepFreeze(value) {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const key of Object.keys(value)) deepFreeze(value[key]);
	}
	return value;
}

/**
 * Creates the Edge snapshot capture service bound to a session page.
 *
 * @param {object} options
 *   - page: live Playwright page from the Edge session (sessionManager data.page)
 *   - sessionId: Edge session id for correlation/provenance
 *   - sessionInfo: session metadata (browserName/browserVersion/channel/headless)
 *   - cdpService: createEdgeCdpSessionService() result (optional; adapter
 *     reports skipped honestly when absent)
 *   - diagnostics: createEdgeDiagnostics() result (logging)
 *   - limits / cssProps / quietMs / readiness / networkIdleTimeoutMs /
 *     periodicIntervalMs: capture configuration
 *   - executionId: optional phase-execution correlation id
 *   - url: requested target URL (defaults to page.url())
 * @returns service { capture, sequence, baselineId, latest, history }
 *   capture({ trigger, parentId?, readiness?, customCondition? }) → record
 */
export function createEdgeSnapshotService(options = {}) {
	const { page, sessionId = null, sessionInfo = null, cdpService = null, diagnostics = null, executionId = null } = options;
	const config = { ...DEFAULT_OPTIONS, ...options };
	let sequenceNumber = 0;
	let baselineId = null;
	const history = [];

	const diag = (name, fields = {}) => {
		diagnostics?.event?.('PAGE_CREATION', name, fields);
	};

	function safePageUrl() {
		try { return typeof page?.url === 'function' ? String(page.url()).slice(0, 500) : 'about:blank'; } catch { return 'about:blank'; }
	}

	/**
	 * Capture a snapshot on the live Edge page.
	 *
	 * @param {object} captureOptions
	 *   - trigger: one of EDGE_SNAPSHOT_TRIGGERS (default 'manual')
	 *   - parentId: explicit parent snapshot id (default: previous snapshot)
	 *   - readiness/customCondition: one-off readiness overrides
	 */
	async function capture(captureOptions = {}) {
		const trigger = EDGE_SNAPSHOT_TRIGGERS.includes(captureOptions.trigger) ? captureOptions.trigger : 'manual';
		const opts = { ...config, readiness: captureOptions.readiness ?? config.readiness, customCondition: captureOptions.customCondition ?? config.customCondition };
		const startedAt = new Date().toISOString();
		const pageUrl = safePageUrl();

		if (!page || typeof page.evaluate !== 'function' || page.isClosed?.()) {
			return failedRecord(trigger, pageUrl, 'EDGE_SNAPSHOT_PAGE_CLOSED', 'The Edge session page is not available for snapshot capture.');
		}

		// Readiness resolution (bounded, honest).
		const readinessResult = await resolveReadiness(page, opts);
		if (!readinessResult.ready) {
			diag('edge.snapshot.readiness-timeout', { trigger, readiness: readinessResult.readiness });
		}

		const context = {
			projectId: 'edge',
			runId: sessionId ?? 'edge-run',
			pageUrl,
			sequenceNumber: 0, // set below
			testStep: trigger,
			checkpoint: trigger === 'checkpoint' ? captureOptions.checkpoint ?? 'snapshot-checkpoint' : null,
			readinessState: readinessResult.readiness,
		};

		// Primary path: CDP DOMSnapshot via the shared engine + Edge adapter.
		let record = null;
		let methodProvenance = null;
		let cdpFallbackReason = null;
		if (cdpService) {
			record = await captureViaCdp({ page, cdpService, sessionId, context, options: opts, diagnostics });
			if (record && record.snapshotStatus === 'completed' && record.methodProvenance !== 'playwright-evaluate') {
				methodProvenance = 'cdp';
			} else if (record) {
				// Shared engine skipped/failed the CDP path — fall back, record why.
				cdpFallbackReason = record.reason ?? 'The CDP snapshot path did not complete.';
				record = null;
			}
		} else {
			cdpFallbackReason = 'No CDP service bound to this Edge session.';
		}

		// Fallback path: Playwright evaluate (same shared walk).
		if (!record) {
			record = await captureViaEvaluate({ page, limits: opts.limits, context, walkResult: config._walkResult ?? null }).catch((error) => {
				const reason = String(error?.message ?? error).split('\n')[0].slice(0, 300);
				return { __criticalFailure: reason };
			});
			if (record?.__criticalFailure) {
				return failedRecord(trigger, pageUrl, 'EDGE_SNAPSHOT_CAPTURE_FAILED', record.__criticalFailure);
			}
			methodProvenance = 'playwright-evaluate';
		}

		// Final honest status: partial when readiness timed out (unless the
		// capture already reports a worse/failed status).
		const captureStatus = record.snapshotStatus;
		let status = captureStatus;
		let reason = record.reason ?? null;
		let code = record.code ?? null;
		if (readinessResult.ready === false && status === 'completed') {
			status = 'partially completed';
			reason = readinessResult.reason;
			code = 'EDGE_SNAPSHOT_READINESS_TIMEOUT';
		}

		// Ids + lineage.
		sequenceNumber += 1;
		const snapshotId = `edge-snap-${sessionId ? String(sessionId).slice(0, 16) : 'session'}-${sequenceNumber}`;
		const parentId = captureOptions.parentId ?? (history.length ? history[history.length - 1].snapshotId : null);
		const parentSnapshotId = trigger === 'initial' ? null : parentId;

		const finalRecord = {
			...record,
			snapshotId,
			snapshotStatus: status,
			reason,
			code,
			snapshotVersion: record.snapshotVersion ?? '1.0.0',
			// Phase 05 §4 record fields
			executionId,
			sessionId,
			pageId: sessionId ? `page-${String(sessionId).slice(0, 12)}` : null,
			documentId: record.documents?.[0]?.documentURL ?? pageUrl,
			parentSnapshotId,
			captureTrigger: trigger,
			browserVersion: sessionInfo?.browserVersion ?? null,
			browserChannel: sessionInfo?.browserChannel ?? null,
			headless: sessionInfo?.headless ?? null,
			url: maskUrl(pageUrl),
			pageUrl: maskUrl(pageUrl),
			timestamp: startedAt,
			capturedAt: new Date().toISOString(),
			readinessState: readinessResult.readiness,
			settle: readinessResult.settle ? {
				settled: readinessResult.settle.settled,
				mutations: readinessResult.settle.mutations,
				waitedMs: readinessResult.settle.waitedMs,
			} : null,
			methodProvenance,
			cdpFallbackReason,
			// Frame/shadow reuse from Phase 04 outputs when provided on capture
			frameCount: captureOptions.frameCount ?? record.documents?.length ?? 1,
			shadowRootCount: captureOptions.shadowRootCount ?? 0,
			contentHash: contentHashOfRecord(record),
			sequenceNumber,
			// Truncation metadata (shared engine already honest; keep explicit)
			truncationMetadata: Object.freeze({
				truncated: status === 'partially completed',
				reason: status === 'partially completed' ? reason : null,
				limits: Object.freeze({ ...opts.limits }),
				...(record.counts ? {
					elements: record.counts.elements ?? 0,
					discovered: record.counts.discovered ?? record.counts.elements ?? 0,
				} : {}),
				...(record.decodeNotes ? { decodeNotes: record.decodeNotes.length } : {}),
			}),
			edge: Object.freeze({
				provenance: 'real-microsoft-edge-playwright',
				...(sessionInfo?.browserName ? { browserName: sessionInfo.browserName } : {}),
				...(sessionInfo?.browserVersion ? { browserVersion: sessionInfo.browserVersion } : {}),
				...(sessionInfo?.browserChannel ? { browserChannel: sessionInfo.browserChannel } : {}),
				...(sessionInfo?.headless !== undefined ? { headless: sessionInfo.headless } : {}),
			}),
		};

		// Baseline tracking: the initial snapshot (or the first captured).
		if (trigger === 'initial' || (baselineId === null && status !== 'failed')) {
			baselineId = snapshotId;
		}
		history.push(finalRecord);
		diag('edge.snapshot.captured', { trigger, snapshotId, status, elements: record.counts?.elements ?? 0, provenance: methodProvenance });
		return deepFreeze(finalRecord);
	}

	function failedRecord(trigger, pageUrl, code, reason) {
		sequenceNumber += 1;
		const snapshotId = `edge-snap-${sessionId ? String(sessionId).slice(0, 16) : 'session'}-${sequenceNumber}`;
		const record = {
			snapshotId,
			snapshotStatus: 'failed',
			reason,
			code,
			snapshotVersion: '1.0.0',
			executionId,
			sessionId,
			pageId: sessionId ? `page-${String(sessionId).slice(0, 12)}` : null,
			documentId: pageUrl,
			parentSnapshotId: history.length ? history[history.length - 1].snapshotId : null,
			captureTrigger: trigger,
			browserVersion: sessionInfo?.browserVersion ?? null,
			url: maskUrl(pageUrl),
			timestamp: new Date().toISOString(),
			methodProvenance: 'none',
			documents: Object.freeze([]),
			counts: Object.freeze({ documents: 0, elements: 0, discovered: 0, excluded: 0, decodeNotes: 0 }),
			frameCount: 0,
			shadowRootCount: 0,
			sequenceNumber,
			edge: Object.freeze({ provenance: 'real-microsoft-edge-playwright' }),
		};
		history.push(record);
		return deepFreeze(record);
	}

	/** Bounded snapshot history (memory guard; storage is Phase 05 §11). */
	const MAX_HISTORY = 50;
	const originalPush = history.push.bind(history);
	history.push = (...items) => {
		const result = originalPush(...items);
		while (history.length > MAX_HISTORY) history.shift();
		return result;
	};

	return {
		version: EDGE_SNAPSHOT_SERVICE_VERSION,
		sessionId,
		capture,
		sequence: () => sequenceNumber,
		baselineId: () => baselineId,
		latest: () => (history.length ? history[history.length - 1] : null),
		history: () => [...history],
	};
}

/** Stable content hash for duplicate detection (§11) — identity-free. */
export function contentHashOfRecord(record) {
	const payload = {
		documents: (record?.documents ?? []).map(doc => ({
			frameId: doc.frameId,
			documentURL: doc.documentURL,
			elements: (doc.elements ?? []).map(el => [
				el.nodeName, el.nodeType, el.parentIndex,
				el.attributes ?? null, el.textValue ?? null, el.inputChecked ?? null,
				el.bounds ?? null, el.styles ?? null,
			]),
		})),
	};
	return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32);
}
