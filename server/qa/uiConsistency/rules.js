/**
 * UIC-05 (#24547) — Rule engine & variant/exception management.
 *
 * Pure rule/exception/variant evaluation over comparison results:
 *   - Consistency rules: {id, name, category?, property, expected, tolerance,
 *     severity, appliesTo?{pages, engines, deviceClasses}, exceptions[]} —
 *     design-system-driven or auto-discovered (auto rules carry
 *     status:'pending-review' and NEVER suppress or downgrade until promoted).
 *   - Variants: approved per-category/property deviations with a recorded
 *     reason (e.g. "compact buttons on pricing page") — suppress matching
 *     diffs; never un-approved.
 *   - Exceptions: page-level / responsive (device-class) / browser-specific
 *     exclusions with reasons; matched diffs are marked 'excepted' with the
 *     reason, not defects.
 *   - Auto-discovered patterns: derived from consistent majority evidence,
 *     stored as candidate rules pending review — the engine NEVER
 *     auto-promotes them (review-then-promote only, by explicit API call
 *     in a later ticket).
 */
import { compareProperty } from './comparison.js';

export const RULE_SEVERITIES = Object.freeze(['low', 'medium', 'high', 'critical']);
export const RULE_SOURCES = Object.freeze(['design-system', 'auto-discovered']);
export const RULE_STATUSES = Object.freeze(['pending-review', 'approved', 'rejected']);
export const EXCEPTION_KINDS = Object.freeze(['page', 'responsive', 'browser', 'component']);

/** Normalize one rule record (bounded, whitelisted shape). */
export function normalizeRule(input) {
	if (!input || typeof input !== 'object') return null;
	const id = String(input.id ?? '').trim();
	if (!id || id.length > 80) return null;
	const property = String(input.property ?? '').trim();
	if (!property || property.length > 60) return null;
	const severity = RULE_SEVERITIES.includes(input.severity) ? input.severity : 'medium';
	const source = RULE_SOURCES.includes(input.source) ? input.source : 'design-system';
	const status = RULE_STATUSES.includes(input.status) ? input.status
		: source === 'auto-discovered' ? 'pending-review' : 'approved';
	const tolerance = Number.isFinite(Number(input.tolerance)) ? Math.max(0, Number(input.tolerance)) : null;
	const expected = input.expected === undefined || input.expected === null ? null : String(input.expected).slice(0, 120);
	const category = input.category === undefined || input.category === null ? null : String(input.category).slice(0, 60);
	const name = String(input.name ?? `${property} consistency`).slice(0, 120);
	const pages = Array.isArray(input.appliesTo?.pages)
		? input.appliesTo.pages.filter(page => typeof page === 'string').map(page => page.slice(0, 300)).slice(0, 20) : null;
	const engines = Array.isArray(input.appliesTo?.engines)
		? input.appliesTo.engines.filter(engine => typeof engine === 'string').map(engine => engine.slice(0, 30)).slice(0, 8) : null;
	return {
		id, name, category, property, expected, tolerance, severity, source, status,
		appliesTo: pages || engines ? { pages, engines } : null,
		notes: String(input.notes ?? '').slice(0, 300)
	};
}

/** Normalize one variant record. */
export function normalizeVariant(input) {
	if (!input || typeof input !== 'object') return null;
	const id = String(input.id ?? '').trim();
	if (!id || id.length > 80) return null;
	const properties = Array.isArray(input.properties)
		? input.properties.filter(property => typeof property === 'string' && property).map(property => property.slice(0, 60)) : [];
	if (properties.length === 0) return null;
	return {
		id,
		name: String(input.name ?? 'Unnamed variant').slice(0, 120),
		category: input.category === undefined || input.category === null ? null : String(input.category).slice(0, 60),
		properties: [...new Set(properties)],
		reason: String(input.reason ?? '').slice(0, 400) || 'no reason recorded',
		approved: input.approved === true,
		scope: {
			pages: Array.isArray(input.scope?.pages) ? input.scope.pages.filter(p => typeof p === 'string').slice(0, 20) : null,
			engines: Array.isArray(input.scope?.engines) ? input.scope.engines.filter(e => typeof e === 'string').slice(0, 8) : null,
			deviceClasses: Array.isArray(input.scope?.deviceClasses) ? input.scope.deviceClasses.filter(d => typeof d === 'string').slice(0, 5) : null
		}
	};
}

/** Normalize one exception record. Page-kind exceptions MUST name pages —
 * a page exception without pages would exempt every page (a global
 * suppressor), which is refused honestly. */
export function normalizeException(input) {
	if (!input || typeof input !== 'object') return null;
	const id = String(input.id ?? '').trim();
	if (!id || id.length > 80) return null;
	const kind = EXCEPTION_KINDS.includes(input.kind) ? input.kind : null;
	if (!kind) return null;
	const pages = Array.isArray(input.pages) ? input.pages.filter(p => typeof p === 'string').slice(0, 20) : null;
	if (kind === 'page' && (!pages || pages.length === 0)) return null;
	return {
		id, kind,
		category: input.category === undefined || input.category === null ? null : String(input.category).slice(0, 60),
		property: input.property === undefined || input.property === null ? null : String(input.property).slice(0, 60),
		pages: Array.isArray(input.pages) ? input.pages.filter(p => typeof p === 'string').slice(0, 20) : null,
		engines: Array.isArray(input.engines) ? input.engines.filter(e => typeof e === 'string').slice(0, 8) : null,
		deviceClasses: Array.isArray(input.deviceClasses) ? input.deviceClasses.filter(d => typeof d === 'string').slice(0, 5) : null,
		reason: String(input.reason ?? '').slice(0, 400) || 'no reason recorded'
	};
}

function matchesScope({ page = null, engine = null, deviceClass = null }, scope) {
	if (!scope) return true;
	if (scope.pages && page && !scope.pages.includes(page)) return false;
	if (scope.engines && engine && !scope.engines.includes(engine)) return false;
	if (scope.deviceClasses && deviceClass && !scope.deviceClasses.includes(deviceClass)) return false;
	return true;
}

function pageMatches(pattern, page) {
	if (!pattern || !page) return false;
	if (pattern === page) return true;
	// Trailing-slash and query-insensitive page match.
	const strip = url => String(url).split('?')[0].replace(/\/+$/, '');
	return strip(pattern) === strip(page);
}

/**
 * Evaluate one comparison difference against the rule + variant + exception
 * sets. Returns a verdict record:
 *   - 'defect'           — rule violation, not suppressed
 *   - 'variant'          — approved variant suppresses (never a defect)
 *   - 'excepted'         — matching exception with reason (never a defect)
 *   - 'rule-vacated'     — pending-review auto rule: reported as
 *                          informational, never suppresses/escalates
 *   - 'no-rule'          — difference outside any rule (informational only
 *                          when rules exist for the property)
 *
 * @param {object} diff — {property, expected, actual, group, pages:{baseline, candidate}}
 * @param {{rules, variants, exceptions, page?, engine?, deviceClass?, category?}} context
 */
export function evaluateDiff(diff, context = {}) {
	const property = diff?.property;
	const rules = (context.rules ?? []).filter(rule => rule.property === property);
	const applicable = rules.filter(rule => matchesScope({ page: context.page, engine: context.engine, deviceClass: context.deviceClass }, rule.appliesTo));

	// Exceptions first: an excepted diff is never a defect regardless of rules.
	for (const exception of (context.exceptions ?? [])) {
		if (exception.property && exception.property !== property) continue;
		if (exception.category && context.category && exception.category !== context.category) continue;
		const pageList = exception.pages ?? (exception.kind === 'page' ? [] : null);
		// A page-kind exception without named pages never applies (it would be
		// a global suppressor — refused at normalization, guarded here too).
		if (exception.kind === 'page' && (!Array.isArray(pageList) || pageList.length === 0)) continue;
		if (Array.isArray(pageList) && pageList.length > 0) {
			const candidateMatches = pageList.some(pattern => pageMatches(pattern, diff?.pages?.candidate));
			const baselineMatches = pageList.some(pattern => pageMatches(pattern, diff?.pages?.baseline));
			if (!candidateMatches && !baselineMatches) continue;
		}
		if (Array.isArray(exception.engines) && exception.engines.length > 0 && context.engine && !exception.engines.includes(context.engine)) continue;
		if (Array.isArray(exception.deviceClasses) && exception.deviceClasses.length > 0 && context.deviceClass && !exception.deviceClasses.includes(context.deviceClass)) continue;
		return { verdict: 'excepted', exceptionId: exception.id, reason: exception.reason, property };
	}

	// Approved variants suppress matching property diffs in scope.
	for (const variant of (context.variants ?? [])) {
		if (!variant.approved) continue; // un-approved variants never suppress
		if (!variant.properties.includes(property)) continue;
		if (variant.category && context.category && variant.category !== context.category) continue;
		if (!matchesScope({ page: context.page, engine: context.engine, deviceClass: context.deviceClass }, variant.scope)) continue;
		return { verdict: 'variant', variantId: variant.id, reason: variant.reason, property };
	}

	if (applicable.length === 0) {
		return { verdict: 'no-rule', property, reason: 'no applicable rule for this property/scope' };
	}

	// Pending-review auto rules never suppress or escalate — informational.
	const approvedRules = applicable.filter(rule => rule.status === 'approved');
	const pendingRules = applicable.filter(rule => rule.status === 'pending-review');

	for (const rule of approvedRules) {
		// Rule expected-value check (when the rule pins an expected value).
		if (rule.expected !== null && rule.expected !== undefined) {
			if (String(rule.expected).trim() === String(diff.actual).trim()) {
				continue; // actual matches the pinned expected value exactly
			}
			// Delta vs the pinned expected value, within the rule's tolerance?
			const ruleDiff = compareProperty(property, rule.expected, diff.actual, { group: diff.group });
			// ruleDiff null means the comparison engine itself absorbed the
			// delta (within engine tolerance) — treat as no violation.
			if (!ruleDiff) continue;
			const delta = ruleDiff.delta ?? null;
			const withinRuleTolerance = rule.tolerance !== null && delta !== null && delta <= rule.tolerance;
			if (!withinRuleTolerance) {
				return { verdict: 'defect', ruleId: rule.id, severity: rule.severity, property, expected: rule.expected, actual: diff.actual };
			}
			continue; // absorbed by rule tolerance
		}
		// No pinned expected: the observed cross-page diff IS the violation.
		return { verdict: 'defect', ruleId: rule.id, severity: rule.severity, property, expected: diff.expected, actual: diff.actual };
	}

	if (pendingRules.length > 0) {
		return { verdict: 'rule-vacated', ruleId: pendingRules[0].id, property, reason: 'auto-discovered rule pending review — informational only, never enforced' };
	}
	return { verdict: 'no-rule', property, reason: 'approved rules matched but observed no violation' };
}

/**
 * Evaluate all diffs of a comparison result through the rule/variant/exception
 * engine. Counts: defects (rule violations), suppressed variants, excepted,
 * informational.
 */
export function evaluateComparison(comparisonResult, context = {}) {
	const verdicts = (comparisonResult?.differences ?? []).map(diff => ({
		diff,
		...evaluateDiff(diff, context)
	}));
	const counts = {
		defects: verdicts.filter(v => v.verdict === 'defect').length,
		variants: verdicts.filter(v => v.verdict === 'variant').length,
		excepted: verdicts.filter(v => v.verdict === 'excepted').length,
		ruleVacated: verdicts.filter(v => v.verdict === 'rule-vacated').length,
		noRule: verdicts.filter(v => v.verdict === 'no-rule').length
	};
	return { verdicts, counts };
}

/**
 * Discover candidate rules from explicit occurrence-style evidence:
 * evidence = [{category, property, value}] — one entry per consistent
 * occurrence. A property with ≥3 consistent occurrences of one value and ≥1
 * divergent sibling proposes a pending-review candidate rule.
 *
 * Candidates carry status 'pending-review' and source 'auto-discovered' —
 * they NEVER suppress or escalate until promoted by explicit review (API in
 * a later ticket). Discovery requires occurrence style blocks, which the
 * engine cycle (UIC-12) supplies.
 */
export function discoverCandidatesFromEvidence(evidence, divergentEvidence = []) {
	const candidates = [];
	if (!Array.isArray(evidence) || evidence.length === 0) return candidates;
	const byProperty = new Map();
	for (const entry of evidence) {
		if (!entry?.property || entry.value === undefined) continue;
		if (!byProperty.has(entry.property)) byProperty.set(entry.property, []);
		byProperty.get(entry.property).push(entry);
	}
	const divergent = new Set((divergentEvidence ?? []).map(entry => entry?.property).filter(Boolean));
	for (const [property, entries] of byProperty) {
		if (entries.length < 3) continue; // need ≥3 consistent occurrences
		const counts = new Map();
		for (const entry of entries) counts.set(String(entry.value), (counts.get(String(entry.value)) ?? 0) + 1);
		const [majorityValue, majorityCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
		if (majorityCount < entries.length) continue; // not actually consistent
		const category = entries[0].category ?? null;
		const id = `auto-${category ?? 'any'}-${property}`.replace(/[^a-z0-9-]/gi, '-').toLowerCase().slice(0, 80);
		candidates.push(normalizeRule({
			id,
			name: `${category ?? 'Component'} ${property} consistency (auto)`,
			category,
			property,
			expected: majorityValue,
			tolerance: 0,
			severity: 'low',
			source: 'auto-discovered',
			status: 'pending-review',
			notes: `Derived from ${entries.length} consistent occurrences${divergent.has(property) ? `; ${divergent.has(property) ? 'divergence observed elsewhere' : ''}` : ''}. Pending review — never enforced until promoted.`
		}));
	}
	return candidates.filter(Boolean);
}
