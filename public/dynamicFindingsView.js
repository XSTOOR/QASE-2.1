'use strict';
/**
 * Dynamic DOM & Animation findings view (Phase 09 Stage 3, #23932): workspace
 * card for the QA run view over the Stage 2 REST surface
 * (GET /api/sessions/:id/dynamic-behavior). Read-only, additive to the
 * evidence workspace (pattern of layoutFindingsView / a11yFindingsView).
 *
 * Honest reporting rules (Phase 09 contract):
 *   - renders ONLY real recorded data; no stored cycles → no card at all
 *     (the Stage 2 route answers executed:false — nothing is fabricated)
 *   - findings keep their recorded severity/class/lifecycle, never promoted
 *   - summary stats come from the unified report's summary block (13 stats)
 *
 * Summary stats block (Phase 09 prompt, reporting section):
 *   total tests, completed/failed/skipped cycles, total DOM changes, events,
 *   delayed rendering events, loading failures, animation failures,
 *   SPA navigations, layout shift entries, layout stability samples,
 *   skeleton screens, lazy candidates, components detected, findings.
 */
import { screenshotFigure } from './screenshotEvidenceView.js';

/** The summary stat lines shown in the card's stats block, in prompt order. */
const SUMMARY_STATS = Object.freeze([
	['totalTests', 'total tests'],
	['completedCycles', 'completed cycles'],
	['failedCycles', 'failed cycles'],
	['skippedCycles', 'skipped cycles'],
	['totalDomChanges', 'total DOM changes'],
	['totalEvents', 'total events'],
	['delayedRenderingEvents', 'delayed rendering events'],
	['loadingFailures', 'loading failures'],
	['animationFailures', 'animation failures'],
	['spaNavigations', 'SPA navigations'],
	['layoutShiftEntries', 'layout shift entries'],
	['layoutStabilitySamples', 'layout stability samples'],
	['skeletonScreens', 'skeleton screens'],
	['lazyCandidates', 'lazy-loading candidates'],
	['componentsDetected', 'components detected'],
	['findings', 'findings'],
]);

/** Human labels for the 15-category dynamic classification vocabulary. */
const CLASS_LABELS = Object.freeze({
	'Expected Dynamic Change': 'Expected change',
	'Unexpected DOM Change': 'Unexpected DOM change',
	'Animation Defect': 'Animation defect',
	'Rendering Defect': 'Rendering defect',
	'Performance Observation': 'Performance observation',
	'Informational': 'Informational',
	'Inconclusive': 'Inconclusive',
	'Unexpected Element Disappearance': 'Unexpected disappearance',
	'Animation Timeout': 'Animation timeout',
	'UI Stability Timeout': 'UI stability timeout',
	'Stuck Loading Indicator': 'Stuck loading indicator',
	'Incomplete Dynamic Content': 'Incomplete dynamic content',
	'Requires Verification': 'Requires verification',
	'Unsupported/Not Tested': 'Unsupported / not tested',
});

export function dynamicClassLabel(name) {
	return CLASS_LABELS[name] ?? name ?? 'Dynamic';
}

/** The 13 prompt summary stats as display lines (only non-zero ones). */
export function dynamicSummaryLines(report) {
	const lines = [];
	const summary = report?.summary ?? {};
	for (const [key, label] of SUMMARY_STATS) {
		const value = summary[key];
		if (Number.isFinite(value) && value > 0) lines.push(`${value} ${label}`);
	}
	return lines;
}

/** One line per finding: severity · class · lifecycle · title (+occurrences). */
export function dynamicFindingLines(finding) {
	const lines = [];
	const parts = [
		`severity: ${finding.severity ?? 'unrecorded'}`,
		dynamicClassLabel(finding.classification ?? finding.class ?? finding.category),
	];
	const lifecycle = finding.findingLifecycle ?? finding.lifecycle ?? finding.status;
	if (lifecycle) parts.push(`lifecycle: ${lifecycle}`);
	if (finding.title) parts.push(finding.title);
	lines.push(parts.join(' · '));
	if (finding.occurrences > 1) lines.push(`occurrences: ${finding.occurrences}`);
	if (finding.reason) lines.push(String(finding.reason).slice(0, 200));
	if (finding.details?.pageUrl) lines.push(`page: ${String(finding.details.pageUrl).slice(0, 120)}`);
	return lines;
}

/**
 * Renders the dynamic findings card into the QA evidence workspace.
 * Returns undefined (renders nothing) when there is no dynamic report —
 * purely additive to the existing workspace.
 *
 * @param {Element} card - the card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {object|null} data - { report } from the Stage 2 REST route
 * @param {object} [context] - { sessionId } for artifact URLs
 */
export function appendDynamicCard(card, create, data, { sessionId = null } = {}) {
	const report = data?.report;
	if (!report || !report.summary) return undefined;
	card.append(create('h3', '', 'Dynamic DOM & animation findings'));

	// Summary stats block.
	const statsEntry = create('div', 'qe-finding');
	const statsLines = dynamicSummaryLines(report);
	statsEntry.append(create('p', '', statsLines.length ? statsLines.join(' · ') : 'No recorded dynamic activity.'));
	if (report.overallStatus) statsEntry.append(create('p', '', `analysis ${report.overallStatus}`));
	card.append(statsEntry);

	// Class breakdown (15-category taxonomy counts, only non-zero).
	const classEntries = Object.entries(report.classCounts ?? {}).filter(([, count]) => count > 0);
	if (classEntries.length) {
		const classBlock = create('div', 'qe-finding');
		classBlock.append(create('p', '', 'Classifications: ' + classEntries.map(([name, count]) => `${count} ${dynamicClassLabel(name)}`).join(', ')));
		card.append(classBlock);
	}

	// Findings with severity/class/lifecycle lines.
	const findings = Array.isArray(report.findings) ? report.findings : [];
	if (findings.length) {
		const findingList = create('ul', 'qe-list');
		for (const finding of findings.slice(0, 50)) {
			const item = create('li', 'qe-phase');
			for (const line of dynamicFindingLines(finding)) item.append(create('span', '', line));
			// Inline real screenshot when the finding stored an artifact ref.
			const artifactId = finding.details?.evidenceRef ?? finding.evidenceRef ?? finding.artifactId;
			if (sessionId && artifactId) {
				const figure = screenshotFigure({ sessionId, shots: [{ artifactId, label: finding.title ?? 'dynamic finding' }], create, altBase: `Dynamic evidence: ${finding.title ?? 'finding'}` });
				if (figure) item.append(figure);
			}
			findingList.append(item);
		}
		card.append(findingList);
	}
	return card;
}
