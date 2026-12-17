/**
 * Phase 11 Edge (#24932) · Coverage gap analysis.
 *
 * Pure function over the generation context + generated candidates: which
 * interactive elements / forms / links / workflows are NOT covered by any
 * generated case. Honest by construction:
 *   - an element is covered only when a candidate's element reference
 *     (elementId/selector) resolves to that inventory element on the same
 *     page;
 *   - gaps are per-page (an element covered on page A is not "covered" for
 *     page B);
 *   - elements that are hidden or disabled are listed as non-interactive —
 *     NOT as gaps (you cannot test what the evidence says is not operable);
 *   - category gaps only for categories with supporting evidence (a
 *     network-runtime gap is only real when Phase 10 diagnostics exist).
 *
 * Output shape (feed for dashboard + the "generate again with categories X"
 * follow-up):
 *   {
 *     version, contextFingerprint,
 *     totals: { elements, interactive, covered, uncovered },
 *     elementGaps: [{ pageUrl, elementId, selector, tag, accessibleName,
 *                     categories: ['functional', ...] }],
 *     formGaps:   [{ pageUrl, formSelector, uncoveredFields: [...] }],
 *     linkGaps:   [...elementGaps filtered to links],
 *     categoryGaps: [{ category, reason }],
 *     workflowGaps: [{ title, pageUrl, level, rationale }],
 *     a11yGaps: [{ pageUrl, selector, rule, severity, wcag }],
 *   }
 */
import { classifyElement } from './edgeClassification.js';
import { identifyEdgeWorkflows } from './edgeClassification.js';

export const EDGE_COVERAGE_VERSION = '1.0.0';

/** Categories that need specific evidence to be a meaningful gap. */
const EVIDENCE_REQUIRED_CATEGORIES = Object.freeze({
	'network-runtime': 'phaseEvidence.networkRuntime.present',
	'edge-compat': 'edge.engine === "edge"',
	'accessibility': 'context.accessibility.findings',
	'dynamic-dom': 'context.dynamic or phaseEvidence.edgeDynamic.present',
	'responsive': 'viewport coverage on any page',
});

export function analyzeCoverage({ context, edge = null, candidates = [], requestedCategories = [] } = {}) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const candidateCoverage = new Map(); // elementId → categories

	// Map candidates onto inventory elements (elementId first, selector+page).
	for (const candidate of candidates ?? []) {
		if (!candidate || typeof candidate !== 'object') continue;
		const page = pages.find(p => sameUrl(p.url, candidate.targetPage));
		if (!page) continue;
		let element = (page.elements ?? []).find(e => candidate.elementId && e.elementId === candidate.elementId);
		if (!element) element = (page.elements ?? []).find(e => e.selector && e.selector === candidate.selector);
		if (!element) continue;
		const key = elementKey(page, element);
		if (!candidateCoverage.has(key)) candidateCoverage.set(key, new Set());
		candidateCoverage.get(key).add(candidate.category ?? 'functional');
	}

	const elementGaps = [];
	const linkGaps = [];
	const formGaps = [];
	let interactiveCount = 0;
	let covered = 0;
	for (const page of pages) {
		for (const element of page.elements ?? []) {
			if (!element.selector) continue;
			if (!isInteractive(element)) continue;
			interactiveCount++;
			const key = elementKey(page, element);
			const categories = candidateCoverage.get(key);
			if (categories && categories.size) { covered++; continue; }
			const gap = {
				pageUrl: page.url ?? null,
				elementId: element.elementId ?? null,
				selector: element.selector,
				tag: element.tag ?? null,
				accessibleName: element.accessibleName ?? null,
				suggestedCategories: suggestedCategoriesFor(element),
			};
			elementGaps.push(gap);
			if (isLink(element)) linkGaps.push(gap);
		}
		// Form-level gap: a form whose fields lack coverage. Forms are collected
		// by TAG/ROLE directly (a <form> is not "interactive" — the form gap is
		// about its FIELDS being untested).
		const forms = (page.elements ?? []).filter(e =>
			e.selector && (String(e.tagName ?? e.tag ?? '').toLowerCase() === 'form' || String(e.aria?.role ?? e.role ?? '').toLowerCase() === 'form'));
		for (const form of forms) {
			const formFields = (page.elements ?? []).filter(e =>
				e.parentElementId === form.elementId && isInteractive(e));
			const uncovered = formFields.filter(e => !candidateCoverage.has(elementKey(page, e)));
			if (formFields.length && uncovered.length) {
				formGaps.push({
					pageUrl: page.url ?? null,
					formSelector: form.selector,
					uncoveredFields: uncovered.slice(0, 10).map(e => ({ selector: e.selector, accessibleName: e.accessibleName ?? null })),
				});
			}
		}
	}

	// Category gaps: requested categories with zero candidates, when their
	// supporting evidence exists.
	const generated = new Set((candidates ?? []).map(c => c?.category).filter(Boolean));
	const requested = (Array.isArray(requestedCategories) && requestedCategories.length
		? requestedCategories : defaultCategories());
	const categoryGaps = [];
	for (const category of requested) {
		if (generated.has(category)) continue;
		const requirement = EVIDENCE_REQUIRED_CATEGORIES[category];
		if (requirement && !categoryEvidencePresent(category, context, edge)) continue;
		categoryGaps.push({
			category,
			reason: requirement
				? `No generated case for this category although the evidence exists (${requirement}).`
				: 'No generated case for this category from the requested set.',
		});
	}

	// Workflow gaps: identified high-risk workflows with no candidate whose
	// element reference falls inside the workflow's element set.
	const workflowGaps = [];
	for (const workflow of identifyEdgeWorkflows(context)) {
		const workflowSelectors = new Set((workflow.elements ?? []).map(e => e.selector).filter(Boolean));
		const hasCoverage = (candidates ?? []).some(candidate =>
			workflowSelectors.has(candidate?.selector) || (candidate?.targetPage && sameUrl(candidate.targetPage, workflow.pageUrl) && candidate?.category === 'high-risk-workflow'));
		if (!hasCoverage) {
			workflowGaps.push({
				title: workflow.title,
				pageUrl: workflow.pageUrl ?? null,
				level: workflow.level ?? null,
				rationale: (workflow.rationale ?? []).slice(0, 3),
			});
		}
	}

	// A11y gaps: recorded violations with no candidate anchored to the same
	// selector + accessibility category.
	const a11yGaps = [];
	for (const finding of context?.accessibility?.findings ?? []) {
		if (!finding?.selector) continue;
		const hasCoverage = (candidates ?? []).some(candidate =>
			candidate?.selector === finding.selector && candidate?.category === 'accessibility');
		if (!hasCoverage) {
			a11yGaps.push({
				pageUrl: finding.pageUrl ?? pages.find(p => (p.elements ?? []).some(e => e.selector === finding.selector))?.url ?? null,
				selector: finding.selector,
				rule: finding.rule ?? null,
				severity: finding.severity ?? null,
				wcag: Array.isArray(finding.wcag) ? finding.wcag.slice(0, 6) : [],
			});
		}
	}

	return {
		version: EDGE_COVERAGE_VERSION,
		totals: {
			elements: pages.reduce((sum, page) => sum + (page.elements?.length ?? 0), 0),
			interactive: interactiveCount,
			covered,
			uncovered: elementGaps.length,
		},
		elementGaps: elementGaps.slice(0, 200),
		linkGaps: linkGaps.slice(0, 200),
		formGaps: formGaps.slice(0, 100),
		categoryGaps: categoryGaps.slice(0, 14),
		workflowGaps: workflowGaps.slice(0, 50),
		a11yGaps: a11yGaps.slice(0, 100),
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isInteractive(element) {
	const state = element.interactionState ?? {};
	if (state.visible === false) return false;
	const classification = classifyElement(element);
	return classification.controls.length > 0;
}

function isLink(element) {
	return element.tag === 'a' || element.type === 'link';
}

function suggestedCategoriesFor(element) {
	const categories = ['functional'];
	if (element.inputConstraints && Object.keys(element.inputConstraints).length) {
		categories.push('boundary', 'form-validation');
	}
	if (isLink(element)) categories.push('navigation');
	return [...new Set(categories)];
}

function categoryEvidencePresent(category, context, edge) {
	switch (category) {
		case 'network-runtime': return Boolean(edge?.phaseEvidence?.networkRuntime?.present);
		case 'edge-compat': return edge?.engine === 'edge';
		case 'accessibility': return Boolean(context?.accessibility?.findings?.length);
		case 'dynamic-dom': return Boolean(context?.dynamic) || Boolean(edge?.phaseEvidence?.edgeDynamic?.present);
		case 'responsive': return (context?.pages ?? []).some(p => p?.metadata?.viewport);
		default: return true;
	}
}

function defaultCategories() {
	return ['functional', 'positive', 'negative', 'boundary', 'form-validation', 'navigation',
		'accessibility', 'responsive', 'dynamic-dom', 'regression', 'network-runtime', 'edge-compat', 'high-risk-workflow'];
}

function elementKey(page, element) {
	return `${page.url ?? ''}|${element.elementId ?? element.selector}`;
}

function sameUrl(a, b) {
	if (!a || !b) return false;
	return String(a).trim() === String(b).trim();
}
