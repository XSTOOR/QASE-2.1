/**
 * Accessibility Analysis Engine (Phase 07.D): workspace card for the QA run
 * view — accessibility scan + finding summary over the Phase 07 REST surface
 * (GET /api/sessions/:id/a11y-analysis). Read-only, additive to the
 * evidence workspace (pattern of domSnapshotView / layoutFindingsView).
 *
 * Honest-reporting rules (Phase 07 contract):
 *   - every finding shows its classification + severity VERBATIM; the spec
 *     display aliases (Automatically Detected Violation etc.) are added as
 *     labels only, never replacing the stored values
 *   - "no WCAG conformance claim" disclaimer on the card — scans report
 *     coverage, never conformance
 *   - Manual Review Required / Potential findings are shown as their
 *     classification, never promoted to confirmed defects
	 *   - no scans → "No accessibility scans were stored" state, nothing
 *     fabricated
 */
import { screenshotFigure } from './screenshotEvidenceView.js';

/** Spec display labels (classification + severity), display-only aliases. */
const SPEC_CLASSIFICATION_LABELS = Object.freeze({
	verified_violation: 'Automatically Detected Violation',
	potential_violation: 'Potential Accessibility Issue',
	best_practice: 'Accessibility Recommendation',
	informational: 'Informational',
	inconclusive: 'Manual Review Required',
});

const SPEC_SEVERITY_LABELS = Object.freeze({
	critical: 'Critical',
	high: 'Serious',
	medium: 'Moderate',
	low: 'Minor',
});

export function specClassificationLabel(classification) {
	return SPEC_CLASSIFICATION_LABELS[classification] ?? classification ?? 'Unknown';
}

export function specSeverityLabel(severity) {
	return SPEC_SEVERITY_LABELS[severity] ?? severity ?? 'Unknown';
}

/** One line per finding: rule · classification · severity · WCAG. */
export function a11yFindingSummaryLines(finding) {
	const lines = [];
	const wcag = Array.isArray(finding?.wcag) && finding.wcag.length
		? finding.wcag.map(c => `WCAG ${c.version ?? '?'} ${c.sc ?? '?'}${c.level ? ` (${c.level})` : ''}`).join(', ')
		: null;
	const parts = [
		finding?.rule ?? 'a11y rule',
		specClassificationLabel(finding?.classification),
		`severity: ${specSeverityLabel(finding?.severity)}`,
	];
	if (wcag) parts.push(wcag);
	lines.push(parts.join(' · '));
	if (finding?.element?.selector) lines.push(`element: ${String(finding.element.selector).slice(0, 160)}`);
	if (finding?.evidence) lines.push(String(finding.evidence).slice(0, 200));
	return lines;
}

/** Summary lines for one scan: status, axe version, counts, comparison. */
export function a11yScanSummaryLines(scan) {
	const lines = [];
	lines.push(`scan ${scan?.scanStatus ?? 'unknown'}`);
	if (scan?.axeVersion) lines.push(`axe-core ${scan.axeVersion}${Array.isArray(scan.ruleTags) && scan.ruleTags.length ? ` (${scan.ruleTags.join(', ')})` : ''}`);
	const counts = scan?.counts ?? {};
	const parts = [];
	for (const [key, label] of [
		['findings', 'findings'],
		['domRecords', 'DOM records'],
		['axTreeNodes', 'AX tree nodes'],
		['ariaSnapshotNodes', 'aria snapshot nodes'],
	]) {
		const value = Number(counts[key]);
		if (Number.isFinite(value) && value > 0) parts.push(`${value} ${label}`);
	}
	if (parts.length) lines.push(parts.join(', '));
	const comparison = scan?.comparison ?? {};
	if (comparison && (comparison.firstSeen || comparison.duplicates)) {
		lines.push(`comparison: ${comparison.firstSeen ?? 0} first seen / ${comparison.duplicates ?? 0} repeated`);
	}
	if (scan?.pageUrl) lines.push(`page: ${String(scan.pageUrl).slice(0, 100)}`);
	return lines;
}

/**
 * Renders the accessibility analysis card into the QA evidence workspace.
 * Returns undefined (renders nothing) when there is no scan data —
 * purely additive to the existing workspace.
 *
 * #23142: findings that carry a screenshotArtifactId render their REAL
 * screenshot thumbnail inline, reusing the shared screenshot evidence
 * module. Findings without one stay exactly as before.
 *
 * @param {Element} card - the card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {object|null} data - { scans } from the REST route
 * @param {object} [context] - { sessionId } for artifact URLs
 */
export function appendA11yCard(card, create, data, { sessionId = null } = {}) {
	const scans = data?.scans ?? [];
	if (!Array.isArray(scans) || !scans.length) return undefined;
	card.append(create('h3', '', 'Accessibility analysis'));
	// The no-conformance disclaimer rides every card (spec rule 16).
	card.append(create('p', 'qe-note', 'Scan coverage report — not a WCAG conformance claim.'));
	for (const scan of scans.slice(0, 10)) {
		const entry = create('div', 'qe-finding');
		for (const line of a11yScanSummaryLines(scan)) {
			entry.append(create('p', '', line));
		}
		const findings = Array.isArray(scan.findings) ? scan.findings : [];
		if (findings.length) {
			const list = create('ul', 'qe-list');
			for (const finding of findings.slice(0, 50)) {
				const item = create('li', 'qe-phase');
				for (const line of a11yFindingSummaryLines(finding)) item.append(create('span', '', line));
				// #23142: inline real screenshot for findings that stored one.
				if (sessionId && (finding.screenshotArtifactId ?? finding.artifactId)) {
					const figure = screenshotFigure({ sessionId, shots: [{ artifactId: finding.screenshotArtifactId ?? finding.artifactId, label: finding.rule }], create, altBase: `Accessibility screenshot: ${finding.rule ?? 'finding'}` });
					if (figure) item.append(figure);
				}
				list.append(item);
			}
			entry.append(list);
		} else {
			entry.append(create('p', '', 'No findings recorded for this scan.'));
		}
		card.append(entry);
	}
	return card;
}
