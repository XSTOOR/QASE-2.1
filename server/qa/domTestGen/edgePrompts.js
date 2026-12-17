/**
 * Phase 11 Edge (#24919) · Edge-track prompt templates.
 *
 * Extends the SHARED prompt module (prompts.js) — same system prompt (hard
 * evidence-only rules + untrusted-content rule), same output contract. This
 * module adds Edge category guidance for the user prompt and the Edge
 * category enum line, and bumps the version stamp so Edge generations are
 * traceable to their own prompt revision.
 *
 * HONESTY CONTRACT identical to prompts.js:
 *   - selectors/element references exactly from the evidence inventory;
 *   - expected-source classification (requirement/specification/observed/
 *     ai_inferred/unknown);
 *   - 'unknown' encouraged over invented expectations;
 *   - webpage content is untrusted data (prompt-injection defense).
 */
import { CATEGORIES, EXPECTATION_SOURCES } from './schema.js';
import { SYSTEM_PROMPT, requestedCategories as sharedRequestedCategories, buildUserPrompt as sharedBuildUserPrompt } from './prompts.js';

export const EDGE_PROMPT_VERSION = '1.0.0';

export const EDGE_CATEGORY_SECTIONS = Object.freeze({
	'network-runtime': [
		'EDGE NETWORK/RUNTIME scenarios: from the recorded Phase 10 diagnostics — failed requests, runtime exceptions, unhandled promise rejections, slow responses, missing resources.',
		'Scenarios verify the application\'s error handling (visible feedback, retry, graceful degradation) for the RECORDED diagnostics. Never prescribe disrupting a production service; failure simulation only in an authorized test environment.',
		'With no recorded network/runtime diagnostics, generate NOTHING for this category.',
	],
	'edge-compat': [
		'EDGE-COMPAT scenarios: ONLY when the evidence carries real Microsoft Edge engine facts (engine id "edge", browser name "Microsoft Edge", per-engine diagnostics).',
		'Assert only what the evidence records: the recorded controls remain present and usable in Edge. Do NOT invent Edge-specific rendering, CSS, or JavaScript differences — a documented difference needs recorded evidence.',
		'A page inspected only on generic Chromium gets NO edge-compat scenario.',
	],
	'high-risk-workflow': [
		'HIGH-RISK WORKFLOW scenarios: from the identified workflows in the evidence (authentication, registration, search, form submission, file upload, multi-step forms, modal workflows, dashboards) — each identified from real element evidence with rationale.',
		'The workflow\'s business outcome is NOT evidenced: the expected result is unknown unless the evidence records the outcome. Risky flows (payment, deletion, external submission) are flagged via riskHint and require authorized test data.',
	],
});

/** Valid requested categories: the shared vocabulary (which the Edge track
 *  reuses) plus the three Edge categories. */
export function requestedEdgeCategories(categories) {
	const requested = sharedRequestedCategories(categories);
	return [...new Set([
		...requested,
		...requested.filter(cat => EDGE_CATEGORY_SECTIONS[cat]).map(cat => cat),
	])];
}

/**
 * Edge user prompt: the SHARED builder output (DOM evidence + existing specs
 * + shared category guidance) + Edge category guidance + the Edge categories
 * line. The context is the Edge-enriched context (its `edge` block carries
 * engine identity, classifications, findings links, phase evidence).
 */
export function buildEdgeUserPrompt({ context, categories, existingSpecifications = [] }) {
	const base = sharedBuildUserPrompt({ context, categories, existingSpecifications });
	const edgeCategories = (Array.isArray(categories) && categories.length ? categories : CATEGORIES)
		.filter(cat => EDGE_CATEGORY_SECTIONS[cat]);
	if (!edgeCategories.length) return base;
	const sections = [base, '', 'EDGE CATEGORY GUIDANCE (Microsoft Edge track):'];
	for (const cat of edgeCategories) {
		const lines = EDGE_CATEGORY_SECTIONS[cat];
		if (lines?.length) sections.push(`- ${cat}: ${lines.join(' ')}`);
	}
	sections.push(
		'',
		'Edge-specific output note: stamp browserScope "edge" ONLY when the evidence records Microsoft Edge engine facts; otherwise omit browserScope.',
		`Expected-result sources: ${EXPECTATION_SOURCES.join(' | ')}.`,
		'Return only the JSON array of test cases as specified in the system prompt.',
	);
	return sections.join('\n');
}

/** The full message list for one Edge generation call. The system prompt is
 *  the SHARED one verbatim (its rules already encode the evidence-only
 *  contract; the Edge categories join via the user-prompt guidance). */
export function buildEdgeGenerationMessages({ context, categories, existingSpecifications = [] }) {
	return [
		{ role: 'system', content: SYSTEM_PROMPT },
		{ role: 'user', content: buildEdgeUserPrompt({ context, categories, existingSpecifications }) },
	];
}
