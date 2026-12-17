/**
 * Phase 10N · #24359 — Network & Runtime evidence + rerun REST surface.
 *
 *   POST /api/sessions/:id/network-runtime/rerun
 *        Re-execute ONE subcategory against the recorded target URL, or an
 *        individual request investigation — always on a REAL new Edge page
 *        (never simulated, never replaying sensitive payloads). The result
 *        is recorded as a new monitoring cycle linked to the original issue.
 *
 * Access: owner/admin/developer mutations (same contract as the DOM phase
 * execution routes); the session must exist and have a target URL.
 */
import { normalizeRerunRequest, recordRerunCycle } from './evidenceRerun.js';
import { executeNetworkRuntimeValidation } from './executionEngine.js';
import { createQaBrowser } from '../qa/browser.js';
import { createRuntimeDiagnostics } from '../qa/runtimeDiagnostics.js';
import { requireExecutionRole } from '../security/accessGuard.js';

export function createNetworkRuntimeRerunRoutes({ services, env = process.env, onError, auditLog = null, authRequired = true }) {
	return (app) => {
		app.post('/api/sessions/:id/network-runtime/rerun', async (request, response) => {
			try {
				// Phase 14 P14-1 (#25128): role gate BEFORE any browser launch —
				// a denied viewer must never start an Edge process.
				if (!requireExecutionRole({
					request, response, auditLog,
					operation: 'network-runtime-rerun',
					resourceType: 'session', resourceId: request.params.id,
					authRequired,
				})) return;
				const session = await services.runs.get(request.params.id);
				if (!session) {
					response.status(404).json({ error: 'No such session.' });
					return;
				}
				const normalized = normalizeRerunRequest(request.body ?? {});
				if (!normalized.valid) {
					response.status(422).json({ error: normalized.error });
					return;
				}

				// Subcategory rerun: targetUrl from the request body or the
				// session's recorded target URL.
				let targetUrl = null;
				if (normalized.mode === 'subcategory') {
					targetUrl = normalized.targetUrl;
				} else if (session.targetUrl) {
					try { targetUrl = new URL(session.targetUrl).href; } catch { targetUrl = null; }
				}
				if (!targetUrl) {
					response.status(422).json({ error: 'The session has no recorded target URL for the rerun.' });
					return;
				}

				// The rerun ALWAYS executes on a REAL Edge page: a fresh
				// browser is launched via the same createQaBrowser the QA
				// engine uses, then disposed after the single cycle. It is
				// never simulated and never reuses the (long-gone) original
				// run's browser instance.
				let browser = null;
				let page = null;
				try {
					browser = await createQaBrowser({
						session,
						env,
						runId: session.id,
						// Read-only rerun: never permit writes.
						allowWrites: false,
					});
					const opened = await browser.openPage({});
					page = opened.page;
					const log = opened.log;
					await browser.goto(page, targetUrl, log).catch(() => {});
					const executionRequest = normalized.mode === 'subcategory'
						? { subcategorySelection: [normalized.subcategory], options: { monitoringDurationMs: 5000 } }
						: { mode: 'individual-request', requestUrl: normalized.requestUrl, options: { monitoringDurationMs: 5000 } };
				const driver = {
					page,
					log,
					session,
					runStore: services.runs,
					chromeSession: browser.chromeSession ? () => browser.chromeSession(page) : undefined,
					// #24929 (review fix): the SAME QA diagnostics/masking
					// policy as the main cycle — CDP Log text and exception
					// stacks are masked before persistence on reruns too.
					diagnostics: createRuntimeDiagnostics({
						session,
						rawConfig: env.QASE_QA_RUNTIME_DIAGNOSTICS,
						history: null, // rerun cycles are isolated — no history reuse
					}),
				};
					const report = await executeNetworkRuntimeValidation(driver, executionRequest);
					if (report?.status === 'invalid') {
						response.status(422).json({ error: report.error, rerun: null });
						return;
					}
					const cycle = recordRerunCycle(session, { request: normalized, report });
					// PHASE 10N (#24430 fix): the run store exposes no save() — the
					// old call was a silent no-op (.catch(() => {})), so rerun cycles
					// never survived persistence. Persist through the SAME queued
					// commit path every other session mutation uses.
					await services.runs.commit(session, 'network-runtime-rerun', { rerunId: cycle.rerunId, mode: cycle.rerunOf.mode });
					response.set('Cache-Control', 'no-store').status(200).json({
						rerun: {
							id: cycle.rerunId,
							mode: cycle.rerunOf.mode,
							linkedIssues: report.issues?.length ?? 0,
							status: report.status,
							steps: report.steps?.length ?? 0,
							completedSteps: report.steps?.filter(s => s.status === 'completed').length ?? 0,
							summary: report.summary ?? null,
						},
						report: { ...report, records: (report.records ?? []).slice(0, 50) },
					});
				} finally {
					if (page) await page.close().catch(() => {});
					if (browser?.close) await browser.close().catch(() => {});
				}
			} catch (error) {
				onError?.(error, request);
				response.status(500).json({ error: 'The rerun failed while executing.' });
			}
		});
	};
}
