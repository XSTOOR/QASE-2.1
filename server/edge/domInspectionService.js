/**
 * Edge DOM inspection service (PHASE 03 · spec 2, #24450).
 *
 * Bridges the Phase 02 session manager and the Phase 03 inspection core
 * (runDomInspectionForEdge). The service never launches a browser itself —
 * it operates on LIVE sessions only:
 *
 *   runFor(sessionId, {url, options}) → edgeResult-style {status, data}
 *     1. resolves the session entry (live page or honest not_found/closed)
 *     2. optionally navigates (url) — navigation is part of inspection, not
 *        a browser launch; it uses the session's own nav timeout
 *     3. runs runDomInspectionForEdge on the live page
 *     4. keeps the last N envelopes in memory (ring, ≤10) for reads
 *
 * The session manager is resolved LAZILY from the Phase 02 layer facade
 * (await layer.sessionManager()) so app.js construction stays synchronous
 * and the Edge layer stays default-off: when the facade is absent (or its
 * layer fails to construct) every method reports an honest unavailable
 * status, never a fabricated envelope.
 *
 * Honesty: statuses come from the shared vocabulary; no envelope is ever
 * fabricated; provenance (browser name/version) comes from the session
 * record, never invented.
 */
import { runDomInspectionForEdge } from './domInspection.js';
import { edgeResult } from './errors.js';

const RING_MAX = 10;

export function createEdgeDomInspectionService({
	sessionManager = null,
	layer = null,
	logger = null,
} = {}) {

	if (!sessionManager && !layer) {
		throw new Error('Edge DOM inspection service: a live Edge session manager (or the Phase 02 layer facade) is required.');
	}

	const envelopes = new Map(); // sessionId → [{envelope}]
	const log = (level, message, detail) => {
		try { logger?.[level]?.(message, detail); } catch { /* logging must never break */ }
	};

	/** Lazy session-manager resolution (facade → real layer). */
	async function manager() {
		if (sessionManager) return sessionManager;
		try {
			return (await layer?.sessionManager?.()) ?? null;
		} catch {
			return null;
		}
	}

	function entryOf(sm, sessionId) {
		// sessionManager._entry is the same accessor the health monitor uses
		// (documented in sessionManager.js); the lookup record alone carries no
		// live page reference.
		const entry = sm?._entry?.(sessionId) ?? null;
		const record = sm?.lookup?.(sessionId) ?? null;
		return { entry, record };
	}

	async function session(sessionId) {
		const sm = await manager();
		return sm?.lookup?.(sessionId) ?? null;
	}

	async function runFor(sessionId, { url = null, options = {} } = {}) {
		const sm = await manager();
		if (!sm) {
			return edgeResult('environment_not_available', { reason: 'The Edge session layer is not available in this deployment mode.' });
		}
		const { entry, record } = entryOf(sm, String(sessionId).slice(0, 64));
		if (!record) {
			return edgeResult('not_found', { reason: `No Edge session "${sessionId}".` });
		}
		if (['closed', 'closing', 'terminating', 'terminated', 'failed'].includes(record.status)) {
			return edgeResult('session_closed', { reason: `Session "${sessionId}" is ${record.status}.` });
		}
		const page = entry?.page;
		if (!page) {
			return edgeResult('session_closed', { reason: `Session "${sessionId}" has no live page (status: ${record.status}).` });
		}

		// Optional navigation — uses the session's own timeouts; failure is
		// honest, never fatal to the record (the inspection runs on whatever
		// page state exists).
		let navigationError = null;
		if (url) {
			try {
				await page.goto(url, { waitUntil: 'domcontentloaded' });
			} catch (error) {
				navigationError = String(error?.message ?? error).slice(0, 200);
				log('warn', 'edge-inspection-navigation-failed', { sessionId, reason: navigationError });
			}
		}

		const sessionInfo = {
			browserName: record.browserName,
			browserVersion: record.browserVersion,
			browserChannel: record.browserChannel,
			headless: record.headless,
			edgeStrategy: record.edgeStrategy,
		};

		const envelope = await runDomInspectionForEdge({
			page,
			sessionId: record.sessionId,
			url: url ?? undefined,
			limits: options.limits,
			sessionInfo,
			signal: null,
		});

		if (navigationError && envelope?.status?.inspectionStatus === 'completed') {
			// Honest downgrade: navigation failed, inspection still ran on the
			// existing page — surface the restriction.
			envelope.status.inspectionStatus = 'partially-completed';
			envelope.status.reasons = [
				...(envelope.status.reasons ?? []),
				`Navigation to the requested URL failed (${navigationError}); the inspection ran on the existing page.`,
			];
			envelope.events = [...(envelope.events ?? []), { kind: 'navigation-failed', detail: navigationError, ts: new Date().toISOString() }];
		}

		// Ring buffer (≤10 per session).
		const list = envelopes.get(record.sessionId) ?? [];
		list.unshift(envelope);
		envelopes.set(record.sessionId, list.slice(0, RING_MAX));

		const status = envelope.status?.inspectionStatus === 'completed' ? 'initialized'
			: envelope.status?.inspectionStatus === 'failed' || envelope.status?.inspectionStatus === 'inspection_failed' ? 'failed'
			: 'ready_for_next_phase';
		return edgeResult(status, { data: { envelope, navigationError } });
	}

	function envelope(sessionId, inspectionId) {
		const list = envelopes.get(sessionId) ?? [];
		return list.find(item => item.inspectionId === inspectionId) ?? null;
	}

	function listInspections(sessionId) {
		return (envelopes.get(sessionId) ?? []).map(item => ({
			inspectionId: item.inspectionId,
			pageUrl: item.pageUrl,
			status: item.status?.inspectionStatus ?? 'unknown',
			totals: item.counts,
			capturedAt: item.finishedAt,
		}));
	}

	return { runFor, envelope, session, listInspections };
}
