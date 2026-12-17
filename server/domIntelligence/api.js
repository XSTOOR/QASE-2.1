/**
 * DOM Intelligence REST surface (Phase 10, #22036):
 *
 *   GET  /api/sessions/:id/dom-scenarios      — generated drafts for the run
 *   POST /api/sessions/:id/dom-scenarios      — generate from the run's stored inspection
 *   GET  /api/sessions/:id/dynamic-behavior   — unified Dynamic Behavior Report (Phase 09 Stage 2, #23931)
 *   POST /api/test-cases/:caseNumber/review   — approve / reject / reopen
 *   POST /api/sessions/:id/dom-scenarios/execute — run approved scenarios
 *
 * Auth: the /api middleware (authService + CSRF for non-GET) gates the
 * boundary. Phase 14 S1 (#22766) adds route-level authorization mirroring
 * testCaseApi.js conventions — owner/admin for review, owner/admin/developer
 * for execution, owner-scoped run reads — plus audit records for every
 * security-sensitive decision (denials included).
 */
import { generateScenariosFromDom } from './scenarioGeneration.js';
import { scenarioToTestCase, validateReviewTransition } from './review.js';
import { executeApprovedScenarios } from './execution.js';
import { buildUnifiedDynamicBehaviorReport } from '../dynamic/safDynRunner.js';
import { primaryProfile } from '../qa/browser.js';
import { AUDIT_CATEGORIES, AUDIT_OUTCOMES } from '../security/auditLog.js';

const text = (value, max = 300) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Finds the run's latest stored DOM inspection payload (local mode). */
function latestInspection(session) {
	const entries = Array.isArray(session?.domInspections) ? session.domInspections : [];
	if (!entries.length) return null;
	const latest = entries[entries.length - 1];
	// The full payload lives in the run's event history (committed as
	// 'dom-inspection' checkpoints). The session carries the index; the
	// engine stores payloads under session.domIntelInspections when the
	// bridge runs. Local mode keeps the last payload in memory:
	return session?.domIntelInspections?.[latest.inspectionId] ?? null;
}

/**
 * Route-level authorization (Phase 14 S1, #22766 — audit finding G1).
 * Mirrors testCaseApi.js: the run owner, or an owner/admin (or developer
 * for execution) role, may act; anyone else is 403 and audited.
 */
function authorizeRunAccess({ session, auth, roles }) {
	const role = auth?.role;
	const userId = auth?.userId;
	if (!userId) return { ok: false, decision: 'no-authenticated-user' };
	if (session?.ownerUserId && session.ownerUserId === userId) {
		return { ok: true, decision: 'run-owner' };
	}
	// A viewer role only carries read permission on runs they do not own in
	// name only — a NON-owner viewer must not read another user's run at all.
	if (role === 'viewer') {
		return { ok: false, decision: 'non-owner-viewer' };
	}
	if (roles.includes(role)) {
		return { ok: true, decision: `role=${role}` };
	}
	return { ok: false, decision: `role=${role ?? 'none'}-not-in-${roles.join('/')}` };
}

export function createDomIntelligenceRoutes({ runs, testCases, artifactStore = null, auditLog = null, onError }) {
	const audit = (input) => {
		try { auditLog?.record?.(input); } catch { /* audit must never break the request */ }
	};
	return (app) => {

		app.get('/api/sessions/:id/dom-scenarios', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				const gate = authorizeRunAccess({ session, auth: request.auth, roles: ['owner', 'admin', 'developer', 'viewer'] });
				if (!gate.ok) {
					audit({
						category: AUDIT_CATEGORIES.EVIDENCE_ACCESS, operation: 'dom-scenarios/list',
						resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.DENIED,
						authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					});
					return response.status(403).json({ error: 'Run access required.' });
				}
				const drafts = (await testCases.list({ sourceRunId: session.id, source: 'auto' }))
					.filter(record => (record.reviewStatus ?? 'approved') !== 'approved' || record.domTarget);
				response.set('Cache-Control', 'no-store');
				response.json({ total: drafts.length, scenarios: drafts });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// Phase 09 Stage 2 (#23931): unified Dynamic Behavior Report for a run.
		// Read-only over session.domIntelPhaseReports.dynamic (the REAL cycle
		// reports stashed by the QA engine before bridge disposal). No dynamic
		// cycles → honest empty state (executed:false), never fabricated data.
		app.get('/api/sessions/:id/dynamic-behavior', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				const gate = authorizeRunAccess({ session, auth: request.auth, roles: ['owner', 'admin', 'developer', 'viewer'] });
				if (!gate.ok) {
					audit({
						category: AUDIT_CATEGORIES.EVIDENCE_ACCESS, operation: 'dynamic-behavior/read',
						resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.DENIED,
						authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					});
					return response.status(403).json({ error: 'Run access required.' });
				}
				// PHASE 09 (#24369): the unified report folds BOTH dynamic cycle
				// families — the plain dynamic-bridge cycles AND the edgeDynamic
				// suite cycles (which carry subcategories[] + route-level brand
				// runContexts the report now surfaces). No cycles in either
				// family → the honest not-executed empty state below.
				const dynamicCycles = Array.isArray(session?.domIntelPhaseReports?.dynamic) ? session.domIntelPhaseReports.dynamic : [];
				const edgeDynamicCycles = Array.isArray(session?.domIntelPhaseReports?.edgeDynamic) ? session.domIntelPhaseReports.edgeDynamic : [];
				const cycles = [...dynamicCycles, ...edgeDynamicCycles];
				const report = buildUnifiedDynamicBehaviorReport({ cycles, session });
				response.set('Cache-Control', 'no-store');
				if (!report) {
					return response.json({
						executed: false,
						status: 'not_executed',
						reason: 'No dynamic monitoring cycles were recorded for this run (the dynamic module is opt-in via QASE_QA_DYNAMIC_TESTS=true or the Microsoft Edge Dynamic DOM category; cycles are stashed only when a real cycle ran).',
						report: null,
					});
				}
				response.json({ executed: true, status: report.overallStatus, report });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/sessions/:id/dom-scenarios', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				const gate = authorizeRunAccess({ session, auth: request.auth, roles: ['owner', 'admin', 'developer'] });
				if (!gate.ok) {
					audit({
						category: AUDIT_CATEGORIES.CONFIG_CHANGE, operation: 'dom-scenarios/generate',
						resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.DENIED,
						authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					});
					return response.status(403).json({ error: 'Run access required.' });
				}
				const inspection = latestInspection(session);
				if (!inspection) {
					return response.status(409).json({
						error: 'This run has no DOM inspection records. Enable the DOM inspection engine for the run first (QASE_QA_DOM_INSPECTION=true, or the functional bridge via QASE_QA_FUNCTIONAL_TESTS=true).',
					});
				}
				const existing = await testCases.list({ sourceRunId: session.id });
				const result = await generateScenariosFromDom({
					inspection,
					url: session.targetUrl,
					existingCases: existing,
					options: { maxScenarios: boundedMax(request.body?.maxScenarios) },
				});
				// Persist drafts as test cases (review_status 'draft').
				const created = [];
				for (const scenario of result.scenarios) {
					const payload = scenarioToTestCase(scenario, { runId: session.id, url: session.targetUrl });
					if (!payload) continue;
					try {
						const record = await testCases.create(payload);
						created.push(record);
					} catch { /* one bad case never fails the batch */ }
				}
				audit({
					category: AUDIT_CATEGORIES.CONFIG_CHANGE, operation: 'dom-scenarios/generate',
					resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.ALLOWED,
					authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					detail: { generated: created.length, status: result.status },
				});
				response.status(result.status === 'failed' ? 500 : 201).json({
					status: result.status,
					path: result.path,
					reasons: result.reasons,
					generated: created.length,
					summary: result.summary,
					scenarios: created,
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/test-cases/:caseNumber/review', async (request, response, next) => {
			// Phase 14 S1 (#22766): reviewer permission — owner/admin, matching
			// testCaseApi.js's review gate.
			const reviewerRole = request.auth?.role;
			if (!['owner', 'admin'].includes(reviewerRole)) {
				audit({
					category: AUDIT_CATEGORIES.SCENARIO_REVIEW, operation: 'review/attempt',
					resourceType: 'test-case', resourceId: text(request.params.caseNumber, 64),
					outcome: AUDIT_OUTCOMES.DENIED, authorizationDecision: `role=${reviewerRole ?? 'none'}`,
					userId: request.auth?.userId,
				});
				return response.status(403).json({ error: 'Project reviewer permission required.' });
			}
			try {
				const record = await testCases.get(request.params.caseNumber);
				if (!record) return response.status(404).json({ error: 'Unknown test case.' });
				// Phase 14 S4 (#22769): non-DOM cases fall through to the classic
				// review route (mounted after this surface in app.js) — this
				// surface owns only the domTarget draft workflow.
				if (!record.domTarget) return next();
				const decision = String(request.body?.decision ?? '').toLowerCase();
				const reviewerId = request.auth?.userId ?? null;
				const verdict = validateReviewTransition(record, { decision, reviewerId, note: request.body?.note });
				if (!verdict.ok) {
					audit({
						category: AUDIT_CATEGORIES.SCENARIO_REVIEW, operation: `review/${decision || 'invalid'}`,
						resourceType: 'test-case', resourceId: String(record.caseNumber ?? '').slice(0, 64),
						outcome: AUDIT_OUTCOMES.DENIED, authorizationDecision: `role=${reviewerRole}`,
						userId: reviewerId, detail: { error: verdict.error },
					});
					return response.status(422).json({ error: verdict.error });
				}
				const updated = await testCases.update(request.params.caseNumber, verdict.patch);
				audit({
					category: AUDIT_CATEGORIES.SCENARIO_REVIEW, operation: `review/${decision}`,
					resourceType: 'test-case', resourceId: String(record.caseNumber ?? '').slice(0, 64),
					outcome: AUDIT_OUTCOMES.ALLOWED, authorizationDecision: `role=${reviewerRole}`,
					userId: reviewerId, detail: { decision, note: text(request.body?.note, 200) },
				});
				response.json(updated);
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/sessions/:id/dom-scenarios/execute', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				// Phase 14 S1 (#22766): execution drives a live browser —
				// owner/admin/developer only (testCaseApi execute-side
				// conventions), never viewer/pilot.
				const gate = authorizeRunAccess({ session, auth: request.auth, roles: ['owner', 'admin', 'developer'] });
				if (!gate.ok) {
					audit({
						category: AUDIT_CATEGORIES.SCENARIO_EXECUTE, operation: 'execute/attempt',
						resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.DENIED,
						authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
					});
					return response.status(403).json({ error: 'Run access required.' });
				}
				// Only approved + eligible cases execute — the review gate is
				// consulted server-side, never trusted from the client.
				const approvedCases = (await testCases.list({ sourceRunId: session.id, source: 'auto' }))
					.filter(record => (record.reviewStatus ?? 'approved') === 'approved' && record.domTarget);
				const live = runs.peekLive?.(session.id);
				const browser = live?.browser;
				if (!browser) {
					return response.status(409).json({ error: 'This run is not active; execution needs a live browser session.' });
				}
				// Obtain a page from the run's live browser, using the
				// session's primary profile (the engines' own default).
				const opened = await browser.openPage(primaryProfile(session)).catch(() => null);
				if (!opened?.page) {
					return response.status(409).json({ error: 'The run browser could not open a page for execution.' });
				}
				try {
					await browser.goto(opened.page, session.targetUrl, opened.log, { quietMs: 1000 }).catch(() => {});
					const result = await executeApprovedScenarios({
						session,
						runStore: runs,
						bridge: browser,
						page: opened.page,
						url: session.targetUrl,
						env: process.env,
						approvedCases,
						authorization: { submissionAuthorized: request.body?.submissionAuthorized === true },
						artifactStore,
					});
					audit({
						category: AUDIT_CATEGORIES.SCENARIO_EXECUTE, operation: 'execute',
						resourceType: 'run', resourceId: session.id, outcome: AUDIT_OUTCOMES.ALLOWED,
						authorizationDecision: gate.decision, userId: request.auth?.userId, projectId: session.projectId ?? session.id,
						detail: { scenarios: result?.executed ?? result?.scenarios ?? null, submissionAuthorized: request.body?.submissionAuthorized === true },
					});
					response.json(result);
				} finally {
					await opened.page?.close().catch(() => {});
				}
			} catch (error) {
				onError(request, response, error);
			}
		});
	};
}

function boundedMax(value) {
	const n = Number(value);
	return Number.isFinite(n) && n > 0 ? Math.min(50, Math.floor(n)) : undefined;
}
