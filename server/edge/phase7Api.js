/**
 * Edge Phase 07 (#24487): accessibility analysis API surface.
 *
 * Same conventions as phase6Api.js (the canonical Edge phase-route shape):
 *   - READ_ROLES list/read; ACTION_ROLES scan (write).
 *   - Session ownership enforced (owner/admin any; developer/viewer their
 *     own sessions — identical rule to /api/edge session reads).
 *   - POST runs the REAL Phase 07 orchestrator (runPhase7A11yInspection,
 *     which composes the SHARED Chrome a11y engine + the pure Safari
 *     extension checks) on a live Phase 02 session — single-flight per
 *     session (409 on concurrent).
 *   - GET surfaces honest not-executed state; findings paginated server-side
 *     (500 cap with omitted counts — never silent truncation) with filters
 *     for severity, WCAG version/level, category, status, URL and detection
 *     method.
 *   - Finding status transitions (open/fixed/ignored/requires_revalidation)
 *     persisted in the in-memory report record (bounded ring) — 422 on
 *     invalid status values, never silent.
 *   - Screenshot evidence served from the artifact store with ownership +
 *     no-store (real bytes, 404 when missing — never placeholders).
 *   - Evidence endpoint masks the report BEFORE artifact save (the shared
 *     maskSensitive seam).
 *   - QA-run real-time progress: scan lifecycle rides the EXISTING activity
 *     feed (runStore.addActivity → SSE /api/sessions/:id/events) — one
 *     activity entry per scan with per-check honest status counts. No new
 *     stream.
 *   - Phase lifecycle (execution, evidence, statuses) stays behind the
 *     Phase Execution Controller (/api/dom-phases/edge) — these routes
 *     never claim phase completion.
 */
import { maskSensitive } from '../runtime/collector.js';

const ACTION_ROLES = ['owner', 'admin', 'developer'];
const READ_ROLES = ['owner', 'admin', 'developer', 'viewer'];

const MAX_HISTORY = 10;
const FINDINGS_PAGE_CAP = 500;
const MAX_CATEGORIES = 14;

const FINDING_STATUSES = ['open', 'fixed', 'ignored', 'requires_revalidation'];
const SEVERITIES = ['critical', 'high', 'medium', 'low', 'informational'];

/** Query params that must be single tokens (no commas, bounded length). */
const TOKEN_FILTERS = ['severity', 'wcagVersion', 'wcagLevel', 'category', 'status', 'pageUrl', 'detectionMethod'];

export function createEdgePhase7Routes(options = {}) {
	const {
		edgeLayer = null, artifactStore = null, auditLog = null,
		onError = null, maskSensitive: mask = maskSensitive,
		runStore = null, sessionForActivity = null,
	} = options;

	const historyBySession = new Map();
	/** Full-report cache keyed `${sessionId}:${inspectionId}`, co-evicted
	 *  with the history window (findings pagination + evidence read it). */
	const analysisCache = new Map();
	const inFlight = new Set();
	/** Per-session finding status overrides keyed `${sessionId}:${inspectionId}:${findingId}`. */
	const findingStatus = new Map();

	function audit(event, fields) {
		try { auditLog?.record?.({ event, component: 'edge-phase7', ...fields }); } catch { /* audit is best-effort */ }
	}

	function actorOf(request) {
		const identity = request?.auth?.email ?? request?.auth?.userId;
		return String(identity ?? 'anonymous').slice(0, 128);
	}

	function authorizeAction(request, response) {
		if (!request.auth) {
			response.status(401).json({ code: 'EDGE_PHASE7_UNAUTHENTICATED', error: 'Authentication required.' });
			return false;
		}
		if (!ACTION_ROLES.includes(request.auth.role)) {
			audit('edge-phase7-denied', { actor: actorOf(request), reason: 'role', role: request.auth.role });
			response.status(403).json({ code: 'EDGE_PHASE7_FORBIDDEN', error: `Accessibility scans are limited to ${ACTION_ROLES.join('/')} roles.` });
			return false;
		}
		return true;
	}

	function authorizeRead(request, response) {
		if (!request.auth) {
			response.status(401).json({ code: 'EDGE_PHASE7_UNAUTHENTICATED', error: 'Authentication required.' });
			return false;
		}
		if (!READ_ROLES.includes(request.auth.role)) {
			audit('edge-phase7-denied', { actor: actorOf(request), reason: 'role', role: request.auth.role });
			response.status(403).json({ code: 'EDGE_PHASE7_FORBIDDEN', error: `Read access is limited to ${READ_ROLES.join('/')} roles.` });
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
			response.status(404).json({ code: 'EDGE_PHASE7_SESSION_NOT_FOUND', error: `No Edge session "${sessionId}" exists.` });
			return null;
		}
		if (!canReadSession(request, record)) {
			audit('edge-phase7-denied', { actor: actorOf(request), reason: 'not-session-owner', role: request?.auth?.role, sessionId });
			response.status(403).json({ code: 'EDGE_PHASE7_FORBIDDEN', error: 'Only the session owner (or owner/admin) can access this session\'s a11y scans.' });
			return null;
		}
		return record;
	}

	/** QA-run real-time progress: rides the EXISTING activity feed. */
	async function noteActivity(label, summary, extra = {}) {
		try {
			if (!runStore || typeof runStore.addActivity !== 'function') return;
			const session = typeof sessionForActivity === 'function' ? await sessionForActivity() : null;
			if (!session) return;
			await runStore.addActivity(session, {
				id: randomUUIDOf(),
				type: extra.type ?? 'note',
				toolName: extra.toolName ?? 'qa_edge_a11y',
				status: extra.status ?? 'done',
				label: String(label).slice(0, 200),
				summary: String(summary ?? '').slice(0, 300),
				runId: session.id,
				category: 'accessibility',
				ts: Date.now(),
			});
		} catch { /* feed is best effort */ }
	}

	function randomUUIDOf() {
		try {
			const { randomUUID } = require('node:crypto');
			return randomUUID();
		} catch {
			return `p7-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		}
	}

	/** Validates the scan request body (categories/wcagLevel/axeTags). */
	function validateScanBody(body = {}) {
		if (body.categories !== undefined && body.categories !== null) {
			if (!Array.isArray(body.categories) || !body.categories.length) {
				return { error: 'categories must be a non-empty array of check names.' };
			}
			if (body.categories.length > MAX_CATEGORIES) {
				return { error: `At most ${MAX_CATEGORIES} categories per scan request.` };
			}
			for (const item of body.categories) {
				if (typeof item !== 'string' || !item.trim()) {
					return { error: 'each category must be a non-empty string.' };
				}
			}
		}
		if (body.wcagLevel !== undefined && body.wcagLevel !== null) {
			const level = String(body.wcagLevel).toUpperCase();
			if (!['A', 'AA', 'AAA'].includes(level)) {
				return { error: `wcagLevel must be A, AA or AAA (got "${body.wcagLevel}"). AAA is opt-in only — never defaulted.` };
			}
		}
		if (body.axeTags !== undefined && body.axeTags !== null) {
			if (!Array.isArray(body.axeTags) || !body.axeTags.length) {
				return { error: 'axeTags must be a non-empty array of axe tag strings.' };
			}
			for (const tag of body.axeTags) {
				if (typeof tag !== 'string' || !tag.trim() || tag.length > 64) {
					return { error: 'each axe tag must be a non-empty string (≤64 chars).' };
				}
			}
		}
		if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
			const value = Number(body.timeoutMs);
			if (!Number.isFinite(value) || value < 1000 || value > 120000) {
				return { error: 'timeoutMs must be a number between 1000 and 120000.' };
			}
		}
		return { categories: body.categories, wcagLevel: body.wcagLevel, axeTags: body.axeTags, timeoutMs: body.timeoutMs, screenshotBudget: body.screenshotBudget };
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

	/** Bounded-status summary computed from the report's ACTUAL checks only. */
	function checkStatusSummary(report) {
		const checks = report?.phase7?.checks ?? {};
		const counts = { completed: 0, failed: 0, skipped: 0, blocked: 0, partiallyCompleted: 0, notRun: 0, total: 0 };
		for (const entry of Object.values(checks)) {
			const status = String(entry?.status ?? 'not-run');
			counts.total++;
			if (status === 'completed') counts.completed++;
			else if (status === 'failed') counts.failed++;
			else if (status === 'skipped') counts.skipped++;
			else if (status === 'blocked') counts.blocked++;
			else if (status === 'partially-completed') counts.partiallyCompleted++;
			else counts.notRun++;
		}
		// A skipped/blocked check NEVER counts toward passed.
		counts.passed = counts.completed;
		return counts;
	}

	/** Finding filters (severity/wcagVersion/wcagLevel/category/status/pageUrl/detectionMethod). */
	function filterFindings(findings, query = {}) {
		const wanted = {};
		for (const key of TOKEN_FILTERS) {
			const raw = query[key];
			if (typeof raw === 'string' && raw) wanted[key] = raw.toLowerCase().slice(0, 128);
		}
		return (findings ?? []).filter(f => {
			if (wanted.severity && String(f.severity ?? '').toLowerCase() !== wanted.severity) return false;
			if (wanted.status && String(f.status ?? 'open').toLowerCase() !== wanted.status) return false;
			if (wanted.category) {
				const cat = String(f.category ?? f.rule?.split('.')[0] ?? '').toLowerCase();
				if (cat !== wanted.category) return false;
			}
			if (wanted.pageUrl && !String(f.url ?? f.pageUrl ?? '').toLowerCase().includes(wanted.pageUrl)) return false;
			if (wanted.detectionMethod && String(f.detector ?? f.detectionMethod ?? f.source ?? '').toLowerCase() !== wanted.detectionMethod) return false;
			if (wanted.wcagVersion || wanted.wcagLevel) {
				const criteria = Array.isArray(f.wcag) ? f.wcag : [];
				const matchVersion = !wanted.wcagVersion || criteria.some(c => String(c.version ?? '').toLowerCase() === wanted.wcagVersion);
				const matchLevel = !wanted.wcagLevel || criteria.some(c => String(c.level ?? '').toLowerCase() === wanted.wcagLevel);
				if (!matchVersion || !matchLevel) return false;
			}
			return true;
		});
	}

	function pageFindings(report, sessionId, inspectionId, query = {}) {
		const findings = report?.phase7?.findings ?? [];
		const offset = Math.max(0, Number.parseInt(query.offset ?? '0', 10) || 0);
		const limit = Math.min(FINDINGS_PAGE_CAP, Math.max(1, Number.parseInt(query.limit ?? '100', 10) || 100));
		const filtered = filterFindings(findings, query);
		const page = filtered.slice(offset, offset + limit).map(f => ({
			...f,
			status: findingStatus.get(`${sessionId}:${inspectionId}:${f.id}`) ?? f.status ?? 'open',
		}));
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

	function summarizeScan(report) {
		const summary = report?.phase7?.summary ?? {};
		return {
			findings: summary.findings ?? 0,
			bySeverity: summary.bySeverity ?? {},
			byClassification: summary.byClassification ?? {},
			wcagViolations: summary.wcagViolations ?? 0,
			wcagCriteriaCount: summary.wcagCriteriaCount ?? 0,
			checks: checkStatusSummary(report),
			browserExecution: {
				browser: report?.edge?.browserName ?? null,
				version: report?.edge?.browserVersion ?? null,
				provenance: report?.edge?.provenance ?? null,
				status: report?.status ?? null,
			},
		};
	}

	return function install(app) {

		/** Latest scan across sessions (or ?sessionId=). */
		app.get('/api/edge/inspections/phase7', (request, response) => {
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
						response.status(200).json({ executed: false, status: 'not_executed', sessionId, reason: 'No Phase 07 a11y scan on record. POST /api/edge/sessions/:id/a11y-scan to run one.' });
						return;
					}
					response.status(200).json({ executed: true, sessionId, scan: latest });
					return;
				}
				const all = [...historyBySession.entries()].flatMap(([id, list]) => list.map(entry => ({ ...entry, sessionId: entry.sessionId ?? id })));
				if (!all.length) {
					response.status(200).json({ executed: false, status: 'not_executed', reason: 'No Phase 07 a11y scan on record. POST /api/edge/sessions/:id/a11y-scan to run one.' });
					return;
				}
				const latest = all.reduce((best, entry) => (!best || String(entry.finishedAt ?? '') > String(best.finishedAt ?? '') ? entry : best), null);
				response.status(200).json({ executed: true, scan: latest });
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE7_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Run an a11y scan (single-flight per session). */
		app.post('/api/edge/sessions/:id/a11y-scan', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				if (inFlight.has(sessionId)) {
					response.status(409).json({ code: 'EDGE_PHASE7_IN_FLIGHT', error: `An a11y scan is already running for session "${sessionId}".` });
					return;
				}
				const checked = validateScanBody(request.body ?? {});
				if (checked.error) {
					response.status(422).json({ code: 'EDGE_PHASE7_INVALID_REQUEST', error: checked.error });
					return;
				}
				inFlight.add(sessionId);
				await noteActivity('Edge a11y scan · starting', `categories: ${(checked.categories ?? ['all']).join(', ') || 'all'}`, { status: 'running', type: 'tool' });
				try {
					const outcome = await edgeLayer.runPhase7A11yInspection({
						sessionId,
						runStore: options.runStore ?? null,
						...(checked.categories ? { categories: checked.categories } : {}),
						...(checked.wcagLevel ? { wcagLevel: String(checked.wcagLevel).toUpperCase() } : {}),
						...(checked.axeTags ? { axeTags: checked.axeTags } : {}),
						...(checked.timeoutMs ? { timeoutMs: Number(checked.timeoutMs) } : {}),
						...(checked.screenshotBudget !== undefined && checked.screenshotBudget !== null ? { screenshotBudget: Number(checked.screenshotBudget) } : {}),
					});
					if (outcome.ok === false && !outcome.report) {
						const status = outcome.code === 'EDGE_PHASE7_SESSION_NOT_FOUND' ? 404 : outcome.code === 'EDGE_PHASE7_SESSION_INACTIVE' ? 409 : 500;
						await noteActivity('Edge a11y scan · failed', String(outcome.reason ?? '').slice(0, 280), { status: 'failed' });
						response.status(status).json({ code: outcome.code, error: outcome.reason });
						return;
					}
					const report = outcome.report;
					const summary = summarizeScan(report);
					recordHistory(sessionId, {
						inspectionId: report.inspectionId,
						scanId: report.scanId,
						sessionId,
						status: report.status,
						finishedAt: report.finishedAt,
						startedAt: report.startedAt,
						url: report.url,
						mode: report.phase7?.mode ?? 'full',
						summary,
						treeCapability: report.phase7?.treeCapability ?? null,
						keyboardEvidence: report.phase7?.keyboardEvidence ?? null,
					}, report);
					await noteActivity(
						`Edge a11y scan · ${report.status}`,
						`${summary.checks.completed}/${summary.checks.total} checks completed, ${summary.findings} findings, ${summary.wcagViolations} WCAG violations (skipped ${summary.checks.skipped}, blocked ${summary.checks.blocked} — never counted as passed).`,
						{ status: report.status === 'completed' ? 'done' : 'failed' }
					);
					audit('edge-phase7-scan', { actor: actorOf(request), sessionId, status: report.status, findings: summary.findings });
					response.status(200).json({
						code: outcome.code,
						sessionId,
						inspectionId: report.inspectionId,
						scanId: report.scanId,
						status: report.status,
						summary,
						treeCapability: report.phase7?.treeCapability ?? null,
						...(report.reason ? { reason: report.reason } : {}),
						report,
					});
				} finally {
					inFlight.delete(sessionId);
				}
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE7_SCAN_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** List scans for a session (ring ≤ 10). */
		app.get('/api/edge/sessions/:id/a11y-scans', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const list = historyBySession.get(sessionId) ?? [];
			response.status(200).json({ sessionId, count: list.length, scans: list });
		});

		/** One scan report with paginated, filtered findings. */
		app.get('/api/edge/sessions/:id/a11y-analyses/:inspectionId', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
			const entry = (historyBySession.get(sessionId) ?? []).find(e => e.inspectionId === inspectionId);
			if (!entry) {
				response.status(404).json({ code: 'EDGE_PHASE7_SCAN_NOT_FOUND', error: `No a11y scan "${inspectionId}" for session "${sessionId}".` });
				return;
			}
			const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
			if (!cached) {
				response.status(200).json({
					sessionId,
					scan: entry,
					findings: { total: 0, matching: 0, returned: 0, reason: 'Full report no longer in memory (bounded history) — re-run the scan to page findings.' },
				});
				return;
			}
			const findings = pageFindings(cached, sessionId, inspectionId, request.query);
			response.status(200).json({ sessionId, scan: entry, summary: summarizeScan(cached), findings });
		});

		/** Filtered, paginated findings. */
		app.get('/api/edge/sessions/:id/a11y-analyses/:inspectionId/findings', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
			const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
			if (!cached) {
				response.status(404).json({ code: 'EDGE_PHASE7_SCAN_NOT_FOUND', error: `No in-memory report for scan "${inspectionId}" (bounded history); re-run the scan to page findings.` });
				return;
			}
			const findings = pageFindings(cached, sessionId, inspectionId, request.query);
			response.status(200).json({ sessionId, inspectionId, ...findings });
		});

		/** Finding status transition (open/fixed/ignored/requires_revalidation). */
		app.post('/api/edge/sessions/:id/a11y-analyses/:inspectionId/findings/:findingId/status', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
			const findingId = String(request.params.findingId ?? '').slice(0, 128);
			const status = String(request.body?.status ?? '');
			if (!FINDING_STATUSES.includes(status)) {
				response.status(422).json({ code: 'EDGE_PHASE7_INVALID_STATUS', error: `status must be one of ${FINDING_STATUSES.join('/')} (got "${status}").` });
				return;
			}
			const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
			if (!cached) {
				response.status(404).json({ code: 'EDGE_PHASE7_SCAN_NOT_FOUND', error: `No in-memory report for scan "${inspectionId}" (bounded history); re-run the scan to update finding status.` });
				return;
			}
			const finding = (cached.phase7?.findings ?? []).find(f => f.id === findingId);
			if (!finding) {
				response.status(404).json({ code: 'EDGE_PHASE7_FINDING_NOT_FOUND', error: `No finding "${findingId}" in scan "${inspectionId}".` });
				return;
			}
			findingStatus.set(`${sessionId}:${inspectionId}:${findingId}`, status);
			if (finding.status === undefined) finding.status = 'open';
			finding.status = status;
			finding.statusUpdatedAt = new Date().toISOString();
			audit('edge-phase7-finding-status', { actor: actorOf(request), sessionId, inspectionId, findingId, status });
			response.status(200).json({ code: 'EDGE_PHASE7_STATUS_UPDATED', sessionId, inspectionId, findingId, status });
		});

		/** Rerun a check or category subset (single-flight honored). */
		app.post('/api/edge/sessions/:id/a11y-recheck', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			const body = request.body ?? {};
			const hasCategories = Array.isArray(body.categories) && body.categories.length;
			const hasCheck = typeof body.check === 'string' && body.check.trim();
			if (!hasCategories && !hasCheck) {
				response.status(422).json({ code: 'EDGE_PHASE7_INVALID_RECHECK', error: 'a11y-recheck requires { categories: string[] } or { check: string }.' });
				return;
			}
			if (hasCategories && hasCheck) {
				response.status(422).json({ code: 'EDGE_PHASE7_INVALID_RECHECK', error: 'Provide either categories or check, not both.' });
				return;
			}
			try {
				if (inFlight.has(sessionId)) {
					response.status(409).json({ code: 'EDGE_PHASE7_IN_FLIGHT', error: `An a11y scan is already running for session "${sessionId}".` });
					return;
				}
				inFlight.add(sessionId);
				await noteActivity('Edge a11y recheck · starting', hasCheck ? `check: ${body.check}` : `categories: ${body.categories.join(', ')}`, { status: 'running', type: 'tool' });
				try {
					const outcome = await edgeLayer.runPhase7A11yInspection({
						sessionId,
						runStore: options.runStore ?? null,
						...(hasCategories ? { categories: body.categories } : {}),
						...(hasCheck ? { check: body.check } : {}),
					});
					if (outcome.ok === false && !outcome.report) {
						const status = outcome.code === 'EDGE_PHASE7_SESSION_NOT_FOUND' ? 404 : outcome.code === 'EDGE_PHASE7_SESSION_INACTIVE' ? 409 : 500;
						response.status(status).json({ code: outcome.code, error: outcome.reason });
						return;
					}
					const report = outcome.report;
					const summary = summarizeScan(report);
					recordHistory(sessionId, {
						inspectionId: report.inspectionId,
						scanId: report.scanId,
						sessionId,
						status: report.status,
						finishedAt: report.finishedAt,
						startedAt: report.startedAt,
						url: report.url,
						mode: report.phase7?.mode ?? 'check-rerun',
						summary,
						treeCapability: report.phase7?.treeCapability ?? null,
					}, report);
					await noteActivity(
						`Edge a11y recheck · ${report.status}`,
						`${summary.checks.completed}/${summary.checks.total} checks completed, ${summary.findings} findings (skipped ${summary.checks.skipped}, blocked ${summary.checks.blocked} — never counted as passed).`,
						{ status: report.status === 'completed' ? 'done' : 'failed' }
					);
					audit('edge-phase7-recheck', { actor: actorOf(request), sessionId, mode: report.phase7?.mode, status: report.status });
					response.status(200).json({
						code: outcome.code,
						sessionId,
						inspectionId: report.inspectionId,
						status: report.status,
						mode: report.phase7?.mode,
						summary,
						report,
					});
				} finally {
					inFlight.delete(sessionId);
				}
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE7_RECHECK_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Screenshot evidence: real bytes from the artifact store. */
		app.get('/api/edge/sessions/:id/a11y-analyses/:inspectionId/screenshots/:artifactId', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: false });
			if (!record) return;
			try {
				const artifactId = String(request.params.artifactId ?? '').slice(0, 64);
				if (!artifactStore || typeof artifactStore.get !== 'function') {
					response.status(200).json({ code: 'EDGE_PHASE7_EVIDENCE_NOT_CONFIGURED', status: 'restricted', stored: false, reason: 'No artifact store is configured.' });
					return;
				}
				const found = artifactStore.get(sessionId, artifactId);
				if (!found) {
					response.status(404).json({ code: 'EDGE_PHASE7_ARTIFACT_NOT_FOUND', error: `No screenshot artifact "${artifactId}".` });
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
				response.status(500).json({ code: 'EDGE_PHASE7_ARTIFACT_READ_FAILED', error: String(error?.message ?? error).split('\n')[0].slice(0, 300) });
			}
		});

		/** Masked evidence snapshot of one scan (maskSensitive BEFORE save). */
		app.post('/api/edge/sessions/:id/a11y-analyses/:inspectionId/evidence', async (request, response) => {
			response.set('Cache-Control', 'no-store');
			const sessionId = String(request.params.id ?? '').slice(0, 64);
			const record = await authorizeSessionAccess(request, response, sessionId, { write: true });
			if (!record) return;
			try {
				const inspectionId = String(request.params.inspectionId ?? '').slice(0, 64);
				const cached = analysisCache.get(`${sessionId}:${inspectionId}`);
				if (!cached) {
					response.status(404).json({ code: 'EDGE_PHASE7_SCAN_NOT_FOUND', error: `No in-memory report for scan "${inspectionId}" (bounded history); re-run the scan to store evidence.` });
					return;
				}
				if (!artifactStore || typeof artifactStore.save !== 'function') {
					response.status(200).json({ code: 'EDGE_PHASE7_EVIDENCE_NOT_CONFIGURED', status: 'restricted', stored: false, reason: 'No artifact store is configured — the scan result remains in memory only.' });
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
						label: `Edge Phase 07 a11y scan ${inspectionId} evidence`,
					});
					audit('edge-phase7-evidence', { actor: actorOf(request), sessionId, inspectionId });
					response.status(200).json({ code: 'EDGE_PHASE7_EVIDENCE_STORED', status: 'initialized', stored: true, artifact });
				} catch (error) {
					response.status(200).json({
						code: 'EDGE_PHASE7_EVIDENCE_FAILED',
						status: 'restricted',
						stored: false,
						reason: `Evidence storage failed: ${String(error?.message ?? error).slice(0, 200)}`,
					});
				}
			} catch (error) {
				if (onError) return onError(error, request, response);
				response.status(500).json({ code: 'EDGE_PHASE7_EVIDENCE_ERROR', error: 'Failed to store the a11y-scan evidence.' });
			}
		});

	};
}
