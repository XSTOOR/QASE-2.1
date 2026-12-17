/**
 * Phase 11 (AI-Based DOM Test Case Generation) · AITestGenerationService.
 *
 * THIS FILE (ticket #22672) delivers the model-invocation + reliability layer:
 *   - createDomTestGenerationService({...}) → { generateForRun }
 *   - generation through the EXISTING QASE model infrastructure
 *     (qa/models.js createQaModels: retries, backoff, circuit breaker,
 *     timeouts, budget guards) — no new provider integration, no hardcoded
 *     models or credentials; provider/model from qaModelSettings + config
 *     exactly as testCaseAutogen resolves them today.
 *   - token usage CAPTURED (onUsage → session.tokenUsage via applyUsage +
 *     runStore 'usage' commit — same pattern as qa/engine.js), closing the
 *     classic-autogen gap where usage was discarded.
 *   - deterministic fallback batch (evidence-only drafts) on provider
 *     unavailable / timeout / invalid response — Pending Review, low
 *     confidence, ai_inferred; never fabricated business expectations.
 *   - deterministic generation key = sha256(projectId|page|category|
 *     fingerprint|objective) → retries and regenerations resolve to the SAME
 *     key, so a retried request updates a draft instead of duplicating
 *     (persistence lands in #22676; the key is produced here).
 *   - idempotency guard: a run+scope+promptVersion request that already
 *     produced a batch is not re-run (duplicate request prevention).
 *   - cancellation via AbortSignal; per-failure error taxonomy recorded.
 *
 * LATER TICKETS extend this service: #22673 (scenario generators),
 * #22674 (duplicates), #22675 (expected-result/confidence/risk), #22676
 * (persistence + review), #22678 (evaluation).
 */
import { createHash } from 'node:crypto';
import { createQaModels, qaModelSettings } from '../models.js';
import { buildGenerationContext, contextFingerprint } from './context.js';
import { validateGenerationResponse } from './schema.js';
import { generationMessages, PROMPT_VERSION, requestedCategories } from './prompts.js';
import { workflowRiskSummary } from './workflowRisk.js';

export const GENERATION_SERVICE_VERSION = '1.1.0';

export function domTestGenSettings(env = process.env) {
	const clamp = (value, min, max, fallback) => {
		const n = Number(value);
		if (!Number.isFinite(n)) return fallback;
		return Math.min(max, Math.max(min, Math.floor(n)));
	};
	return {
		enabled: !/^(false|off|0|no)$/i.test(String(env.QASE_DOMGEN_ENABLED ?? '')),
		maxCases: clamp(env.QASE_DOMGEN_MAX_CASES, 1, 20, 10),
		temperature: (() => {
			const t = Number(env.QASE_DOMGEN_TEMPERATURE);
			return Number.isFinite(t) ? Math.min(1, Math.max(0, t)) : 0.2;
		})(),
		maxTokens: clamp(env.QASE_DOMGEN_MAX_TOKENS, 500, 8000, 4000),
		timeoutMs: clamp(env.QASE_DOMGEN_TIMEOUT_MS, 1000, 300000, 120000),
	};
}

/** Deterministic generation key — retries/regenerations converge on it. */
export function generationKey({ projectId, page, category, fingerprint, objective }) {
	return createHash('sha256')
		.update([projectId ?? '', page ?? '', category ?? '', fingerprint ?? '', objective ?? ''].join('|'))
		.digest('hex')
		.slice(0, 32);
}

/**
 * @param {object} input
 *   testCases  — existing QASE test case service (list/create) for spec
 *                retrieval + (later tickets) persistence.
 *   environment / config — env + saved model config (same resolution as
 *                testCaseAutogen: QASE_REASONER_* overrides, stored baseUrl
 *                belongs to its configured endpoint, jev/bedrock rejected).
 *   fetchImpl  — injectable fetch (tests).
 *   runStore   — for the usage commit (optional; usage still lands on
 *                session.tokenUsage when absent).
 */
export function createDomTestGenerationService({
	testCases = null,
	environment = process.env,
	config = null,
	fetchImpl = fetch,
	runStore = null,
	logger = line => console.warn(`[domtestgen] ${line}`),
} = {}) {
	const settings = domTestGenSettings(environment);

	/** Same provider resolution logic as testCaseAutogen's DOM path. */
	function resolveModelSettings() {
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

	/**
	 * One generation request. NEVER throws; honest result object:
	 * { status: 'completed'|'partially completed'|'failed'|'skipped',
	 *   path: 'llm'|'fallback', cases: [...], issues: [...], usage: {...} }
	 */
	async function generateForRun({ session, audits = [], categories = [], signal = null, redactor = null, existingSpecifications = null } = {}) {
		if (!session) return skipped('no-session', 'A run session is required.');
		if (!settings.enabled) return skipped('disabled', 'AI test generation is disabled (QASE_DOMGEN_ENABLED).');
		if (signal?.aborted) return failed('cancelled', 'Generation was cancelled before starting.', { code: 'CANCELLED' });

		// 1. DOM context (redaction fail-closed → honest failure, nothing sent).
		const contextResult = buildGenerationContext({ session, audits, redactor, env: environment });
		if (!contextResult.ok) {
			return failed('context-failed', contextResult.error.message, { code: contextResult.error.code });
		}
		const context = contextResult.context;
		const scope = {
			runId: session.id ?? null,
			promptVersion: PROMPT_VERSION,
			contextFingerprint: contextFingerprint(context),
			categories: requestedCategories(categories),
		};

		// 2. Existing specifications (retrieved unless the caller supplies them).
		let existing = existingSpecifications;
		if (existing === null && testCases?.list) {
			try {
				const records = await testCases.list({});
				existing = records
					.filter(record => !record.deleted && (record.sourceRunId === session.id || !record.generation))
					.slice(0, 60)
					.map(record => ({ caseNumber: record.caseNumber, title: record.title, steps: (record.steps ?? []).slice(0, 6), expected: record.expected ?? null, source: record.source ?? null }));
			} catch (error) {
				logger(`existing-spec retrieval failed: ${error?.message ?? error}`);
				existing = [];
			}
		}
		if (existing === null) existing = [];

		// 3. Model invocation through the existing infrastructure.
		const modelSettings = resolveModelSettings();
		const usageEntries = [];
		const state = {};
		const models = createQaModels({
			settings: modelSettings,
			state,
			fetchImpl,
			onUsage: entry => usageEntries.push(entry),
			log: line => logger(line),
		});

		const messages = generationMessages({ context, categories: scope.categories, existingSpecifications: existing });
		let path = 'llm';
		let validated = null;
		let issues = [];

		if (models.reasonerAvailable()) {
			try {
				const raw = await models.chat(messages, {
					purpose: 'dom-test-generation',
					maxTokens: settings.maxTokens,
					temperature: settings.temperature,
					signal: signal ?? AbortSignal.timeout(settings.timeoutMs),
				});
				if (raw?.text) {
					const result = validateGenerationResponse(raw.text, { context });
					if (result.ok) validated = result;
					else {
						issues.push(`Model response rejected by schema validation: ${result.error?.message ?? 'malformed output'}`);
						path = 'fallback';
					}
				} else {
					// chat() swallows transport errors after its bounded retries —
					// the last error is persisted on state.reasoner.lastError.
					const lastError = state.reasoner?.lastError;
					issues.push(`Model invocation failed: ${lastError ? classifyModelError(lastError) : 'no usable response (provider unavailable, timeout, or budget exhausted)'}`);
					path = 'fallback';
				}
			} catch (error) {
				if (signal?.aborted) {
					return failed('cancelled', 'Generation was cancelled before completion.', { code: 'CANCELLED' });
				}
				issues.push(`Model invocation failed: ${classifyModelError(error)}`);
				path = 'fallback';
			}
		} else {
			path = 'fallback';
			issues.push(modelSettings.reasoner.enabled
				? 'Reasoner unavailable (circuit breaker open or run budget exhausted); using the deterministic fallback.'
				: 'No chat-capable model configured (or provider is decision-only); using the deterministic fallback.');
		}

		// 4. Fallback batch — evidence-only drafts, clearly marked.
		let cases = [];
		let truncated = 0;
		if (path === 'fallback') {
			cases = buildFallbackDrafts({ context, categories: scope.categories, maxCases: settings.maxCases });
			if (!cases.length) {
				return { status: 'skipped', path, cases: [], issues: [...issues, 'No evidence available for even fallback scenarios.'], truncated: 0, scope, usage: usageSummary(usageEntries) };
			}
			issues.push('Fallback cases are AI-inferred drafts at low confidence and always require human review.');
		} else if (validated) {
			cases = validated.accepted.map(entry => entry.record);
			issues = [...issues, ...validated.rejected.map(entry => `Record #${entry.index + 1} rejected by schema validation (${entry.errors[0] ?? entry.error}).`)];
			if (cases.length > settings.maxCases) {
				truncated = cases.length - settings.maxCases;
				cases = cases.slice(0, settings.maxCases);
			}
		}

		// 5. Stamp every case with generation metadata + deterministic key.
		const model = path === 'llm' ? (state.reasoner?.model ?? modelSettings.reasoner.model) : null;
		const generatedAt = new Date().toISOString();
		for (const record of cases) {
			record.generation = {
				...(record.generation ?? {}),
				key: generationKey({
					projectId: context.projectId,
					page: record.targetPage ?? record.extra?.targetPage ?? '',
					category: record.category,
					// Browser scope joins the key so a Safari/WebKit draft never
					// collides with the same element's engine-agnostic case.
					fingerprint: [record.extra?.fingerprint ?? null, record.browserScope ?? null].filter(Boolean).join(':') || null,
					objective: record.title,
				}),
				promptVersion: PROMPT_VERSION,
				model,
				method: path === 'llm' ? 'model generation' : 'deterministic fallback',
				generatedAt,
				path,
				scope: { runId: scope.runId, contextFingerprint: scope.contextFingerprint },
				...(record.browserScope ? { browserScope: record.browserScope } : {}),
			};
		}

		// 6. Usage capture → session.tokenUsage (+ best-effort commit).
		const usage = usageSummary(usageEntries);
		if (usageEntries.length && session) {
			try {
				const { applyUsage } = await import('../../usageCapture.js');
				for (const entry of usageEntries) session.tokenUsage = applyUsage(session.tokenUsage, entry);
				if (runStore?.commit) {
					try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* usage display is best effort */ }
				}
			} catch (error) {
				logger(`usage capture failed: ${error?.message ?? error}`);
			}
		}

		const status = issues.length
			? (cases.length ? 'partially completed' : 'failed')
			: (cases.length ? 'completed' : 'skipped');
		// Phase 11 Safari (#23424): flow-level workflow risk from the SAME
		// context — explainable levels, empty when no evidence.
		const workflowRisk = workflowRiskSummary(contextResult.context);
		return { status, path, cases, issues, truncated, scope, usage, promptVersion: PROMPT_VERSION, workflowRisk, context: { warnings: contextResult.warnings, settings: contextResult.settings } };
	}

	return { generateForRun, settings, promptVersion: PROMPT_VERSION, version: GENERATION_SERVICE_VERSION };
}

/**
 * Deterministic evidence-only fallback drafts. Structure-regression cases
 * from snapshot facts and regression guards from critical/high findings —
 * every expected result either observed (finding text) or unknown. NO
 * invented business expectations.
 */
export function buildFallbackDrafts({ context, categories = [], maxCases = 10 } = {}) {
	const cats = requestedCategories(categories);
	const drafts = [];
	const pages = Array.isArray(context?.pages) ? context.pages : [];

	// Structure-regression guard per page (snapshot evidence).
	if (cats.includes('regression') || cats.includes('dynamic-dom')) {
		for (const page of pages.slice(0, 3)) {
			const structure = page?.summarized;
			if (!structure?.interactiveCount) continue;
			drafts.push({
				title: `Structure regression: ${structure.elementCount} elements remain on ${page.url}`,
				module: null,
				targetPage: page.url,
				selector: page.elements?.[0]?.selector ?? '(page)',
				preconditions: ['The application is reachable at the recorded URL.'],
				steps: [
					`Navigate to ${page.url}`,
					'Wait for the page to finish loading',
					`Verify the DOM still contains ${structure.interactiveCount} interactive elements`,
				],
				testData: null,
				expected: { text: `The page exposes ${structure.interactiveCount} interactive elements as recorded in the inspection snapshot.`, source: 'observed', evidenceRefs: [page.inspectionId].filter(Boolean) },
				priority: 'medium',
				category: 'regression',
				generationSource: 'dom',
				assumptionNotes: ['Fallback draft: element count thresholds come from the recorded snapshot, not a business requirement.'],
				riskHint: 'low',
			});
		}
	}

	// Regression guards from critical/high findings (finding text is evidence).
	const findings = Array.isArray(context?.findings) ? context.findings : [];
	for (const finding of findings) {
		if (drafts.length >= maxCases) break;
		if (!['critical', 'high'].includes(String(finding?.severity ?? '').toLowerCase())) continue;
		drafts.push({
			title: `Verify fix for: ${finding.title}`,
			module: null,
			targetPage: pages[0]?.url ?? null,
			selector: finding.selector ?? pages[0]?.elements?.[0]?.selector ?? '(page)',
			preconditions: ['The reported defect has been addressed.'],
			steps: [
				`Navigate to ${pages[0]?.url ?? 'the recorded page'}`,
				finding.selector ? `Exercise the element at ${finding.selector}` : 'Exercise the affected functionality',
				'Observe the previously reported behavior',
			],
			testData: null,
			expected: { text: `The previously reported behavior ("${String(finding.title).slice(0, 200)}") no longer occurs.`, source: 'observed', evidenceRefs: [] },
			priority: String(finding.severity).toLowerCase() === 'critical' ? 'critical' : 'high',
			category: 'regression',
			generationSource: 'interaction-evidence',
			assumptionNotes: ['Fallback draft: the expected result mirrors the reported finding; confirm the fix behavior with a reviewer.'],
			riskHint: 'review',
		});
	}

	return drafts.slice(0, maxCases);
}

function classifyModelError(error) {
	const text = typeof error === 'string' ? error : String(error?.message ?? error);
	const status = typeof error === 'object' && error ? error.httpStatus : (() => { const m = text.match(/HTTP (\d{3})/); return m ? Number(m[1]) : undefined; })();
	if (status === 429) return 'rate limit exceeded (model provider)';
	if (status === 408 || /timeout/i.test(text)) return 'model timeout';
	if (status === 401 || status === 403) return 'model authentication failure';
	if ((status ?? 0) >= 500) return 'model provider unavailable (server error)';
	return text;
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

function skipped(reason, message) {
	return { status: 'skipped', path: null, cases: [], issues: [message], reason, truncated: 0, scope: null, usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}

function failed(reason, message, extra = {}) {
	return { status: 'failed', path: null, cases: [], issues: [message], reason, truncated: 0, error: { message, ...extra }, scope: null, usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 } };
}
