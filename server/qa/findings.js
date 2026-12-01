/**
 * Candidate defects.
 *
 * Every detector, the exploring agent and the visual reviewer produce
 * candidates in this one shape. Triage later verifies, merges and promotes
 * them to findings. Keeping a single shape is what lets the report, the fix
 * prompts and the dashboard stay simple.
 */
import { createHash, randomUUID } from 'node:crypto';
import { elementDetail } from './correlation.js';
import { redactText, redactUrl } from './redact.js';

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
		title: text(redactText(input.title), 240),
		url: text(redactUrl(input.url), 2000),
		viewport: text(input.viewport, 60) || undefined,
		selector: text(redactText(input.selector), 500) || undefined,
		expected: text(redactText(input.expected), 1500),
		actual: text(redactText(input.actual), 2500),
		evidence: text(redactText(input.evidence), 4000) || undefined,
		steps: Array.isArray(input.steps) ? input.steps.map(step => text(redactText(step), 400)).filter(Boolean).slice(0, 12) : [],
		fix: text(input.fix, 2500) || undefined,
			artifactId: input.artifactId,
			priority: text(input.priority, 20) || undefined,
			specCategory: text(input.specCategory, 60) || undefined,
			capturedAt: input.capturedAt ?? undefined,
			data: input.data && typeof input.data === 'object' ? input.data : undefined,
			ts: Date.now()
		};
		// Phase 11 (#21820): structured evidence, element detail and cross-engine
		// correlation — all optional, additive, and capped. A finding created
		// without them is exactly the legacy shape and flows unchanged.
		const evidenceRefs = Array.isArray(input.evidenceRefs)
			? input.evidenceRefs.filter(ref => ref && typeof ref === 'object' && typeof ref.id === 'string' && ref.id).slice(0, 40)
				.map(ref => ({
					type: text(ref.type, 32) || 'artifact',
					id: text(ref.id, 64),
					ref: text(ref.ref, 500) || undefined,
					ts: Number.isFinite(ref.ts) ? ref.ts : undefined,
					matchedOn: Array.isArray(ref.matchedOn) ? ref.matchedOn.map(key => text(key, 32)).filter(Boolean).slice(0, 4) : undefined
				}))
			: undefined;
		if (evidenceRefs?.length) result.evidenceRefs = evidenceRefs;
		if (input.element && typeof input.element === 'object') {
			const element = elementDetail(input.element);
			if (element) result.element = element;
		}
		if (input.correlation && typeof input.correlation === 'object') {
			const correlation = {
				clusterId: text(input.correlation.clusterId, 64) || undefined,
				signals: Number.isFinite(input.correlation.signals) ? input.correlation.signals : undefined
			};
			if (input.correlation.rootCause && typeof input.correlation.rootCause === 'object') {
				const confidence = Math.max(0, Math.min(1, Number.isFinite(input.correlation.rootCause.confidence) ? input.correlation.rootCause.confidence : 0.5));
				correlation.rootCause = {
					type: text(input.correlation.rootCause.type, 32) || 'mixed',
					confidence,
					hint: text(input.correlation.rootCause.hint, 300) || undefined,
					evidenceRefIds: Array.isArray(input.correlation.rootCause.evidenceRefIds) ? input.correlation.rootCause.evidenceRefIds.map(id => text(id, 64)).filter(Boolean).slice(0, 20) : []
				};
			}
			if (correlation.clusterId || correlation.rootCause) result.correlation = correlation;
		}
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
		if (!existing.artifactId && item.artifactId) existing.artifactId = item.artifactId;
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
		if (!existing.artifactId && item.artifactId) existing.artifactId = item.artifactId;
	}
	return [...byTitle.values()];
}

export function severityRank(severity) {
	const index = SEVERITIES.indexOf(severity);
	return index < 0 ? SEVERITIES.length : index;
}
