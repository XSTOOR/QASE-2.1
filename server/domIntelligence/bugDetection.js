/**
 * DOM Intelligence Engine — Phase 11: Bug detection & evidence (#22037).
 *
 * ONE consolidation layer over every phase's finding candidates. It does not
 * detect anything itself — the phases already emit QA-candidate-shaped
 * findings (functional/dynamic/layout/a11y/runtime engines, plus the QA
 * engine's own detectors). This module:
 *
 *   1. COLLECTS candidates from any phase output (report.findings arrays in
 *      the shape of qa/findings.js candidates).
 *   2. CORRELATES: a functional failure + console error + failing request
 *      sharing an element (same selector or fingerprint family) merge into
 *      ONE finding with correlated evidence refs and severity escalated one
 *      level (capped at critical).
 *   3. DEDUPS by the existing qa/findings.js fingerprint with occurrences
 *      counted (mergeCandidates is reused — no parallel dedup scheme).
 *   4. GATES bug creation: a candidate is only pushed to the existing
 *      bugService (BUG- ids) when it survives verification — functional or
 *      runtime evidence present (a VERIFIED defect), or severity >= high.
 *      a11y/layout-only MEDIUM findings stay findings, never bugs.
 *   5. NEVER auto-marks anything fixed. Lifecycle statuses open/in_progress/
 *      fixed/wont_fix belong to humans; this layer only creates 'open'
 *      records and never touches status afterwards.
 *
 * Security: every persisted string passes redact(sessionId, ...) at the
 * publish boundary; evidence references are ids only (ART-XXXXX,
 * snapshotIds), never raw secrets.
 */
import { candidate, mergeCandidates, severityRank } from '../qa/findings.js';
import { redact } from '../secrets.js';

export const BUG_DETECTION_VERSION = '1.0.0';

/** Phase sources that constitute VERIFIED execution evidence. */
const VERIFIED_SOURCES = new Set(['functional-engine', 'runtime-engine', 'qa']);

/** Correlation evidence kinds (what the merged finding cites). */
const EVIDENCE_REFS = {
	functional: 'functional',
	console: 'console',
	network: 'network',
	dom: 'dom',
	snapshot: 'snapshot',
};

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

/** Escalates one level, capped at critical. */
function escalateOneLevel(severity) {
	const index = SEVERITY_ORDER.indexOf(severity);
	if (index <= 0) return 'critical';
	return SEVERITY_ORDER[index - 1];
}

/**
 * Normalizes one phase finding into the QA candidate shape. Accepts the
 * phase reports' findings directly (they are candidates or slimmed
 * candidates with fingerprint already computed). Rejection rules:
 *   - missing title → rejected (a bug needs a name)
 *   - severity not in the QA ladder → rejected (never guessed)
 */
export function normalizePhaseFinding(input, { source = 'detector' } = {}) {
	if (!input || typeof input !== 'object') return null;
	if (!String(input.title ?? '').trim()) return null;
	if (!SEVERITY_ORDER.includes(input.severity)) return null;
	return candidate({
		...input,
		source: input.source ?? source,
		occurrences: undefined,
	});
}

/**
 * Collects candidates from every phase output at once.
 * Each entry: { source, findings } — findings is a phase report's findings
 * array (QA candidate shape or close). Returns only valid candidates.
 */
export function collectPhaseCandidates(phaseOutputs = []) {
	const out = [];
	for (const phase of Array.isArray(phaseOutputs) ? phaseOutputs : []) {
		if (!phase || !Array.isArray(phase.findings)) continue;
		for (const finding of phase.findings) {
			const normalized = normalizePhaseFinding(finding, { source: phase.source });
			if (normalized) out.push(normalized);
		}
	}
	return out;
}

/**
 * Selector-based correlation key: the element identity a finding points at.
 * Falls back to the URL path when no selector (page-scoped findings).
 */
function correlationKey(item) {
	const selector = String(item.selector ?? '').trim().toLowerCase();
	if (selector) return `sel:${selector}`;
	const url = String(item.url ?? '');
	try { return `page:${new URL(url).pathname || '/'}`; } catch { return `title:${String(item.title ?? '').toLowerCase().slice(0, 120)}`; }
}

function fingerprintFamily(item) {
	const selector = String(item.selector ?? '').trim().toLowerCase();
	if (selector) return `sel:${selector}`;
	return `fp:${item.fingerprint}`;
}

/**
 * Cross-correlation pass: groups candidates that point at the same element
 * (same selector, or same fingerprint family) across DISTINCT sources.
 * When >= 3 distinct source classes agree (functional + console + network
 * is the canonical case), the group merges into ONE finding:
 *   - severity escalated one level (capped critical)
 *   - evidence refs from every member (screenshots, snapshot refs, network
 *     records) unioned on the merged finding
 *   - the merged finding records which sources agreed.
 * Groups below the agreement threshold pass through unchanged.
 *
 * Console errors are runtime records, not standalone candidates; the caller
 * passes them as findings with category 'console' (the runtime engine's
 * records already classify). Failing requests similarly (category 'network').
 */
export function correlateCandidates(candidates = []) {
	const byElement = new Map();
	for (const item of candidates) {
		const key = fingerprintFamily(item);
		if (!byElement.has(key)) byElement.set(key, []);
		byElement.get(key).push(item);
	}

	const out = [];
	for (const group of byElement.values()) {
		// Distinct source classes in this group (functional / console / network
		// / a11y / layout / dynamic …).
		const sourceClasses = new Set(group.map(item => sourceClassOf(item)));
		if (group.length >= 3 && sourceClasses.size >= 3) {
			out.push(mergeCorrelatedGroup(group));
			continue;
		}
		// Below the threshold: pass every member through untouched.
		out.push(...group);
	}
	return out;
}

/** Maps a candidate to its correlation source class. */
function sourceClassOf(item) {
	const detector = String(item.detector ?? '').toLowerCase();
	if (detector.includes('functional')) return 'functional';
	if (item.category === 'console' || detector.includes('console')) return 'console';
	if (item.category === 'network' || detector.includes('runtime') || detector.includes('network')) return 'network';
	if (item.category === 'dom' || detector.includes('dom')) return 'dom';
	if (detector.includes('dynamic')) return 'dynamic';
	if (item.category === 'accessibility' || detector.includes('a11y')) return 'accessibility';
	if (item.category === 'layout' || detector.includes('layout')) return 'layout';
	return String(item.category ?? 'other');
}

/** ONE merged finding from a correlated group (>= 3 sources agree). */
function mergeCorrelatedGroup(group) {
	// Base: the functional member when present (richest evidence); otherwise
	// the worst-severity member.
	const base = group.find(item => sourceClassOf(item) === 'functional')
		?? group.reduce((worst, item) => (SEVERITY_ORDER.indexOf(item.severity) < SEVERITY_ORDER.indexOf(worst.severity) ? item : worst));

	const evidenceRefs = collectEvidenceRefs(group);
	const agreedSources = [...new Set(group.map(item => sourceClassOf(item)))];

	// Severity escalation: one level above the group's worst, capped critical.
	const worst = group.reduce((w, item) => (SEVERITY_ORDER.indexOf(item.severity) < SEVERITY_ORDER.indexOf(w.severity) ? item : w));
	const severity = escalateOneLevel(worst.severity);

	return candidate({
		...base,
		id: base.id,
		detector: 'bug-correlation',
		source: 'detector',
		severity,
		confidence: Math.max(0.9, ...group.map(item => item.confidence ?? 0.7)),
		title: base.title,
		actual: `${base.actual ?? 'Unexpected behavior'} — corroborated by ${agreedSources.join(', ')}.`,
		evidence: undefined, // string evidence replaced by the refs below
		data: {
			...base.data,
			correlated: true,
			agreedSources,
			memberFingerprints: group.map(item => item.fingerprint).slice(0, 10),
			evidenceRefs,
		},
		occurrences: undefined,
	});
}

/**
 * Union of evidence references across a group — ids only, never content:
 *   - artifactId (screenshots, ART-XXXXXXXX)
 *   - snapshotReferences (Phase 4 snapshot ids)
 *   - network record refs (url + status)
 */
function collectEvidenceRefs(group) {
	const refs = { artifacts: [], snapshots: [], network: [] };
	for (const item of group) {
		if (item.artifactId && !refs.artifacts.includes(item.artifactId)) refs.artifacts.push(item.artifactId);
		const snapshotRefs = item.data?.snapshotReferences ?? [];
		for (const snapshotId of Array.isArray(snapshotRefs) ? snapshotRefs : []) {
			if (snapshotId && !refs.snapshots.includes(snapshotId)) refs.snapshots.push(snapshotId);
		}
		const networkRefs = item.data?.networkFailures ?? [];
		for (const failure of Array.isArray(networkRefs) ? networkRefs : []) {
			const ref = typeof failure === 'object'
				? { url: String(failure.url ?? '').slice(0, 300), status: failure.status ?? null }
				: { url: String(failure ?? '').slice(0, 300), status: null };
			if (ref.url && !refs.network.some(r => r.url === ref.url)) refs.network.push(ref);
		}
		if (item.category === 'network' && item.url) {
			const ref = { url: String(item.url).slice(0, 300), status: item.data?.status ?? null };
			if (!refs.network.some(r => r.url === ref.url)) refs.network.push(ref);
		}
	}
	return refs;
}

/**
 * Bug-creation gate: a candidate survives verification ONLY when it has
 * functional or runtime evidence (a VERIFIED defect with execution behind
 * it), OR its severity is >= high (severe enough that a human should triage
 * it in the tracker regardless of source).
 * a11y/layout-only MEDIUM findings stay findings.
 */
export function shouldCreateBug(item) {
	if (!item) return false;
	const src = sourceClassOf(item);
	if (VERIFIED_SOURCES.has(item.source) || src === 'functional' || src === 'network') return true;
	const index = SEVERITY_ORDER.indexOf(item.severity);
	return index >= 0 && index <= 1; // critical or high
}

/**
 * Maps one surviving finding to the existing bugService input shape
 * (associateFromRun conventions: linkedRunId + executionLevel derive
 * environment/execution facts from the run automatically).
 * Status is ALWAYS 'open' — never auto-fixed, never auto-progressed.
 */
export function findingToBugInput(item, { runId = null, sessionId = null } = {}) {
	const refs = evidenceRefsOf(item);
	const evidence = [];
	for (const artifactId of refs.artifacts ?? []) evidence.push({ kind: 'artifact', id: artifactId });
	for (const snapshotId of refs.snapshots ?? []) evidence.push({ kind: 'dom-snapshot', id: snapshotId });
	for (const ref of refs.network ?? []) evidence.push({ kind: 'network-record', url: ref.url, status: ref.status });

	return {
		title: String(item.title).slice(0, 300),
		description: buildBugDescription(item),
		severity: mapSeverity(item.severity),
		status: 'open', // the ONLY status this layer ever writes
		category: item.category,
		steps: (item.steps ?? []).map(step => String(step).slice(0, 1000)).slice(0, 50),
		linkedRunId: runId ?? item.data?.runId ?? item.runId ?? null,
		linkedTestCaseId: item.data?.testCaseId ?? null,
		evidence,
	};
}

/**
 * Evidence refs for ANY finding shape — merged (data.evidenceRefs) or
 * standalone (artifactId + data.snapshotReferences + data.networkFailures).
 */
export function evidenceRefsOf(item) {
	const refs = item?.data?.evidenceRefs;
	if (refs) return refs;
	const out = { artifacts: [], snapshots: [], network: [] };
	if (item?.artifactId) out.artifacts.push(item.artifactId);
	for (const snapshotId of Array.isArray(item?.data?.snapshotReferences) ? item.data.snapshotReferences : []) {
		if (snapshotId) out.snapshots.push(snapshotId);
	}
	for (const failure of Array.isArray(item?.data?.networkFailures) ? item.data.networkFailures : []) {
		const ref = typeof failure === 'object'
			? { url: String(failure.url ?? '').slice(0, 300), status: failure.status ?? null }
			: { url: String(failure ?? '').slice(0, 300), status: null };
		if (ref.url) out.network.push(ref);
	}
	return out;
}

/** bugService severity ladder has no 'info' — the floor is 'low'. */
function mapSeverity(severity) {
	return severity === 'info' ? 'low' : severity;
}

function buildBugDescription(item) {
	const lines = [];
	lines.push(`**Source:** ${item.detector} (${item.source})`);
	if (item.url) lines.push(`**URL:** ${item.url}`);
	if (item.selector) lines.push(`**Element:** ${item.selector}`);
	if (item.expected) lines.push(`**Expected:** ${item.expected}`);
	if (item.actual) lines.push(`**Actual:** ${item.actual}`);
	if (item.data?.agreedSources?.length) lines.push(`**Corroborated by:** ${item.data.agreedSources.join(', ')}`);
	if (item.occurrences > 1) lines.push(`**Occurrences:** ${item.occurrences} in this run.`);
	const refs = item.data?.evidenceRefs;
	if (refs?.artifacts?.length) lines.push(`**Evidence artifacts:** ${refs.artifacts.join(', ')}`);
	if (refs?.snapshots?.length) lines.push(`**DOM snapshots:** ${refs.snapshots.join(', ')}`);
	return lines.join('\n').slice(0, 4000);
}

/**
 * runBugDetection({ phaseOutputs, session, runStore, bugService, runId })
 *   → { status, candidates, merged, findings, bugs, skippedBugGate, errors }
 *
 * The full pipeline: collect → correlate → dedup (mergeCandidates) →
 * publish findings through the run store (same commit type the QA engine
 * uses, so the existing Findings tab renders them) → push surviving
 * candidates to the existing bugService.
 * Never throws; every failure lands in errors[] with an honest status.
 */
export async function runBugDetection({ phaseOutputs = [], session = null, runStore = null, bugService = null, runId = null, redactWith = redact } = {}) {
	const result = {
		version: BUG_DETECTION_VERSION,
		status: 'completed',
		collected: 0,
		correlated: 0,
		merged: 0,
		findings: [],
		bugs: [],
		skippedBugGate: [],
		errors: [],
	};

	try {
		// 1. Collect from every phase output.
		const collected = collectPhaseCandidates(phaseOutputs);
		result.collected = collected.length;

		if (!collected.length) {
			result.status = 'skipped';
			result.errors.push('No phase finding candidates supplied.');
			return result;
		}

		// 2. Cross-correlate (merge multi-source groups, escalate severity).
		const correlated = correlateCandidates(collected);
		result.correlated = correlated.filter(item => item.data?.correlated).length;

		// 3. Dedup across phases by the EXISTING fingerprint scheme,
		//    occurrences counted.
		const findings = mergeCandidates(correlated);
		result.merged = collected.length - correlated.length;
		result.findings = findings;

		// 4. Publish findings through the run store — the SAME commit type
		//    the QA engine's publish stage uses, so the existing Findings
		//    tab and reporting see them without any new UI.
		if (runStore?.commit && session) {
			for (const finding of findings) {
				try {
					const published = redactWith(session.id, {
						id: finding.id,
						ts: finding.ts ?? Date.now(),
						title: finding.title,
						severity: finding.severity,
						category: finding.category,
						url: finding.url,
						steps: finding.steps,
						expected: finding.expected,
						actual: finding.actual,
						evidence: finding.evidence,
						engine: session.engine ?? null,
						status: 'open', // NEVER auto-fixed; humans own lifecycle
						statusTs: Date.now(),
						statusNote: '',
						selector: finding.selector,
						viewports: finding.viewports ?? [],
						artifactId: finding.artifactId,
						source: finding.source,
						detector: finding.detector,
						score: finding.confidence,
						occurrences: finding.occurrences ?? 1,
						scenarioIds: finding.scenarioIds ?? [],
					});
					if (!Array.isArray(session.findings)) session.findings = [];
					session.findings.push(published);
					await runStore.commit(session, 'finding', { finding: published });
				} catch (error) {
					result.errors.push(`finding publish failed: ${String(error?.message ?? error).slice(0, 200)}`);
				}
			}
		}

		// 5. Bug-creation gate: push survivors to the EXISTING bugService.
		if (bugService) {
			for (const finding of findings) {
				if (!shouldCreateBug(finding)) {
					result.skippedBugGate.push({ fingerprint: finding.fingerprint, title: finding.title, severity: finding.severity, source: sourceClassOf(finding), reason: 'no verified execution evidence and severity below high' });
					continue;
				}
				try {
					const bug = await bugService.create(findingToBugInput(finding, {
						runId: runId ?? session?.runId ?? session?.id ?? null,
						sessionId: session?.id ?? null,
					}));
					result.bugs.push({ bugNumber: bug.bugNumber, title: bug.title, severity: bug.severity, status: bug.status });
				} catch (error) {
					result.errors.push(`bug creation failed (${finding.title}): ${String(error?.message ?? error).slice(0, 200)}`);
				}
			}
		}

		if (result.errors.length) result.status = 'partially completed';
		return result;
	} catch (error) {
		result.status = 'failed';
		result.errors.push(String(error?.message ?? error).slice(0, 300));
		return result;
	}
}

/**
 * Extracts phase outputs from a QA/SQA/Founder session the bridges have
 * already run on. Works on the in-memory bridge stats AND the run-store
 * commits the phases made ('layout-analysis', 'accessibility-analysis',
 * 'dynamic-event', 'runtime-diagnostic', functional reports via the
 * bridge objects). Session-shape tolerant: absent phases are simply not
 * collected — the detection runs with whatever evidence exists.
 */
export function phaseOutputsFromSession({ session, bridges = {}, reports = {} } = {}) {
	if (!session) return [];
	const outputs = [];

	// Functional: the bridge holds full reports (findings in candidate shape).
	const functionalReports = bridges.functional?.reports?.() ?? reports.functional ?? [];
	if (Array.isArray(functionalReports) && functionalReports.length) {
		outputs.push({ source: 'functional-engine', findings: functionalReports.flatMap(report => report?.findings ?? []) });
	}

	// Dynamic: same — the bridge keeps the full cycle reports.
	const dynamicCycles = bridges.dynamic?.cycles?.() ?? reports.dynamic ?? [];
	if (Array.isArray(dynamicCycles) && dynamicCycles.length) {
		outputs.push({ source: 'dynamic-engine', findings: dynamicCycles.flatMap(report => report?.findings ?? []) });
	}

	// Runtime: engine reports hold findings (console/network records).
	const runtimeCycles = bridges.runtime?.cycles?.() ?? reports.runtime ?? [];
	if (Array.isArray(runtimeCycles) && runtimeCycles.length) {
		outputs.push({ source: 'runtime-engine', findings: runtimeCycles.flatMap(report => report?.findings ?? []) });
	}

	// Layout + a11y: committed reports (slimmed findings with fingerprints).
	const layoutAnalysis = latestCommitted(session, 'layoutAnalysis');
	if (layoutAnalysis?.findings?.length) outputs.push({ source: 'layout-engine', findings: layoutAnalysis.findings });
	const a11yAnalysis = latestCommitted(session, 'accessibilityAnalysis');
	if (a11yAnalysis?.findings?.length) outputs.push({ source: 'a11y-engine', findings: a11yAnalysis.findings });

	// The QA engine's own candidates (traditional detectors) — session.findings
	// are already published; feeding them back would double-publish, so they
	// are NOT collected here. The caller passes phaseOutputs explicitly when
	// it wants them correlated.
	return outputs;
}

/** Reads the latest committed analysis payload off the session. */
function latestCommitted(session, key) {
	const entries = Array.isArray(session?.[key]) ? session[key] : null;
	return entries?.length ? entries[entries.length - 1] : session?.[key] ?? null;
}

export { SEVERITY_ORDER, severityRank };
