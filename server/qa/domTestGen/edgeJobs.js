/**
 * Phase 11 Edge (#24932) · Edge generation job runner.
 *
 * Wraps createEdgeDomTestGenerationService.generateEdgeForRun in the FULL
 * phase-prompt §14 job-state taxonomy:
 *   pending → queued → analyzing-dom → generating-tests → validating-tests
 *   → checking-duplicates → awaiting-qa-review → completed |
 *   partially-completed | failed | cancelled
 *
 * REUSE: the underlying persistence is the EXISTING ai_test_generation_jobs
 * table + aiRepo (migration 061: pending/running/completed/failed/cancelled,
 * forward-only). The DB stores the COARSE terminal state; the fine-grained
 * taxonomy is exposed on the job object + progress log (bounded, in-memory
 * per job; the API surface reads it via getJobView). No new schema.
 *
 * Cancellation: AbortSignal honoured at every state boundary; a cancelled
 * job NEVER restarts (the aiRepo forward-only transition prevents it).
 * Duplicate prevention: one in-flight job per session id — a second request
 * joins the same promise (no double model spend), mirroring the shared
 * attachDomTestGeneration contract.
 *
 * Partial completion: per-category generation failures (or empty categories)
 * are recorded as issues; the job finishes partially-completed when some
 * categories produced nothing while others succeeded — never silently.
 */
import { createEdgeDomTestGenerationService } from './edgeGeneration.js';
import { analyzeCoverage } from './edgeCoverage.js';
import { revalidateCandidates } from './edgeTraceability.js';
import { withinBatch, againstExisting } from './duplicates.js';

export const EDGE_JOBS_VERSION = '1.0.0';

/** The phase-prompt §14 taxonomy, in order. */
export const JOB_PHASES = Object.freeze([
	'pending', 'queued', 'analyzing-dom', 'generating-tests', 'validating-tests',
	'checking-duplicates', 'awaiting-qa-review', 'completed',
	'partially-completed', 'failed', 'cancelled',
]);

/** Map fine-grained state → the 061 DB vocabulary (terminal only). */
function dbStatus(state) {
	switch (state) {
		case 'completed':
		case 'partially-completed': return 'completed';
		case 'failed': return 'failed';
		case 'cancelled': return 'cancelled';
		default: return 'running';
	}
}

const MAX_LOG = 60;

export function createEdgeJobRunner({ service = null, aiRepo = null, logger = () => {} } = {}) {
	const inFlight = new Map(); // session.id → job promise
	const jobViews = new Map(); // jobId → view (bounded)

	/**
	 * Start an Edge generation job.
	 * @param {object} input { session, audits, categories, signal, redactor,
	 *   testCases, specifications, existingSpecifications }
	 * @returns { ok, jobId, state, view } — jobId null when aiRepo is
	 *   unavailable (local mode): the job still runs and reports honestly.
	 */
	async function startEdgeGeneration({ session, audits = [], categories = [], signal = null, redactor = null, existingSpecifications = null, persist = null, existingCasesService = null } = {}) {
		if (!session?.id) {
			return { ok: false, error: { code: 'EDGE_JOB_NO_SESSION', message: 'A run session is required to start an Edge generation job.' } };
		}
		if (inFlight.has(session.id)) {
			// Second request joins the in-flight job WITHOUT resolving it (the
			// shared attachDomTestGeneration contract): the joiner returns a
			// snapshot view + deduplicated flag, but never forces the job to
			// settle — cancellation/partial completion stay under the original
			// caller's control.
			const promise = inFlight.get(session.id);
			const snapshot = promise.snapshot;
			return {
				ok: true,
				jobId: snapshot ? snapshot.jobId : null,
				state: snapshot ? snapshot.view.state : 'running',
				view: snapshot ? snapshot.view : { state: 'running', progress: [], result: null, coverage: null, revalidation: null },
				deduplicated: true,
			};
		}
		const controller = new AbortController();
		const onExternalAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) controller.abort();
			else signal.addEventListener('abort', onExternalAbort, { once: true });
		}
		// cancelEdgeJob aborts via this controller, found on the promise.
		let attachSnapshot = () => {};
	// Existing-case service for the §8 duplicate pass: the API layer passes
	// the same testCases service the shared flow uses. Hoisted per call.
	const job = runJob({ session, audits, categories, redactor, existingSpecifications, controller, persist, existingCases: existingCasesService, onSnapshot: snapshot => attachSnapshot(snapshot) })
			.finally(() => {
				inFlight.delete(session.id);
				if (signal) signal.removeEventListener('abort', onExternalAbort);
			});
		Object.defineProperty(job, 'controller', { value: controller, configurable: true });
		Object.defineProperty(job, 'jobKey', { value: session.id, configurable: true });
		// Snapshot container for concurrent joiners (updated by runJob).
		attachSnapshot = snapshot => { job.snapshot = snapshot; };
		inFlight.set(session.id, job);
		const result = await job;
		return { ok: result.state !== 'failed', jobId: result.jobId ?? null, state: result.view.state, view: result.view, progress: result.view.progress, coverage: result.view.coverage };
	}

	// The controller is attached to the in-flight promise; cancelEdgeJob
	// matches by sessionId or (once the job row exists) the job view's id.
	function cancelEdgeJob(key) {
		const normalized = String(key ?? '');
		for (const [sessionId, promise] of inFlight) {
			const jobViewId = promise?.snapshot?.jobId ?? null;
			if (sessionId === normalized || jobViewId === normalized) {
				try { promise.controller?.abort(); } catch { /* settled */ }
				return { jobId: jobViewId ?? sessionId, state: 'cancelling', aborted: true };
			}
		}
		// Terminal / evicted job: honest no-op or 404 (the caller decides).
		const terminal = jobViews.get(normalized);
		if (terminal && ['completed', 'failed', 'cancelled', 'partially-completed'].includes(terminal.state)) {
			return { jobId: terminal.jobId, state: terminal.state, aborted: false };
		}
		return null;
	}

	function getJobView(jobId) {
		return jobViews.get(String(jobId)) ?? null;
	}

	// Existing-case fetch for the duplicate pass: same filters as the shared
	// persist flow (same-run auto cases first, then a bounded cross-run list).
	// Honest failure → duplicate classification runs against an empty store
	// (reported as an issue; never invented matches).
	const storeFlat = record => ({
		title: record.title,
		targetPage: record.sourceUrl ?? record.targetPage ?? null,
		selector: record.domTarget?.cssSelector ?? record.selector ?? null,
		steps: record.steps,
		expected: record.expected,
		fingerprint: record.domTarget?.fingerprint ?? record.fingerprint ?? null,
		caseNumber: record.caseNumber,
		deleted: record.deleted === true,
	});
	// Flat comparison shape for the NEW candidates (same as persist.js).
	const candidateFlat = record => ({
		title: record.title,
		targetPage: record.targetPage,
		selector: record.selector,
		steps: record.steps,
		expected: record.expected,
		fingerprint: record.extra?.fingerprint ?? record.fingerprint ?? null,
		browserScope: record.browserScope ?? record.generation?.browserScope ?? null,
		generation: record.generation,
	});

	/** Per-call existing-case loader (closes over the job's session). */
	function makeExistingCasesLoader(session) {
		return async function loadExistingCases(existingCases) {
			if (!existingCases || typeof existingCases.list !== 'function') return { records: [], error: null };
			try {
				const mine = await existingCases.list({ source: 'auto', sourceRunId: session.id });
				const cross = await existingCases.list({ source: 'auto' });
				const seen = new Set((mine ?? []).map(r => r.caseNumber));
				const merged = [...(mine ?? []), ...(cross ?? []).filter(r => !seen.has(r.caseNumber)).slice(0, 400)];
				return { records: merged.map(storeFlat), error: null };
			} catch (error) {
				return { records: [], error: `Existing-case retrieval failed; duplicate detection ran against an empty store (${String(error?.message ?? error)}).` };
			}
		};
	}

	async function runJob({ session, audits, categories, redactor, existingSpecifications, controller, persist, existingCases = null, onSnapshot = () => {} }) {
		const started = Date.now();
		const log = [];
		let jobId = null;
		const generator = service ?? createEdgeDomTestGenerationService({ logger });
		const view = { jobId: null, state: 'pending', startedAt: new Date(started).toISOString(), progress: log, result: null, coverage: null, revalidation: null, cases: [], duplicates: [] };

		function advance(state, detail = null) {
			view.state = state;
			log.push({ state, at: new Date().toISOString(), detail: detail ? String(detail).slice(0, 200) : null });
			if (log.length > MAX_LOG) log.splice(0, log.length - MAX_LOG);
			onSnapshot({ jobId, view });
			logger(`edge-gen job ${jobId ?? '(no db)'} → ${state}${detail ? `: ${detail}` : ''}`);
		}

		const currentSignal = controller.signal;

		// Terminal DB write + result finalizer — defined INSIDE runJob so they
		// close over the job-scoped jobId.
		async function terminal(status, error = null, extra = {}) {
			if (!jobId || !aiRepo?.updateGenerationJobStatus) return;
			try {
				await aiRepo.updateGenerationJobStatus(jobId, status, { error, ...extra });
			} catch (error_) {
				logger(`edge-gen job terminal write failed: ${error_?.message ?? error_}`);
			}
		}
		function finish(state, viewRef, result, error = null) {
			viewRef.finishedAt = new Date().toISOString();
			return { jobId, view: viewRef, state, result, error: error ? { message: String(error?.message ?? error).slice(0, 300) } : null };
		}

		// DB job row (best-effort; absent aiRepo → local mode, still honest).
		if (aiRepo?.createGenerationJob) {
			try {
				jobId = await aiRepo.createGenerationJob({
					runId: session.runId ?? session.id,
					sessionId: session.id,
					categories,
					createdBy: session.ownerUserId ?? null,
					scope: { track: 'edge', sessionId: session.id },
				});
				if (jobId) {
					view.jobId = jobId;
					jobViews.set(String(jobId), view);
					await aiRepo.updateGenerationJobStatus(jobId, 'running', { scope: { track: 'edge', sessionId: session.id } }).catch(() => {});
				}
			} catch (error) {
				logger(`edge-gen job create failed: ${error?.message ?? error}`);
				jobId = null;
			}
		}

		try {
			advance('queued', 'Generation queued for the Edge track.');
			if (currentSignal.aborted) throw abortError();

			advance('analyzing-dom', 'Building the Edge generation context from inspection evidence (DOM hierarchy, ARIA, shadow DOM, iframes, visibility).');
			// Phase boundary note: generateEdgeForRun builds the context
			// (fail-closed) and runs the hybrid generation in ONE call — the
			// runner cannot observe the internal boundary. The honest sequence
			// here reflects the OUTER boundaries: analyzing-dom → the call
			// (context + generation), then the post-call phases validate /
			// duplicate-check the RESULTS, not re-run work. Context failure is
			// detected from the returned reason and lands in failed BEFORE
			// generating-tests is ever recorded (forward-only log).
			const result = await generator.generateEdgeForRun({
				session, audits, categories, signal: currentSignal, redactor, existingSpecifications,
			});
			if (result.status === 'failed' && result.error?.code === 'DOM_CONTEXT_NO_SESSION' || result.error?.code === 'DOM_CONTEXT_REDACTION_FAILED') {
				advance('failed', `Context collection failed: ${result.error.message}`);
				await terminal('failed', result.error);
				return finish('failed', view, result);
			}

			advance('generating-tests', `Candidates generated (path: ${result.path ?? 'unknown'}).`);
			// The hybrid generation happens inside generateEdgeForRun; the two
			// phases are reflected through the result's path/issues.
			advance('validating-tests', 'Validating candidates against the 12-check Edge validation layer.');
			if (currentSignal.aborted) throw abortError();

			advance('checking-duplicates', 'Classifying duplicates against existing QASE cases.');
			if (currentSignal.aborted) throw abortError();

			const candidates = result.cases ?? [];
			// §8 duplicate detection: withinBatch + againstExisting, same
			// engine and comparison shape as the shared persist flow. The
			// reports ride the job view (classification only — NEVER
			// auto-overwrite; QA decides at review time).
			const flat = candidates.map(candidateFlat);
			const { kept, dropped: withinDropped } = withinBatch(flat);
			const loadExistingCases = makeExistingCasesLoader(session);
			const { records: existingFlat, error: existingError } = await loadExistingCases(existingCases);
			if (existingError) (result.issues ?? []).push(existingError);
			const reports = againstExisting(kept.map(k => k.record), existingFlat);
			view.duplicates = buildDuplicateView({ withinDropped, reports, candidates, kept });
			// Coverage + revalidation ride the job view (P3 deliverables).
			view.revalidation = revalidateCandidates(candidates, result.context ?? null);

			advance('awaiting-qa-review', `${candidates.length} candidate case(s) staged for QA review.`);
			if (currentSignal.aborted) throw abortError();

			// Optional persist hook (staged/preview flows persist AFTER review —
			// never here; this hook exists for the auto-persist path the shared
			// flow uses, where the test-case service applies the same gates).
			let persisted = null;
			if (typeof persist === 'function') {
				persisted = await persist({ session, result, jobId });
			}
			view.result = {
				status: result.status,
				path: result.path ?? null,
				caseCount: candidates.length,
				issues: (result.issues ?? []).slice(0, 20),
				usage: result.usage ?? null,
				edge: result.edge ?? null,
			};
			// Candidate records (staged for review by the API preview path).
			// Bounded view only — schema-validated records, no raw context.
			view.cases = candidates.slice(0, 40);
			view.coverage = analyzeCoverage({
				context: result.context ?? null,
				edge: result.edge ?? null,
				candidates,
				requestedCategories: categories,
			});

			const partial = isPartial({ result, candidates, categories });
			const state = partial ? 'partially-completed' : 'completed';
			advance(state, partial ? 'Some requested categories produced no candidates.' : 'Generation finished.');
			await terminal(dbStatus(state), null, {
				issues: (result.issues ?? []).slice(0, 20),
				usage: result.usage ?? null,
				path: result.path ?? null,
			});
			return finish(state, view, result);
		} catch (error) {
			if (isAbort(error) || currentSignal.aborted) {
				advance('cancelled', 'Generation cancelled at the user\'s request.');
				await terminal('cancelled', { code: 'CANCELLED', message: 'Cancelled by user.' });
				return finish('cancelled', view, null);
			}
			advance('failed', String(error?.message ?? error).slice(0, 200));
			await terminal('failed', { message: String(error?.message ?? error).slice(0, 300) });
			return finish('failed', view, null, error);
		}
	}

	// jobViews (terminal/evicted jobs) are handled above.

	return {
		version: EDGE_JOBS_VERSION,
		startEdgeGeneration,
		cancelEdgeJob,
		getJobView,
		inFlightCount: () => inFlight.size,
	};
}

function isAbort(error) {
	return Boolean(error) && (error.name === 'AbortError' || error.code === 'CANCELLED' || /aborted/i.test(String(error?.message ?? '')));
}

function abortError() {
	const error = new Error('Cancelled by user.');
	error.name = 'AbortError';
	error.code = 'CANCELLED';
	return error;
}

/** Partial when requested categories yielded nothing while others succeeded,
 *  or when generation surfaced blocking issues but still produced candidates. */
function isPartial({ result, candidates, categories }) {
	const issues = result?.issues ?? [];
	if (!candidates.length) return false; // nothing at all → completed-empty or failed by result.status
	const requested = (Array.isArray(categories) && categories.length ? categories : null);
	if (!requested) return false;
	const generatedCategories = new Set(candidates.map(c => c?.category).filter(Boolean));
	const missing = requested.filter(category => !generatedCategories.has(category));
	return missing.length > 0 || issues.some(issue => /rejected|invalid/i.test(String(issue)));
}

/**
 * Build the bounded duplicate view for the job (§8 classifications in the
 * phase vocabulary: exact / likely / related / requires-review). Reports
 * only — QA decides at review; nothing is auto-overwritten or dropped.
 *
 * Shape contract: `index` is the ORIGINAL candidate index (the same index
 * the staging batch uses — so `POST .../batch/:batchId/review` and the
 * `duplicate_detected` staging gate match on the same record), and `kind`
 * uses the STAGING vocabulary ('Exact Duplicate' | 'Likely Duplicate' |
 * 'Related Scenario' | 'Requires Review') so the shared staging seam works
 * without remapping. `classification` keeps the phase vocabulary for the
 * job view / report.
 */
function buildDuplicateView({ withinDropped, reports, candidates, kept }) {
	const entries = [];
	for (const drop of withinDropped ?? []) {
		const candidate = candidates[drop.index];
		if (!candidate) continue;
		entries.push({
			index: drop.index,
			title: candidate.title ?? null,
			category: candidate.category ?? null,
			kind: drop.kind,
			classification: classificationOf(drop.kind),
			similarity: Number(drop.similarity ?? 0),
			matches: (drop.matches ?? []).slice(0, 8).map(m => `batch#${Number(m) + 1}`),
			source: 'within-batch',
		});
	}
	for (const report of reports ?? []) {
		const keptPair = (kept ?? [])[report.index];
		const originalIndex = keptPair?.index;
		const candidate = Number.isInteger(originalIndex) ? candidates[originalIndex] : null;
		if (!candidate || report.kind === 'Unique') continue;
		entries.push({
			index: originalIndex,
			title: candidate.title ?? null,
			category: candidate.category ?? null,
			kind: report.kind,
			classification: classificationOf(report.kind),
			similarity: Number(report.similarity ?? 0),
			matches: (report.matches ?? []).slice(0, 8),
			source: 'existing-store',
		});
	}
	return entries.slice(0, 40);
}

function classificationOf(kind) {
	switch (kind) {
		case 'Exact Duplicate': return 'exact';
		case 'Likely Duplicate': return 'likely';
		case 'Related Scenario': return 'related';
		case 'Requires Review': return 'requires-review';
		default: return 'requires-review';
	}
}
