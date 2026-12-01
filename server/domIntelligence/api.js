/**
 * DOM Intelligence REST surface (Phase 10, #22036):
 *
 *   GET  /api/sessions/:id/dom-scenarios      — generated drafts for the run
 *   POST /api/sessions/:id/dom-scenarios      — generate from the run's stored inspection
 *   POST /api/test-cases/:caseNumber/review   — approve / reject / reopen
 *   POST /api/sessions/:id/dom-scenarios/execute — run approved scenarios
 *
 * Auth: the /api middleware (authService + CSRF for non-GET) already gates
 * these routes — mounted inside that boundary in app.js.
 */
import { generateScenariosFromDom } from './scenarioGeneration.js';
import { scenarioToTestCase, validateReviewTransition } from './review.js';
import { executeApprovedScenarios } from './execution.js';
import { primaryProfile } from '../qa/browser.js';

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

export function createDomIntelligenceRoutes({ runs, testCases, artifactStore = null, onError }) {
	return (app) => {

		app.get('/api/sessions/:id/dom-scenarios', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				const drafts = (await testCases.list({ sourceRunId: session.id, source: 'auto' }))
					.filter(record => (record.reviewStatus ?? 'approved') !== 'approved' || record.domTarget);
				response.set('Cache-Control', 'no-store');
				response.json({ total: drafts.length, scenarios: drafts });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/sessions/:id/dom-scenarios', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
				const inspection = latestInspection(session);
				if (!inspection) {
					return response.status(409).json({
						error: 'This run has no DOM inspection records. Enable the DOM inspection engine for the run first (QASE_QA_DOM_INSPECTIONS or the functional bridge).',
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

		app.post('/api/test-cases/:caseNumber/review', async (request, response) => {
			try {
				const record = await testCases.get(request.params.caseNumber);
				if (!record) return response.status(404).json({ error: 'Unknown test case.' });
				if (!record.domTarget) {
					return response.status(409).json({ error: 'Only DOM-generated scenarios carry the review workflow.' });
				}
				const decision = String(request.body?.decision ?? '').toLowerCase();
				const reviewerId = request.auth?.userId ?? null;
				const verdict = validateReviewTransition(record, { decision, reviewerId, note: request.body?.note });
				if (!verdict.ok) return response.status(422).json({ error: verdict.error });
				const updated = await testCases.update(request.params.caseNumber, verdict.patch);
				response.json(updated);
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/sessions/:id/dom-scenarios/execute', async (request, response) => {
			try {
				const session = await runs.get(request.params.id);
				if (!session) return response.status(404).json({ error: 'Unknown run.' });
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
