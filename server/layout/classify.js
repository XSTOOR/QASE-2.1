/**
 * Layout finding classification (Phase 5, #22113).
 *
 * Mirrors the functional/dynamic classification convention: a five-way
 * verdict per rule output, only VERIFIED defects enter the bug pipeline.
 * Everything else is preserved in the layout report for manual review.
 *
 *   Verified Defect    — geometry + hit-test/style evidence both confirm.
 *   Potential Defect   — measurements suggest a problem; needs validation.
 *   Expected Behavior  — matched an intentional-layout pattern (whitelist).
 *   Informational      — useful observation, no defect claimed.
 *   Inconclusive       — insufficient evidence (no baseline, ambiguous).
 */
export const LAYOUT_CLASS = Object.freeze({
	VERIFIED_DEFECT: 'Verified Layout Defect',
	POTENTIAL_DEFECT: 'Potential Layout Defect',
	EXPECTED_BEHAVIOR: 'Expected Behavior',
	INFORMATIONAL: 'Informational',
	INCONCLUSIVE: 'Inconclusive',
});

export const LAYOUT_SEVERITY = Object.freeze(['Critical', 'High', 'Medium', 'Low']);
export const LAYOUT_PRIORITY = Object.freeze(['urgent', 'high', 'normal', 'low']);

/**
 * Phase 06 §13 — the full seven-status detection lifecycle vocabulary. The
 * engine's LAYOUT_CLASS remains the internal truth; these statuses are the
 * review-facing lifecycle labels that QA engineers triage by:
 *
 *   Detected            — a rule fired; nothing more is known yet.
 *   Potential Issue     — measurements suggest a problem; needs validation.
 *   Requires Verification — reproducible evidence exists; human sign-off pending.
 *   Verified Defect     — reproducible evidence + approved requirement/baseline.
 *   False Positive      — human review rejected the finding.
 *   Expected Behavior   — matched an intentional layout pattern (whitelist).
 *   Not Reproducible    — could not be reproduced on re-run.
 *
 * The mapping is one-directional and honest: human-review outcomes (False
 * Positive, Not Reproducible) are only ever set by review, never invented by
 * the engine.
 */
export const LAYOUT_DETECTION_STATUS = Object.freeze([
	'Detected',
	'Potential Issue',
	'Requires Verification',
	'Verified Defect',
	'False Positive',
	'Expected Behavior',
	'Not Reproducible',
]);

const CLASS_TO_STATUS = Object.freeze({
	[LAYOUT_CLASS.VERIFIED_DEFECT]: 'Verified Defect',
	[LAYOUT_CLASS.POTENTIAL_DEFECT]: 'Potential Issue',
	[LAYOUT_CLASS.EXPECTED_BEHAVIOR]: 'Expected Behavior',
	[LAYOUT_CLASS.INFORMATIONAL]: 'Detected',
	[LAYOUT_CLASS.INCONCLUSIVE]: 'Requires Verification',
});

/**
 * Maps a classification (or any finding carrying `classification.class` /
 * `class`) to its Phase 06 detection status. Verified Defect additionally
 * requires confirmatory evidence (hitTest/geometry/baseline) — the same gate
 * classifyLayoutFinding applies — so the status can never claim more than the
 * evidence supports. Unknown inputs degrade honestly to 'Potential Issue'.
 * Human-review statuses pass through unchanged when already assigned.
 */
export function detectionStatusFor(finding) {
	const existing = finding?.detectionStatus;
	if (LAYOUT_DETECTION_STATUS.includes(existing)) return existing;
	const classification = finding?.classification?.class ?? finding?.class ?? LAYOUT_CLASS.POTENTIAL_DEFECT;
	if (LAYOUT_DETECTION_STATUS.includes(classification)) return classification; // already a status
	const mapped = CLASS_TO_STATUS[classification];
	if (!mapped) return 'Potential Issue';
	if (mapped === 'Verified Defect') {
		const evidence = finding?.evidence ?? finding?.classification?.evidence ?? {};
		const confirmed = evidence.hitTest || evidence.geometry || evidence.baseline;
		if (!confirmed) return 'Potential Issue';
	}
	return mapped;
}

const SEVERITY_TO_PRIORITY = Object.freeze({
	Critical: 'urgent',
	High: 'high',
	Medium: 'normal',
	Low: 'low',
});

/**
 * Classifies one rule finding. A rule finding carries `rule`, severity and
 * (optionally) `evidence` hints produced by the rule layer:
 *   evidence.hitTest   — elementFromPoint verified the coverage/overlap
 *   evidence.geometry  — rect intersection measured (overlap)
 *   evidence.baseline  — an approved baseline was matched (CSS consistency)
 *   evidence.ambiguous — hit-test or measurement is ambiguous
 *   evidence.intent    — matched an intentional pattern (whitelist)
 *
 * Rules emit a suggested `class`; this layer can only DOWNGRADE claims, never
 * upgrade: a rule claiming Verified without confirmatory evidence is kept at
 * Potential (never fabricate confidence).
 */
export function classifyLayoutFinding(finding) {
	const suggested = finding?.class ?? LAYOUT_CLASS.POTENTIAL_DEFECT;
	const evidence = finding?.evidence ?? {};

	if (evidence.intent) return { class: LAYOUT_CLASS.EXPECTED_BEHAVIOR, severity: null, reason: 'Matched an intentional layout pattern (overlay/truncation/scroll intent).' };

	if (suggested === LAYOUT_CLASS.VERIFIED_DEFECT) {
		const confirmed = evidence.hitTest || evidence.geometry || evidence.baseline;
		if (!confirmed) {
			return { class: LAYOUT_CLASS.POTENTIAL_DEFECT, severity: finding.severity ?? 'Low', reason: 'Rule claimed a defect but produced no confirmatory measurement — kept as potential.' };
		}
		return { class: LAYOUT_CLASS.VERIFIED_DEFECT, severity: severityFor(finding), reason: 'Confirmed by rendered geometry and/or hit-test evidence.' };
	}
	if (suggested === LAYOUT_CLASS.POTENTIAL_DEFECT) {
		return { class: LAYOUT_CLASS.POTENTIAL_DEFECT, severity: finding.severity ?? 'Low', reason: evidence.ambiguous ? 'Measurement is ambiguous; needs manual validation.' : 'Measurements suggest a problem that needs validation.' };
	}
	if (suggested === LAYOUT_CLASS.INFORMATIONAL) {
		return { class: LAYOUT_CLASS.INFORMATIONAL, severity: null, reason: 'Observation without a defect claim.' };
	}
	if (suggested === LAYOUT_CLASS.INCONCLUSIVE) {
		return { class: LAYOUT_CLASS.INCONCLUSIVE, severity: null, reason: 'Insufficient evidence to determine whether the layout is wrong.' };
	}
	if (suggested === LAYOUT_CLASS.EXPECTED_BEHAVIOR) {
		return { class: LAYOUT_CLASS.EXPECTED_BEHAVIOR, severity: null, reason: 'Behavior is consistent with intentional design.' };
	}
	return { class: LAYOUT_CLASS.POTENTIAL_DEFECT, severity: finding?.severity ?? 'Low', reason: 'Unknown suggestion; defaulted to potential.' };
}

/**
 * Impact-based severity (never size-of-difference based). Verified layout
 * defects only; potential findings keep rule severity as a hint.
 */
function severityFor(finding) {
	const rule = finding?.rule ?? '';
	const severity = finding?.severity ?? 'Low';
	// Impact escalation: a defect on an essential interactive control with
	// blocked interaction is worse than a visual inconsistency.
	if (finding?.impact === 'blocked-interaction' || rule === 'covered-interactive' && finding?.evidence?.hitTest) {
		return severity === 'Critical' ? 'Critical' : severity === 'High' ? 'High' : 'High';
	}
	const rank = LAYOUT_SEVERITY.indexOf(severity);
	return rank === -1 ? 'Low' : LAYOUT_SEVERITY[rank];
}

export function priorityFor(classification) {
	if (classification?.class !== LAYOUT_CLASS.VERIFIED_DEFECT) return 'low';
	return SEVERITY_TO_PRIORITY[classification.severity] ?? 'normal';
}

/** Reproduction steps recorded on every candidate. */
export function reproductionSteps(finding) {
	const where = finding?.elements?.length
		? `Element ${finding.elements.map(e => describe(e)).join(' and ')}`
		: 'The page';
	return [
		`Open ${finding?.url ? new URL(finding.url, 'http://placeholder.invalid').pathname : 'the page'}${finding?.viewport ? ` at viewport ${finding.viewport}` : ''}`,
		`${where} — ${String(finding?.actual ?? finding?.title ?? 'inspect the layout')}`.slice(0, 400),
	];
}

function describe(record) {
	const id = record?.id ? `#${record.id}` : '';
	const cls = Array.isArray(record?.classes) && record.classes.length ? `.${record.classes[0]}` : '';
	return `${record?.tag ?? 'element'}${id}${cls}`;
}
