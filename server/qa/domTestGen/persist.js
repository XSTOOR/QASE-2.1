/**
 * Phase 11 (#22676) · Persistence & review workflow integration.
 *
 * Persists AI-generated DOM test cases through the EXISTING QASE test-case
 * service (create with source 'auto'; caseNumber TC-XXXX from nextCaseNumber;
 * generation-key uniqueness enforced by the backend — TestCaseConflictError /
 * 23505 are treated as Exact Duplicate skips, NEVER as errors or deletions).
 *
 * Pipeline per record (all #22672–#22675 modules):
 *   validateExpectedResult → scoreConfidence → classifyRisk →
 *   duplicates.withinBatch → duplicates.againstExisting →
 *   testCases.create (Pending Review default)
 *
 * Honesty contract:
 *   - Exact Duplicates are skipped (the existing case is NEVER touched);
 *   - Likely Duplicates are persisted with a warning (reviewer decides);
 *   - everything non-Low risk or Low/Insufficient confidence is stamped so
 *     the review workflow and resolveForRun gate execution;
 *   - LLM-path maxCases truncation is surfaced as an explicit issue;
 *   - originals are preserved in generation.original for reviewer diffing;
 *   - no duplicate storage: generation.key uniqueness + explicit list filters
 *     (source 'auto', run-scoped first, bounded cross-run second).
 */
import { validateExpectedResult, scoreConfidence, classifyRisk, forcesReview } from './expectedResult.js';
import { withinBatch, againstExisting } from './duplicates.js';
import { duplicateFingerprint } from './duplicates.js';
import { evaluateGeneration } from './evaluation.js';

export const PERSIST_VERSION = '1.1.0';

const CROSS_RUN_LIMIT = 400;

/**
 * P13-4 (#24992) · generation context for the test-case row. Honest derivation
 * from REAL session facts only — no invented values:
 *   - browserChannel: the run's Edge release-channel pin (P13-2,
 *     session.browserChannel; null when the run did not pin one — stable is
 *     the env default, "unpinned", not a value we fabricate).
 *   - browserVersion: what the session actually observed (runtimeFacts.
 *     browserVersion, the branded-binary version when present).
 *   - domModule: record.module when the model supplied one, else the case
 *     category (audit R2 — case categories describe the case; Table C left
 *     column is the vocabulary they come from).
 *   - generationSource: the validated GENERATION_SOURCES value from the
 *     record (schema.js stamps it; null only when absent).
 * Non-Edge / legacy sessions yield nulls ("not recorded"), never placeholders.
 */
function generationContextFor(record, session) {
	const channel = typeof session?.browserChannel === 'string' && ['stable', 'beta', 'dev', 'canary'].includes(session.browserChannel.trim().toLowerCase())
		? session.browserChannel.trim().toLowerCase()
		: null;
	const version = [session?.runtimeFacts?.browserVersion, session?.runtimeFacts?.brandedBinary?.detectedVersion]
		.map(value => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 40) : null))
		.find(Boolean) ?? null;
	const domModule = typeof record?.module === 'string' && record.module.trim()
		? record.module.trim().slice(0, 40)
		: (typeof record?.category === 'string' && record.category.trim() ? record.category.trim().slice(0, 40) : null);
	const generationSource = ['dom', 'requirement', 'existing-test-case', 'a11y-finding', 'interaction-evidence', 'ai-inference'].includes(record?.generationSource)
		? record.generationSource
		: null;
	return { browserChannel: channel, browserVersion: version, domModule, generationSource };
}

/**
 * Persist the output of generateForRun (#22672 service) as test cases.
 * @param {object} options {session, result, testCases, specifications,
 *   context, logger}
 * @returns {created: [records], duplicates: [{caseNumber|title, kind, matches}],
 *   skipped: {exact: n, truncated: n}, issues: [string], counts}
 */
export async function persistGeneratedCases({ session, result, testCases, specifications = [], context = null, logger = () => {} }) {
	const issues = [];
	if (!session || !testCases || typeof testCases.create !== 'function') {
		return { created: [], duplicates: [], skipped: { exact: 0 }, issues: ['Persistence skipped: no session or test-case service.'], counts: { accepted: 0, created: 0 } };
	}
	if (!result || !Array.isArray(result.cases)) {
		return { created: [], duplicates: [], skipped: { exact: 0 }, issues: ['Persistence skipped: generation produced no case records.'], counts: { accepted: 0, created: 0 } };
	}

	const accepted = result.cases;
	// Honest truncation surfacing (#22672 review carry-forward): the LLM path
	// slices to maxCases silently — report it when the batch was larger.
	if (Number.isFinite(result.truncated) && result.truncated > 0) {
		issues.push(`The model batch was truncated to the max-cases limit (${result.truncated} record(s) beyond the limit were discarded). Raise QASE_DOMGEN_MAX_CASES or narrow the category scope to include them.`);
	}
	for (const issue of result.issues ?? []) if (!issues.includes(issue)) issues.push(issue);

	// Pass 1: within-batch dedupe (flattened comparison shape; the ORIGINAL
	// records are what get scored and persisted, kept by index).
	const { kept, dropped } = withinBatch(accepted.map(record => flatRecord(record)));
	for (const drop of dropped) {
		issues.push(`Within-batch ${drop.kind}: "${flatTitle(accepted[drop.index])}" matches earlier record(s) [${drop.matches.join(', ')}]; the later copy was not persisted.`);
	}

	// Pass 2: against the existing store. Explicit filters (#22672 WARN):
	// same-run auto cases first, then a bounded cross-run auto list.
	let existing = [];
	try {
		existing = await testCases.list({ source: 'auto', sourceRunId: session.id });
		const cross = await testCases.list({ source: 'auto' });
		const seen = new Set(existing.map(r => r.caseNumber));
		existing = existing.concat(cross.filter(r => !seen.has(r.caseNumber)).slice(0, CROSS_RUN_LIMIT));
		// Store records carry the page/selector/fingerprint in sourceUrl and
		// domTarget — normalize them into the duplicate engine's comparison
		// shape, or those attributes silently score 0 and near-duplicates
		// degrade to 'Unique'.
		existing = existing.map(storeRecordToFlat);
	} catch (error) {
		issues.push(`Existing-case retrieval failed; duplicate detection ran against an empty store (${String(error?.message ?? error)}).`);
	}

	const reports = againstExisting(kept.map(k => k.record), existing);
	const duplicates = [];
	const created = [];
	let exactSkips = 0;

	for (let i = 0; i < kept.length; i++) {
		const { index, record } = kept[i];
		const report = reports[i];
		const original = accepted[index];
		const generation = original?.generation ?? {};
		// Scoring and persistence use the ORIGINAL record (category,
		// preconditions, testData, selectorReliability) — the flat shape is
		// only for duplicate comparison.
		const sourceRecord = original ?? record;

		// Exact duplicates against the store: skip, never touch the existing.
		if (report.kind === 'Exact Duplicate') {
			exactSkips++;
			duplicates.push({ title: record.title, kind: 'Exact Duplicate', matches: report.matches, persisted: false });
			issues.push(`Exact Duplicate: "${record.title}" already exists as ${report.matches.join(', ')}; nothing was created or modified.`);
			continue;
		}

		// Provenance scoring (validated source drives the gate — #22675 contract).
		const validationResult = validateExpectedResult(sourceRecord, { specifications });
		const confidence = scoreConfidence(sourceRecord, {
			duplicate: { kind: report.kind, similarity: report.similarity },
			resolution: resolutionFor(sourceRecord),
			context,
		});
		const risk = classifyRisk(sourceRecord);
		const reviewForced = forcesReview(confidence, validationResult);

		const payload = toCreatePayload({
			record: sourceRecord,
			session,
			generation,
			validationResult,
			confidence,
			risk,
			duplicateReport: report,
			reviewForced,
		});

		try {
			const created2 = await testCases.create(payload);
			created.push(created2);
			if (report.kind !== 'Unique') {
				duplicates.push({ title: record.title, kind: report.kind, matches: report.matches, persisted: true });
				if (report.kind === 'Likely Duplicate') {
					issues.push(`Likely Duplicate persisted for review: "${record.title}" resembles ${report.matches.join(', ')} (similarity ${report.similarity?.toFixed(2)}); a reviewer must decide whether both should survive.`);
				}
			}
		} catch (error) {
			if (error?.code === 'QASE_TESTCASE_CONFLICT' || error?.code === '23505') {
				exactSkips++;
				duplicates.push({ title: record.title, kind: 'Exact Duplicate', matches: [], persisted: false });
				issues.push(`Exact Duplicate (generation key conflict): "${record.title}" was already stored; nothing was created or modified.`);
			} else {
				issues.push(`Could not persist "${record.title}": ${String(error?.message ?? error)}.`);
			}
		}
	}

	return {
		created,
		duplicates,
		skipped: { exact: exactSkips },
		issues,
		counts: { accepted: accepted.length, created: created.length },
	};
}

// ---------------------------------------------------------------------------
// Record shaping
// ---------------------------------------------------------------------------

/** Flatten a service record to the duplicate engine's comparison shape. */
function flatRecord(record) {
	return {
		title: record.title,
		targetPage: record.targetPage,
		selector: record.selector,
		steps: record.steps,
		expected: record.expected,
		fingerprint: record.extra?.fingerprint ?? record.fingerprint ?? null,
		browserScope: record.browserScope ?? record.generation?.browserScope ?? null,
		generation: record.generation,
	};
}

/** Normalize a stored testCaseService record into the comparison shape. */
function storeRecordToFlat(record) {
	return {
		title: record.title,
		targetPage: record.sourceUrl ?? record.targetPage ?? null,
		selector: record.domTarget?.cssSelector ?? record.selector ?? null,
		steps: record.steps,
		expected: record.expected,
		fingerprint: record.domTarget?.fingerprint ?? record.fingerprint ?? null,
		generation: record.generation,
		caseNumber: record.caseNumber,
		deleted: record.deleted === true,
	};
}

function flatTitle(record) {
	return record?.title ?? '(untitled)';
}

function resolutionFor(record) {
	if (record.elementId) return { tier: 'id' };
	if (record.contextResolved === true) return { tier: 'extension' };
	return { tier: 'none' };
}

/**
 * Build the create payload for the existing testCaseService. Everything the
 * review workflow and execution gate need is stamped on `generation` (the
 * domCaseGenerator-compatible path); reviewStatus starts 'Pending Review'.
 */
function toCreatePayload({ record, session, generation, validationResult, confidence, risk, duplicateReport, reviewForced }) {
	const runTag = session.id ? `run-${String(session.id).slice(0, 8)}`.toLowerCase() : 'dom';
	const rationale = (confidence.rationale ?? []).join(' ').slice(0, 4000) || null;
	const description = [
		record.preconditions?.length ? `Preconditions: ${record.preconditions.join(' ')}` : null,
		record.assumptionNotes?.length ? `Assumptions to confirm: ${record.assumptionNotes.join(' ')}` : null,
		`Category: ${record.category}. Priority: ${record.priority}. Generation source: ${record.generationSource}.`,
		`Expectation (${validationResult.source}${validationResult.demoted ? `, demoted from ${validationResult.sourceClaimed}` : ''}).`,
		`Confidence: ${confidence.class} (${confidence.score}). Risk: ${risk.level}${risk.requiresApproval ? ' — explicit approval required before execution' : ''}.`,
		duplicateReport.kind !== 'Unique' ? `Duplicate classification: ${duplicateReport.kind} vs ${duplicateReport.matches.join(', ') || '(within batch)'}.` : null,
	].filter(Boolean).join(' ').slice(0, 4000) || null;

	return {
		title: record.title,
		description,
		expected: record.expected?.text ?? null,
		steps: record.steps ?? [],
		testData: typeof record.testData === 'string' ? record.testData.slice(0, 500) : null,
		tags: [...new Set(['auto', 'dom', runTag, record.category, `conf-${confidence.class.toLowerCase().replace(/\s+/g, '-')}`, ...(record.browserScope ? [record.browserScope] : [])])].slice(0, 12),
		source: 'auto',
		sourceRunId: session.id ?? null,
		sourceUrl: record.targetPage ?? null,
		reviewStatus: 'draft',
		domTarget: {
			elementId: record.elementId ?? null,
			cssSelector: record.selector ?? null,
			category: record.category,
			priority: record.priority,
			expectationSource: validationResult.source,
			fingerprint: record.extra?.fingerprint ?? record.fingerprint ?? null,
			...(record.browserScope ? { browserScope: record.browserScope } : {}),
		},
		// P13-4 (#24992) · generation context columns (migration 088): honest
		// channel/version/domModule/generationSource from session + record.
		...generationContextFor(record, session),
		generation: {
			...generation,
			key: generation.key,
			version: generation.version ?? 1,
			category: record.category,
			objective: record.title,
			expectationSource: validationResult.source,
			expectationSourceClaimed: validationResult.sourceClaimed ?? null,
			expectationDemoted: validationResult.demoted === true,
			expectationReasons: (validationResult.reasons ?? []).slice(0, 5),
			confidence: { score: confidence.score, class: confidence.class, rationale },
			risk: { level: risk.level, reasons: risk.reasons, requiresApproval: risk.requiresApproval },
			resolution: { tier: resolutionFor(record).tier },
			duplicate: duplicateReport.kind === 'Unique' ? null : { kind: duplicateReport.kind, matches: duplicateReport.matches ?? [] },
			reviewForced: reviewForced === true,
			reviewStatus: 'Pending Review',
			decision: null,
			reviewedBy: null,
			reviewedAt: null,
			original: {
				expected: record.expected?.text ?? null,
				steps: record.steps ?? [],
				testData: typeof record.testData === 'string' ? record.testData.slice(0, 500) : null,
			},
			duplicateFingerprint: duplicateFingerprint(flatRecord(record)),
			generatedAt: generation.generatedAt ?? new Date().toISOString(),
		},
	};
}

/**
 * One-shot orchestration: generate (#22672 service) then persist.
 * The API/UI ticket (#22677) mounts this behind the entry point.
 * Phase 11 Safari (#23425): optional aiRepo records the job lifecycle
 * (pending→running→completed/failed), DOM mappings, duplicate matches and
 * generation metadata — best-effort, never blocks generation.
 */
export async function generateAndPersistForRun({ service, session, testCases, specifications = [], categories, signal, redactor, runStore = null, aiRepo = null, logger = () => {} }) {
	// Phase 11 Safari (#23425): job lifecycle around the whole generation.
	let jobId = null;
	const started = Date.now();
	if (aiRepo?.createGenerationJob) {
		try {
			jobId = await aiRepo.createGenerationJob({
				runId: session?.runId ?? session?.id ?? null,
				sessionId: session?.id ?? null,
				categories,
				createdBy: session?.ownerUserId ?? null,
				scope: { runId: session?.id ?? null },
			});
			if (jobId) await aiRepo.updateGenerationJobStatus(jobId, 'running', { path: null }).catch(() => {});
		} catch (error) {
			logger(`generation-job create failed: ${error?.message ?? error}`);
			jobId = null;
		}
	}
	let result;
	try {
		result = await service.generateForRun({ session, categories, signal, redactor, existingSpecifications: specifications });
	} catch (error) {
		if (jobId) await aiRepo?.updateGenerationJobStatus(jobId, 'failed', { error: { message: String(error?.message ?? error).slice(0, 300) } }).catch(() => {});
		throw error;
	}
	const context = result.context?.context ?? null;
	const persisted = await persistGeneratedCases({ session, result, testCases, specifications, context, logger });
	const evaluation = evaluateGeneration({ ...result, ...persisted }, context);
	// Phase 11 Safari (#23425): complete the job + record mappings, duplicate
	// matches and metadata (best-effort, bounded).
	if (jobId) {
		try {
			// Phase 11 Stage 2 (#23991): an aborted generation is CANCELLED, never
			// overwritten to failed/completed by the terminal write — the job row
			// must match the user-visible cancellation, not a post-abort artifact.
			const status = result.error?.code === 'CANCELLED'
				? 'cancelled'
				: result.status === 'failed' ? 'failed' : 'completed';
			await aiRepo.updateGenerationJobStatus(jobId, status, {
				usage: result.usage ?? null,
				workflowRisk: result.workflowRisk ?? null,
				issues: (persisted.issues ?? []).slice(0, 20),
				path: result.path ?? null,
				contextFingerprint: result.scope?.contextFingerprint ?? null,
			});
			for (const record of persisted.created ?? []) {
				if (!record?.domTarget && !record?.generation?.key) continue;
				await aiRepo.recordDomMappings({
					jobId,
					caseNumber: record.caseNumber ?? null,
					domKey: record.generation?.key ?? null,
					mappings: [{
						elementId: record.domTarget?.elementId ?? record.elementId ?? null,
						selector: record.domTarget?.cssSelector ?? record.selector ?? null,
						fingerprint: record.domTarget?.fingerprint ?? record.extra?.fingerprint ?? null,
						inspectionId: record.inspectionId ?? record.extra?.inspectionId ?? null,
						snapshotId: record.extra?.snapshotId ?? null,
						browserScope: record.domTarget?.browserScope ?? record.browserScope ?? null,
						pageUrl: record.sourceUrl ?? record.targetPage ?? null,
						inspectedAt: null,
					}],
				});
			}
			for (const dup of persisted.duplicates ?? []) {
				await aiRepo.recordDuplicateMatch({
					jobId,
					caseNumber: dup.caseNumber ?? null,
					kind: String(dup.kind ?? 'requires-review').toLowerCase().includes('exact') ? 'exact'
						: String(dup.kind ?? '').toLowerCase().includes('likely') ? 'likely'
						: String(dup.kind ?? '').toLowerCase().includes('related') ? 'related'
						: 'requires-review',
					matchedCaseNumber: dup.caseNumber ?? null,
					matchedTitle: dup.title ?? null,
					evidence: { classification: dup.kind ?? null },
				});
			}
			await aiRepo.recordGenerationMetadata({
				jobId,
				model: result.cases?.[0]?.generation?.model ?? null,
				promptVersion: result.promptVersion ?? null,
				generatorsVersion: result.cases?.[0]?.generation?.generatorsVersion ?? null,
				durationMs: Date.now() - started,
				casesGenerated: result.cases?.length ?? 0,
				casesPersisted: persisted.created?.length ?? 0,
			});
		} catch (error) {
			logger(`generation-job bookkeeping failed: ${error?.message ?? error}`);
		}
	}
	// Record the generation outcome + evaluation on the session (bounded, best effort).
	try {
		if (runStore && typeof runStore.commit === 'function' && session.id) {
			await runStore.commit(session, 'dom-test-generation', {
				status: result.status,
				path: result.path,
				created: persisted.created.map(record => record.caseNumber),
				duplicates: persisted.duplicates,
				issues: persisted.issues.slice(0, 20),
				// Phase 11 Safari (#23424): flow-level workflow risk summary.
				workflowRisk: result.workflowRisk ?? null,
				jobId,
				evaluation: {
					version: evaluation.version,
					counts: evaluation.counts,
					confidenceClasses: evaluation.confidenceClasses,
					expectationSources: evaluation.expectationSources,
					dimensions: evaluation.dimensions,
				},
				at: Date.now(),
			});
		}
	} catch { /* best effort */ }
	return { ...result, ...persisted, evaluation, jobId };
}
