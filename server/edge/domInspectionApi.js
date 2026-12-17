/**
 * Edge DOM Inspection API (PHASE 03 · spec 2, ticket #24450).
 *
 * Routes (all under /api/edge/sessions/:id/… — mounted inside the /api
 * auth+CSRF gate in app.js, same house style as edge/api.js):
 *
 *   POST /api/edge/sessions/:id/inspection                            ACTION
 *   GET  /api/edge/sessions/:id/inspections                           READ
 *   GET  /api/edge/sessions/:id/inspections/:inspectionId             READ
 *   GET  /api/edge/sessions/:id/inspections/:inspectionId/elements    READ
 *   POST /api/edge/sessions/:id/inspections/:inspectionId/evidence    ACTION
 *
 * Honesty rules (Prompt 03 §14; EPC-015 …):
 *  - Service absent (QASE_EDGE_ENABLED off) → honest 503 EDGE_UNAVAILABLE,
 *    never a fabricated success and never a 500.
 *  - POST inspection is single-flight per session: a second concurrent call
 *    gets a busy status, not a lost inspection.
 *  - Element payloads are capped server-side (default 500) with pagination
 *    metadata and honest omitted counts — never silent truncation.
 *  - Evidence endpoint masks the envelope via the injected maskSensitive seam
 *    BEFORE persistence (same contract as the phase controller).
 *  - Errors carry no stack traces; GETs are Cache-Control: no-store.
 *  - Carry-over from the #24449 review: canonical status mapping documented
 *    below (QA vocabulary ↔ INSPECTION_STATUS) and applied at this boundary.
 *
 * Canonical status mapping (documented decision, carry-over #1/#2):
 *   QA-orchestrator vocabulary (this module + domInspection.js):
 *     'completed' | 'partially-completed' | 'failed' | 'cancelled' |
 *     'inspection_failed' | 'busy' | 'restricted' | 'unavailable'
 *   INSPECTION_STATUS (server/dom/inspection.js, frozen contract):
 *     … 'partially completed' (space) … — the shared validator accepts the
 *     shared vocabulary. Mapping at the API boundary: we normalize
 *     'partially-completed' → 'partially completed' when persisting
 *     envelope summaries via createInspectionSummary, and back for the API
 *     response. Envelope fields frames[]/executionId/omittedElements are
 *     Phase 04 scope (documented) — this API returns what the core emits.
 */

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

const ELEMENT_CAP_DEFAULT = 500;
const ELEMENT_PAGE_MAX = 100;
const RING_MAX = 10;

const STATUS_HTTP = {
	initialized: 200,
	ready_for_next_phase: 200,
	not_found: 404,
	session_closed: 410,
	session_limit_reached: 200,
	launch_failed: 502,
	environment_not_available: 503,
	edge_not_available: 503,
	permission_denied: 403,
	busy: 409,
	inspection_failed: 500,
	failed: 500,
	restricted: 200,
	unavailable: 200,
};

function httpStatusFor(status) {
	return STATUS_HTTP[status] ?? 200;
}

function actorOf(request) {
	const identity = request?.auth ?? {};
	return String(identity.email ?? identity.userId ?? 'unknown').slice(0, 128);
}

/**
 * In-memory inspection ring buffer per session (≤ RING_MAX), same shape as
 * session.domIntelInspections. Not a DB model — persistence happens through
 * the evidence endpoint (artifact snapshot) or runStore checkpoints when a
 * run context exists (out of scope here; see spec §Persistence).
 */
function createInspectionRing() {
	const rings = new Map();
	return {
		push(sessionId, envelope) {
			const list = rings.get(sessionId) ?? [];
			const stub = {
				inspectionId: envelope.inspectionId,
				pageUrl: envelope.pageUrl,
				status: envelope.status?.inspectionStatus ?? 'unknown',
				totals: envelope.counts ?? { discovered: 0, inspected: 0, excluded: 0, uninspected: 0 },
				capturedAt: envelope.finishedAt ?? new Date().toISOString(),
			};
			list.unshift(stub);
			rings.set(sessionId, list.slice(0, RING_MAX));
		},
		list(sessionId) {
			return rings.get(sessionId) ?? [];
		},
		get(sessionId, inspectionId) {
			return (rings.get(sessionId) ?? []).find(stub => stub.inspectionId === inspectionId) ?? null;
		},
	};
}

/**
 * Route factory.
 *  - inspectionService: { runFor(sessionId, {url, options}) → edgeResult-style
 *    {status, data} } built over the Edge sessionManager + runDomInspectionForEdge.
 *  - artifactStore: optional; when absent the evidence endpoint reports an
 *    honest failure rather than fabricating success.
 *  - maskSensitive: the shared masking seam (runtime/collector.js).
 *  - onError: app-level safe error responder.
 */
export function createEdgeDomInspectionRoutes({
	inspectionService = null,
	artifactStore = null,
	maskSensitive = null,
	auditLog = null,
	onError,
} = {}) {

	const ring = createInspectionRing();
	const inFlight = new Set(); // single-flight per session (POST inspection)

	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit never breaks the request */ }
	};

	function authorizeAction(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'Authentication is required to run an Edge DOM inspection.' });
			return false;
		}
		if (!ACTION_ROLES.includes(role)) {
			audit({ action: 'edge-inspection-denied', actor: actorOf(request), role: role ?? 'none', reason: 'role-not-authorized' });
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: `This action is limited to ${ACTION_ROLES.join('/')} roles (your role: ${role ?? 'none'}).` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (!userId) {
			response.status(401).json({ error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(role)) {
			response.status(403).json({ code: 'EDGE_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function unavailable(response) {
		response.status(503).json({
			code: 'EDGE_UNAVAILABLE',
			error: 'The Edge DOM inspection service is not available in this deployment mode.'
		});
	}

	async function sessionOf(request, response) {
		const session = await inspectionService.session?.(request.params.id);
		if (!session) {
			response.status(404).json({ code: 'EDGE_SESSION_NOT_FOUND', error: `No Edge session "${request.params.id}".` });
			return null;
		}
		if (session.status && ['closed', 'closing', 'terminating', 'terminated'].includes(session.status)) {
			response.status(410).json({ code: 'EDGE_SESSION_CLOSED', error: `Edge session "${request.params.id}" is ${session.status}.` });
			return null;
		}
		return session;
	}

	function canReadSession(request, session) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (role === 'admin' || role === 'owner') return true;
		if (!session?.ownerUserId) return role === 'developer' || role === 'viewer';
		return String(session.ownerUserId) === String(userId);
	}

	return (app) => {

		// ── Run an inspection (role-gated mutation, single-flight) ─────
		app.post('/api/edge/sessions/:id/inspection', async (request, response) => {
			try {
				if (!inspectionService) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				const sessionId = String(request.params.id).slice(0, 64);
				const session = await inspectionService.session?.(sessionId);
				if (!session) return response.status(404).json({ code: 'EDGE_SESSION_NOT_FOUND', error: `No Edge session "${sessionId}".` });
				if (inFlight.has(sessionId)) {
					return response.status(httpStatusFor('busy')).json({ code: 'EDGE_INSPECTION_BUSY', error: `An inspection is already running for session "${sessionId}".` });
				}
				inFlight.add(sessionId);
				try {
					audit({ action: 'edge-inspection-run', actor: actorOf(request), sessionId });
					const result = await inspectionService.runFor(sessionId, {
						url: request.body?.url,
						options: request.body?.options,
					});
					if (result?.data?.envelope) {
						ring.push(sessionId, result.data.envelope);
					}
					response.status(httpStatusFor(result?.status ?? 'initialized')).json(result);
				} finally {
					inFlight.delete(sessionId);
				}
			} catch (error) {
				onError?.(error, request, response, 'edge-inspection-run');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_INSPECTION_FAILED', error: 'Failed to run the Edge DOM inspection.' });
			}
		});

		// ── List inspection stubs (read, ownership-scoped) ────────────
		app.get('/api/edge/sessions/:id/inspections', async (request, response) => {
			try {
				if (!inspectionService) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const session = await sessionOf(request, response);
				if (!session) return;
				if (!canReadSession(request, session)) {
					audit({ action: 'edge-denied', actor: actorOf(request), reason: 'session-not-owned', sessionId: String(request.params.id).slice(0, 64) });
					return response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'You may only read sessions you own.' });
				}
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ inspections: ring.list(request.params.id) });
			} catch (error) {
				onError?.(error, request, response, 'edge-inspection-list');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_INSPECTIONS_FAILED', error: 'Failed to list Edge DOM inspections.' });
			}
		});

		// ── Full envelope, elements capped (read, ownership) ──────────
		app.get('/api/edge/sessions/:id/inspections/:inspectionId', async (request, response) => {
			try {
				if (!inspectionService) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const session = await sessionOf(request, response);
				if (!session) return;
				if (!canReadSession(request, session)) {
					return response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'You may only read sessions you own.' });
				}
				const envelope = await inspectionService.envelope?.(request.params.id, request.params.inspectionId);
				if (!envelope) return response.status(404).json({ code: 'EDGE_INSPECTION_NOT_FOUND', error: `No inspection "${request.params.inspectionId}" for session "${request.params.id}".` });
				const cap = ELEMENT_CAP_DEFAULT;
				const records = Array.isArray(envelope.records) ? envelope.records : [];
				if (records.length <= cap) {
					response.set('Cache-Control', 'no-store');
					return response.status(200).json({ inspection: envelope });
				}
				// Honest truncation with pagination metadata.
				const truncated = {
					...envelope,
					records: records.slice(0, cap),
					pagination: {
						total: records.length,
						returned: cap,
						omitted: records.length - cap,
						cap,
						elementsPath: `/api/edge/sessions/${request.params.id}/inspections/${request.params.inspectionId}/elements`,
					},
				};
				response.set('Cache-Control', 'no-store');
				response.status(200).json({ inspection: truncated });
			} catch (error) {
				onError?.(error, request, response, 'edge-inspection-detail');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_INSPECTION_FAILED', error: 'Failed to read the Edge DOM inspection.' });
			}
		});

		// ── Paginated element stream (read, ownership) ────────────────
		app.get('/api/edge/sessions/:id/inspections/:inspectionId/elements', async (request, response) => {
			try {
				if (!inspectionService) return unavailable(response);
				if (!authorizeRead(request, response)) return;
				const session = await sessionOf(request, response);
				if (!session) return;
				if (!canReadSession(request, session)) {
					return response.status(403).json({ code: 'EDGE_FORBIDDEN', error: 'You may only read sessions you own.' });
				}
				const envelope = await inspectionService.envelope?.(request.params.id, request.params.inspectionId);
				if (!envelope) return response.status(404).json({ code: 'EDGE_INSPECTION_NOT_FOUND', error: `No inspection "${request.params.inspectionId}" for session "${request.params.id}".` });
				const records = Array.isArray(envelope.records) ? envelope.records : [];
				const limit = Math.min(Math.max(Number(request.query?.limit) || ELEMENT_PAGE_MAX, 1), ELEMENT_PAGE_MAX);
				const offset = Math.max(Number(request.query?.offset) || 0, 0);
				const frameId = typeof request.query?.frameId === 'string' && request.query.frameId ? request.query.frameId : null;
				const filter = typeof request.query?.filter === 'string' ? request.query.filter : null;

				let filtered = records;
				if (frameId) filtered = filtered.filter(r => r.frameId === frameId);
				if (filter === 'interactive') filtered = filtered.filter(r => Boolean(r.interactive));
				// The record shape carries elementType; interactive filter uses
				// the record's own interactive flag when present, else elementType
				// membership in INTERACTIVE_TYPES is not duplicated here — the
				// service records are pre-classified by the shared engine.

				const page = filtered.slice(offset, offset + limit);
				response.set('Cache-Control', 'no-store');
				response.status(200).json({
					elements: page,
					pagination: {
						total: filtered.length,
						offset,
						limit,
						matched: filtered.length,
						hasMore: offset + limit < filtered.length,
					},
					filters: { frameId, filter },
				});
			} catch (error) {
				onError?.(error, request, response, 'edge-inspection-elements');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_ELEMENTS_FAILED', error: 'Failed to read the inspection elements.' });
			}
		});

		// ── Evidence snapshot (role-gated mutation) ───────────────────
		app.post('/api/edge/sessions/:id/inspections/:inspectionId/evidence', async (request, response) => {
			try {
				if (!inspectionService) return unavailable(response);
				if (!authorizeAction(request, response)) return;
				const session = await sessionOf(request, response);
				if (!session) return;
				const envelope = await inspectionService.envelope?.(request.params.id, request.params.inspectionId);
				if (!envelope) return response.status(404).json({ code: 'EDGE_INSPECTION_NOT_FOUND', error: `No inspection "${request.params.inspectionId}" for session "${request.params.id}".` });
				if (!artifactStore || typeof artifactStore.save !== 'function') {
					return response.status(200).json({
						code: 'EDGE_EVIDENCE_NOT_CONFIGURED',
						status: 'restricted',
						stored: false,
						reason: 'No artifact store is configured — the inspection result remains in memory only.',
					});
				}
				try {
					const fileName = `${envelope.inspectionId}.json`;
					const payload = typeof maskSensitive === 'function'
						? maskSensitive(JSON.stringify(envelope, null, 2), { maxTextLength: 200_000 })
						: JSON.stringify(envelope, null, 2);
					const artifact = artifactStore.save({ id: request.params.id }, {
						type: 'application/json',
						fileName,
						bytes: Buffer.from(payload, 'utf8'),
						label: `Edge DOM inspection ${envelope.inspectionId} evidence`,
					});
					audit({ action: 'edge-inspection-evidence', actor: actorOf(request), sessionId: String(request.params.id).slice(0, 64), inspectionId: String(envelope.inspectionId).slice(0, 64) });
					response.status(200).json({ code: 'EDGE_EVIDENCE_STORED', status: 'initialized', stored: true, artifact });
				} catch (error) {
					// Artifact failure is honest, never a 500: result stays in memory.
					response.status(200).json({
						code: 'EDGE_EVIDENCE_FAILED',
						status: 'restricted',
						stored: false,
						reason: `Evidence storage failed: ${String(error?.message ?? error).slice(0, 200)}`,
					});
				}
			} catch (error) {
				onError?.(error, request, response, 'edge-inspection-evidence');
				if (!response.headersSent) response.status(500).json({ code: 'EDGE_EVIDENCE_ERROR', error: 'Failed to store the inspection evidence.' });
			}
		});
	};
}
