/**
 * Candidate defects.
 *
 * Every detector, the exploring agent and the visual reviewer produce
 * candidates in this one shape. Triage later verifies, merges and promotes
 * them to findings. Keeping a single shape is what lets the report, the fix
 * prompts and the dashboard stay simple.
 */
import { createHash, randomUUID } from 'node:crypto';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const CATEGORIES = ['functional', 'navigation', 'forms', 'layout', 'visual', 'animation', 'responsive', 'accessibility', 'performance', 'console', 'network', 'content', 'security', 'seo', 'dom'];

const text = (value, max = 2000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function pathOf(url) {
	try {
		const parsed = new URL(url);
		return parsed.pathname.replace(/\/\d+(?=\/|$)/g, '/:id') || '/';
	} catch { return ''; }
}

/**
 * Normalizes a raw detector result into a candidate.
 * Required: detector, title, actual. Everything else has a safe default.
 */
export function candidate(input) {
	const severity = SEVERITIES.includes(input.severity) ? input.severity : 'medium';
	const category = CATEGORIES.includes(input.category) ? input.category : 'functional';
	const confidence = Math.max(0, Math.min(1, Number.isFinite(input.confidence) ? input.confidence : 0.7));
	const result = {
		id: input.id ?? randomUUID(),
		source: input.source ?? 'detector',
		detector: text(input.detector, 80) || 'unknown',
		category,
		severity,
		confidence,
		title: text(input.title, 240),
		url: text(input.url, 2000),
		viewport: text(input.viewport, 60) || undefined,
		selector: text(input.selector, 500) || undefined,
		expected: text(input.expected, 1500),
		actual: text(input.actual, 2500),
		evidence: text(input.evidence, 4000) || undefined,
		steps: Array.isArray(input.steps) ? input.steps.map(step => text(step, 400)).filter(Boolean).slice(0, 12) : [],
		fix: text(input.fix, 2500) || undefined,
		artifactId: input.artifactId,
		data: input.data && typeof input.data === 'object' ? input.data : undefined,
		ts: Date.now()
	};
	result.fingerprint = input.fingerprint ?? fingerprint(result);
	return result;
}

/** Same defect across viewports or repeated pages collapses to one key. */
export function fingerprint(item) {
	const scope = item.data?.siteWide ? 'site' : pathOf(item.url);
	const selector = item.data?.siteWide || item.data?.ignoreSelector ? '' : text(item.selector, 200).toLowerCase();
	const key = [item.detector, item.category, scope, selector, text(item.data?.key ?? item.title, 200).toLowerCase()].join('|');
	return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

/**
 * A merged finding that takes its screenshot from another occurrence takes that occurrence's page and
 * screen too, so the evidence always shows the page the finding names (the others stay in urls).
 */
function adoptEvidence(target, source) {
	target.artifactId = source.artifactId;
	if (source.url) target.url = source.url;
	if (source.viewport) target.viewport = source.viewport;
	if (source.selector) target.selector = source.selector;
}

/** Merges duplicates, keeping the strongest evidence and every viewport seen. */
export function mergeCandidates(items) {
	const byKey = new Map();
	for (const item of items) {
		const existing = byKey.get(item.fingerprint);
		if (!existing) {
			byKey.set(item.fingerprint, { ...item, viewports: item.viewport ? [item.viewport] : [], occurrences: 1, urls: item.url ? [item.url] : [], scenarioIds: item.scenarioId ? [item.scenarioId] : [] });
			continue;
		}
		existing.occurrences++;
		if (item.scenarioId && !existing.scenarioIds.includes(item.scenarioId)) existing.scenarioIds.push(item.scenarioId);
		if (item.viewport && !existing.viewports.includes(item.viewport)) existing.viewports.push(item.viewport);
		if (item.url && !existing.urls.includes(item.url) && existing.urls.length < 10) existing.urls.push(item.url);
		if (SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(existing.severity)) existing.severity = item.severity;
		existing.confidence = Math.max(existing.confidence, item.confidence);
		if (!existing.artifactId && item.artifactId) adoptEvidence(existing, item);
		if (!existing.evidence && item.evidence) existing.evidence = item.evidence;
	}
	// The same automated finding on several pages (a shared header, the same
	// console error, one auth layout behind /login, /register, /reset) is one
	// defect in one component: report it once and list where it appears.
	const byTitle = new Map();
	for (const item of byKey.values()) {
		const key = item.source === 'detector' ? `${item.detector}|${item.title.toLowerCase()}` : item.fingerprint;
		const existing = byTitle.get(key);
		if (!existing) { byTitle.set(key, item); continue; }
		existing.occurrences += item.occurrences;
		for (const id of item.scenarioIds ?? []) if (!existing.scenarioIds.includes(id)) existing.scenarioIds.push(id);
		for (const viewport of item.viewports) if (!existing.viewports.includes(viewport)) existing.viewports.push(viewport);
		for (const url of item.urls) if (!existing.urls.includes(url) && existing.urls.length < 10) existing.urls.push(url);
		if (SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(existing.severity)) existing.severity = item.severity;
		existing.confidence = Math.max(existing.confidence, item.confidence);
		if (!existing.artifactId && item.artifactId) adoptEvidence(existing, item);
	}
	// Model-reported issues (explorer, brain, visual review) describing the same defect in
	// different words ("Sticky header overlaps FAQ heading" / "…overlaps section heading at
	// #sol-4") are one defect: merge them, keep every place it was seen and each wording as
	// evidence, so verification judges the defect once with all of its evidence.
	const merged = [];
	for (const item of byTitle.values()) {
		const twin = item.source !== 'detector' && merged.find(other => other.source !== 'detector' && other.category === item.category && sameDefect(other.title, item.title));
		if (!twin) { merged.push(item); continue; }
		twin.occurrences += item.occurrences;
		for (const id of item.scenarioIds ?? []) if (!twin.scenarioIds.includes(id)) twin.scenarioIds.push(id);
		for (const viewport of item.viewports) if (!twin.viewports.includes(viewport)) twin.viewports.push(viewport);
		for (const url of item.urls) if (!twin.urls.includes(url) && twin.urls.length < 10) twin.urls.push(url);
		if (SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(twin.severity)) twin.severity = item.severity;
		twin.confidence = Math.max(twin.confidence, item.confidence);
		twin.variants = [...(twin.variants ?? []), `${item.title}: ${String(item.actual ?? '').slice(0, 160)}`].slice(0, 8);
		if (!twin.artifactId && item.artifactId) adoptEvidence(twin, item);
	}
	return merged;
}

const DEFECT_STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'not', 'does', 'into', 'from', 'when', 'page', 'section', 'link', 'button', 'text', 'are', 'its', 'has', 'than', 'after', 'while', 'very', 'item', 'items']);

/** True when two issue titles name the same defect (shared distinctive words). */
export function sameDefect(a, b) {
	const SYNONYMS = { nav: 'header', navbar: 'header', navigation: 'header', topbar: 'header', menubar: 'header', unresponsive: 'nonfunctional', dead: 'nonfunctional', broken: 'nonfunctional' };
	const stem = word => SYNONYMS[word] ?? word.replace(/(ing|ed|es|s)$/, '');
	const words = text => new Set(String(text).toLowerCase().replace(/#[\w-]+|\d+|["'“”]/g, ' ').split(/[^a-z]+/).filter(word => word.length > 2 && !DEFECT_STOP_WORDS.has(word)).map(stem));
	const x = words(a), y = words(b);
	if (x.size < 2 || y.size < 2) return false;
	let shared = 0;
	for (const word of x) if (y.has(word)) shared++;
	const ratio = shared / Math.min(x.size, y.size);
	return (shared >= 2 && ratio >= 0.6) || (shared >= 3 && ratio >= 0.5);
}

export function severityRank(severity) {
	const index = SEVERITIES.indexOf(severity);
	return index < 0 ? SEVERITIES.length : index;
}
