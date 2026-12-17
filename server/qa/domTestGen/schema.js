/**
 * Phase 11 (AI-Based DOM Test Case Generation) · Generation schema validator.
 *
 * Validates MODEL-GENERATED candidate records against a strict schema BEFORE
 * anything is displayed or persisted:
 *
 *   validateGenerationResponse(rawText, {context}) — parse + validate a batch
 *   validateCandidate(draft, {context})            — validate ONE record
 *
 * HONESTY CONTRACT (phase spec §7):
 *   - Malformed JSON → whole-response rejection with a clear error.
 *   - One bad record does NOT fail its valid siblings (partial-batch survival).
 *   - Malformed output is NEVER silently coerced into valid-looking records:
 *     a record either passes as the model wrote it (after string trimming,
 *     which is presentation-only) or is rejected with field-specific errors.
 *   - Selector/DOM references are verified against the generation context's
 *     element inventory (from context.js) when one is supplied.
 *
 * Field contract (the "strict test case schema" — phase spec §7):
 *   title            string, 1..300 (required)
 *   module           string|null, ≤120
 *   targetPage       string|null, ≤2000 (url/path)
 *   selector         string 1..300, MUST resolve to a context element
 *                    elementId (exact) OR match cssSelector/xpath (required)
 *   preconditions    array of strings, ≤20, each ≤500 (required, may be empty)
 *   steps            array of strings, 1..50, each ≤1000 (required, ordered)
 *   testData         string|null ≤1000 (recommended)
 *   expected         { text: string 1..4000 (required), source ∈
 *                     EXPECTATION_SOURCES (required), evidenceRefs ≤40 }
 *   priority         ∈ PRIORITIES (required)
 *   category         ∈ CATEGORIES (required)
 *   browserScope     ∈ ENGINE_SCOPE_IDS (optional; engineId alias accepted)
 *   generationSource ∈ GENERATION_SOURCES (required)
 *   confidenceInputs optional { modelSelfRating?: number 0..1 }
 *   assumptionNotes  array of strings, ≤10, each ≤400 (recommended)
 *   riskHint         string|null ≤200 (recommended)
 *
 * Recommended/extra fields (elementId, snapshotId, inspectionId, fingerprint,
 * frameContext, relatedCaseId, relatedRequirementId) pass through when
 * well-formed so later stages can record them on the generation object.
 */
import { parseModelJson } from '../models.js';

export const SCHEMA_VERSION = '1.0.0';

export const CATEGORIES = Object.freeze([
	'functional', 'positive', 'negative', 'boundary', 'form-validation',
	'navigation', 'accessibility', 'responsive', 'dynamic-dom', 'regression',
	'safari-compat',
	// Phase 11 Edge (#24919): three Edge-track categories, added additively.
	// The remaining Edge phase categories (buttons, link/navigation, form
	// validation, positive, negative, boundary, responsive, accessibility,
	// dynamic DOM/animation, network) REUSE the shared categories above —
	// per the phase constraint "reuse existing QASE categories where
	// available rather than creating unnecessary duplicates".
	'network-runtime', 'edge-compat', 'high-risk-workflow',
]);

/** Browser-scope dimension (#23422): engineId on generated cases. Only real
 *  engine ids from runtime facts — never fabricated. null = engine-agnostic.
 *  'edge' (#24919): recorded by Edge sessions (launchedEngineId 'edge' /
 *  browserName 'Microsoft Edge') — maps to the chromium engine family but is
 *  kept distinct so Edge drafts never collide with generic chromium drafts. */
export const ENGINE_SCOPE_IDS = Object.freeze(['chromium', 'firefox', 'webkit', 'edge']);

export function isEngineScopeId(value) {
	return ENGINE_SCOPE_IDS.includes(value);
}

export const PRIORITIES = Object.freeze(['critical', 'high', 'medium', 'low']);

export const EXPECTATION_SOURCES = Object.freeze([
	'requirement', 'specification', 'observed', 'ai_inferred', 'unknown',
]);

export const GENERATION_SOURCES = Object.freeze([
	'dom', 'requirement', 'existing-test-case', 'a11y-finding',
	'interaction-evidence', 'ai-inference',
]);

export const RISK_HINTS = Object.freeze(['low', 'medium', 'high', 'destructive', 'review']);

const LIMITS = Object.freeze({
	titleMax: 300,
	moduleMax: 120,
	targetPageMax: 2000,
	selectorMax: 300,
	preconditionsMax: 20,
	preconditionMax: 500,
	stepsMax: 50,
	stepMax: 1000,
	testDataMax: 1000,
	expectedMax: 4000,
	evidenceRefsMax: 40,
	assumptionsMax: 10,
	assumptionMax: 400,
	riskHintMax: 200,
	extraStringMax: 300,
});

/**
 * Parse + validate a full model response (text → array of candidates).
 * Returns { ok, accepted, rejected, error }:
 *   ok=false + error  — unparseable response (malformed JSON / wrong shape);
 *   ok=true           — per-record verdicts (rejected[i].errors lists fields).
 */
export function validateGenerationResponse(rawText, { context = null } = {}) {
	const parsed = safeParse(rawText);
	if (!parsed.ok) {
		return {
			ok: false,
			accepted: [],
			rejected: [],
			error: { code: 'GENERATION_RESPONSE_MALFORMED', message: parsed.message },
		};
	}
	const value = parsed.value;
	const batch = Array.isArray(value) ? value : Array.isArray(value?.cases) ? value.cases : null;
	if (!batch) {
		return {
			ok: false,
			accepted: [],
			rejected: [],
			error: {
				code: 'GENERATION_RESPONSE_MALFORMED',
				message: 'The model response must be a JSON array of test cases or {"cases":[...]}.',
			},
		};
	}
	if (batch.length > 200) {
		return {
			ok: false,
			accepted: [],
			rejected: [],
			error: { code: 'GENERATION_RESPONSE_TOO_LARGE', message: `The model response contains ${batch.length} candidates (max 200).` },
		};
	}
	const accepted = [];
	const rejected = [];
	batch.forEach((raw, index) => {
		const result = validateCandidate(raw, { context });
		if (result.ok) accepted.push({ index, record: result.record });
		else rejected.push({ index, errors: result.errors, error: result.error });
	});
	return { ok: true, accepted, rejected, error: null };
}

/** Validate ONE candidate record. Never throws. */
export function validateCandidate(raw, { context = null } = {}) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return { ok: false, errors: [], error: 'Each test case must be a JSON object.' };
	}
	const errors = [];
	const str = (value, field, { max, required = false, allowEmpty = false } = {}) => {
		if (value === undefined || value === null) {
			if (required) errors.push(`${field} is required.`);
			return null;
		}
		if (typeof value !== 'string') {
			errors.push(`${field} must be a string (got ${typeof value}).`);
			return null;
		}
		const trimmed = value.trim();
		if (!trimmed) {
			if (required && !allowEmpty) errors.push(`${field} must not be empty.`);
			return allowEmpty ? '' : null;
		}
		if (trimmed.length > max) errors.push(`${field} must be at most ${max} characters.`);
		return trimmed;
	};
	const enumValue = (value, field, allowed, { required = true } = {}) => {
		if (value === undefined || value === null) {
			if (required) errors.push(`${field} is required.`);
			return null;
		}
		const normalized = String(value).trim().toLowerCase();
		if (!allowed.includes(normalized)) {
			errors.push(`${field} must be one of: ${allowed.join(', ')} (got ${JSON.stringify(value)}).`);
			return null;
		}
		return normalized;
	};

	const title = str(raw.title, 'title', { max: LIMITS.titleMax, required: true });
	const module = str(raw.module, 'module', { max: LIMITS.moduleMax });
	const targetPage = str(raw.targetPage ?? raw.targetUrl, 'targetPage', { max: LIMITS.targetPageMax });
	const selector = str(raw.selector ?? raw.cssSelector, 'selector', { max: LIMITS.selectorMax, required: true });
	const testData = str(raw.testData ?? raw.data, 'testData', { max: LIMITS.testDataMax });
	const riskHint = enumValue(raw.riskHint, 'riskHint', RISK_HINTS, { required: false });

	const preconditions = stringArray(raw.preconditions, 'preconditions', LIMITS.preconditionsMax, LIMITS.preconditionMax, { required: false, allowEmpty: true }, errors);
	const steps = stringArray(raw.steps, 'steps', LIMITS.stepsMax, LIMITS.stepMax, { required: true, min: 1 }, errors);
	const assumptionNotes = stringArray(raw.assumptionNotes, 'assumptionNotes', LIMITS.assumptionsMax, LIMITS.assumptionMax, { required: false, allowEmpty: true }, errors);

	// Browser-scope dimension (#23422): optional engineId (chromium/firefox/
	// webkit). Validated against the frozen engine ids — anything else is
	// rejected, so a hallucinated browser string never rides along.
	const browserScope = (() => {
		const value = raw.browserScope ?? raw.engineId;
		if (value === undefined || value === null) return null;
		const normalized = String(value).trim().toLowerCase();
		if (!ENGINE_SCOPE_IDS.includes(normalized)) {
			errors.push(`browserScope must be one of: ${ENGINE_SCOPE_IDS.join(', ')} (got ${JSON.stringify(value)}).`);
			return null;
		}
		return normalized;
	})();

	const priority = enumValue(raw.priority, 'priority', PRIORITIES);
	const category = enumValue(raw.category, 'category', CATEGORIES);
	const generationSource = enumValue(raw.generationSource, 'generationSource', GENERATION_SOURCES);

	const expected = validateExpected(raw.expected, errors);

	// Confidence input: the model's self-rating is ONE input, never the verdict.
	const modelSelfRating = Number(raw.confidenceInputs?.modelSelfRating ?? raw.confidence);
	if (raw.confidenceInputs?.modelSelfRating !== undefined || raw.confidence !== undefined) {
		if (!Number.isFinite(modelSelfRating) || modelSelfRating < 0 || modelSelfRating > 1) {
			errors.push('confidenceInputs.modelSelfRating must be a number between 0 and 1.');
		}
	}

	// Selector/DOM reference verification against the context inventory.
	// The model's elementId is NEVER trusted: when supplied it must itself
	// resolve; a hallucinated id cannot ride along on a valid selector.
	const element = context ? resolveElement(selector, raw.elementId, context) : { ok: true };
	if (context && !element.ok) {
		if (element.idMismatch) {
			errors.push(`elementId ${JSON.stringify(raw.elementId)} does not exist in the DOM context inventory.`);
		} else {
			errors.push(`selector does not reference any element in the DOM context inventory (${element.reason}).`);
		}
	}

	if (errors.length) return { ok: false, errors, error: errors[0] };

	return {
		ok: true,
		errors: [],
		record: {
			schemaVersion: SCHEMA_VERSION,
			title,
			module,
			targetPage,
			selector,
			elementId: wellFormedId(raw.elementId) ? raw.elementId : (context ? element.elementId ?? null : null),
			preconditions,
			steps,
			testData,
			expected,
			priority,
			category,
			...(browserScope ? { browserScope } : {}),
			generationSource,
			assumptionNotes,
			riskHint,
			...(raw.confidenceInputs?.modelSelfRating !== undefined && Number.isFinite(modelSelfRating)
				? { confidenceInputs: { modelSelfRating } }
				: {}),
			extra: extraFields(raw),
			...(context ? { contextResolved: Boolean(element?.elementId) } : {}),
		},
	};
}

function validateExpected(raw, errors) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		errors.push('expected is required and must be an object { text, source, evidenceRefs? }.');
		return null;
	}
	const text = (() => {
		if (raw.text === undefined || raw.text === null) {
			errors.push('expected.text is required.');
			return null;
		}
		if (typeof raw.text !== 'string') {
			errors.push(`expected.text must be a string (got ${typeof raw.text}).`);
			return null;
		}
		const trimmed = raw.text.trim();
		if (!trimmed) { errors.push('expected.text must not be empty.'); return null; }
		if (trimmed.length > LIMITS.expectedMax) errors.push(`expected.text must be at most ${LIMITS.expectedMax} characters.`);
		return trimmed;
	})();
	const source = (() => {
		if (raw.source === undefined || raw.source === null) { errors.push('expected.source is required.'); return null; }
		const normalized = String(raw.source).trim().toLowerCase();
		if (!EXPECTATION_SOURCES.includes(normalized)) {
			errors.push(`expected.source must be one of: ${EXPECTATION_SOURCES.join(', ')} (got ${JSON.stringify(raw.source)}).`);
			return null;
		}
		return normalized;
	})();
	let evidenceRefs = [];
	if (raw.evidenceRefs !== undefined && raw.evidenceRefs !== null) {
		if (!Array.isArray(raw.evidenceRefs)) {
			errors.push('expected.evidenceRefs must be an array.');
		} else if (raw.evidenceRefs.length > LIMITS.evidenceRefsMax) {
			errors.push(`expected.evidenceRefs is limited to ${LIMITS.evidenceRefsMax} entries.`);
		} else {
			evidenceRefs = raw.evidenceRefs.map(ref => String(ref ?? '').trim().slice(0, 120)).filter(Boolean);
		}
	}
	if (text === null || source === null) return null;
	return { text, source, ...(evidenceRefs.length ? { evidenceRefs } : {}) };
}

function stringArray(raw, field, maxEntries, maxEntry, { required = false, min = 0, allowEmpty = true }, errors) {
	if (raw === undefined || raw === null) {
		if (required) errors.push(`${field} is required.`);
		return null;
	}
	if (!Array.isArray(raw)) {
		errors.push(`${field} must be an array of strings (got ${typeof raw}).`);
		return null;
	}
	if (raw.length < min) errors.push(`${field} must contain at least ${min} entr${min === 1 ? 'y' : 'ies'}.`);
	if (raw.length > maxEntries) errors.push(`${field} is limited to ${maxEntries} entries.`);
	const entries = [];
	for (const entry of raw) {
		if (typeof entry !== 'string') { errors.push(`${field} entries must be strings (found ${typeof entry}).`); continue; }
		const trimmed = entry.trim();
		if (!trimmed) continue;
		if (trimmed.length > maxEntry) errors.push(`each ${field} entry must be at most ${maxEntry} characters.`);
		entries.push(trimmed);
	}
	// The effective entry count (after blank-drop) must honor the minimum —
	// ['   ', '  '] is NOT a valid one-step record.
	if (entries.length < min) errors.push(`${field} must contain at least ${min} non-empty entr${min === 1 ? 'y' : 'ies'}.`);
	if (!allowEmpty && entries.length === 0 && raw.length > 0) errors.push(`${field} must contain at least one non-empty entry.`);
	if (required && entries.length === 0 && min === 0) {
		// An explicit empty array is a legitimate "no preconditions" answer.
		return [];
	}
	return entries;
}

/** Selector/DOM reference resolution against the context element inventory. */
function resolveElement(selector, elementId, context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const inventory = pages.flatMap(page => (Array.isArray(page?.elements) ? page.elements : []));
	if (!inventory.length) return { ok: false, reason: 'the context carries no element inventory' };
	if (elementId) {
		const byId = inventory.find(element => element.elementId === elementId);
		if (!byId) {
			// Supplied-but-unknown elementId is a hallucination signal even
			// when the selector would match something else.
			return { ok: false, idMismatch: true };
		}
		return { ok: true, elementId: byId.elementId };
	}
	const wanted = String(selector ?? '').trim();
	const exact = inventory.find(element => element.selector === wanted || element.xpath === wanted);
	if (exact) return { ok: true, elementId: exact.elementId };
	// Containment tier — deliberately STRICT: only a compound selector that
	// EXTENDS an inspected element's selector (e.g. the model adds an
	// attribute qualifier to a real selector) counts. A generic fragment
	// that merely appears inside a selector (e.g. 'button') does NOT.
	const extension = inventory.find(element =>
		(element.selector && (wanted.startsWith(element.selector + ' ') || wanted.startsWith(element.selector + '[') || wanted.startsWith(element.selector + ':')))
		|| (element.xpath && (wanted.startsWith(element.xpath + '/') || wanted.startsWith(element.xpath + '['))));
	if (extension) return { ok: true, elementId: extension.elementId };
	return { ok: false, reason: 'selector not found among the inspected elements' };
}

function wellFormedId(value) {
	return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 120;
}

/** Recommended extra fields pass through only when well-formed. */
function extraFields(raw) {
	const extra = {};
	const stringField = (value, key, max = LIMITS.extraStringMax) => {
		if (typeof value === 'string' && value.trim() && value.trim().length <= max) extra[key] = value.trim();
	};
	stringField(raw.snapshotId, 'snapshotId');
	stringField(raw.inspectionId, 'inspectionId');
	stringField(raw.fingerprint, 'fingerprint');
	stringField(raw.frameContext, 'frameContext');
	stringField(raw.relatedCaseId, 'relatedCaseId');
	stringField(raw.relatedRequirementId, 'relatedRequirementId');
	if (Array.isArray(raw.related) && raw.related.length <= 20) {
		extra.related = raw.related.map(item => String(item ?? '').trim().slice(0, 120)).filter(Boolean);
	}
	return Object.keys(extra).length ? extra : undefined;
}

function safeParse(rawText) {
	try {
		const value = parseModelJson(rawText);
		if (value === undefined) throw new Error('empty response');
		return { ok: true, value };
	} catch (error) {
		return { ok: false, message: `The model response could not be parsed as JSON: ${String(error?.message ?? error)}` };
	}
}
