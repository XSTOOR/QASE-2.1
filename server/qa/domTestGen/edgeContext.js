/**
 * Phase 11 Edge (#24918) · Edge DOM generation context builder.
 *
 * Wraps the SHARED Safari/Chrome context collector (context.js) with Edge
 * enrichment, reusing — never duplicating — its budgeting, redaction and
 * fail-closed contract:
 *
 *   buildEdgeGenerationContext({ session, audits, redactor, env }) →
 *     { ok, context, warnings, settings, edge }
 *
 * Enrichment (ALL additive — the base context shape is untouched so the
 * shared generators/schema/duplicates keep working):
 *   - edge.engine: the REAL Edge engine identity from the session's runtime
 *     facts / Edge store records — 'edge' only when the evidence actually
 *     says Microsoft Edge, otherwise null (never assumed from engine family).
 *   - edge.elementFindings: per-element inspection findings links. Evidence
 *     sources: session.findings (selector → elements) and the a11y reports
 *     in the base context (selector → elements). Links are ONLY created for
 *     elements that exist in the context inventory — never invented.
 *   - edge.phaseEvidence: which Edge evidence stores are present
 *     (edgeDynamic, networkRuntime, snapshots, a11y, findings) — honest
 *     booleans/counts, used by P2 generators to decide what categories have
 *     supporting evidence.
 *
 * HONESTY CONTRACT: enrichment maps evidence onto the inventory that the
 * base collector already redacted and budgeted; no raw content is read, no
 * element is added, and redaction failures still fail closed (the base
 * collector's ok:false propagates).
 */
import { buildGenerationContext, contextFingerprint } from './context.js';
import { classifyElement } from './edgeClassification.js';

export const EDGE_CONTEXT_VERSION = '1.0.0';

/** Real Edge engine identity — from the session's Edge evidence only. */
function edgeEngineId(session) {
	const facts = [
		session?.runtimeFacts,
		session?.environmentSnapshot,
		session?.engine,
	];
	// Edge store records (Phase 09 dynamic reports carry runContext.browser).
	for (const report of session?.domIntelPhaseReports?.edgeDynamic ?? []) {
		facts.push({ engine: report?.runContext?.browserEngine, browser: report?.runContext?.browser });
	}
	for (const factsEntry of facts) {
		const direct = factsEntry?.launchedEngineId ?? factsEntry?.engine ?? factsEntry?.engineId;
		if (direct) {
			const normalized = String(direct).trim().toLowerCase();
			if (normalized === 'edge' || normalized === 'msedge') return 'edge';
		}
		const brand = String(factsEntry?.browserName ?? factsEntry?.browser ?? '').trim().toLowerCase();
		if (brand) {
			// Edge brand is asserted only by unambiguous Microsoft Edge evidence —
			// never by the generic chromium engine family.
			if (brand.includes('msedge') || (brand.includes('microsoft') && brand.includes('edge'))) return 'edge';
		}
	}
	return null;
}

/** Per-element findings links: map selector/fingerprint evidence onto the
 *  context inventory. Only REAL inventory elements are linked. */
function elementFindingsLinks(context, session, red) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const inventory = pages.flatMap(page => (Array.isArray(page?.elements) ? page.elements : []));
	if (!inventory.length) return [];

	// Evidence findings: session.findings rows (title/severity/category/selector).
	const sessionFindings = Array.isArray(session?.findings) ? session.findings : [];
	// A11y findings from the base context (already redacted + bounded).
	const a11yFindings = Array.isArray(context?.accessibility?.findings) ? context.accessibility.findings : [];

	const links = [];
	for (const element of inventory) {
		const matches = [];
		for (const finding of sessionFindings) {
			if (!finding?.selector) continue;
			if (selectorMatchesElement(finding.selector, element)) {
				matches.push({
					source: 'finding',
					title: clip(red.text(String(finding.title ?? '')), 200),
					severity: finding?.severity ?? null,
					category: finding?.category ?? null,
				});
			}
		}
		for (const finding of a11yFindings) {
			if (!finding?.selector) continue;
			if (selectorMatchesElement(finding.selector, element)) {
				matches.push({
					source: 'a11y',
					rule: finding.rule ?? null,
					title: clip(String(finding.title ?? ''), 200),
					severity: finding.severity ?? null,
					wcag: Array.isArray(finding.wcag) ? finding.wcag.slice(0, 6) : [],
				});
			}
		}
		if (matches.length) {
			links.push({
				elementId: element.elementId ?? null,
				selector: element.selector ?? null,
				fingerprint: element.fingerprint ?? null,
				findings: matches.slice(0, 10),
			});
		}
	}
	return links;
}

/** Selector equality against a context element (selector or xpath, exact). */
function selectorMatchesElement(selector, element) {
	const wanted = String(selector ?? '').trim();
	if (!wanted) return false;
	return wanted === element.selector || wanted === element.xpath;
}

/** Which Edge evidence stores are present (honest booleans — never assumed). */
function phaseEvidence(session, context) {
	return {
		inspections: (Array.isArray(context?.pages) ? context.pages.length : 0) > 0,
		accessibility: Boolean(context?.accessibility),
		findings: Boolean(context?.findings),
		snapshots: Boolean(context?.snapshots),
		dynamic: Boolean(context?.dynamic),
		edgeDynamic: {
			present: (session?.domIntelPhaseReports?.edgeDynamic ?? []).length > 0,
			cycles: (session?.domIntelPhaseReports?.edgeDynamic ?? []).length,
		},
		networkRuntime: {
			present: (session?.domIntelPhaseReports?.networkRuntime ?? []).length > 0,
			cycles: (session?.domIntelPhaseReports?.networkRuntime ?? []).length,
		},
		crossBrowser: Boolean(context?.crossBrowser),
	};
}

/**
 * Build the Edge generation context. The BASE context is produced by the
 * shared collector (fail-closed redaction + budget); enrichment derives only
 * from already-redacted context fields and bounded session stores.
 */
export function buildEdgeGenerationContext({ session, audits = [], redactor = null, env = process.env } = {}) {
	const base = buildGenerationContext({ session, audits, redactor, env });
	if (!base.ok) return base;

	const red = redactor ?? { text: v => String(v ?? ''), url: v => String(v ?? '') };
	const context = base.context;
	const engine = edgeEngineId(session);

	const edge = {
		version: EDGE_CONTEXT_VERSION,
		engine,
		browser: engine ? 'Microsoft Edge' : null,
		// Per-element classification over the inventory (P1 classification
		// engine; the element records themselves are untouched).
		elementClassifications: classifyContextElements(context),
		// Per-element findings links (evidence-mapped, never invented).
		elementFindings: elementFindingsLinks(context, session, red),
		// Honest presence of the Edge phase-06..10 evidence stores.
		phaseEvidence: phaseEvidence(session, context),
	};

	return { ok: true, context, edge, warnings: base.warnings, settings: base.settings };
}

/** Classify every element in the context inventory (bounded to inventory). */
function classifyContextElements(context) {
	const pages = Array.isArray(context?.pages) ? context.pages : [];
	const classifications = [];
	for (const page of pages) {
		for (const element of page.elements ?? []) {
			const classification = classifyElement(element);
			if (classification.controls.length || classification.role) {
				classifications.push({
					pageUrl: page.url ?? null,
					elementId: element.elementId ?? null,
					selector: element.selector ?? null,
					fingerprint: element.fingerprint ?? null,
					...classification,
				});
			}
		}
	}
	return classifications.slice(0, 500);
}

function clip(value, max) {
	const text = String(value ?? '');
	return text.length > max ? text.slice(0, max) : text;
}

export { contextFingerprint };
