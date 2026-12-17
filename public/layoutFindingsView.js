'use strict';
/**
 * CSS & Layout Analysis Engine (Phase 06.7): workspace card for the QA run
 * view — layout findings summary over the Phase 06 REST surface
 * (GET /api/sessions/:id/layout-analysis). Read-only, additive to the
 * evidence workspace (pattern of domSnapshotView).
 *
 * Honest reporting rules (Phase 06 contract):
 *   - every record shows its detection status (7-status taxonomy), never
 *     promoted to a defect without its status
 *   - Potential Issue blocks without an approved visual baseline are shown
 *     as potential, not confirmed
 *   - no data → "No layout analysis was stored" state, nothing fabricated
 */
import { screenshotFigure } from './screenshotEvidenceView.js';

/** Human labels for the 14 spec §3 categories carried on records. */
const CATEGORY_LABELS = Object.freeze({
	'Element Overlap': 'Element overlap',
	'Text Overflow': 'Text overflow',
	'Content Clipping': 'Content clipping',
	'Viewport Overflow': 'Viewport overflow',
	'Container Overflow': 'Container overflow',
	'Incorrect Positioning': 'Positioning',
	'Incorrect Dimensions': 'Dimensions',
	'Visibility Issue': 'Visibility',
	'Responsive Layout Issue': 'Responsive',
	'Alignment Issue': 'Alignment',
	'Spacing Issue': 'Spacing',
	'CSS Inconsistency': 'CSS inconsistency',
	'Stacking Issue': 'Stacking',
	'Scroll Behavior Issue': 'Scroll behavior',
	'Sticky/Fixed Issue': 'Sticky/fixed',
	'Visual Difference': 'Visual difference',
	'Potential Issue': 'Potential issue',
});

export function layoutCategoryLabel(category) {
	return CATEGORY_LABELS[category] ?? category ?? 'Layout';
}

/** One line per record: rule · category · status · severity. */
export function layoutRecordSummaryLines(record) {
	const lines = [];
	const status = record.detectionStatus ?? record.status ?? 'Detected';
	const parts = [
		record.rule ?? 'layout rule',
		layoutCategoryLabel(record.specCategory ?? record.category),
		`status: ${status}`,
	];
	if (record.severity) parts.push(`severity: ${record.severity}`);
	if (record.title) parts.push(record.title);
	lines.push(parts.join(' · '));
	if (record.actual) lines.push(String(record.actual).slice(0, 200));
	return lines;
}

/** Summary lines for one analysis block: status, counts, capabilities. */
export function layoutAnalysisSummaryLines(block) {
	const lines = [];
	const status = block?.status ?? 'unknown';
	lines.push(`analysis ${status}`);
	const summary = block?.summary ?? {};
	const countParts = [];
	for (const [key, label] of [
		['elements', 'elements analyzed'],
		['defects', 'defects'],
		['findings', 'findings'],
		['records', 'records'],
		['stackingContexts', 'stacking contexts'],
		['properties', 'properties'],
	]) {
		const value = Number(summary[key] ?? (key === 'records' ? block?.records?.length : undefined));
		if (Number.isFinite(value) && value > 0) countParts.push(`${value} ${label}`);
	}
	if (countParts.length) lines.push(countParts.join(', '));
	if (Array.isArray(block?.viewports) && block.viewports.length) {
		lines.push(`viewports: ${block.viewports.map(v => v.name ?? `${v.width}x${v.height}`).join(', ')}`);
	}
	if (block?.visual?.status) {
		const visual = block.visual;
		const visualLine = [`visual comparison: ${visual.status}`];
		if (visual.diffPixels != null) visualLine.push(`${visual.diffPixels} px differ`);
		if (visual.reason) visualLine.push(String(visual.reason).slice(0, 120));
		lines.push(visualLine.join(' · '));
	}
	if (block?.url) lines.push(`page: ${String(block.url).slice(0, 100)}`);
	return lines;
}

/**
 * Renders the layout analysis card into the QA evidence workspace.
 * Returns undefined (renders nothing) when there is no analysis data —
 * purely additive to the existing workspace.
 *
 * #23142: records that carry an artifactId render their REAL screenshot
 * thumbnail inline (left info / right thumbnail), reusing the shared
 * screenshot evidence module. Records without one stay exactly as before.
 *
 * @param {Element} card - the card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {object|null} data - { analyses } from the REST route
 * @param {object} [context] - { sessionId } for artifact URLs
 */
export function appendLayoutCard(card, create, data, { sessionId = null } = {}) {
	const analyses = data?.analyses ?? [];
	if (!Array.isArray(analyses) || !analyses.length) return undefined;
	card.append(create('h3', '', 'CSS & layout analysis'));
	for (const block of analyses.slice(0, 10)) {
		const entry = create('div', 'qe-finding');
		for (const line of layoutAnalysisSummaryLines(block)) {
			entry.append(create('p', '', line));
		}
		const records = Array.isArray(block.records) ? block.records : [];
		if (records.length) {
			const recordList = create('ul', 'qe-list');
			for (const record of records.slice(0, 50)) {
				const item = create('li', 'qe-phase');
				for (const line of layoutRecordSummaryLines(record)) item.append(create('span', '', line));
				// #23142: inline real screenshot for records that stored one.
				if (sessionId && record.artifactId) {
					const figure = screenshotFigure({ sessionId, shots: [{ artifactId: record.artifactId, label: record.rule ?? record.title }], create, altBase: `Layout screenshot: ${record.rule ?? 'record'}` });
					if (figure) item.append(figure);
				}
				recordList.append(item);
			}
			entry.append(recordList);
		}
		card.append(entry);
	}
	return card;
}
