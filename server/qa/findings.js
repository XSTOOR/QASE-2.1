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
import { ENGINE_IDS } from '../browserEngines.js';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export { ENGINE_IDS };

const text = (value, max = 2000) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** Engine dimension of a candidate: only a REAL engine id, never a guess.
 *  Phase XB1 (#23153): runtimeFacts.launchedEngineId (the ACTUAL launched
 *  engine) is the authority — a branded-binary fallback run on chromium
 *  reports 'chromium', not the requested product. */
function engineOf(input) {
	if (ENGINE_IDS.includes(input.engine)) return input.engine;
	const launched = input.runtimeFacts?.launchedEngineId;
	if (ENGINE_IDS.includes(launched)) return launched;
	return undefined;
}

/**
 * Actual launched-browser facts from runtimeFacts (server/qa/browser.js
 * observeRuntime). Kept as data.browser* so the finding shape stays additive —
 * legacy rows simply have none of these fields.
 */
function browserFactsOf(input) {
	const facts = input.runtimeFacts;
	if (!facts || typeof facts !== 'object') return undefined;
	const out = {};
	if (ENGINE_IDS.includes(facts.launchedEngineId)) out.browser = facts.launchedEngineId;
	if (facts.browserVersion) out.browserVersion = text(facts.browserVersion, 60);
	if (facts.platform) out.platform = text(facts.platform, 120);
	if (facts.brandedBinary?.path) out.brandedBinary = text(facts.brandedBinary.path, 300);
	// Phase 09 Edge (#24365): brand facts — a branded binary that genuinely
	// launched (fallbackUsed !== true). Additive: absent → legacy shape.
	if (facts.brandedBinary?.path && facts.brandedBinary.fallbackUsed !== true) {
		if (facts.browserName) out.browserName = text(facts.browserName, 120);
		if (facts.browserBrand) out.browserBrand = text(facts.browserBrand, 40);
	}
	return Object.keys(out).length ? out : undefined;
}
export const CATEGORIES = ['functional', 'navigation', 'forms', 'layout', 'visual', 'animation', 'responsive', 'accessibility', 'performance', 'console', 'network', 'content', 'security', 'seo', 'dom', 'database'];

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
		// Phase XB3 (#23155) Gap 10: structured page context — page title
		// alongside the existing url, additive and optional.
		pageTitle: text(redactText(input.pageTitle), 200) || undefined,
		data: input.data && typeof input.data === 'object' ? input.data : undefined,
		ts: Date.now()
		};
		// Phase XB1 (#23153): the engine dimension. Additive: candidates created
		// without an engine keep the exact legacy shape (undefined, never
		// defaulted) so old fingerprints stay stable.
		const engine = engineOf(input);
		if (engine) result.engine = engine;
		const browserFacts = browserFactsOf(input);
		if (browserFacts) result.data = { ...result.data, ...browserFacts };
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
/** Same defect across viewports or repeated pages collapses to one key.
 *  Phase XB1 (#23153): the ENGINE is part of the key — the same defect seen on
 *  chromium and firefox stays TWO findings (engine-specific); a cross-engine
 *  merge happens only in bugDetection correlation (engines[] dimension), never
 *  as a silent fingerprint collapse. Legacy candidates (no engine) keep the
 *  same RULES as before — but note honestly: the key array gained an engine
 *  slot (empty for legacy), so a legacy-shaped candidate hashes DIFFERENTLY
 *  than the identical pre-XB1 candidate. Cross-run dedupe (qa/dedupe.js
 *  matchFinding) then treats a repeat of a pre-XB1 finding as
 *  potential_duplicate (0.7) instead of confirmed_duplicate (1.0) for one
 *  cycle after the XB1 deploy; the row still surfaces, nothing is corrupted. */
export function fingerprint(item) {
	const scope = item.data?.siteWide ? 'site' : pathOf(item.url);
	const selector = item.data?.siteWide || item.data?.ignoreSelector ? '' : text(item.selector, 200).toLowerCase();
	const engine = ENGINE_IDS.includes(item.engine) ? item.engine : '';
	const key = [item.detector, item.category, scope, selector, engine, text(item.data?.key ?? item.title, 200).toLowerCase()].join('|');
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
	// Phase XB1 (#23153): the title-level collapse is scoped per ENGINE —
	// engine-tagged findings only collapse within their own engine.
	const byTitle = new Map();
	for (const item of byKey.values()) {
		const engineScope = ENGINE_IDS.includes(item.engine) ? item.engine : '';
		const key = item.source === 'detector' ? `${engineScope}|${item.detector}|${item.title.toLowerCase()}` : `${engineScope}|${item.fingerprint}`;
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
	// Model-reported issues (explorer, brain, visual review) describing the same defect in
	// different words ("Sticky header overlaps FAQ heading" / "…overlaps section heading at
	// #sol-4") are one defect: merge them, keep every place it was seen and each wording as
	// evidence, so verification judges the defect once with all of its evidence.
	const merged = [];
	for (const item of byTitle.values()) {
		const twin = item.source !== 'detector' && item.source !== 'a11y' && merged.find(other => other.source !== 'detector' && other.source !== 'a11y' && other.engine === item.engine && other.category === item.category && sameDefect(other.title, item.title));
		if (!twin) { merged.push(item); continue; }
		twin.occurrences += item.occurrences;
		for (const id of item.scenarioIds ?? []) if (!twin.scenarioIds.includes(id)) twin.scenarioIds.push(id);
		for (const viewport of item.viewports) if (!twin.viewports.includes(viewport)) twin.viewports.push(viewport);
		for (const url of item.urls) if (!twin.urls.includes(url) && twin.urls.length < 10) twin.urls.push(url);
		if (SEVERITIES.indexOf(item.severity) < SEVERITIES.indexOf(twin.severity)) twin.severity = item.severity;
		twin.confidence = Math.max(twin.confidence, item.confidence);
		twin.variants = [...(twin.variants ?? []), `${item.title}: ${String(item.actual ?? '').slice(0, 160)}`].slice(0, 8);
		if (!twin.artifactId && item.artifactId) twin.artifactId = item.artifactId;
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
