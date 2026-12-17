/**
 * Phase 11 Edge (#24919) · Edge-track scenario generators.
 *
 * Deterministic, evidence-only drafts for the Edge categories. The Edge track
 * REUSES the shared Safari/Chrome category vocabulary wherever the phase
 * prompt's Edge categories map onto it (functional→buttons, navigation→
 * link/nav, form-validation, positive, negative, boundary, responsive,
 * accessibility, dynamic-dom+regression→dynamic DOM/animation): those shared
 * generators live in scenarios.js and work unchanged over the Edge context.
 * This module adds ONLY the three genuinely-new Edge categories:
 *
 *   network-runtime     — Phase 10 diagnostics only; failure simulation is
 *                         never generated as an intentional disruption of
 *                         production (steps replay observed diagnostics or
 *                         verify error handling with controlled input).
 *   edge-compat         — ONLY with real Edge engine evidence (the page's
 *                         engineId / browser scope is 'edge'); a page
 *                         inspected only on Chromium gets NO edge-compat
 *                         draft — that would fabricate an Edge difference.
 *   high-risk-workflow  — from identifyEdgeWorkflows (P1) evidence.
 *
 * HONESTY CONTRACT (same as scenarios.js):
 *   expected.source ∈ {observed, ai_inferred, unknown} only;
 *   assumptionNotes always ≥1; selectors verbatim from the context inventory;
 *   browserScope stamped ONLY with the engine id the evidence records.
 */
import { classifyRiskHint } from './scenarios.js';
import { identifyEdgeWorkflows } from './edgeClassification.js';

export const EDGE_GENERATORS_VERSION = '1.0.0';

/** Edge-specific category set (the phase prompt's 15 Edge categories mapped
 *  onto the shared vocabulary + the 3 new ones). Shared names are the REUSE
 *  mapping; new names are additive. */
export const EDGE_CATEGORY_MAP = Object.freeze({
	// Phase category              → generator category
	'Edge Functional Testing': 'functional',
	'Edge Button Testing': 'functional',
	'Edge Link and Navigation Testing': 'navigation',
	'Edge Form Validation': 'form-validation',
	'Edge Positive Testing': 'positive',
	'Edge Negative Testing': 'negative',
	'Edge Boundary Testing': 'boundary',
	'Edge Responsive Testing': 'responsive',
	'Edge Accessibility Testing': 'accessibility',
	'Edge Dynamic DOM Testing': 'dynamic-dom',
	'Edge Animation Testing': 'dynamic-dom',
	'Edge Network Testing': 'network-runtime',
	'Edge Runtime Testing': 'network-runtime',
	'Edge Browser Compatibility': 'edge-compat',
	'Edge High-Risk Workflow Testing': 'high-risk-workflow',
});

const DEFAULT_MAX_PER_CATEGORY = 5;

/**
 * Generate Edge-track drafts for the Edge categories.
 * @param {object} input { context, edge, categories, maxPerCategory }
 *   context — the SHARED generation context (from buildEdgeGenerationContext
 *             .context — same shape as Safari's).
 *   edge    — the Edge enrichment (from buildEdgeGenerationContext.edge).
 *   categories — requested EDGE categories (new ones only; shared ones are
 *             handled by generateScenarios over the same context).
 */
export function generateEdgeScenarios({ context, edge = null, categories = [], maxPerCategory = DEFAULT_MAX_PER_CATEGORY } = {}) {
	if (!context || !Array.isArray(context.pages)) return [];
	const requested = (Array.isArray(categories) && categories.length ? categories : Object.keys(EDGE_CATEGORY_MAP));
	const wanted = new Set();
	for (const category of requested) {
		const mapped = EDGE_CATEGORY_MAP[category] ?? category;
		// Only the NEW Edge categories are generated here; shared ones come
		// from the shared generators (caller composes both batches).
		if (['network-runtime', 'edge-compat', 'high-risk-workflow'].includes(mapped)) wanted.add(mapped);
	}
	const drafts = [];
	const push = draft => drafts.push(draft);
	for (const category of wanted) {
		const generate = EDGE_CATEGORY_GENERATORS[category];
		if (!generate) continue;
		generate(context, edge, push, maxPerCategory);
	}
	return drafts;
}

const EDGE_CATEGORY_GENERATORS = {
	'network-runtime': generateNetworkRuntime,
	'edge-compat': generateEdgeCompat,
	'high-risk-workflow': generateHighRiskWorkflow,
};

// ---------------------------------------------------------------------------
// Network & runtime — Phase 10 diagnostic evidence ONLY. The phase prompt
// forbids intentionally disrupting production: drafts REPLAY observed
// diagnostics or verify the application's error handling, they never
// prescribe taking a production service down.
// ---------------------------------------------------------------------------
function generateNetworkRuntime(context, edge, push, cap) {
	let count = 0;
	// Phase 10 runtime cycles (bounded summaries from the shared context).
	const cycles = context.runtime?.cycles ?? [];
	for (const cycle of cycles) {
		if (count >= cap) return;
		const summary = cycle?.summary ?? {};
		const failed = Number(summary.failedRequests ?? 0);
		const exceptions = Number(summary.runtimeExceptions ?? 0);
		const slow = Number(summary.slowResponses ?? 0);
		if (!failed && !exceptions && !slow) continue;
		const page = context.pages[0] ?? null;
		const pageUrl = page?.url ?? null;
		push({
			title: `Verify the application's response to the recorded runtime diagnostics${pageUrl ? ` on ${shortUrl(pageUrl)}` : ''}`,
			module: null,
			targetPage: pageUrl,
			selector: page?.elements?.[0]?.selector ?? '(page)',
			preconditions: [
				'The application is in the same state as the recorded inspection run.',
				'Failure simulation, if any, runs only in an authorized test environment (never against production traffic).',
			],
			steps: [
				pageUrl ? `Navigate to ${pageUrl}` : 'Open the recorded application page',
				`Re-observe the behaviors the inspection recorded: ${failed} failed request(s), ${exceptions} runtime exception(s), ${slow} slow response(s)`,
				'Observe whether the application surfaces an error state, retry, or silent failure',
			],
			testData: null,
			expected: {
				text: `The inspection recorded ${failed} failed request(s), ${exceptions} runtime exception(s) and ${slow} slow response(s). Expected error-handling behavior is NOT evidenced — this case records what to verify (visible feedback, graceful degradation, or unhandled failure). Confirm with a reviewer in an authorized environment.`,
				source: 'observed',
				evidenceRefs: [page?.inspectionId].filter(Boolean),
			},
			priority: exceptions || failed ? 'high' : 'medium',
			category: 'network-runtime',
			generationSource: 'dom',
			assumptionNotes: [
				'Diagnostic counts come from the recorded Phase 10 runtime cycle; the intended error-handling behavior is unverified.',
				'No network failure is intentionally caused by executing this case against production.',
			],
			riskHint: 'review',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// Edge compatibility — ONLY with real Edge engine evidence. Mirrors the
// safari-compat generator's honesty contract: the draft asserts only what
// the evidence records (controls present and usable in the recorded Edge
// session); no invented Edge-specific differences.
// ---------------------------------------------------------------------------
function generateEdgeCompat(context, edge, push, cap) {
	let count = 0;
	for (const page of context.pages) {
		if (count >= cap) return;
		// Real Edge engine evidence: the page's recorded engine id, or the
		// session-level Edge identity from the Edge enrichment.
		const pageEngine = pageEngineScope(page);
		const sessionEngine = edge?.engine ?? null;
		const isEdge = pageEngine === 'edge' || (!pageEngine && sessionEngine === 'edge');
		if (!isEdge) continue;
		const interactiveCount = page.summarized?.interactiveCount ?? page.elements?.length ?? 0;
		push({
			title: `Controls behave consistently under Microsoft Edge on ${shortUrl(page.url)}`,
			module: null,
			targetPage: page.url,
			selector: page.elements?.[0]?.selector ?? '(page)',
			preconditions: [`The page ${shortUrl(page.url)} is inspected in a Microsoft Edge session as evidenced by the inspection run.`],
			steps: [
				`Navigate to ${page.url} in Microsoft Edge`,
				'Wait for the page to settle',
				'Exercise the interactive controls recorded by the inspection',
				'Compare the behavior against the other engine runs recorded for the same page, where present',
			],
			testData: null,
			expected: {
				text: `The inspection recorded ${interactiveCount} interactive element(s) in a real Microsoft Edge session. The expectation is that the recorded controls remain present and usable in Edge. Edge-specific behavioral differences are ONLY asserted where the evidence records them (cross-engine diagnostics) — otherwise cross-engine equivalence is not evidenced.`,
				source: 'observed',
				evidenceRefs: [page.inspectionId].filter(Boolean),
			},
			priority: 'medium',
			category: 'edge-compat',
			browserScope: 'edge',
			generationSource: 'dom',
			assumptionNotes: [
				'Browser scope "edge" is taken from the recorded engine facts for this page; Edge-specific rendering or behavior differences beyond the recorded evidence are not asserted.',
			],
			riskHint: 'low',
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// High-risk workflow — P1's evidence-only workflow identification.
// ---------------------------------------------------------------------------
function generateHighRiskWorkflow(context, edge, push, cap) {
	let count = 0;
	const workflows = identifyEdgeWorkflows(context);
	for (const workflow of workflows) {
		if (count >= cap) return;
		const page = context.pages.find(p => p.url === workflow.pageUrl) ?? context.pages[0] ?? null;
		const elements = workflow.elements ?? [];
		const selector = elements[0]?.selector ?? page?.elements?.[0]?.selector ?? '(page)';
		push({
			title: `High-risk workflow: ${workflow.title} on ${shortUrl(workflow.pageUrl)}`,
			module: null,
			targetPage: workflow.pageUrl,
			selector,
			preconditions: [`The page ${shortUrl(workflow.pageUrl)} is loaded and reachable in the state it was inspected.`],
			steps: [
				`Navigate to ${workflow.pageUrl}`,
				...elements.slice(0, 5).map((element, index) => `Exercise ${index + 1}. ${element.selector ?? 'the recorded control'}`),
				'Observe the workflow outcome and any error handling',
			],
			testData: null,
			expected: {
				text: `The workflow "${workflow.title}" was identified from the inspection evidence as ${workflow.level}-risk (${(workflow.rationale ?? []).join(' ')}). The expected business outcome is NOT evidenced — verify that each recorded control responds and that the flow either completes with observable feedback or surfaces its failure state. Confirm expected behavior with a reviewer.`,
				source: 'unknown',
				evidenceRefs: [page?.inspectionId].filter(Boolean),
			},
			priority: workflow.level === 'critical' ? 'critical' : workflow.level === 'high' ? 'high' : 'medium',
			category: 'high-risk-workflow',
			generationSource: 'dom',
			assumptionNotes: [
				'The workflow was derived from element evidence (controls and wording), not a business specification; its expected outcome is unverified.',
			],
			riskHint: workflow.level === 'critical' ? 'review' : classifyRiskHint(workflow.title),
		});
		count++;
	}
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Page-level real engine scope, or null — never guessed. Accepts the shared
 *  context page shape (engineId, metadata.browser). */
function pageEngineScope(page) {
	const direct = page.engineId ?? page.browserScope;
	if (direct) {
		const normalized = String(direct).trim().toLowerCase();
		if (['chromium', 'firefox', 'webkit', 'edge'].includes(normalized)) return normalized;
	}
	const browser = String(page.metadata?.browser ?? page.browser ?? '').trim().toLowerCase();
	if (!browser) return null;
	if (browser.includes('msedge') || (browser.includes('microsoft') && browser.includes('edge'))) return 'edge';
	return null;
}

function shortUrl(url) {
	const value = String(url ?? '');
	if (!value) return '(page)';
	try {
		const parsed = new URL(value);
		return `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`.slice(0, 60);
	} catch {
		return value.slice(0, 60);
	}
}
