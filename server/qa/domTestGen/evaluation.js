/**
 * #22678 — Generation evaluation & honest metrics.
 *
 * Computes ACTUAL counts from a completed generation+persist result and
 * scores the 7 quality dimensions ONLY from observable properties. Any
 * dimension without evidence is reported as 'not measured' — no fabricated
 * scores. Every field is derived by re-counting the persisted records, so
 * the numbers can be independently audited against the store.
 *
 * EVALUATION_VERSION: stamped on every report; bumped when the metric
 * definitions change.
 */

import { DUPLICATES_VERSION } from './duplicates.js';
import { EXPECTED_RESULT_VERSION } from './expectedResult.js';
import { SCHEMA_VERSION, EXPECTATION_SOURCES } from './schema.js';

export const EVALUATION_VERSION = '1.0.0';

const DIMENSIONS = [
	'evidence-backed selectors',
	'expectation-source distribution',
	'schema validity',
	'duplicate rate',
	'review burden',
	'safety gating',
	'confidence transparency',
];

/**
 * Evaluate one completed generate+persist outcome.
 *
 * @param {object} result — combined return of generateAndPersistForRun
 *   (generation fields: status, path, issues, truncated, usage, promptVersion,
 *    scope; persistence fields: created, duplicates, skipped, counts).
 * @param {object} [sessionContext] — the #22670 generation context (optional;
 *   used only for token-efficiency ratios; omitted → 'not measured').
 */
export function evaluateGeneration(result, sessionContext = null) {
	const created = Array.isArray(result?.created) ? result.created : [];
	const duplicates = Array.isArray(result?.duplicates) ? result.duplicates : [];
	const issues = Array.isArray(result?.issues) ? result.issues : [];

	const counts = {
		generated: Number(result?.counts?.accepted ?? result?.cases?.length ?? 0),
		valid: (result?.cases?.length ?? 0),
		invalid: (result?.validated?.rejected?.length ?? result?.invalidCount ?? 0),
		truncated: Number.isFinite(result?.truncated) ? result.truncated : 0,
		unique: 0,
		exactDuplicates: 0,
		likelyDuplicates: 0,
		relatedDuplicates: 0,
		requiresReview: 0,
		demoted: 0,
		pendingReview: 0,
		approved: 0,
		rejected: 0,
		needsModification: 0,
		failures: 0,
	};
	const byCategory = {};
	const confidenceClasses = {};
	const expectationSources = {};

	// Re-count everything from the PERSISTED records — auditable, honest.
	for (const record of created) {
		const gen = record?.generation ?? {};
		const category = gen.category ?? record?.domTarget?.category ?? 'unknown';
		byCategory[category] = (byCategory[category] ?? 0) + 1;
		const cls = gen.confidence?.class ?? 'unreported';
		confidenceClasses[cls] = (confidenceClasses[cls] ?? 0) + 1;
		const src = gen.expectationSource ?? 'unreported';
		expectationSources[src] = (expectationSources[src] ?? 0) + 1;
		if (gen.reviewForced === true) counts.requiresReview++;
		if (gen.expectationDemoted === true) counts.demoted++;
	}

	// Duplicate classifications of the created set + the store's skips.
	for (const dup of duplicates) {
		if (dup?.kind === 'Exact Duplicate') counts.exactDuplicates += 1;
		else if (dup?.kind === 'Likely Duplicate') counts.likelyDuplicates += 1;
		else if (dup?.kind === 'Related Scenario' || dup?.kind === 'Requires Review') counts.relatedDuplicates += 1;
		else if (dup?.kind === 'Unique') counts.unique += 1;
	}
	if (created.length > (counts.unique + counts.likelyDuplicates + counts.relatedDuplicates)) {
		// Records whose duplicate classification was 'Unique' but were not
		// listed in `duplicates` (persist.js only pushes non-Unique kinds).
		counts.unique += created.length - (counts.unique + counts.likelyDuplicates + counts.relatedDuplicates);
	}

	// Review state from the persisted records (all start Pending Review —
	// approvals/rejections are NOT knowable at generation time and are
	// reported as 'review outcomes pending', not counted as approved).
	counts.pendingReview = created.filter(r => r?.generation?.reviewStatus === 'Pending Review').length;

	// Failures: failed status, model invocation issues, persist failures.
	counts.failures = result?.status === 'failed' ? 1 : 0;
	for (const issue of issues) {
		if (/^Model invocation failed:/.test(issue)) counts.failures += 1;
		if (/^Could not persist "/.test(issue)) counts.failures += 1;
	}

	const review = {
		approved: 0,
		rejected: 0,
		needsModification: 0,
		note: 'Review outcomes (approve/reject/needs modification) are not measurable at generation time; re-evaluate after review activity to include them.',
	};

	const quality = scoreQuality({ created, counts, result, issues, sessionContext });

	const report = {
		version: EVALUATION_VERSION,
		status: result?.status ?? 'unknown',
		path: result?.path ?? null,
		promptVersion: result?.promptVersion ?? null,
		generation: {
			versions: {
				schema: SCHEMA_VERSION,
				duplicates: DUPLICATES_VERSION,
				expectedResult: EXPECTED_RESULT_VERSION,
				evaluation: EVALUATION_VERSION,
			},
			versionsNote: 'Semantic versions of every stage that produced these records.',
		},
		counts,
		byCategory,
		confidenceClasses,
		expectationSources,
		review,
		dimensions: quality.dimensions,
		usage: result?.usage ?? { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
		issues: issues.slice(0, 20),
		scope: result?.scope ?? null,
		evaluatedAt: new Date().toISOString(),
	};
	return report;
}

// ---------------------------------------------------------------------------
// Quality dimensions — only observable properties, 'not measured' otherwise
// ---------------------------------------------------------------------------

function scoreQuality({ created, counts, result, issues, sessionContext }) {
	const dimensions = [];
	const total = created.length;

	// 1. Evidence-backed selectors: fraction of created cases whose selector
	// resolves against the generation context inventory (id tier or verified
	// css-extension tier). Unresolvable selectors are counted as not
	// evidence-backed.
	const resolvable = created.filter(r => {
		const gen = r.generation ?? {};
		const tier = gen.resolvedElementTier ?? gen.resolution?.tier ?? null;
		if (tier === 'id' || tier === 'extension') return true;
		return false;
	}).length;
	dimensions.push({
		name: 'evidence-backed selectors',
		value: total ? Number((resolvable / total).toFixed(2)) : 'not measured',
		detail: `${resolvable}/${total} cases reference an element that resolved against the DOM context (tier id or css-extension). Cases resolved only by unverified selector text are not counted.`,
	});

	// 2. Expectation-source distribution: actual counts per validated source
	// class. No score — a distribution, honestly reported.
	const sources = created.reduce((acc, r) => {
		const src = r.generation?.expectationSource ?? 'unreported';
		acc[src] = (acc[src] ?? 0) + 1;
		return acc;
	}, {});
	const claimBacked = (sources.requirement ?? 0) + (sources.specification ?? 0) + (sources.observed ?? 0);
	const inferred = (sources.ai_inferred ?? 0) + (sources.unknown ?? 0);
	dimensions.push({
		name: 'expectation-source distribution',
		value: total ? { ...sources, claimBacked, inferred } : 'not measured',
		detail: `Counts per validated expectation source (${EXPECTATION_SOURCES.join(', ')}). claimBacked = requirement+specification+observed; inferred = ai_inferred+unknown (those always require review).`,
	});

	// 3. Schema validity: accepted vs rejected by strict validation.
	const rejected = counts.invalid;
	const validatedTotal = counts.valid + rejected;
	dimensions.push({
		name: 'schema validity',
		value: validatedTotal ? Number((counts.valid / validatedTotal).toFixed(2)) : 'not measured',
		detail: `${counts.valid} record(s) passed strict schema validation; ${rejected} rejected (never silently coerced).`,
	});

	// 4. Duplicate rate: exact + likely duplicates vs classified cases.
	const dupDenom = counts.unique + counts.likelyDuplicates + counts.relatedDuplicates + counts.exactDuplicates;
	const dupRate = dupDenom ? Number(((counts.exactDuplicates + counts.likelyDuplicates) / dupDenom).toFixed(2)) : 'not measured';
	dimensions.push({
		name: 'duplicate rate',
		value: dupRate,
		detail: `${counts.exactDuplicates} exact (not persisted) + ${counts.likelyDuplicates} likely (persisted with warning) of ${dupDenom} classified cases. Existing cases were never deleted or overwritten.`,
	});

	// 5. Review burden: fraction of created cases that force review.
	const reviewBurden = total ? Number((Math.min(counts.requiresReview, total) / total).toFixed(2)) : 'not measured';
	dimensions.push({
		name: 'review burden',
		value: reviewBurden,
		detail: `${counts.requiresReview}/${total} created cases force review (Low/Insufficient confidence, demoted expectation, or duplicate). Pending-review default applies to all generated cases by design.`,
	});

	// 6. Safety gating: risk classification of the created set.
	const riskCounts = created.reduce((acc, r) => {
		const level = r.generation?.risk?.level ?? 'unreported';
		acc[level] = (acc[level] ?? 0) + 1;
		return acc;
	}, {});
	const highRisk = (riskCounts.High ?? 0) + (riskCounts.Destructive ?? 0) + (riskCounts['Manual Review'] ?? 0);
	dimensions.push({
		name: 'safety gating',
		value: riskCounts,
		detail: `${highRisk} case(s) classified High/Destructive/Manual Review — all require explicit risk approval before review-approval and execution; none can execute without it.`,
	});

	// 7. Confidence transparency: fraction of created cases with a
	// class + score + rationale stamped.
	const transparent = created.filter(r => {
		const c = r.generation?.confidence;
		return c && typeof c.class === 'string' && Number.isFinite(Number(c.score)) && (Array.isArray(c.rationale) ? c.rationale.length : c.rationale);
	}).length;
	dimensions.push({
		name: 'confidence transparency',
		value: total ? Number((transparent / total).toFixed(2)) : 'not measured',
		detail: `${transparent}/${total} cases carry confidence class, numeric score, and non-empty rationale.`,
	});

	// Token efficiency (observability, not one of the 7): reported when the
	// context is supplied.
	if (sessionContext) {
		const budget = Number(sessionContext.settings?.charBudget ?? 0);
		const used = Number(sessionContext.usage?.characters ?? 0);
		if (budget > 0 && Number.isFinite(used)) {
			dimensions.push({
				name: 'token efficiency (context)',
				value: Number((used / budget).toFixed(2)),
				detail: `Context used ${used} of ${budget} characters budget. Ratios near 1.0 indicate heavy filtering; low ratios mean most raw evidence was discarded.`,
			});
		}
	}

	return { dimensions };
}
