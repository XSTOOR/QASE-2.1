/**
 * Edge Phase 05 (#24482): DOM snapshot capture + history routes.
 *
 * Same conventions as phase4Api.js (the canonical Edge phase-route shape):
 *   - READ_ROLES can list/read; ACTION_ROLES can capture (write).
 *   - Session ownership is enforced (owner/admin any; developers/viewers
 *     only their own sessions — same rule as /api/edge sessions reads).
 *   - POST runs the REAL Phase 05 snapshot service on a live Phase 02 session
 *     via the composed layer (runPhase5Snapshot) — no second automation
 *     framework, no duplicate snapshot engine.
 *   - GET surfaces the honest not-executed state; never fabricates snapshots.
 *   - compare route diffs two captured snapshots through the shared
 *     snapshotCompare engine (no second comparison engine).
 *   - A body `customCondition` (string) is honestly rejected with 400 —
 *     the service requires a function the API cannot accept; no silent
 *     degradation to a different readiness mode.
 *   - Phase lifecycle (execution, evidence, statuses) stays behind the Phase
 *     Execution Controller (/api/dom-phases/edge) — these routes never claim
 *     phase completion.
 *   - Snapshot payloads are already masked by the snapshot service
 *     (maskUrl at capture time); durable evidence copies remain the phase
 *     controller's artifact-store records.
 */
import { compareEdgeSnapshots } from './snapshotCompare.js';

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

/**
 * @param {object} [options]
 * @param {object|null} [options.edgeLayer] composed Edge layer facade (may be
 *   null when the Edge layer is disabled — every route degrades honestly).
 * @param {object|null} [options.auditLog] runStore-backed audit log (optional).
 * @param {(error, request, response) => void} [options.onError]
 * @param {number} [options.maxHistory] per-session in-memory history cap.
 */
export function createEdgePhase5Routes({ edgeLayer = null, auditLog = null, onError, maxHistory = 10 } = {}) {

	const historyBySession = new Map();
	/** Full snapshot payloads per session (bounded to maxHistory), kept for
	 *  the compare route; honest 409 when the requested ids aged out. */
	const sessionSnapshotCache = new Map();

	function audit(event, fields = {}) {
		try { auditLog?.record?.({ event, component: 'edge-phase5', ...fields }); } catch { /* best-effort */ }
	}

	function actorOf(request) {
		const email = request?.auth?.email ?? null;
		const id = request?.auth?.userId ?? null;
		return (email ?? (id ? String(id) : null) ?? 'anonymous').slice(0, 128);
	}

	function authorizeAction(request, response) {
		const userId = request?.auth?.userId ?? null;
		const role = request?.auth?.role ?? null;
		if (!userId) { response.status(401).json({ code: 'EDGE_PHASE5_UNAUTHENTICATED', error: 'Authentication required.' }); return false; }
		if (!ACTION_ROLES.includes(role)) {
			audit('edge-phase5-denied', { actor: actorOf(request), reason: 'role-not-authorized', role });
			response.status(403).json({ code: 'EDGE_PHASE5_FORBIDDEN', error: 'Insufficient role for Edge Phase 05 snapshot capture.' });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		const userId = request?.auth?.userId ?? null;
		const role = request?.auth?.role ?? null;
		if (!userId) { response.status(401).json({ code: 'EDGE_PHASE5_UNAUTHENTICATED', error: 'Authentication required.' }); return false; }
		if (!READ_ROLES.includes(role)) {
			audit('edge-phase5-denied', { actor: actorOf(request), reason: 'role-not-authorized', role });
			response.status(403).json({ code: 'EDGE_PHASE5_FORBIDDEN', error: 'Insufficient role for Edge Phase 05 snapshot reads.' });
			return false;
		}
		return true;
	}

	/** Session ownership (mirrors /api/edge api.js canReadSession):
	 *  owner/admin any session; developer/viewer only their own. */
	function canReadSession(request, record) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (role === 'admin' || role === 'owner') return true;
		if (!record?.ownerUserId) return role === 'developer' || role === 'viewer';
		return String(record.ownerUserId) === String(userId);
	}

	/** Owner-scoped session record lookup via the layer facade; null when the
	 *  layer/session is unavailable (routes then degrade honestly). */
	async function sessionRecord(sessionId) {
		try {
			const record = await edgeLayer.session?.(sessionId);
			return record ?? null;
		} catch {
			return null;
		}
	}

	async function authorizeSessionAccess(request, response, sessionId, { write = false } = {}) {
		if (write) {
			if (!authorizeAction(request, response)) return null;
		} else if (!authorizeRead(request, response)) return null;
		if (!edgeLayer) { unavailable(response); return null; }
		const record = await sessionRecord(sessionId);
		if (!record) {
			response.status(404).json({ code: 'EDGE_PHASE5_SESSION_NOT_FOUND', error: `No Edge session "${sessionId}" exists.` });
			return null;
		}
		if (!canReadSession(request, record)) {
			audit('edge-phase5-denied', { actor: actorOf(request), reason: 'not-session-owner', role: request?.auth?.role, sessionId });
			response.status(403).json({ code: 'EDGE_PHASE5_FORBIDDEN', error: 'Only the session owner (or owner/admin) can access this session\'s snapshots.' });
			return null;
		}
		return record;
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'EDGE_UNAVAILABLE',
			error: 'The Edge DOM layer is unavailable (QASE_EDGE_ENABLED). Snapshot routes degrade honestly — no fabricated captures.',
		});
	}

	function recordHistory(sessionId, entry, payload = null) {
		const list = historyBySession.get(sessionId) ?? [];
		list.unshift(entry);
		const bounded = list.slice(0, maxHistory);
		historyBySession.set(sessionId, bounded);
		if (payload) {
			const cache = sessionSnapshotCache.get(sessionId) ?? new Map();
			cache.set(entry.snapshotId, payload);
			// Keep the cache bounded to the same history window: ids that
			// aged out of history compare honestly via 409, not by fabricating.
			for (const key of [...cache.keys()]) {
				if (!bounded.some(e => e.snapshotId === key)) cache.delete(key);
			}
			sessionSnapshotCache.set(sessionId, cache);
		}
	}

	const statusMap = {
		EDGE_PHASE5_SESSION_NOT_FOUND: 404,
		EDGE_PHASE5_SESSION_INACTIVE: 409,
		EDGE_PHASE5_FAILED: 500,
	};

	return (app) => {
		app.get('/api/edge/inspections/phase5', (request, response) => {
			response.set('Cache-Control', 'no-store');
			if (!authorizeRead(request, response)) return;
			try {
				if (!edgeLayer) { unavailable(response); return; }
				const sessionId = typeof request.query.sessionId === 'string' ? request.query.sessionId.slice(0, 64) : null;
				const list = sessionId ? historyBySession.get(sessionId) : [...historyBySession.values()].flat();
				const latest = list?.[0] ?? null;
				if (!latest) {
					response.status(200).json({
						executed: false,
						status: 'not_executed',
						reason: `No Phase 05 snapshot has been captured yet${sessionId ? ` for session ${sessionId}` : ''}. POST /api/edge/sessions/:id/snapshot to capture one.`,
					});
					return;
				}
				response.status(200).json({ executed: true, ...latest });
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE5_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		app.get('/api/edge/sessions/:id/snapshots', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			try {
				const list = historyBySession.get(sessionId) ?? [];
				response.status(200).json({ sessionId, count: list.length, snapshots: list });
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE5_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Compare two captured snapshots of a session through the shared
		 *  snapshotCompare engine (#24482, spec 'compare' route; reviewer
		 *  WARN 3 fix). Requires two prior captures on the session. */
		app.post('/api/edge/sessions/:id/snapshot/compare', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				const list = historyBySession.get(sessionId) ?? [];
				if (list.length < 2) {
					response.status(409).json({
						code: 'EDGE_PHASE5_NOT_COMPARABLE',
						error: `Comparison needs two captured snapshots; session "${sessionId}" has ${list.length}.`,
					});
					return;
				}
				const body = request.body ?? {};
				const currentId = typeof body.currentSnapshotId === 'string' ? body.currentSnapshotId : null;
				const previousId = typeof body.previousSnapshotId === 'string' ? body.previousSnapshotId : null;
				const findEntry = (id) => list.find(entry => entry.snapshotId === id);
				const currentEntry = currentId ? findEntry(currentId) : list[0];
				const previousEntry = previousId ? findEntry(previousId) : list[1];
				if (!currentEntry || !previousEntry) {
					response.status(404).json({ code: 'EDGE_PHASE5_SNAPSHOT_NOT_FOUND', error: 'One or both requested snapshot ids are not in this session\'s captured history.' });
					return;
				}
				const snapshotsById = sessionSnapshotCache.get(sessionId) ?? new Map();
				const current = snapshotsById.get(currentEntry.snapshotId);
				const previous = snapshotsById.get(previousEntry.snapshotId);
				if (!current || !previous) {
					response.status(409).json({
						code: 'EDGE_PHASE5_PAYLOAD_UNAVAILABLE',
						error: 'Full snapshot payloads for the requested ids are no longer in memory (bounded history); re-capture to compare.',
					});
					return;
				}
				const comparison = compareEdgeSnapshots({
					previous,
					current,
					mode: (typeof body.mode === 'string' && body.mode) || 'previous-current',
					context: { sessionId, runId: record.runId ?? null, pageUrl: currentEntry.url ?? null, checkpoint: 'edge-phase5-api' },
				});
				audit('edge-phase5-compare', { actor: actorOf(request), sessionId, status: comparison.status });
				response.status(200).json({
					sessionId,
					previousSnapshotId: previousEntry.snapshotId,
					currentSnapshotId: currentEntry.snapshotId,
					comparison,
				});
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE5_COMPARE_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		app.post('/api/edge/sessions/:id/snapshot', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				if (!edgeLayer) { unavailable(response); return; }
				const body = request.body ?? {};
				// Honest rejection: the service's customCondition must be a
				// function the HTTP surface can never accept — silently
				// degrading to another readiness mode would mislead the
				// caller (reviewer WARN 4 fix).
				if ('customCondition' in body) {
					response.status(400).json({
						code: 'EDGE_PHASE5_INVALID_CONDITION',
						error: 'customCondition cannot be provided over the API (the service requires an in-process function); use readiness or settle limits instead.',
					});
					return;
				}
				const outcome = await edgeLayer.runPhase5Snapshot({
					sessionId,
					trigger: typeof body.trigger === 'string' ? body.trigger : 'manual',
					parentId: typeof body.parentId === 'string' ? body.parentId : null,
					readiness: typeof body.readiness === 'string' ? body.readiness : undefined,
					limits: (body.limits && typeof body.limits === 'object') ? body.limits : {},
					cdp: body.cdp !== false,
				});
				audit('edge-phase5-snapshot', { actor: actorOf(request), sessionId, outcome: outcome.code });
				const status = statusMap[outcome.code] ?? (outcome.ok ? 200 : 502);
				if (!outcome.ok && !outcome.snapshot) {
					response.status(status).json({ code: outcome.code, error: outcome.reason });
					return;
				}
				const snapshot = outcome.snapshot;
				recordHistory(sessionId, {
					sessionId,
					snapshotId: snapshot.snapshotId,
					snapshotStatus: snapshot.snapshotStatus,
					captureTrigger: snapshot.captureTrigger,
					parentSnapshotId: snapshot.parentSnapshotId,
					contentHash: snapshot.contentHash,
					methodProvenance: snapshot.methodProvenance,
					counts: snapshot.counts ?? null,
					capturedAt: snapshot.capturedAt,
					url: snapshot.url,
					readinessState: snapshot.readinessState,
				}, snapshot);
				response.status(outcome.ok ? 200 : 200).json({
					code: outcome.code,
					sessionId,
					snapshotId: snapshot.snapshotId,
					snapshotStatus: snapshot.snapshotStatus,
					...(snapshot.reason ? { reason: snapshot.reason } : {}),
					captureTrigger: snapshot.captureTrigger,
					counts: snapshot.counts ?? null,
					methodProvenance: snapshot.methodProvenance,
					contentHash: snapshot.contentHash,
					capturedAt: snapshot.capturedAt,
				});
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE5_CAPTURE_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});
	};
}
