/**
 * Edge Phase 06 (#24484): CSS & layout analysis API surface.
 *
 * Same conventions as phase5Api.js (the canonical Edge phase-route shape):
 *   - READ_ROLES list/read; ACTION_ROLES analyze (write).
 *   - Session ownership enforced (owner/admin any; developer/viewer their
 *     own sessions — identical rule to /api/edge session reads).
 *   - POST runs the REAL Phase 06 orchestrator (runPhase6LayoutInspection,
 *     which delegates to the SHARED server/layout engine) on a live Phase 02
 *     session — single-flight per session (409 on concurrent).
 *   - GET surfaces honest not-executed state; findings paginated server-side
 *     (500 cap with omitted counts — never silent truncation); category and
 *     status filters; duplicate findings deduped by fingerprint.
 *   - Screenshot evidence served from the artifact store with ownership +
 *     no-store (real PNG bytes, 404 when missing — never placeholders).
 *   - Evidence endpoint masks the report BEFORE artifact save (the shared
 *     maskSensitive seam).
 *   - Viewport validation: 200–4000 dims, dsf 1–4 — 422 with {code,error}.
 *   - Phase lifecycle (execution, evidence, statuses) stays behind the
 *     Phase Execution Controller (/api/dom-phases/edge) — these routes
 *     never claim phase completion.
 */
import { maskSensitive } from '../runtime/collector.js';

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

const MAX_HISTORY = 10;
const FINDINGS_PAGE_CAP = 500;
const VIEWPORT_MIN = 200;
const VIEWPORT_MAX = 4000;

export function createEdgePhase6Routes(options = {}) {
	const { edgeLayer = null, artifactStore = null, auditLog = null, onError = null, maskSensitive: mask = maskSensitive } = options;

	const historyBySession = new Map();
	/** Full-report cache keyed `${sessionId}:${inspectionId}`, co-evicted
	 *  with the history window (findings pagination + evidence read it). */
	const analysisCache = new Map();
	const inFlight = new Set();

	function audit(event, fields) {
		try { auditLog?.record?.({ event, component: 'edge-phase6', ...fields }); } catch { /* audit is best-effort */ }
	}

	function actorOf(request) {
		const identity = request?.auth?.email ?? request?.auth?.userId;
		return String(identity ?? 'anonymous').slice(0, 128);
	}

	function authorizeAction(request, response) {
		if (!request.auth) {
			response.status(401).json({ code: 'EDGE_PHASE6_UNAUTHENTICATED', error: 'Authentication required.' });
			return false;
		}
		if (!ACTION_ROLES.includes(request.auth.role)) {
			audit('edge-phase6-denied', { actor: actorOf(request), reason: 'role', role: request.auth.role });
			response.status(403).json({ code: 'EDGE_PHASE6_FORBIDDEN', error: `Layout analysis is limited to ${ACTION_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		if (!request.auth) {
			response.status(401).json({ code: 'EDGE_PHASE6_UNAUTHENTICATED', error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(request.auth.role)) {
			audit('edge-phase6-denied', { actor: actorOf(request), reason: 'role', role: request.auth.role });
			response.status(403).json({ code: 'EDGE_PHASE6_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	/** Session ownership (mirrors /api/edge api.js canReadSession). */
	function canReadSession(request, record) {
		const role = request?.auth?.role;
		const userId = request?.auth?.userId;
		if (role === 'admin' || role === 'owner') return true;
		if (!record?.ownerUserId) return role === 'developer' || role === 'viewer';
		return String(record.ownerUserId) === String(userId);
	}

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
		if (!edgeLayer) {
			response.status(503).json({ code: 'EDGE_UNAVAILABLE', error: 'The Edge layer is not available in this deployment mode.' });
			return null;
		}
		const record = await sessionRecord(sessionId);
		if (!record) {
			response.status(404).json({ code: 'EDGE_PHASE6_SESSION_NOT_FOUND', error: `No Edge session "${sessionId}" exists.` });
			return null;
		}
		if (!canReadSession(request, record)) {
			audit('edge-phase6-denied', { actor: actorOf(request), reason: 'not-session-owner', role: request?.auth?.role, sessionId });
			response.status(403).json({ code: 'EDGE_PHASE6_FORBIDDEN', error: 'Only the session owner (or owner/admin) can access this session\'s layout analyses.' });
			return null;
		}
		return record;
	}

	/** Validates requested viewports (names or custom) before the run. */
	function validateViewports(viewports) {
		if (viewports === undefined || viewports === null) return { viewports: [] };
		if (!Array.isArray(viewports)) return { error: 'viewports must be an array of profile names or {width,height,deviceScaleFactor?} objects.' };
		if (viewports.length > 9) return { error: 'At most 9 responsive viewports per analysis request.' };
		for (const entry of viewports) {
			if (typeof entry === 'string') continue; // names resolved + honestly skipped by the orchestrator
			if (!entry || typeof entry !== 'object') return { error: 'Each viewport must be a profile name or {width,height} object.' };
			const width = Number(entry.width);
			const height = Number(entry.height);
			if (!Number.isInteger(width) || !Number.isInteger(height) || width < VIEWPORT_MIN || width > VIEWPORT_MAX || height < VIEWPORT_MIN || height > VIEWPORT_MAX) {
				return { error: `Viewport dimensions must be integers between ${VIEWPORT_MIN} and ${VIEWPORT_MAX} (got width=${entry.width}, height=${entry.height}).` };
			}
			if (entry.deviceScaleFactor !== undefined) {
				const dsf = Number(entry.deviceScaleFactor);
				if (!Number.isFinite(dsf) || dsf < 1 || dsf > 4) return { error: 'deviceScaleFactor must be between 1 and 4.' };
			}
		}
		return { viewports };
	}

	function recordHistory(sessionId, entry, payload = null) {
		const list = historyBySession.get(sessionId) ?? [];
		list.unshift(entry);
		const bounded = list.slice(0, MAX_HISTORY);
		historyBySession.set(sessionId, bounded);
		if (payload) {
			analysisCache.set(`${sessionId}:${entry.inspectionId}`, payload);
			const liveKeys = new Set(bounded.map(e => `${sessionId}:${e.inspectionId}`));
			for (const key of [...analysisCache.keys()]) {
				if (key.startsWith(`${sessionId}:`) && !liveKeys.has(key)) analysisCache.delete(key);
			}
		}
	}

	/** Paginated, filtered findings from a report — capped server-side. */
	function pageFindings(report, query = {}) {
		const findings = report?.phase6?.layout?.findings ?? [];
		const offset = Math.max(0, Number.parseInt(query.offset ?? '0', 10) || 0);
		const limit = Math.min(FINDINGS_PAGE_CAP, Math.max(1, Number.parseInt(query.limit ?? '100', 10) || 100));
		const category = typeof query.category === 'string' && query.category ? query.category.toLowerCase() : null;
		const status = typeof query.status === 'string' && query.status ? query.status.toLowerCase() : null;
		const filtered = findings.filter(f => {
			if (category && String(f.specCategory ?? f.category ?? '').toLowerCase() !== category) return false;
			if (status && String(f.detectionStatus ?? f.class ?? '').toLowerCase() !== status) return false;
			return true;
		});
		const page = filtered.slice(offset, offset + limit);
		return {
			total: findings.length,
			matching: filtered.length,
			offset,
			limit,
			returned: page.length,
			omitted: Math.max(0, filtered.length - offset - page.length),
			findings: page,
		};
	}

	return function install(app) {

		/** Latest analysis across sessions (or ?sessionId=). */
		app.get('/api/edge/inspections/phase6', (request, response) => {
			response.set('Cache-Control', 'no-store');
			if (!authorizeRead(request, response)) return;
			try {
				if (!edgeLayer) {
					response.status(503).json({ code: 'EDGE_UNAVAILABLE', error: 'The Edge layer is not available in this deployment mode.' });
					return;
				}
				const sessionId = typeof request.query.sessionId === 'string' ? request.query.sessionId.slice(0, 64) : null;
				if (sessionId) {
					const list = historyBySession.get(sessionId) ?? [];
					const latest = list[0] ?? null;
					if (!latest) {
						response.status(200).json({ executed: false, status: 'not_executed', sessionId, reason: 'No Phase 06 layout analysis on record. POST /api/edge/sessions/:id/layout-analysis to run one.' });
						return;
					}
					response.status(200).json({ executed: true, sessionId, analysis: latest });
					return;
				}
				const all = [...historyBySession.entries()].flatMap(([id, list]) => list.map(entry => ({ ...entry, sessionId: entry.sessionId ?? id })));
				if (!all.length) {
					response.status(200).json({ executed: false, status: 'not_executed', reason: 'No Phase 06 layout analysis on record. POST /api/edge/sessions/:id/layout-analysis to run one.' });
					return;
				}
				const latest = all.reduce((best, entry) => (!best || String(entry.finishedAt ?? '') > String(best.finishedAt ?? '') ? entry : best), null);
				response.status(200).json({ executed: true, analysis: latest });
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE6_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Run the layout analysis (single-flight per session). */
		app.post('/api/edge/sessions/:id/layout-analysis', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				if (inFlight.has(sessionId)) {
					response.status(409).json({ code: 'EDGE_PHASE6_IN_FLIGHT', error: `A layout analysis is already running for session "${sessionId}".` });
					return;
				}
				const body = request.body ?? {};
				const checked = validateViewports(body.viewports);
				if (checked.error) {
					response.status(422).json({ code: 'EDGE_PHASE6_INVALID_VIEWPORT', error: checked.error });
					return;
				}
				const monitor = (body.monitor && typeof body.monitor === 'object') ? { shiftWatchMs: body.monitor.shiftWatchMs } : {};
				const limits = (body.limits && typeof body.limits === 'object') ? body.limits : {};
				inFlight.add(sessionId);
				try {
					const outcome = await edgeLayer.runPhase6LayoutInspection({
						sessionId,
						runStore: options.runStore ?? null,
						limits,
						monitor,
						viewports: checked.viewports,
						...(body.layoutOptions && typeof body.layoutOptions === 'object' ? { layoutOptions: body.layoutOptions } : {}),
					});
					if (outcome.ok === false && !outcome.report) {
						const status = outcome.code === 'EDGE_PHASE6_SESSION_NOT_FOUND' ? 404 : outcome.code === 'EDGE_PHASE6_SESSION_INACTIVE' ? 409 : 500;
						response.status(status).json({ code: outcome.code, error: outcome.reason });
						return;
					}
					const report = outcome.report;
					const summary = report.phase6?.layout?.summary ?? {};
					recordHistory(sessionId, {
						inspectionId: report.inspectionId,
						sessionId,
						status: report.status,
						finishedAt: report.finishedAt,
						startedAt: report.startedAt,
						url: report.phase6?.layout?.url ?? null,
						summary: {
							properties: summary.properties ?? 0,
							elements: summary.elements ?? 0,
							defects: summary.defects ?? 0,
							findings: summary.findings ?? 0,
						},
						layoutShift: report.phase6?.layoutShift ?? null,
						resizeObserver: report.phase6?.resizeObserver ?? null,
						responsive: report.phase6?.responsive ?? null,
					}, report);
					audit('edge-phase6-analysis', { actor: actorOf(request), sessionId, status: report.status, findings: summary.findings ?? 0 });
					response.status(200).json({
						code: outcome.code,
						sessionId,
						inspectionId: report.inspectionId,
						status: report.status,
						summary,
						layoutShift: report.phase6?.layoutShift ?? null,
						resizeObserver: report.phase6?.resizeObserver ?? null,
						responsive: report.phase6?.responsive ?? null,
						...(report.viewportSkips?.length ? { viewportSkips: report.viewportSkips } : {}),
						...(report.reason ? { reason: report.reason } : {}),
						report,
					});
				} finally {
					inFlight.delete(sessionId);
				}
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE6_ANALYSIS_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** List analyses for a session (ring ≤ 10). */
		app.get('/api/edge/sessions/:id/layout-analyses', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const list = historyBySession.get(sessionId) ?? [];
			response.status(200).json({ sessionId, count: list.length, analyses: list });
		});

		/** One analysis report with paginated findings. */
		app.get('/api/edge/sessions/:id/layout-analyses/:inspectionId', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
			const entry = (historyBySession.get(sessionId) ?? []).find(e => e.inspectionId === inspectionId);
			if (!entry) {
				response.status(404).json({ code: 'EDGE_PHASE6_ANALYSIS_NOT_FOUND', error: `No layout analysis "${inspectionId}" for session "${sessionId}".` });
				return;
			}
			const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
			if (!cached) {
				response.status(200).json({
					sessionId,
					analysis: entry,
					findings: { total: 0, matching: 0, returned: 0, reason: 'Full report no longer in memory (bounded history) — re-run the analysis to page findings.' },
				});
				return;
			}
			const findings = pageFindings(cached, request.query);
			response.status(200).json({ sessionId, analysis: entry, findings });
		});

		/** Filtered, paginated findings (fingerprint-deduped by the engine). */
		app.get('/api/edge/sessions/:id/layout-analyses/:inspectionId/findings', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
			const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
			if (!cached) {
				response.status(404).json({ code: 'EDGE_PHASE6_ANALYSIS_NOT_FOUND', error: `No in-memory report for analysis "${inspectionId}" (bounded history); re-run the analysis to page findings.` });
				return;
			}
			const findings = pageFindings(cached, request.query);
			response.status(200).json({ sessionId, inspectionId, ...findings });
		});

		/** Screenshot evidence: real PNG bytes from the artifact store. */
		app.get('/api/edge/sessions/:id/layout-analyses/:inspectionId/screenshots/:artifactId', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			try {
				const artifactId = String(request.params.artifactId ?? '').slice(0, 64);
				if (!artifactStore || typeof artifactStore.get !== 'function') {
					response.status(200).json({ code: 'EDGE_PHASE6_EVIDENCE_NOT_CONFIGURED', status: 'restricted', stored: false, reason: 'No artifact store is configured.' });
					return;
				}
				const found = artifactStore.get(sessionId, artifactId);
				if (!found) {
					response.status(404).json({ code: 'EDGE_PHASE6_ARTIFACT_NOT_FOUND', error: `No screenshot artifact "${artifactId}".` });
					return;
				}
				response.set('Content-Type', found.meta.contentType ?? 'application/octet-stream');
				response.send(found.bytes);
			} catch (error) {
				// P14-2 (#25129): integrity failures are honest 404s, never 500s —
				// tampered/digest-less evidence is refused, not error-stormed.
				if (error?.code === 'QASE_ARTIFACT_INTEGRITY') {
					response.status(404).json({ code: 'QASE_ARTIFACT_INTEGRITY', error: 'Artifact integrity failure: stored bytes do not match the recorded digest.', reason: error.reason ?? 'checksum-mismatch' });
					return;
				}
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE6_ARTIFACT_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Masked evidence snapshot of one analysis (maskSensitive BEFORE save). */
		app.post('/api/edge/sessions/:id/layout-analyses/:inspectionId/evidence', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
				const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
				if (!cached) {
					response.status(404).json({ code: 'EDGE_PHASE6_ANALYSIS_NOT_FOUND', error: `No in-memory report for analysis "${inspectionId}" (bounded history); re-run the analysis to store evidence.` });
					return;
				}
				if (!artifactStore || typeof artifactStore.save !== 'function') {
					response.status(200).json({ code: 'EDGE_PHASE6_EVIDENCE_NOT_CONFIGURED', status: 'restricted', stored: false, reason: 'No artifact store is configured — the analysis result remains in memory only.' });
					return;
				}
				try {
					const fileName = `${inspectionId}.json`;
					const payload = typeof mask === 'function'
						? mask(JSON.stringify(cached, null, 2), { maxTextLength: 200_000 })
						: JSON.stringify(cached, null, 2);
					const artifact = artifactStore.save({ id: sessionId }, {
						type: 'application/json',
						fileName,
						bytes: Buffer.from(payload, 'utf8'),
						label: `Edge Phase 06 layout analysis ${inspectionId} evidence`,
					});
					audit('edge-phase6-evidence', { actor: actorOf(request), sessionId, inspectionId });
					response.status(200).json({ code: 'EDGE_PHASE6_EVIDENCE_STORED', status: 'initialized', stored: true, artifact });
				} catch (error) {
					response.status(200).json({
						code: 'EDGE_PHASE6_EVIDENCE_FAILED',
						status: 'restricted',
						stored: false,
						reason: `Evidence storage failed: ${String(error?.message ?? error).slice(0, 200)}`,
					});
				}
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE6_EVIDENCE_ERROR', error: 'Failed to store the layout-analysis evidence.' });
			}
		});

	};
}
