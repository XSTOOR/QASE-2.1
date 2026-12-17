/**
 * Test case REST surface (Phase 4): /api/test-cases — CRUD with server-side
 * TC-XXXX numbering and multi-environment assignment, mounted like catalogApi.
 */
import { TestCaseValidationError } from './testCaseService.js';
import { createGenerationStaging, batchView } from './qa/domTestGen/staging.js';

export function createTestCaseRoutes({ testCases, runs, autogen, domTestGen = null, aiTestGeneration = null, onError }) {
	return (app) => {
		app.get('/api/test-cases', async (request, response) => {
			try {
				const query = request.query ?? {};
				const filters = {};
				if (query.search) filters.search = String(query.search);
				if (query.tag) filters.tag = String(query.tag);
				if (query.environmentId) filters.environmentId = String(query.environmentId);
				if (query.source) filters.source = String(query.source);
				if (query.sourceRunId) filters.sourceRunId = String(query.sourceRunId);
				// P13-4 (#24992): generation-context filters (traceability).
				if (query.browserChannel) filters.browserChannel = String(query.browserChannel);
				if (query.domModule) filters.domModule = String(query.domModule);
				if (query.generationSource) filters.generationSource = String(query.generationSource);
				const rows = await testCases.list(filters);
				response.set('Cache-Control', 'no-store');
				response.json({ total: rows.length, testCases: rows });
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.post('/api/test-cases', async (request, response) => {
			try {
				// Provenance is server-controlled: the public API always creates
				// manual cases; source fields from the client are ignored. The
				// P13-4 generation-context fields are likewise server-stamped
				// (domTestGen persist) — client values are never trusted.
				const body = { ...(request.body ?? {}) };
				delete body.source;
				delete body.sourceRunId;
				delete body.sourceUrl;
				delete body.generation;
				delete body.browserChannel;
				delete body.browserVersion;
				delete body.domModule;
				delete body.generationSource;
				const record = await testCases.create(body);
				response.status(201).json(record);
			} catch (error) {
				if (error?.code === 'QASE_TESTCASE_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				if (error?.code === 'QASE_TESTCASE_CONFLICT') {
					response.status(409).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		app.get('/api/test-cases/:caseNumber', async (request, response) => {
			try {
				const record = await testCases.get(request.params.caseNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown test case.' });
					return;
				}
				response.set('Cache-Control', 'no-store');
				response.json(record);
			} catch (error) {
				onError(request, response, error);
			}
		});

		app.patch('/api/test-cases/:caseNumber', async (request, response) => {
			try {
				// The classic PATCH edits CONTENT only. Review-lifecycle fields
				// (reviewStatus/reviewedBy/…) are writable exclusively through
				// the DOM Intelligence review route, which derives the reviewer
				// from the authenticated identity — never from the body.
				const { reviewStatus, reviewedBy, reviewedAt, reviewNote, domTarget, lastExecution,
					// P13-4 (#24992): generation context is server-stamped only.
					browserChannel, browserVersion, domModule, generationSource, ...contentPatch } = request.body ?? {};
				const record = await testCases.update(request.params.caseNumber, contentPatch);
				if (!record) {
					response.status(404).json({ error: 'Unknown test case.' });
					return;
				}
				response.json(record);
			} catch (error) {
				if (error?.code === 'QASE_TESTCASE_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		app.get('/api/test-cases/:caseNumber/evidence', async (request,response) => {
			try {
				const record = await testCases.get(request.params.caseNumber);
				if (!record?.generation) return response.status(404).json({error:'No source inspection for this case.'});
				const session = await runs?.get?.(record.sourceRunId);
				if (session?.ownerUserId && session.ownerUserId !== request.auth?.userId && !['owner','admin'].includes(request.auth?.role)) return response.status(403).json({error:'Run access required.'});
				// P13-4 (#24992) · audit Table D traceability: the DOM-replay
				// path (generation.snapshotId → domCaseEvidence) stays exactly
				// as-is. Edge/domTestGen-generated cases instead anchor on the
				// source run's DOM inspection store (domIntelInspections) via
				// the domTarget fingerprint/selector — element + page facts
				// resolved from real inspection records only, 404 honesty when
				// the run is gone or the element no longer matches.
				if (!record.generation.snapshotId && record.domTarget) {
					const inspections = Object.values(session?.domIntelInspections ?? {});
					let element = null;
					let page = null;
					for (const inspection of inspections) {
						const found = (inspection?.elements ?? []).find((candidate) =>
							(record.domTarget.fingerprint && candidate.fingerprint === record.domTarget.fingerprint)
							|| (record.domTarget.cssSelector && candidate.cssSelector === record.domTarget.cssSelector));
						if (found) { element = found; page = inspection; break; }
					}
					if (!element || !page) return response.status(404).json({error:'The original inspection is unavailable.'});
					response.set('Cache-Control','no-store');
					return response.json({
						runId: session.id,
						inspectionId: page.inspectionId ?? null,
						url: page.pageUrl ?? record.sourceUrl ?? null,
						observedAt: page.observedAt ?? page.capturedAt ?? null,
						element,
						// P13-4 traceability block: generation context + the
						// Edge phase evidence the case came from (Table D).
						generationContext: {
							browserChannel: record.browserChannel ?? null,
							browserVersion: record.browserVersion ?? null,
							domModule: record.domModule ?? null,
							generationSource: record.generationSource ?? null,
							generationScope: record.generation?.scope ?? null,
						},
					});
				}
				const snapshot = session?.report?.qaEngine?.domCaseEvidence?.pages?.find(p => p.snapshotId === record.generation.snapshotId && p.url === record.sourceUrl);
				const element = snapshot?.elements.find(e => e.fingerprint === record.generation.element.fingerprint);
				if (!element) return response.status(404).json({error:'The original inspection is unavailable.'});
				response.set('Cache-Control','no-store');
				response.json({runId:session.id, snapshotId:snapshot.snapshotId, url:snapshot.url, observedAt:snapshot.observedAt, element,
					related:snapshot.elements.filter(e => record.generation.related.includes(e.fingerprint))});
			} catch (error) { onError(request,response,error); }
		});

		app.post('/api/test-cases/:caseNumber/review', async (request, response) => {
			if (!['owner','admin'].includes(request.auth?.role)) return response.status(403).json({error:'Project reviewer permission required.'});
			try {
				const body = request.body ?? {};
				if (body.riskApproval !== undefined && typeof body.riskApproval !== 'boolean') {
					response.status(422).json({ error: 'riskApproval must be a boolean.' });
					return;
				}
				const record = await testCases.review(request.params.caseNumber, body, request.auth);
				response.json(record);
			} catch (error) {
				if (error.code === 'QASE_TESTCASE_INVALID') return response.status(422).json({error:error.message});
				onError(request,response,error);
			}
		});

		app.delete('/api/test-cases/:caseNumber', async (request, response) => {
			try {
				const record = await testCases.remove(request.params.caseNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown test case.' });
					return;
				}
				response.status(204).end();
			} catch (error) {
				onError(request, response, error);
			}
		});

		// Agent generation on demand: derive test cases from a completed run.
		// Idempotent — the engine skips runs it already generated cases for.
		app.post('/api/test-cases/generate', async (request, response) => {
			try {
				const mode = String(request.body?.mode ?? 'classic').toLowerCase();
				if (mode === 'dom') return generateDom(request, response);
				if (!autogen) {
					response.status(501).json({ error: 'Generation is not available on this deployment.' });
					return;
				}
				const runId = String(request.body?.runId ?? '').trim();
				if (!runId) {
					response.status(422).json({ error: 'runId is required.' });
					return;
				}
				const session = runs?.get ? await runs.get(runId) : null;
				if (!session) {
					response.status(404).json({ error: 'Unknown run.' });
					return;
				}
				if (session.ownerUserId && session.ownerUserId !== request.auth?.userId && !['owner','admin'].includes(request.auth?.role)) return response.status(403).json({error:'Run access required.'});
				if (!session.report) {
					response.status(409).json({ error: 'This run has no published report yet.' });
					return;
				}
				const result = await autogen.generateForRun(session);
				response.json({
					created: result.created,
					count: result.created.length,
					skipped: result.skipped ?? null,
					path: result.path ?? null, status: result.status, issues: result.issues, duplicates: result.duplicates
				});
			} catch (error) {
				if (error?.code === 'QASE_TESTCASE_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		// Phase 11 Safari (#23425): generation job status + cancellation.
		// GET /api/test-cases/generate/:jobId — one job's lifecycle, usage,
		// workflow risk, issues. 404 honest when unknown; 503 when the
		// repository isn't wired (local mode).
		app.get('/api/test-cases/generate/:jobId', async (request, response) => {
			try {
				if (!aiTestGeneration?.getGenerationJob) {
					response.status(503).json({ error: 'Generation job history is not available in this deployment mode.' });
					return;
				}
				const job = await aiTestGeneration.getGenerationJob(request.params.jobId);
				if (!job) {
					response.status(404).json({ error: 'Unknown generation job.' });
					return;
				}
				response.set('Cache-Control', 'no-store');
				response.json({ job });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// POST /api/test-cases/generate/:jobId/cancel — forward-only cancel;
		// a completed/failed job is returned as-is (no restart semantics).
		// Phase 11 Stage 2 (#23991): cancellation ABORTS the in-flight
		// generation (controller registry in serviceFactory) — the model
		// spend stops immediately; the job row follows honestly. Works in
		// local mode too: an in-flight generation is aborted even when the
		// job-history repository is absent (reported, never faked).
		app.post('/api/test-cases/generate/:jobId/cancel', async (request, response) => {
			try {
				// Abort first — even without the job repository this stops the
				// live model spend; aborting a settled generation is a no-op.
				const aborted = domTestGen?.abortGenerationFor
					? domTestGen.abortGenerationFor(request.params.jobId)
					: false;
				if (!aiTestGeneration?.updateGenerationJobStatus) {
					// Local mode: no job history, but the in-flight abort is real.
					response.status(aborted ? 200 : 503).json(aborted
						? { jobId: request.params.jobId, status: 'cancelled', abortedInFlight: true, note: 'Generation aborted. Job history is not available in this deployment mode, so no persistent record was updated.' }
						: { error: 'Generation job control is not available in this deployment mode.' });
					return;
				}
				const current = await aiTestGeneration.getGenerationJob(request.params.jobId).catch(() => null);
				if (!current) {
					// Unknown job id AND nothing in flight: 404 honest. Unknown id
					// but a live abort landed (e.g. repository lag): report the abort.
					if (aborted) {
						response.status(200).json({ jobId: request.params.jobId, status: 'cancelled', abortedInFlight: true, note: 'The in-flight generation was aborted; its job record could not be located.' });
						return;
					}
					response.status(404).json({ error: 'Unknown generation job.' });
					return;
				}
				if (['completed', 'failed', 'cancelled'].includes(current.status)) {
					response.status(200).json({ jobId: current.id, status: current.status, note: 'The job already reached a terminal status; cancellation is a no-op.' });
					return;
				}
				const applied = await aiTestGeneration.updateGenerationJobStatus(request.params.jobId, 'cancelled', {
					issues: ['Cancelled by request before completion.'],
				});
				response.status(200).json({ jobId: request.params.jobId, status: applied ?? current.status, abortedInFlight: aborted });
			} catch (error) {
				onError(request, response, error);
			}
		});

			// Phase 11 Edge (#24933): Edge job progress view (§14 taxonomy + coverage).
			// GET /api/test-cases/generate/edge/:jobId — live progress from the
			// in-memory job view (the DB row only holds the coarse terminal state).
			app.get('/api/test-cases/generate/edge/:jobId', async (request, response) => {
				try {
					if (!domTestGen?.edgeJobs?.getJobView) {
						response.status(503).json({ error: 'Edge job views are not available on this deployment.' });
						return;
					}
					const view = domTestGen.edgeJobs.getJobView(request.params.jobId);
					if (!view) {
						response.status(404).json({ error: 'Unknown or evicted Edge generation job view.' });
						return;
					}
					response.set('Cache-Control', 'no-store');
					response.json({ jobId: view.jobId, state: view.state, startedAt: view.startedAt, finishedAt: view.finishedAt ?? null, progress: view.progress ?? [], result: view.result ?? null, coverage: view.coverage ?? null, revalidation: view.revalidation ?? null });
				} catch (error) {
					onError(request, response, error);
				}
			});

			// GET /api/test-cases/generate/edge/metrics/:runId — server-side
			// generation metrics for the Edge track (#24934). Aggregates the
			// durable ai_test_generation_jobs rows + the in-memory job views +
			// saved Edge cases. Generation-only: NEVER execution pass/fail.
			app.get('/api/test-cases/generate/edge/metrics/:runId', async (request, response) => {
				try {
					const { aggregateEdgeGenerationMetrics } = await import('./qa/domTestGen/metrics.js');
					const model = await aggregateEdgeGenerationMetrics({
						runId: request.params.runId,
						aiRepo: aiTestGeneration,
						testCases,
						jobViews: [],
					});
					if (!model) {
						// Nothing recorded for this run — honest absence (204
						// with a note; not a zero-filled dashboard).
						response.status(204).json({ note: 'No Edge generation activity was recorded for this run.' });
						return;
					}
					response.set('Cache-Control', 'no-store');
					response.json(model);
				} catch (error) {
					onError(request, response, error);
				}
			});

			// POST /api/test-cases/generate/edge/:jobId/cancel — forward-only
			// cancellation of an in-flight Edge-track job (#24932 §14). The
			// in-memory runner aborts the generation signal; the DB row (when
			// present) transitions to 'cancelled' and is never restarted.
			// Terminal jobs are a no-op, mirroring the shared track.
			app.post('/api/test-cases/generate/edge/:jobId/cancel', async (request, response) => {
				try {
					if (!domTestGen?.edgeJobs?.cancelEdgeJob) {
						response.status(503).json({ error: 'Edge job cancellation is not available on this deployment.' });
						return;
					}
					const job = domTestGen.edgeJobs.cancelEdgeJob(String(request.params.jobId));
					if (!job) {
						response.status(404).json({ error: 'Unknown or evicted Edge generation job.' });
						return;
					}
					response.json({
						jobId: job.jobId,
						state: job.state,
						abortedInFlight: Boolean(job.aborted),
						note: ['completed', 'failed', 'cancelled', 'partially-completed'].includes(job.state)
							? 'The job already reached a terminal status; cancellation is a no-op.'
							: 'Cancellation requested; the job transitions to cancelled and never restarts.',
					});
				} catch (error) {
					onError(request, response, error);
				}
			});

			// Phase 11 Edge (#24934): report builder — the nine-section markdown
			// report from the Edge job views (in-memory; the DB row only carries
			// the coarse terminal state). POST (the report is generated FROM the
			// batch view the client holds) returns the markdown for download.
			app.post('/api/test-cases/generate/edge/report', async (request, response) => {
				try {
					const { buildEdgeGenerationReport } = await import('../public/edgeTestGenReports.js');
					const runId = String(request.body?.runId ?? '').trim() || 'unknown';
					const views = [];
					// Collect the job views for this run's batch (the client passes
					// the jobId list from its generation history).
					for (const jobId of (Array.isArray(request.body?.jobIds) ? request.body.jobIds : []).slice(0, 10)) {
						const view = domTestGen?.edgeJobs?.getJobView?.(String(jobId));
						if (view) views.push(view);
					}
					// Optional staged batch view (review decisions section).
					let batch = null;
					if (request.body?.batchId) {
						const staged = staging.getBatch(String(request.body.batchId));
						if (staged) batch = batchView(staged);
					}
					const filterSummary = typeof request.body?.filterSummary === 'string' ? request.body.filterSummary.slice(0, 200) : null;
					// §11 server-side filter matrix (the same pure filter the
					// dashboard uses): category/priority/reviewStatus/duplicateStatus
					// narrow the report's case collection; the summary line rides
					// the header. Filters yielding nothing → honest empty sections.
					let filters = null;
					if (request.body?.filters && typeof request.body.filters === 'object') {
						const allowed = ['category', 'priority', 'reviewStatus', 'duplicateStatus', 'browser', 'pageUrl'];
						filters = Object.fromEntries(allowed
							.filter(key => typeof request.body.filters[key] === 'string' && request.body.filters[key].trim())
							.map(key => [key, request.body.filters[key].trim().slice(0, 120)]));
					}
					const report = buildEdgeGenerationReport({ runId, jobViews: views, batch, filterSummary, filters });
					response.set('Content-Type', 'text/markdown; charset=utf-8');
					response.set('Content-Disposition', `attachment; filename="edge-test-generation-${runId}.md"`);
					response.send(report);
				} catch (error) {
					onError(request, response, error);
				}
			});

			// Phase 11 Safari (#23426): staged-batch review surface.
		// GET /api/test-cases/generate/batch/:batchId — the staged batch
		// (bounded records + review state; no originals leaked).
		app.get('/api/test-cases/generate/batch/:batchId', async (request, response) => {
			try {
				const batch = staging.getBatch(request.params.batchId);
				if (!batch) {
					response.status(404).json({ error: 'Unknown or expired preview batch.' });
					return;
				}
				const { batchView } = await import('./qa/domTestGen/staging.js');
				response.set('Cache-Control', 'no-store');
				response.json({ batch: batchView(batch) });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// POST /api/test-cases/generate/batch/:batchId/review — one decision
		// (approve/reject/needs_modification/needs_clarification) with optional
		// bounded edits. Reviewer identity from auth.
		//
		// Phase 11 Edge (#24933): every DECISION is also recorded append-only in
		// the AI generation repository (review history — who, when, what) at the
		// moment the reviewer acts, not only at save time. The record is tied to
		// the batch's job (Edge or shared track) so the history is queryable per
		// job and per case. Best-effort: a repository failure never blocks the
		// decision itself.
		app.post('/api/test-cases/generate/batch/:batchId/review', async (request, response) => {
			try {
				const decision = String(request.body?.decision ?? '').trim().toLowerCase();
				const result = staging.reviewItem({
					batchId: request.params.batchId,
					index: request.body?.index,
					decision,
					reviewer: request.auth?.email ?? request.auth?.userId ?? 'reviewer',
					edits: request.body?.edits ?? null,
				});
				if (!result.ok) {
					response.status(409).json({ error: result.error });
					return;
				}
				const batch = staging.getBatch(request.params.batchId);
				// Phase 11 Edge (#24933): append-only review-decision record.
				if (aiTestGeneration?.recordReviewDecision && batch) {
					const index = Number.isFinite(Number(request.body?.index)) ? Number(request.body.index) : null;
					const item = (batch.items ?? []).find(entry => entry.index === index);
					try {
						await aiTestGeneration.recordReviewDecision({
							jobId: batch.scope?.jobId ?? null,
							caseNumber: null,
							reviewer: request.auth?.email ?? request.auth?.userId ?? 'reviewer',
							decision,
							note: `Preview batch ${request.params.batchId} item ${index}${item?.reviewStatus === 'needs_modification' ? ' (modified)' : ''}: ${String(item?.record?.title ?? '(untitled)').slice(0, 200)}`,
						});
					} catch { /* best effort — the decision stands */ }
				}
				const { batchView } = await import('./qa/domTestGen/staging.js');
				response.json({ ok: true, batch: batchView(batch) });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// POST /api/test-cases/generate/batch/:batchId/bulk-review — apply one
		// decision to every still-pending item.
		app.post('/api/test-cases/generate/batch/:batchId/bulk-review', async (request, response) => {
			try {
				const decision = String(request.body?.decision ?? '').trim().toLowerCase();
				const result = staging.bulkReview({
					batchId: request.params.batchId,
					decision,
					reviewer: request.auth?.email ?? request.auth?.userId ?? 'reviewer',
				});
				if (!result.ok) {
					response.status(409).json({ error: result.error });
					return;
				}
				const batch = staging.getBatch(request.params.batchId);
				const { batchView } = await import('./qa/domTestGen/staging.js');
				response.json({ ok: true, applied: result.applied, batch: batchView(batch) });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// POST /api/test-cases/generate/batch/:batchId/save — persist ONLY the
		// approved items through the existing pipeline (duplicate guards,
		// provenance validation, review gating). Everything else is dropped.
		app.post('/api/test-cases/generate/batch/:batchId/save', async (request, response) => {
			try {
				const batch = staging.getBatch(request.params.batchId);
				if (!batch) {
					response.status(404).json({ error: 'Unknown or expired preview batch.' });
					return;
				}
				const approved = staging.approvedRecords(request.params.batchId) ?? [];
				if (batch.saved === true) {
					response.status(409).json({ error: 'This batch was already saved.' });
					return;
				}
				if (!approved.length) {
					// Persisting nothing is a legal, honest outcome.
					batch.saved = true;
					staging.dropBatch(request.params.batchId);
					response.status(200).json({ mode: 'dom-preview-save', created: [], count: 0, note: 'No approved items — nothing was persisted.' });
					return;
				}
				if (!domTestGen?.persistApproved) {
					// The serviceFactory wrapper provides persistApproved; without
					// it (older wiring) fall back honestly.
					response.status(501).json({ error: 'Approved-case persistence is not wired on this deployment.' });
					return;
				}
				const session = runs?.get ? await runs.get(batch.runId).catch(() => null) : null;
				if (!session) {
					response.status(404).json({ error: 'The source run is no longer available; the batch cannot be saved.' });
					return;
				}
				const persisted = await domTestGen.persistApproved(session, { records: approved, batchId: request.params.batchId, reviewer: request.auth?.email ?? request.auth?.userId ?? 'reviewer' });
				batch.saved = true;
				staging.dropBatch(request.params.batchId);
				response.status(201).json({
					mode: 'dom-preview-save',
					created: persisted.created ?? [],
					count: (persisted.created ?? []).length,
					duplicates: persisted.duplicates ?? [],
					issues: persisted.issues ?? [],
				});
			} catch (error) {
				onError(request, response, error);
			}
		});

		// GET /api/test-cases/:caseNumber/review-history — the append-only
		// review history for a SAVED case (who approved/rejected/edited, when,
		// with notes). Phase 11 Edge (#24933): generation and review history is
		// viewable for the Edge track cases exactly as for the shared track —
		// one repository, one query surface.
		// P13-5 (#24993): per-case execution history — newest-first, bounded
		// (query ?limit=1..200). Each row: the bounded 11-field record + the
		// raw module status + source + original↔rerun linkage. Honest 200
		// empty array when the history sink is not wired (pre-089 deployment
		// or local mode before any execution) — never fabricated rows.
		app.get('/api/test-cases/:caseNumber/executions', async (request, response) => {
			try {
				const record = await testCases.get(request.params.caseNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown test case.' });
					return;
				}
				const limitRaw = Number(request.query?.limit);
				const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 50;
				const executions = await testCases.listExecutions(request.params.caseNumber, { limit });
				response.set('Cache-Control', 'no-store');
				response.json({ caseNumber: record.caseNumber, total: executions.length, executions });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// P13-5 (#24993): rerun a test case from its last execution — spawns a
		// new QA run for the case with the original↔rerun linkage
		// (retriedFromRunId on the run; the new run's stamped history row
		// carries rerunOfExecutionId back to the original). The linkage lands
		// whether or not the case has ever executed: absent lastExecution →
		// honest 409 (rerun semantics need an execution to rerun).
		app.post('/api/test-cases/:caseNumber/rerun', async (request, response) => {
			try {
				// Same role policy as run creation (app.js /api/sessions): the
				// rerun launches a browser.
				if (!['owner', 'admin', 'developer'].includes(request.auth?.role)) {
					response.status(403).json({ error: 'Rerunning a test case is limited to owners, admins, and developers.', code: 'QASE_FORBIDDEN_ROLE' });
					return;
				}
				const record = await testCases.get(request.params.caseNumber);
				if (!record) {
					response.status(404).json({ error: 'Unknown test case.' });
					return;
				}
				const last = record.lastExecution ?? null;
				if (!last || !last.url) {
					response.status(409).json({ error: 'This case has no recorded execution to rerun yet.' });
					return;
				}
				// The case's own target (preferred) — the recorded execution URL
				// is the fallback for cases whose source changed since.
				const targetUrl = record.sourceUrl ?? last.url;
				const environmentId = typeof request.body?.environmentId === 'string' && request.body.environmentId.trim()
					? request.body.environmentId.trim() : undefined;
				// resolveForRun re-applies the approval/risk gates — a rerun is
				// a run and honors every one of them.
				await testCases.resolveForRun(record.caseNumber, environmentId, {
					role: request.auth?.role,
					allowWrites: request.body?.allowTestWrites === true,
					riskApproval: request.body?.riskApproval === true,
				});
				const session = await runs.create(`Rerun — ${record.caseNumber}`, {
					engine: last.browser && last.browser !== 'chromium' && last.browser !== 'firefox' && last.browser !== 'webkit' && last.browser !== 'edge' ? 'chromium' : (last.browser ?? 'chromium'),
					ownerUserId: request.auth?.userId ?? null,
					// P13-5 linkage: the run this rerun replays (migration 081
					// column — store + runRepository persist it).
					retriedFromRunId: last.runId ?? undefined,
					targetUrl,
					environmentId,
					testCaseId: record.caseNumber,
					testCaseSnapshot: record,
				});
				// P13-5 linkage: the new run's stamped history row carries
				// rerunOfExecutionId back to the original execution. The QA
				// engine's stamp seam (qa/testCaseExecution.js record) reads it
				// off the session.
				session.rerunOfExecutionId = last.runId ?? null;
				await runs.commit?.(session, 'rerun.link', { rerunOfExecutionId: session.rerunOfExecutionId }).catch(() => {});
				response.status(201).json({ runId: session.id, caseNumber: record.caseNumber, retriedFromRunId: last.runId ?? null, rerunOfExecutionId: session.rerunOfExecutionId });
			} catch (error) {
				if (error?.code === 'QASE_TESTCASE_INVALID') {
					response.status(422).json({ error: error.message, code: error.code });
					return;
				}
				onError(request, response, error);
			}
		});

		app.get('/api/test-cases/:caseNumber/review-history', async (request, response) => {
			try {
				if (!aiTestGeneration?.reviewHistoryForCase) {
					response.status(501).json({ error: 'Review history is not available on this deployment.' });
					return;
				}
				const history = await aiTestGeneration.reviewHistoryForCase(String(request.params.caseNumber));
				response.set('Cache-Control', 'no-store');
				response.json({ caseNumber: String(request.params.caseNumber), history });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// GET /api/test-cases/generate/batch/:batchId/compare/:index —
		// side-by-side comparison data for a staged item against its duplicate
		// match (Phase 11 §9 "Compare with existing test case"). The staged
		// record comes from the batch; the existing record from the store —
		// both verbatim, never merged (compare.js honesty contract).
		app.get('/api/test-cases/generate/batch/:batchId/compare/:index', async (request, response) => {
			try {
				const { compareStagedItem } = await import('./qa/domTestGen/compare.js');
				const compare = await compareStagedItem({
					staging,
					testCases,
					batchId: request.params.batchId,
					index: request.params.index,
				});
				if (!compare.ok) {
					response.status(compare.status ?? 409).json({ error: compare.error });
					return;
				}
				response.set('Cache-Control', 'no-store');
				response.json({ mode: 'dom-preview-compare', ...compare, ok: undefined });
			} catch (error) {
				onError(request, response, error);
			}
		});

		// Phase 11 (#22676): AI-based DOM test-case generation — the LLM /
		// context path. Scope = one run (its stored Phases 03–10 evidence);
		// category selection optional (defaults to all 11). Persisted cases
		// are Pending Review drafts that never auto-execute.
		// Phase 11 Safari (#23426): preview:true stages the batch for review
		// instead of persisting; only approved items save later.
		const staging = createGenerationStaging();
		async function generateDom(request, response) {
			if (!domTestGen) {
				response.status(501).json({ error: 'DOM test generation is not available on this deployment.' });
				return;
			}
			const runId = String(request.body?.runId ?? '').trim();
			if (!runId) {
				response.status(422).json({ error: 'runId is required.' });
				return;
			}
			const session = runs?.get ? await runs.get(runId) : null;
			if (!session) {
				response.status(404).json({ error: 'Unknown run.' });
				return;
			}
			if (session.ownerUserId && session.ownerUserId !== request.auth?.userId && !['owner','admin'].includes(request.auth?.role)) return response.status(403).json({error:'Run access required.'});
			// Categories: subset of the approved vocabulary; unknown ones rejected
			// (never silently ignored).
			const { CATEGORIES } = await import('./qa/domTestGen/schema.js');
			const requested = Array.isArray(request.body?.categories) ? request.body.categories : [];
			const categories = requested.map(String).map(c => c.trim().toLowerCase()).filter(Boolean);
			const unknown = categories.filter(c => !CATEGORIES.includes(c));
			if (unknown.length) {
				response.status(422).json({ error: `Unknown categor${unknown.length === 1 ? 'y' : 'ies'}: ${unknown.join(', ')}. Valid categories: ${CATEGORIES.join(', ')}.` });
				return;
			}
			// Phase 11 Edge (#24933): track 'edge' routes through the Edge job
			// runner (§14 job-state taxonomy, cancellation, coverage view).
			// Preview batches stage through the SAME staging surface so the
			// reviewer experience is identical across tracks.
			if (String(request.body?.track ?? '').trim().toLowerCase() === 'edge') {
				if (!domTestGen.edgeJobs) {
					response.status(501).json({ error: 'Edge-track generation is not available on this deployment.' });
					return;
				}
				const signal = AbortSignal.timeout(domTestGenTimeoutMs());
				let edgeResult;
				try {
					edgeResult = await domTestGen.edgeJobs.startEdgeGeneration({
						session,
						categories,
						signal,
						// §8 duplicate pass needs the existing case store — the
						// SAME test-case service the shared persist flow uses.
						existingCasesService: testCases,
					});
				} finally {
					signal.clear?.();
				}
				if (!edgeResult.ok) {
					response.status(422).json({ error: edgeResult.error?.message ?? 'Edge generation could not start.' });
					return;
				}
				if (request.body?.preview !== false) {
					// Stage the Edge candidates for review — same as the shared
					// track: nothing persists until the reviewer approves.
					const edgeCases = edgeResult.view?.cases ?? [];
					if (!edgeCases.length) {
						response.status(edgeResult.state === 'failed' ? 502 : 200).json({
							mode: 'dom-edge-preview',
							track: 'edge',
							jobId: edgeResult.jobId,
							batchId: null,
							count: 0,
							state: edgeResult.state,
							progress: edgeResult.view?.progress ?? [],
							issues: edgeResult.view?.result?.issues ?? [],
						});
						return;
					}
					const { batchId, count } = staging.stageBatch({
						runId, session,
						cases: edgeCases,
						// §8 seam: the job view's duplicate reports carry the
						// STAGING vocabulary (kind: 'Exact Duplicate' | ...) and
						// the ORIGINAL candidate index — pass them through so the
						// shared duplicate_detected gate + review UI work.
						duplicates: (edgeResult.view?.duplicates ?? []).map(dup => ({ index: dup.index, kind: dup.kind, matches: dup.matches, similarity: dup.similarity ?? null })),
						workflowRisk: null,
						scope: { track: 'edge', jobId: edgeResult.jobId },
					});
					staging.attachOriginals(batchId, edgeCases);
					const batch = staging.getBatch(batchId);
					response.status(201).json({
						mode: 'dom-edge-preview',
						track: 'edge',
						jobId: edgeResult.jobId,
						batchId,
						count,
						state: edgeResult.state,
						progress: edgeResult.view?.progress ?? [],
						batch: batchView(batch),
					});
					return;
				}
				response.status(edgeResult.state === 'failed' ? 502 : 201).json({
					mode: 'dom-edge',
					track: 'edge',
					jobId: edgeResult.jobId,
					state: edgeResult.state,
					progress: edgeResult.view?.progress ?? [],
					count: edgeResult.view?.result?.caseCount ?? 0,
					issues: edgeResult.view?.result?.issues ?? [],
					coverage: edgeResult.view?.coverage ?? null,
					revalidation: edgeResult.view?.revalidation ?? null,
				});
				return;
			}
			const signal = AbortSignal.timeout(domTestGenTimeoutMs());
			let result;
			try {
				result = await domTestGen.generateForRun(session, { categories, signal });
			} finally {
				signal.clear?.();
			}
			// Phase 11 Safari (#23426): preview mode — stage the batch, persist
			// NOTHING. The reviewer approves/rejects/edits via the batch routes;
			// only approved items are saved on confirm.
			if (request.body?.preview === true) {
				if (!result.cases?.length) {
					response.status(result.status === 'failed' ? 502 : 200).json({
						mode: 'dom-preview',
						batchId: null,
						count: 0,
						path: result.path ?? null,
						status: result.status,
						issues: result.issues ?? [],
						scope: result.scope ?? null,
						workflowRisk: result.workflowRisk ?? null,
					});
					return;
				}
				const { batchId, count } = staging.stageBatch({
					runId, session,
					cases: result.cases,
					duplicates: (result.duplicates ?? []).map((dup, index) => ({ index, kind: dup.kind, matches: dup.matches, similarity: dup.similarity ?? null })),
					workflowRisk: result.workflowRisk ?? null,
					scope: result.scope ?? null,
				});
				staging.attachOriginals(batchId, result.cases);
				const batch = staging.getBatch(batchId);
				const { batchView } = await import('./qa/domTestGen/staging.js');
				response.status(201).json({
					mode: 'dom-preview',
					batchId,
					count,
					status: result.status,
					path: result.path ?? null,
					issues: result.issues ?? [],
					usage: result.usage ?? null,
					workflowRisk: result.workflowRisk ?? null,
					promptVersion: result.promptVersion ?? null,
					batch: batchView(batch),
				});
				return;
			}
			const created = result.created ?? [];
			// failed → 502 (generation attempt failed); skipped → 200 (honest
			// skip, e.g. no DOM evidence); anything with created cases → 201.
			const status = result.status === 'failed' ? 502 : result.status === 'skipped' ? 200 : 201;
			response.status(status).json({
				mode: 'dom',
				created,
				count: created.length,
				path: result.path ?? null,
				status: result.status,
				issues: result.issues ?? [],
				duplicates: result.duplicates ?? [],
				usage: result.usage ?? null,
				scope: result.scope ?? null,
				promptVersion: result.promptVersion ?? null,
				evaluation: result.evaluation ?? null,
				// Phase 11 Safari (#23424): flow-level workflow risk.
				workflowRisk: result.workflowRisk ?? null,
			});
		}
		function domTestGenTimeoutMs() {
			const raw = Number(process.env.QASE_DOMGEN_TIMEOUT_MS);
			return Number.isFinite(raw) && raw >= 1000 ? Math.min(raw, 300000) : 120000;
		}
	};
}
