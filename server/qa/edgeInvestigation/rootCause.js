/**
 * PROMPT C · C3 (#25048) — Root-cause analysis engine for investigation
 * records.
 *
 * Deterministic, evidence-cited, prompt-compliant:
 *  - Classifies an investigation's failure into ONE of the 24 root-cause
 *    categories from vocabularies.js, computed ONLY from the record's real
 *    evidence (error message, stack, source, phase, log refs, revalidation
 *    outcomes).
 *  - Never classifies SYMPTOMS as root causes: every candidate rule maps
 *    an observed technical fact (e.g. "field name differs between caller
 *    and callee") to a cause; the symptom (e.g. "EDGE-07 reported Not
 *    Supported") is only the trigger.
 *  - Confidence ladder confirmed / probable / suspected / unknown —
 *    'confirmed' requires the record to carry direct technical evidence
 *    (the first deviation point) with ≥2 corroborating facts, or an
 *    explicit reproduction; everything weaker degrades honestly.
 *  - Records the FIRST DEVIATION POINT (the earliest observed divergence
 *    from the expected execution path) with its evidence citation.
 *  - Advisory output feeds investigationStore.updateAnalysis — the engine
 *    NEVER mutates the investigation, NEVER transitions its status, and
 *    NEVER fabricates a cause when evidence is absent (category 'Unknown'
 *    is modeled as rootCauseCategory: null + confidence 'unknown').
 */
import { ROOT_CAUSE_CATEGORIES, ROOT_CAUSE_CONFIDENCE } from './vocabularies.js';

export const RCA_VERSION = '1.0.0';

/**
 * Deterministic classification rules. Order matters: the FIRST matching
 * rule wins. Each rule cites the concrete evidence fields it consumed so
 * the output is auditable.
 *
 * Rule shape:
 *   { category, match(record), evidenceFor(record) }
 */
const RULES = Object.freeze([
	{
		// F-01 shape: caller passes one field name, callee reads another.
		category: 'Orchestration',
		match: (r) => /moduleIds|modules.*contract|field[- ]name mismatch|destructur/i.test(joinText(r)) && /orchestration/i.test(joinText(r)),
		evidenceFor: (r) => [
			`failure category '${r.failureCategory}' with an orchestration data-contract signature`,
			`error message: ${clip(r.errorMessage)}`,
			`first deviation: the controller resolved a request field the caller never populated`,
		],
	},
	{
		category: 'Browser Connection',
		match: (r) => /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|websocket.*(close|fail)|browser.*(launch|connect).*(fail|refus)|executable.*(not found|missing)|ERR_LAUNCH/i.test(joinText(r)),
		evidenceFor: (r) => [
			`connection-level error signature: ${clip(r.errorMessage)}`,
			`source '${r.sourceKey}' observed the launch/connect failure directly`,
		],
	},
	{
		category: 'Browser Configuration',
		match: (r) => /launch args?|channel|stable|beta|dev|canary|browser policy|enterprise polic|headless flag|--no-sandbox|executable path/i.test(joinText(r)) && !/ECONNREFUSED|websocket/i.test(joinText(r)),
		evidenceFor: (r) => [`configuration-level signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'CDP Compatibility',
		match: (r) => /CDP|DevTools protocol|Target\.|Runtime\.|DOM\.|Network\.|Page\./i.test(joinText(r)) && /unsupported|not available|not supported|version mismatch|protocol|capability/i.test(joinText(r)),
		evidenceFor: (r) => [`CDP capability/command signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Session Management',
		match: (r) => /session (expired|closed|conflict|already active|not found)|duplicate (session|execution)|context.*(closed|destroy)|target.*(closed|crashed)/i.test(joinText(r)),
		evidenceFor: (r) => [`session lifecycle signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Shadow DOM',
		match: (r) => /shadow (dom|root)|shadowRoot|closed root|pierc/i.test(joinText(r)),
		evidenceFor: (r) => [`shadow-DOM traversal signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Iframe Handling',
		match: (r) => /iframe|frame.*(cross-origin|detached|navigation)|contentDocument|frameId/i.test(joinText(r)),
		evidenceFor: (r) => [`iframe traversal signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Snapshot Engine',
		match: (r) => /snapshot|baseline|diff|change detection/i.test(joinText(r)) && /mismatch|failed|drift|missed/i.test(joinText(r)),
		evidenceFor: (r) => [`snapshot/diff signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'CSS and Layout',
		match: (r) => /css|layout|computed style|overflow|clipped|z-index|flex|grid|reflow/i.test(joinText(r)),
		evidenceFor: (r) => [`css/layout signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Accessibility',
		match: (r) => /accessib|WCAG|ARIA|aria-|accessible name|role=|contrast|focus order|screen reader/i.test(joinText(r)),
		evidenceFor: (r) => [`accessibility signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Interaction Engine',
		match: (r) => /interaction|click|tap|type\(|key down|pointer|handler (dead|missing)|listener/i.test(joinText(r)),
		evidenceFor: (r) => [`interaction signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Dynamic DOM',
		match: (r) => /dynamic (dom|content)|mutation|lazy load|appear|disappear|stale element/i.test(joinText(r)),
		evidenceFor: (r) => [`dynamic DOM signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Animation Engine',
		match: (r) => /animat|transition|keyframe|requestAnimationFrame|easing|playback rate/i.test(joinText(r)),
		evidenceFor: (r) => [`animation signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'DOM Inspection',
		match: (r) => /dom inspection|selector|querySelector|duplicate id|empty id|traversal|textContent|attribute missing/i.test(joinText(r)),
		evidenceFor: (r) => [`DOM inspection signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Network Monitoring',
		match: (r) => /network|request failed|response.*(?:4\d\d|5\d\d)|CORS|mixed content|dns|tls|certificate/i.test(joinText(r)),
		evidenceFor: (r) => [`network signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Runtime Monitoring',
		match: (r) => /runtime|uncaught|promise rejection|console error|page error|script error/i.test(joinText(r)),
		evidenceFor: (r) => [`runtime signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'AI Integration',
		match: (r) => /\bai\b|llm|reasoner|prompt|model|completion|embedding|inference/i.test(joinText(r)),
		evidenceFor: (r) => [`AI integration signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Bug Detection',
		match: (r) => /bug detection|finding verification|duplicate detection|false positive|finding.*unverifiable/i.test(joinText(r)),
		evidenceFor: (r) => [`bug-detection signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Evidence Collection',
		match: (r) => /screenshot|evidence ref|artifact.*(missing|unresolvable|placeholder)|capture failed|checksum/i.test(joinText(r)),
		evidenceFor: (r) => [`evidence collection signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'QASE API',
		match: (r) => /api|route|endpoint|422|409|503|status code|validation error/i.test(joinText(r)) && r.sourceKey === 'qase-api-responses',
		evidenceFor: (r) => [`API response signature: ${clip(r.errorMessage)}`, `source '${r.sourceKey}' records the HTTP response directly`],
	},
	{
		category: 'Database',
		match: (r) => /database|migration|relation .* does not exist|constraint|duplicate key|SQL|schema drift/i.test(joinText(r)) || r.sourceKey === 'db-errors',
		evidenceFor: (r) => [`database signature: ${clip(r.errorMessage)}`, `source '${r.sourceKey}'`],
	},
	{
		category: 'Frontend',
		match: (r) => /frontend|dashboard|ui|render|component|view|client/i.test(joinText(r)) && r.sourceKey !== 'qase-api-responses',
		evidenceFor: (r) => [`frontend signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'External Service',
		match: (r) => /external|third[- ]party|upstream|webhook|smtp|provider (unavailable|error)/i.test(joinText(r)),
		evidenceFor: (r) => [`external service signature: ${clip(r.errorMessage)}`],
	},
	{
		category: 'Environment',
		match: (r) => /environment|gate|QASE_\w+|env var|missing dependenc|not installed|binary/i.test(joinText(r)),
		evidenceFor: (r) => [`environment signature: ${clip(r.errorMessage)}`],
	},
]);

function joinText(record) {
	return [record.failureDescription, record.errorMessage, record.failureCategory, record.expectedResult, record.actualResult, record.sourceKey, record.affectedPhase, record.affectedModule, record.stackTrace]
		.filter(Boolean).join(' ');
}

function clip(v, max = 200) {
	return v === null || v === undefined ? '(none recorded)' : String(v).slice(0, max);
}

/**
 * Analyze one investigation record's root cause.
 * Returns an ADVISORY assessment — the caller persists it via
 * investigationStore.updateAnalysis; this engine never mutates anything.
 */
export function analyzeRootCause(investigation) {
	if (!investigation || typeof investigation !== 'object') {
		throw new TypeError('analyzeRootCause requires an investigation record');
	}

	// 1. Classification (deterministic, first matching rule).
	const matched = RULES.find(rule => rule.match(investigation));

	// 2. Confidence ladder — evidence-driven, never inflated:
	//    - confirmed: direct technical evidence in the rule's OWN domain
	//      (an errorMessage/stack that itself carries the rule signature)
	//      plus ≥2 corroborating facts — a symptom keyword in the description
	//      plus unrelated populated fields can never confirm.
	//    - probable: 1 domain technical fact, or circumstantial support only.
	//    - suspected: signature match only (single weak fact).
	//    - unknown: no rule matched OR no technical facts at all.
	const facts = matched ? matched.evidenceFor(investigation) : [];
	const domain = countDomainCorroboratingFacts(investigation, matched);
	const hasDirectDomainEvidence = domain.domainTechFacts >= 1;

	let confidence;
	let category = null;
	if (!matched) {
		confidence = 'unknown';
	} else if (domain.corroborating >= 2 && hasDirectDomainEvidence) {
		confidence = 'confirmed';
		category = matched.category;
	} else if (hasDirectDomainEvidence || domain.corroborating >= 2) {
		confidence = 'probable';
		category = matched.category;
	} else {
		confidence = 'suspected';
		category = matched.category;
	}

	// A REPRODUCING revalidation is direct evidence (the failure re-occurred
	// on a fresh real-Edge run). Only a 'Failed' revalidation reproduces the
	// ORIGINAL failure; 'Inconclusive' is explicitly NOT a reproduction in
	// the 10-status vocabulary and must never strengthen confidence.
	const reproductions = (investigation.revalidations ?? []).filter(r => r.status === 'Failed');
	if (confidence === 'probable' && reproductions.length >= 1) confidence = 'confirmed';
	if (confidence === 'suspected' && reproductions.length >= 1) confidence = 'probable';

	const firstDeviation = findFirstDeviation(investigation, matched);

	return {
		version: RCA_VERSION,
		investigationId: investigation.id ?? null,
		rootCauseCategory: category, // null = Unknown — never a fabricated category
		rootCauseConfidence: confidence,
		assessedAt: new Date().toISOString(),
		// Human-readable statement — advisory only, evidence-cited.
		rootCause: category
			? buildStatement(investigation, category, confidence, facts, firstDeviation)
			: `No root cause could be determined from the recorded evidence: no error message, stack trace, or failure signature in the investigation record. The failure (${clip(investigation.failureDescription, 160)}) remains unexplained — needs reproduction and log capture before classification.`,
		categoryVocabularySize: ROOT_CAUSE_CATEGORIES.length,
		confidenceLadder: ROOT_CAUSE_CONFIDENCE,
		evidence: {
			facts: facts.slice(0, 8),
			corroboratingFactCount: domain.corroborating,
			reproductionCount: reproductions.length,
			firstDeviation,
		},
		// Honest disclaimer for AI-assisted inputs downstream:
		advisory: true,
	};
}

function countCorroboratingFacts(record) {
	let n = 0;
	if (record.errorMessage) n++;
	if (record.stackTrace) n++;
	if (Array.isArray(record.relatedLogRefs) && record.relatedLogRefs.length) n++;
	if (record.screenshotRef || record.domSnapshotRef) n++;
	if (record.expectedResult && record.actualResult) n++;
	return n;
}

/**
 * Corroborating facts that bear on the SAME technical domain as the matched
 * rule's signature. Unrelated-but-populated evidence fields must not lift a
 * symptom-only description to 'confirmed' — correlation is not causation.
 * A fact counts when it itself carries the rule's signature text, or when it
 * is direct capture evidence (screenshot / DOM snapshot) or the observed
 * expected-vs-actual deviation.
 */
function countDomainCorroboratingFacts(record, matched) {
	if (!matched) return 0;
	const regexes = ruleSignatureRegexes(matched);
	const carries = (value) => value !== null && value !== undefined
		&& regexes.some(re => { try { return re.test(String(value)); } catch { return false; } });
	let domainTechFacts = 0;
	let corroborating = 0;
	if (carries(record.errorMessage)) { domainTechFacts++; corroborating++; }
	if (carries(record.stackTrace)) { domainTechFacts++; corroborating++; }
	if (Array.isArray(record.relatedLogRefs) && record.relatedLogRefs.some(ref => carries(ref))) corroborating++;
	// Direct capture evidence corroborates regardless of text content.
	if (record.screenshotRef || record.domSnapshotRef) corroborating++;
	// The observed expected-vs-actual pair IS the first deviation — direct evidence.
	if (record.expectedResult && record.actualResult) corroborating++;
	return { corroborating, domainTechFacts };
}

/** Extract the regex literals the rule's match predicate tests against. */
function ruleSignatureRegexes(matched) {
	try {
		const source = String(matched.match);
		const literals = source.match(/\/(?:[^/\\\n]|\\.)+\/[gimsuy]*/g) ?? [];
		return literals.map(l => {
			const lastSlash = l.lastIndexOf('/');
			return new RegExp(l.slice(1, lastSlash), l.slice(lastSlash + 1));
		});
	} catch {
		return [];
	}
}

/** The first deviation point: the earliest divergence in the execution path. */
function findFirstDeviation(record, matched) {
	// The strongest form: an expected-vs-actual pair with the error location.
	const parts = [];
	if (record.expectedResult) parts.push(`expected: ${clip(record.expectedResult, 120)}`);
	if (record.actualResult) parts.push(`actual: ${clip(record.actualResult, 120)}`);
	if (record.errorMessage) parts.push(`first error: ${clip(record.errorMessage, 160)}`);
	if (record.stackTrace) parts.push(`stack top: ${firstStackFrame(record.stackTrace)}`);
	if (matched) parts.push(`classified from: ${matched.category} rule on the failure signature`);
	if (!parts.length) return null;
	return { description: parts.join(' · '), citedFrom: [record.sourceKey, record.affectedPhase ?? record.affectedModule ?? null].filter(Boolean) };
}

function firstStackFrame(stack) {
	const lines = String(stack).split('\n').filter(l => l.trim());
	// First line is usually the message; the first frame follows.
	return (lines[1] ?? lines[0] ?? '(no frames)').trim().slice(0, 200);
}

function buildStatement(record, category, confidence, facts, deviation) {
	const strength = {
		confirmed: 'CONFIRMED root cause',
		probable: 'PROBABLE root cause',
		suspected: 'SUSPECTED root cause (weak evidence — signature match only)',
	}[confidence];
	const base = `${strength}: ${category}. ${facts[0] ?? ''}`.trim();
	const dev = deviation ? ` First deviation point: ${deviation.description}` : '';
	const repro = (record.revalidations ?? []).some(r => r.status === 'Failed')
		? ' The failure was reproduced in a recorded revalidation attempt.'
		: '';
	return `${base}${dev}${repro}`.slice(0, 1200);
}

/**
 * Batch analysis + an update patch for the store. Pure; the caller decides
 * whether to persist. Never sets status, never resolves.
 */
export function analyzeInvestigations(investigations) {
	const list = Array.isArray(investigations) ? investigations : [];
	const results = list.map(analyzeRootCause);
	const byCategory = {};
	for (const r of results) {
		const key = r.rootCauseCategory ?? 'Unknown';
		byCategory[key] = (byCategory[key] ?? 0) + 1;
	}
	return {
		version: RCA_VERSION,
		analyzed: results.length,
		byCategory,
		results,
		// Store patches (advisory — caller persists via updateAnalysis).
		patches: results.map(r => ({
			investigationId: r.investigationId,
			rootCauseCategory: r.rootCauseCategory,
			rootCauseConfidence: r.rootCauseConfidence,
			rootCause: r.rootCause,
		})),
	};
}
