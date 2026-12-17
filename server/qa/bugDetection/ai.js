/**
 * Phase 12 (#22882) · AI-Assisted Bug Analysis — suggestions only.
 *
 * Contracts (Phase 12 spec §13):
 *   - AI output is ADVISORY ONLY: it can never confirm a defect, never
 *     change verification outcome, never set severity/priority. At most it
 *     supplies a root-cause HINT which the #22879 ladder gates at
 *     'probable' (AI can never lift anything to 'confirmed').
 *   - Observed facts are kept SEPARATE from AI explanations: the suggestion
 *     record carries exactly what the model produced, clearly labeled
 *     `kind: 'ai-suggestion'` — it never overwrites engine-computed fields.
 *   - Redaction happens BEFORE any model submission: the analysis context is
 *     built from finding identifiers, titles and evidence REFERENCES (ids
 *     only, never artifact content); every string passes qa/redact.js and a
 *     redaction fault fails closed (nothing is sent).
 *   - Honest fallback: when no model is available, or the response fails
 *     validation, the result is an empty suggestion list with the reason
 *     recorded — never a fabricated suggestion.
 *   - The model is invoked through the EXISTING QASE AI infrastructure
 *     (qa/models.js createQaModels + provider resolution identical to
 *     domTestGen) — no separate AI platform, no hardcoded keys.
 *
 * Settings (all env-overridable, clamped):
 *   QASE_BUG_AI_ENABLED        default true (suggestions are inert, so the
 *                              default is safe — output is only displayed)
 *   QASE_BUG_AI_TIMEOUT_MS     clamp 1k–300k, default 120k
 *   QASE_BUG_AI_MAX_FINDINGS   clamp 1–40, default 20 (per request)
 */
import { createQaModels, qaModelSettings } from '../models.js';
import { redactText, redactUrl } from '../redact.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';

export const AI_BUG_ANALYSIS_PROMPT_VERSION = '1.0.0';
export const AI_BUG_ANALYSIS_PURPOSE = 'bug-analysis';

/** Suggestion kinds the schema accepts (whitelist — nothing else survives validation). */
export const SUGGESTION_KINDS = Object.freeze(['root-cause-hint', 'category-hint', 'priority-hint']);

/** What the model may cite as evidence (ids already present in the context). */
const MAX_SUGGESTIONS = 10;
const TITLE_MAX = 300;
const RATIONALE_MAX = 1000;

export function bugAiSettings(env = process.env) {
	const clamp = (value, min, max, fallback) => {
		const n = Number(value);
		if (!Number.isFinite(n)) return fallback;
		return Math.min(max, Math.max(min, Math.floor(n)));
	};
	return {
		enabled: env.QASE_BUG_AI_ENABLED !== 'false',
		timeoutMs: clamp(env.QASE_BUG_AI_TIMEOUT_MS, 1000, 300_000, 120_000),
		// Per-request batch cap applied by the WIRING layer (#22883) when it
		// loops findings through analyzeFinding — one analysis = one finding.
		maxFindings: clamp(env.QASE_BUG_AI_MAX_FINDINGS, 1, 40, 20),
	};
}

/**
 * Builds the redacted, id-only context for one finding. NO evidence content,
 * NO screenshots, NO DOM — only what a triage reviewer could see in the
 * queue: title, severity, category, url, selector, evidence REFERENCE ids,
 * the engine's verification answers (observed facts) and correlation shape.
 * Redaction is fail-closed: any fault → { ok: false } and nothing is sent.
 */
export function buildAnalysisContext({ finding, redactor = null } = {}) {
	if (!finding) return { ok: false, error: { code: 'BUG_AI_NO_FINDING', message: 'A finding is required.' }, context: null };
	const red = redactor ?? { text: redactText, url: redactUrl };
	try {
		const refs = finding.data?.evidenceRefs ?? {};
		const context = {
			runId: finding.runId ?? finding.data?.runId ?? null,
			findingId: finding.id ?? null,
			title: red.text(String(finding.title ?? ''))?.slice(0, TITLE_MAX) ?? '',
			severity: finding.severity ?? null,
			category: finding.category ?? null,
			url: finding.url ? red.url(String(finding.url)) : null,
			selector: finding.selector ? red.text(String(finding.selector)) : null,
			defectCategory: finding.defectCategory ?? null,
			expected: finding.expected ? red.text(String(finding.expected)).slice(0, TITLE_MAX) : null,
			actual: finding.actual ? red.text(String(finding.actual)).slice(0, TITLE_MAX) : null,
			// Observed facts the engine already established (separate from AI
			// suggestions — the model reads them, never overwrites them).
			verificationOutcome: finding.reviewRouting?.verification?.outcome ?? null,
			verificationAnswers: finding.reviewRouting?.verification?.answers ?? null,
			duplicateLabel: finding.reviewRouting?.duplicateLabel ?? null,
			rootCauseClass: finding.reviewRouting?.rootCauseClass ?? null,
			// Evidence references: ids only (artifact ids, snapshot ids,
			// network-record urls). Every ref is PROJECTED to a string id /
			// whitelisted fields — an object ref from a future producer can
			// never smuggle content (bytes/base64) to the model. Network urls
			// are redacted; no payloads.
			evidenceReferences: {
				artifacts: (refs.artifacts ?? []).slice(0, 10).map(ref => idOf(ref)),
				snapshots: (refs.snapshots ?? []).slice(0, 10).map(ref => idOf(ref)),
				network: (Array.isArray(refs.network) ? refs.network : []).slice(0, 10).map(ref => ({
					url: red.url(String(ref?.url ?? '')) || null,
					status: ref?.status ?? null
				}))
			},
			// Honest surface for what the engine could NOT establish.
			occurrenceCount: finding.occurrenceCount ?? (Array.isArray(finding.occurrences) ? finding.occurrences.length : 1)
		};
		return { ok: true, context };
	} catch (error) {
		// FAIL CLOSED: nothing leaves this module when filtering cannot be
		// guaranteed.
		return { ok: false, error: { code: 'BUG_AI_REDACTION_FAILED', message: 'Sensitive-data filtering could not be guaranteed; no analysis context was prepared.', cause: String(error?.message ?? error) }, context: null };
	}
}

const SYSTEM_PROMPT = [
	'You are the QASE bug-triage assistant. You receive ONE detected finding from a DOM intelligence run, described only by identifiers, titles, categories and evidence references (never content).',
	'Your job is to offer SUGGESTIONS that help a human reviewer triage the finding.',
	UNTRUSTED_CONTENT_RULE,
	'Hard rules you must never break:',
	'1. You ADVISE only. Your output never confirms a defect, never sets verification status, severity or priority as fact. A human decides.',
	'2. Use ONLY the information given. If something is not stated in the input, mark confidence 0 and say so in the rationale — never guess, never invent business rules, expected behavior, impact or root causes.',
	'3. A root-cause hint may only cite signal types present in the evidence references. No signal types, no hint.',
	'4. Priority hints describe the URGENCY TO FIX, not the impact; label them as the reviewer\u2019s decision, never as fact.',
	'5. Confidence is a number from 0 to 1 reflecting how strongly the GIVEN evidence supports the suggestion.',
	'Output STRICT JSON: a single array of suggestion objects, each with keys kind (one of "root-cause-hint", "category-hint", "priority-hint"), findingId (from the input), title (<= 300 chars), rationale (<= 1000 chars, plain text), confidence (number 0..1), and citedSignals (array of strings, only signal types from the evidence references). No other keys, no prose outside the array.'
].join('\n');

export function analysisMessages({ context }) {
	const user = [
		'Analyze this finding and return a JSON array of triage suggestions.',
		JSON.stringify(context)
	].join('\n');
	return [
		{ role: 'system', content: SYSTEM_PROMPT },
		{ role: 'user', content: user }
	];
}

/**
 * Validates a model response. STRICT: partial-batch-safe — malformed entries
 * are dropped individually with the reason recorded, never the whole batch.
 * Unknown keys are stripped (defense in depth), unknown kinds rejected.
 */
export function validateSuggestions(text, { context } = {}) {
	if (typeof text !== 'string' || !text.trim()) {
		return { ok: false, error: { message: 'empty model response' }, accepted: [], rejected: [] };
	}
	let parsed;
	try {
		parsed = JSON.parse(stripCodeFence(text));
	} catch (error) {
		return { ok: false, error: { message: `unparseable JSON: ${String(error?.message ?? error).slice(0, 200)}` }, accepted: [], rejected: [] };
	}
	if (!Array.isArray(parsed)) {
		return { ok: false, error: { message: 'model response is not a JSON array' }, accepted: [], rejected: [] };
	}
	const allowedSignals = allowedSignalTypes(context);
	const accepted = [];
	const rejected = [];
	parsed.slice(0, MAX_SUGGESTIONS).forEach((entry, index) => {
		const errors = [];
		if (!entry || typeof entry !== 'object') { errors.push('entry is not an object'); }
		else {
			if (!SUGGESTION_KINDS.includes(entry.kind)) errors.push(`unknown kind: ${String(entry.kind).slice(0, 40)}`);
			if (typeof entry.title !== 'string' || !entry.title.trim()) errors.push('missing title');
			const confidence = Number(entry.confidence);
			if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) errors.push('confidence must be a number 0..1');
			const cited = Array.isArray(entry.citedSignals) ? entry.citedSignals : [];
			if (cited.some(signal => !allowedSignals.includes(String(signal)))) errors.push('cites a signal type not present in the evidence references');
			if (entry.findingId != null && context?.findingId != null && String(entry.findingId) !== String(context.findingId)) errors.push('findingId mismatch');
			if (typeof entry.rationale !== 'string') errors.push('missing rationale');
		}
		if (errors.length) {
			rejected.push({ index, errors });
			return;
		}
		accepted.push({
			kind: entry.kind,
			findingId: context?.findingId ?? null,
			title: String(entry.title).slice(0, TITLE_MAX),
			rationale: String(entry.rationale).slice(0, RATIONALE_MAX),
			confidence: Number(entry.confidence),
			citedSignals: Array.isArray(entry.citedSignals)
				? entry.citedSignals.map(signal => String(signal).slice(0, 32)).slice(0, 8)
				: []
		});
	});
	if (!accepted.length && rejected.length) {
		return { ok: false, error: { message: `all ${rejected.length} suggestion(s) failed validation` }, accepted, rejected };
	}
	return { ok: true, accepted, rejected };
}

/** Project any ref shape to its string id — objects can't smuggle content. */
function idOf(ref) {
	if (ref === null || ref === undefined) return null;
	if (typeof ref === 'string') return ref.slice(0, 64);
	if (typeof ref === 'object') {
		const id = ref.id ?? ref.artifactId ?? ref.snapshotId ?? ref.name;
		return typeof id === 'string' ? id.slice(0, 64) : null;
	}
	return null;
}

/** Signal types derivable from the context's evidence references. */
function allowedSignalTypes(context) {
	const refs = context?.evidenceReferences ?? {};
	const out = [];
	if ((refs.artifacts ?? []).length) out.push('artifact');
	if ((refs.snapshots ?? []).length) out.push('dom-snapshot');
	if ((refs.network ?? []).length) out.push('network-record');
	// Titles/categories carry symptom text a hint may cite.
	out.push('finding');
	return out;
}

function stripCodeFence(text) {
	const trimmed = text.trim();
	if (trimmed.startsWith('```')) {
		const withoutFence = trimmed.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/, '');
		return withoutFence.trim();
	}
	return trimmed;
}

/**
 * Creates the service. Same provider resolution as domTestGen (identical to
 * testCaseAutogen's DOM path): stored config baseUrl only when no explicit
 * QASE_REASONER_API_KEY, jev/bedrock rejected for chat.
 */
export function createBugAnalysisService({
	environment = process.env,
	config = null,
	fetchImpl = fetch,
	runStore = null,
	logger = line => console.warn(`[bug-ai] ${line}`)
} = {}) {
	const settings = bugAiSettings(environment);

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
	 * Analyze ONE finding. NEVER throws. Honest result:
	 * { status, path: 'llm'|'none', suggestions: [...], issues: [...],
	 *   record: {...stamped suggestion record} | null, usage }
	 * Suggestions are inert: the caller stores/displays them; nothing else.
	 *
	 * `session` is an OPTIONAL explicit parameter (the run session for usage
	 * accounting). The finding itself is NEVER mutated — no session object is
	 * derived from it, so token accounting happens only when the caller owns
	 * the session and passes it deliberately. When absent, usage lands only in
	 * the returned summary.
	 */
	async function analyzeFinding({ finding, signal = null, redactor = null, session = null } = {}) {
		if (!finding) return none('no-finding', 'A finding is required.');
		if (!settings.enabled) return none('disabled', 'AI bug analysis is disabled (QASE_BUG_AI_ENABLED).');
		if (signal?.aborted) return none('cancelled', 'Analysis was cancelled before starting.');
		const sessionClosed = false; // sessions don't close during one analysis

		const contextResult = buildAnalysisContext({ finding, redactor });
		if (!contextResult.ok) return none('context-failed', contextResult.error.message);
		const context = contextResult.context;

		const modelSettings = resolveModelSettings();
		const usageEntries = [];
		const state = {};
		const models = createQaModels({
			settings: modelSettings,
			state,
			fetchImpl,
			onUsage: entry => usageEntries.push(entry),
			log: line => logger(line)
		});

		if (!models.reasonerAvailable()) {
			return none('no-model', modelSettings.reasoner.enabled
				? 'Reasoner unavailable (circuit breaker open or budget exhausted).'
				: 'No chat-capable model configured (or provider is decision-only).');
		}

		const messages = analysisMessages({ context });
		let validated = null;
		const issues = [];
		try {
			const raw = await models.chat(messages, {
				purpose: AI_BUG_ANALYSIS_PURPOSE,
				maxTokens: 2000,
				temperature: 0.1,
				signal: signal ?? AbortSignal.timeout(settings.timeoutMs)
			});
			if (raw?.text) {
				const result = validateSuggestions(raw.text, { context });
				if (result.ok) validated = result;
				else issues.push(`Model response rejected by schema validation: ${result.error?.message ?? 'malformed output'}`);
			} else {
				const lastError = state.reasoner?.lastError;
				issues.push(`Model invocation failed: ${lastError ? classifyModelError(lastError) : 'no usable response (provider unavailable, timeout, or budget exhausted)'}`);
			}
		} catch (error) {
			if (signal?.aborted) return none('cancelled', 'Analysis was cancelled before completion.');
			issues.push(`Model invocation failed: ${classifyModelError(error)}`);
		}

		const usage = usageSummary(usageEntries);
		if (usageEntries.length && session && !sessionClosed) {
			try {
				const { applyUsage } = await import('../../usageCapture.js');
				for (const entry of usageEntries) {
					session.tokenUsage = applyUsage(session.tokenUsage, entry);
				}
				if (runStore?.commit) {
					try { await runStore.commit(session, 'usage', { usage: session.tokenUsage, mode: session.mode }); } catch { /* usage display is best effort */ }
				}
			} catch (error) {
				logger(`usage capture failed: ${error?.message ?? error}`);
			}
		}

		const suggestions = validated ? validated.accepted.map(entry => stampSuggestion(entry, { context, state, modelSettings })) : [];
		if (validated?.rejected?.length) {
			issues.push(...validated.rejected.map(entry => `Suggestion #${entry.index + 1} rejected (${entry.errors[0] ?? entry.error}).`));
		}

		// The RECORD carries the whole honest envelope: what was suggested,
		// by which model/prompt, and the advisory contract in writing.
		const record = {
			kind: 'ai-suggestion-record',
			findingId: context.findingId,
			runId: context.runId,
			promptVersion: AI_BUG_ANALYSIS_PROMPT_VERSION,
			model: state.reasoner?.model ?? modelSettings.reasoner.model ?? null,
			generatedAt: new Date().toISOString(),
			advisory: true, // never auto-confirmed, never auto-applied
			suggestions,
			issues,
			usage: { calls: usage.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens }
		};
		const status = suggestions.length
			? (issues.length ? 'partially completed' : 'completed')
			: (issues.length ? 'failed' : 'skipped');
		return { status, path: 'llm', suggestions, issues, record, usage, context: { findingId: context.findingId, runId: context.runId } };
	}

	return { analyzeFinding, settings, promptVersion: AI_BUG_ANALYSIS_PROMPT_VERSION, purpose: AI_BUG_ANALYSIS_PURPOSE };
}

function stampSuggestion(entry, { context, state, modelSettings }) {
	return {
		...entry,
		promptVersion: AI_BUG_ANALYSIS_PROMPT_VERSION,
		model: state.reasoner?.model ?? modelSettings.reasoner.model ?? null,
		generatedAt: new Date().toISOString(),
		kind: `ai-suggestion:${entry.kind}`,
		// The AI contract in writing, per suggestion.
		advisory: true,
		note: 'Suggestion only — never a confirmed defect, never auto-applied. A human reviewer decides.'
	};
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
		totalTokens: summary.totalTokens + (entry.totalTokens ?? 0)
	}), { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 });
}

function none(reason, message) {
	return {
		status: 'skipped',
		path: 'none',
		suggestions: [],
		issues: [message],
		reason,
		record: null,
		usage: { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0 }
	};
}
