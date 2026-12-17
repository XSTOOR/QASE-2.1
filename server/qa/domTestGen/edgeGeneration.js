/**
 * Phase 11 Edge (#24919) · Edge test-case generation orchestration.
 *
 * Composes the Edge track's hybrid generation (phase prompt §5/§7):
 *   1. Edge context (P1 buildEdgeGenerationContext — fail-closed, redacted).
 *   2. Rule-based candidates: the SHARED generators (scenarios.js) over the
 *      Edge context for the shared categories + the Edge generators
 *      (edgeScenarios.js) for the three Edge categories.
 *   3. LLM candidates: the existing QASE AI seam (createQaModels + shared
 *      system prompt + Edge user prompt) with retries/timeout/cancellation
 *      handled by the model layer; output validated by the SHARED strict
 *      schema (validateGenerationResponse) — malformed output rejected.
 *   4. Merge (rule-based + LLM), then the Edge validation layer
 *      (edgeValidation.js) on every candidate.
 *
 * Deterministic rule-based generation covers straightforward checks; the LLM
 * is used for contextual analysis, scenario expansion, prioritization and
 * descriptions — exactly the phase prompt's hybrid contract. Model/provider
 * failure degrades to the rule-based batch (path 'fallback'), never to
 * invented content.
 *
 * Reuses createDomTestGenerationService for the model plumbing (provider
 * resolution, usage capture, stamping): this module adds the Edge context +
 * Edge categories + Edge validation to that flow via a wrapper service.
 */
import { buildEdgeGenerationContext } from './edgeContext.js';
import { generateScenarios } from './scenarios.js';
import { generateEdgeScenarios, EDGE_CATEGORY_MAP } from './edgeScenarios.js';
import { buildEdgeGenerationMessages, EDGE_PROMPT_VERSION } from './edgePrompts.js';
import { validateGenerationResponse } from './schema.js';
import { validateEdgeCandidates } from './edgeValidation.js';
import { createQaModels, qaModelSettings } from '../models.js';
import { createDomTestGenerationService, domTestGenSettings, generationKey } from './service.js';
import { contextFingerprint } from './context.js';

export const EDGE_GENERATION_VERSION = '1.0.0';

/** Edge-only categories (not in the shared vocabulary). */
const EDGE_ONLY_CATEGORIES = ['network-runtime', 'edge-compat', 'high-risk-workflow'];

/**
 * Create the Edge generation service. The underlying model plumbing is the
 * SHARED service (createDomTestGenerationService) — the Edge flow wraps
 * generateForRun so the context carries the Edge enrichment and the merged
 * candidates run through the Edge validation layer.
 */
export function createEdgeDomTestGenerationService(options = {}) {
	const shared = createDomTestGenerationService(options);

	/**
	 * Edge-track generation.
	 * @param {object} input { session, audits, categories, signal, redactor,
	 *   existingSpecifications } — same contract as the shared generateForRun,
	 *   plus Edge handling.
	 * @returns the shared result shape { status, path, cases, issues, ... }
	 *   with cases carrying per-candidate Edge validation results.
	 */
	async function generateEdgeForRun({ session, audits = [], categories = [], signal = null, redactor = null, existingSpecifications = null } = {}) {
		if (!session) return failedResult('no-session', 'A run session is required.', 'NO_SESSION');
		if (signal?.aborted) return failedResult('cancelled', 'Generation was cancelled before starting.', 'CANCELLED');
		// 1. Edge context (fail-closed via the shared collector).
		const contextResult = buildEdgeGenerationContext({ session, audits, redactor, env: options.environment ?? process.env });
		if (!contextResult.ok) {
			return failedResult('context-failed', contextResult.error.message, contextResult.error.code);
		}
		const { context, edge } = contextResult;

		// 2. Rule-based (deterministic) candidates from the Edge context:
		//    shared categories via the shared generators, Edge categories via
		//    the Edge generators. Both batches are schema-valid by contract.
		//    REQUESTED-SCOPE GUARD: the shared generators default to the full
		//    11-category list when handed an empty category list — when the
		//    request maps to Edge-only categories ONLY, we pass an explicit
		//    empty list with the contract above and NO shared rule cases are
		//    produced (the request scope is never silently expanded).
		const requested = (Array.isArray(categories) && categories.length ? categories : defaultEdgeCategories());
		const sharedCategories = [...new Set(requested.map(category => EDGE_CATEGORY_MAP[category] ?? category)
			.filter(category => !EDGE_ONLY_CATEGORIES.includes(category)))];
		const ruleBased = [
			// Requested-scope guard: only run the shared generators when at
			// least one shared category was requested — their empty-list
			// default expands to all 11 categories, which would silently
			// widen an Edge-only request.
			...(sharedCategories.length ? generateScenarios({ context, categories: sharedCategories }) : []),
			...generateEdgeScenarios({ context, edge, categories: requested }),
		];

		// 3. LLM candidates through the shared model seam with the EDGE prompt
		//    (edgePrompts.js — shared system prompt + Edge category guidance).
		//    The shared service's own context builder produces the identical
		//    base context (redacted, budgeted); here we drive the model call
		//    directly so the Edge prompt actually reaches the LLM, while
		//    reusing the shared service's provider resolution and the strict
		//    schema validation (reject malformed output).
		//    ONLY shared categories go to the LLM — Edge-only categories are
		//    evidence-driven rule-based generators by design (the Edge category
		//    guidance demands recorded evidence, which the rule generators
		//    check directly). Without a reasoner the LLM pass is skipped
		//    honestly (no fallback expansion into unrequested categories).
		let llmCases = [];
		let path = 'fallback';
		let usage = { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
		let issues = [];
		let llmModel = null;
		if (sharedCategories.length) {
			const { buildGenerationContext } = await import('./context.js');
			const baseContext = buildGenerationContext({ session, audits, redactor, env: options.environment ?? process.env });
			if (!baseContext.ok) {
				issues.push(`LLM pass skipped: context build failed (${baseContext.error?.message ?? 'unknown'}).`);
			} else {
				const settings = domTestGenSettings(options.environment ?? process.env);
				const modelSettings = resolveEdgeModelSettings(options.environment ?? process.env, options.config);
				const usageEntries = [];
				const state = {};
				const models = createQaModels({
					settings: modelSettings,
					state,
					fetchImpl: options.fetchImpl ?? fetch,
					onUsage: entry => usageEntries.push(entry),
					log: line => (options.logger ?? (() => {}))(line),
				});
				if (models.reasonerAvailable()) {
					const messages = buildEdgeGenerationMessages({
						context: baseContext.context,
						categories: sharedCategories,
						existingSpecifications: existingSpecifications ?? [],
					});
					try {
						const raw = await models.chat(messages, {
							purpose: 'edge-dom-test-generation',
							maxTokens: settings.maxTokens,
							temperature: settings.temperature,
							signal: signal ?? AbortSignal.timeout(settings.timeoutMs),
						});
						if (raw?.text) {
							const validated = validateGenerationResponse(raw.text, { context: baseContext.context });
							if (validated.ok) {
								path = 'llm';
								llmModel = state.reasoner?.model ?? modelSettings.reasoner.model;
								let accepted = validated.accepted.map(entry => entry.record);
								// Honor the requested categories: the LLM sees them in
								// the prompt, but its output is filtered to them anyway
								// (never silently expand scope).
								accepted = accepted.filter(record => sharedCategories.includes(record?.category));
								if (validated.accepted.length > accepted.length) {
									issues.push(`${validated.accepted.length - accepted.length} LLM record(s) outside the requested categories were discarded (out-of-scope category).`);
								}
								if (accepted.length > settings.maxCases) {
									issues.push(`LLM batch truncated to the max-cases limit (${accepted.length - settings.maxCases} record(s) discarded).`);
									accepted = accepted.slice(0, settings.maxCases);
								}
								llmCases = accepted;
							} else {
								issues.push(`Model response rejected by schema validation: ${validated.error?.message ?? 'malformed output'}`);
							}
						} else {
							const lastError = state.reasoner?.lastError;
							issues.push(`Model invocation failed: ${lastError ? String(lastError.message ?? lastError) : 'no usable response (provider unavailable, timeout, or budget exhausted)'}`);
						}
					} catch (error) {
						if (signal?.aborted) throw error;
						issues.push(`Model invocation failed: ${String(error?.message ?? error)}`);
					}
					usage = usageSummary(usageEntries);
				} else {
					issues.push(modelSettings.reasoner.enabled
						? 'Reasoner unavailable (circuit breaker open or budget exhausted); the Edge track used the rule-based generators only.'
						: 'No chat-capable model configured (or provider is decision-only); the Edge track used the rule-based generators only.');
				}
			}
		}
		if (!llmCases.length && !issues.length) {
			issues.push('No shared categories requested; the Edge track used the Edge rule-based generators only.');
		}

		// 4. Merge: LLM candidates (llmCases) + rule-based Edge candidates
		//    (validated through the strict schema before merge so malformed
		//    rule output can never ride along either).
		const validatedRules = validateGenerationResponse(JSON.stringify(ruleBased.map(stripGeneration)), { context });
		const merged = [
			...llmCases,
			...(validatedRules.ok ? validatedRules.accepted.map(entry => entry.record) : []),
		];

		// 4b. Stamp generation metadata on the LLM cases (path/model/prompt
		//     version + deterministic generation key, same shape the shared
		//     service stamps — the Edge stamp carries the EDGE prompt version).
		stampEdgeGeneration({ cases: llmCases, context, path, runId: session.id, model: llmModel });
		// 4c. Rule-based candidates get the SAME generation-key idempotency
		//     (deterministic key + honest method/path) — otherwise the
		//     persist flow loses the generation key for every rule case.
		stampEdgeGeneration({ cases: validatedRules.ok ? validatedRules.accepted.map(entry => entry.record) : [], context, path: 'fallback', runId: session.id, model: null });

		// 5. Edge validation layer on every candidate.
		const validations = validateEdgeCandidates({ candidates: merged, context, edge });
		const cases = merged.map((candidate, index) => ({
			...candidate,
			edgeValidation: validations[index] ?? null,
		}));

		const validationIssues = validations.filter(v => v.status === 'invalid').map(v => `Candidate #${v.index + 1} invalid: ${(v.issues ?? [])[0] ?? 'unresolved reference'}`);

		return {
			status: (llmCases.length || merged.length) ? (issues.length ? 'partially completed' : 'completed') : 'failed',
			path,
			cases,
			issues: [...issues, ...validationIssues],
			edge: {
				version: EDGE_GENERATION_VERSION,
				engine: edge.engine,
				phaseEvidence: edge.phaseEvidence,
				workflowCount: 0,
			},
			promptVersion: EDGE_PROMPT_VERSION,
			usage,
			scope: {
				runId: session.id ?? null,
				track: 'edge',
				promptVersion: EDGE_PROMPT_VERSION,
				contextFingerprint: contextFingerprint(context),
				categories: requested,
			},
		};
	}

	return {
		generateForRun: shared.generateForRun,
		generateEdgeForRun,
		shared,
		settings: shared.settings,
		promptVersion: EDGE_PROMPT_VERSION,
		version: EDGE_GENERATION_VERSION,
	};
}

function defaultEdgeCategories() {
	return ['functional', 'positive', 'negative', 'boundary', 'form-validation', 'navigation', 'accessibility', 'responsive', 'dynamic-dom', 'regression', 'network-runtime', 'edge-compat', 'high-risk-workflow'];
}

function stripGeneration(draft) {
	const { generation, ...rest } = draft;
	return rest;
}

/** Same provider-resolution logic as the shared service (service.js). */
function resolveEdgeModelSettings(environment, config) {
	const modelSettings = qaModelSettings(environment, config ?? {});
	if (!environment.QASE_REASONER_API_KEY && config?.baseUrl) {
		const configured = String(config.baseUrl).replace(/\/+$/, '');
		if (environment.QASE_REASONER_BASE_URL && modelSettings.reasoner.baseUrl !== configured ||
			['jev', 'bedrock'].includes(config.provider)) modelSettings.reasoner.enabled = false;
		else {
			modelSettings.reasoner.baseUrl = configured;
			modelSettings.reasoner.model = environment.QASE_REASONER_MODEL || config.model || modelSettings.reasoner.model;
		}
	} else if (!environment.QASE_REASONER_API_KEY && ['jev', 'bedrock'].includes(config?.provider)) {
		modelSettings.reasoner.enabled = false;
	}
	return modelSettings;
}

/** Stamp generation metadata (shared shape + Edge prompt version). Used for
 *  BOTH paths: LLM cases (path 'llm', model recorded) and rule-based cases
 *  (path 'fallback', deterministic method, model null). The generation key
 *  is the deterministic idempotency key the persist flow writes — without
 *  it, rule-based cases would persist key-less. */
function stampEdgeGeneration({ cases, context, path, runId, model }) {
	if (!Array.isArray(cases) || !cases.length) return;
	const generatedAt = new Date().toISOString();
	for (const record of cases) {
		record.generation = {
			...(record.generation ?? {}),
			key: generationKey({
				projectId: context.projectId,
				page: record.targetPage ?? record.extra?.targetPage ?? '',
				category: record.category,
				fingerprint: [record.extra?.fingerprint ?? null, record.browserScope ?? null].filter(Boolean).join(':') || null,
				objective: record.title,
			}),
			promptVersion: EDGE_PROMPT_VERSION,
			model,
			method: path === 'llm' ? 'model generation' : 'deterministic fallback',
			generatedAt,
			path,
			scope: { runId, track: 'edge' },
			...(record.browserScope ? { browserScope: record.browserScope } : {}),
		};
	}
}

function usageSummary(entries) {
	if (!entries.length) return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 };
	return entries.reduce((summary, entry) => ({
		calls: summary.calls + 1,
		inputTokens: summary.inputTokens + (entry.inputTokens ?? 0),
		outputTokens: summary.outputTokens + (entry.outputTokens ?? 0),
		totalTokens: summary.totalTokens + (entry.totalTokens ?? 0),
	}), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
}

function failedResult(reason, message, code) {
	return {
		status: 'failed', path: null, cases: [], issues: [message],
		reason, error: { message, code }, truncated: 0, scope: null,
		usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 },
	};
}
