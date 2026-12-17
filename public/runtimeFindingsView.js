'use strict';
/**
 * Safari Network & Runtime diagnostics view (Phase 10 Stage 3, #23962):
 * workspace card for the QA run view over the Stage 3 REST surface
 * (GET /api/sessions/:id/runtime-diagnostics). Read-only, additive to the
 * evidence workspace (pattern of dynamicFindingsView.js / layoutFindingsView.js).
 *
 * Honest reporting rules (Phase 10 contract):
 *   - renders ONLY real recorded diagnostics; no cycles → no card at all
 *   - severity/class/kind kept verbatim, never promoted
 *   - summary counts come from the §9.1 report summary
 *   - monitoring coverage shows attached/drained + limitations honestly
 */
import { screenshotFigure } from './screenshotEvidenceView.js';

/** Summary stat lines for the card's stats block (Phase 10 prompt §9.1). */
const SUMMARY_STATS = Object.freeze([
	['cycles', 'runtime cycles'],
	['records', 'diagnostic records'],
	['successful', 'successful responses'],
	['http4xx', 'HTTP 4xx responses'],
	['http5xx', 'HTTP 5xx responses'],
	['failedRequests', 'failed requests'],
	['aborted', 'aborted requests'],
	['runtimeErrors', 'JavaScript runtime errors'],
	['promiseRejections', 'unhandled promise rejections'],
	['cors', 'CORS observations'],
	['mixedContent', 'mixed-content observations'],
	['slowApi', 'slow API requests'],
]);

export function runtimeSummaryLines(data) {
	const summary = data?.summary;
	if (!summary) return [];
	const lines = [];
	for (const [key, label] of SUMMARY_STATS) {
		const value = summary[key];
		if (Number.isFinite(value) && value > 0) lines.push(`${value} ${label}`);
	}
	return lines;
}

/** Monitor coverage lines: attached/drained/limitations, honest. */
export function runtimeMonitorLines(data) {
	const monitor = data?.monitor;
	if (!monitor) return [];
	const lines = [];
	lines.push(`monitor ${monitor.attached ? 'attached' : 'not attached'}`);
	if (monitor.drained) lines.push('events drained');
	if (monitor.coverage?.requests?.aggregate) lines.push(`request coverage: ${monitor.coverage.requests.aggregate}`);
	for (const limitation of (monitor.limitations ?? []).slice(0, 3)) lines.push(`limitation: ${String(limitation).slice(0, 120)}`);
	return lines;
}

/** One line per diagnostic: class · severity · status/text (+page URL). */
export function runtimeDiagnosticLines(record) {
	const lines = [];
	const head = [
		record.diagnosticClass ?? record.kind ?? 'diagnostic',
		record.severity ?? 'unrecorded severity',
	];
	if (record.httpStatus != null) head.push(`HTTP ${record.httpStatus}`);
	lines.push(head.join(' · '));
	if (record.text) lines.push(String(record.text).slice(0, 200));
	if (record.resourceType) lines.push(`resource: ${record.resourceType}`);
	if (record.pageUrl) lines.push(`page: ${String(record.pageUrl).slice(0, 120)}`);
	return lines;
}

/**
 * Renders the runtime diagnostics card into the QA evidence workspace.
 * Returns undefined (renders nothing) when there is no diagnostic data —
 * purely additive to the existing workspace.
 *
 * @param {Element} card - the card root to fill
 * @param {Function} create - (tag, className, text) element factory
 * @param {object|null} data - the runtime-diagnostics route body
 * @param {object} [context] - { sessionId } for artifact URLs
 */
export function appendRuntimeCard(card, create, data, { sessionId = null } = {}) {
	const diagnostics = Array.isArray(data?.diagnostics) ? data.diagnostics : [];
	if (!data?.executed || !diagnostics.length) return undefined;
	card.append(create('h3', '', 'Network & runtime diagnostics'));

	// Summary stats block (§9.1 counts).
	const statsEntry = create('div', 'qe-finding');
	const statsLines = runtimeSummaryLines(data);
	statsEntry.append(create('p', '', statsLines.length ? statsLines.join(' · ') : 'Diagnostics recorded without summary counts.'));
	card.append(statsEntry);

	// Monitor coverage (attached/drained/limitations — honest).
	const monitorLines = runtimeMonitorLines(data);
	if (monitorLines.length) {
		const monitorBlock = create('div', 'qe-finding');
		for (const line of monitorLines) monitorBlock.append(create('p', '', line));
		card.append(monitorBlock);
	}

	// Per-record lines, bounded.
	const list = create('ul', 'qe-list');
	for (const record of diagnostics.slice(0, 100)) {
		const item = create('li', 'qe-phase');
		for (const line of runtimeDiagnosticLines(record)) item.append(create('span', '', line));
		const artifactId = record.details?.evidenceRef ?? record.details?.artifactId;
		if (sessionId && artifactId) {
			const figure = screenshotFigure({ sessionId, shots: [{ artifactId, label: record.text ?? 'runtime diagnostic' }], create, altBase: `Runtime evidence: ${record.diagnosticClass ?? 'diagnostic'}` });
			if (figure) item.append(figure);
		}
		list.append(item);
	}
	card.append(list);
	return card;
}
