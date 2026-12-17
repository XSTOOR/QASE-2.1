/**
 * Prompt A O4 (#23624): orchestrated cross-module finding correlation stage.
 *
 * Runs at orchestrator finish() — ONE invocation point that composes the
 * EXISTING correlation layers (never reimplements them):
 *
 *   1. Module-level: domIntelligence/bugDetection.js
 *      collectPhaseCandidates + correlateCandidates — groups candidates
 *      pointing at the same element across ≥3 distinct source classes into
 *      one merged finding (severity escalation + evidence union); below the
 *      threshold everything passes through untouched.
 *   2. Engine cross-correlation: qa/correlation.js correlate — links QA
 *      findings with observed signals (network / dom_snapshot / console)
 *      within a time window, attaching evidenceRefs + root-cause hints
 *      (marked 'not verified' — POSSIBLE, never confirmed).
 *   3. Safari workflow correlation: safari/defect/safariWorkflowCorrelation.js
 *      correlateWorkflowSymptoms — groups session findings into
 *      workflow records anchored on a verified functional defect.
 *
 * Rules (Prompt A §12):
 *   - Original findings are ALWAYS preserved (the layers are additive;
 *     this stage never merges rows itself — it collects the layers' outputs).
 *   - Confirmed vs possible is distinguished:
 *     * module-level merged groups (≥3 sources) = CONFIRMED correlation
 *     * engine root-cause hints = POSSIBLE ('not verified' by design)
 *     * workflow records = CONFIRMED only when anchored on a verified
 *       functional defect (the layer's own rule)
 *   - Single-module runs produce NO cross-module correlation (honest).
 *   - No fabricated links: memberIds/evidenceRefs come from the layers.
 */
import { collectPhaseCandidates, correlateCandidates } from '../bugDetection.js';
import { correlate as correlateEngineFindings } from '../../qa/correlation.js';
import { correlateWorkflowSymptoms } from '../../safari/defect/safariWorkflowCorrelation.js';

export const ORCHESTRATED_CORRELATION_VERSION = '1.0.0';

/**
 * @param {object} input
 * @param {Array}  input.phaseOutputs   — per-module outputs: [{ source, findings: [...] }]
 * @param {Array}  input.engineFindings — QA engine findings ({id, ts, selector, element…})
 * @param {Array}  input.signals        — observed signals ({id, type: 'network'|'dom_snapshot'|'console', ts, …})
 * @param {Array}  input.sessionFindings — findings carrying workflow key fields (category/reproSteps…)
 * @param {object} [input.options]      — { runId, windowMs }
 */
export function runOrchestratedCorrelation({ phaseOutputs = [], engineFindings = [], signals = [], sessionFindings = [], options = {} } = {}) {
	const layerResults = [];

	// Layer 1 — module-level candidate correlation (existing logic).
	const candidates = collectPhaseCandidates(phaseOutputs);
	const distinctSources = new Set(candidates.map(c => c.source ?? c.detector ?? 'unknown'));
	let mergedCandidates = candidates;
	if (candidates.length && distinctSources.size > 1) {
		mergedCandidates = correlateCandidates(candidates);
	}
	// A merged group collapses N members into 1 result: each group with
	// N members contributes N-1 merged (confirmed) relationships. Candidates
	// that pass through untouched contribute 0.
	const mergedCount = Math.max(0, candidates.length - mergedCandidates.length);
	layerResults.push({
		layer: 'module-level',
		service: 'domIntelligence/bugDetection.correlateCandidates',
		confirmed: mergedCount, // merged-group member relationships = confirmed cross-source correlation
		possible: 0,
		originalPreserved: candidates.length,
		ran: candidates.length > 0,
	});

	// Layer 2 — engine cross-correlation (existing logic). Mutates nothing:
	// returns a Map findingId → { evidenceRefs, correlation } that callers
	// attach. Root-cause hints are explicitly 'not verified' → possible.
	const engineCorrelation = correlateEngineFindings({ findings: engineFindings, signals, windowMs: options.windowMs });
	layerResults.push({
		layer: 'engine-cross',
		service: 'qa/correlation.correlate',
		confirmed: 0,
		possible: engineCorrelation.size,
		originalPreserved: engineFindings.length,
		ran: engineFindings.length > 0 && signals.length > 0,
	});

	// Layer 3 — Safari workflow correlation (existing logic, additive
	// finding.correlation.workflow fields). Requires findings with workflow
	// keys; absent input → no-op (honest).
	const workflow = correlateWorkflowSymptoms(sessionFindings, { runId: options.runId ?? null });
	layerResults.push({
		layer: 'workflow',
		service: 'safari/defect/safariWorkflowCorrelation.correlateWorkflowSymptoms',
		confirmed: workflow.workflows?.length ?? 0, // anchored on verified defects
		possible: 0,
		originalPreserved: sessionFindings.length,
		ran: sessionFindings.length > 0,
	});

	return {
		version: ORCHESTRATED_CORRELATION_VERSION,
		layers: layerResults,
		summary: {
			confirmedRelationships: layerResults.reduce((n, l) => n + l.confirmed, 0),
			possibleCorrelations: layerResults.reduce((n, l) => n + l.possible, 0),
			crossModule: distinctSources.size > 1,
			discussion: distinctSources.size > 1
				? `Findings from ${distinctSources.size} module sources were correlated.`
				: candidates.length ? 'Single module source — no cross-module correlation attempted (honest).' : 'No module findings to correlate.',
		},
	};
}
