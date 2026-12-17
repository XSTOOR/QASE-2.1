/**
 * UIC-13 (#24555) — Cross-Page UI Consistency report section.
 *
 * Follows the canonical domIntelligence/reporting.js section-module trio
 * pattern: a JSON block (for the API evidence surface), a Markdown section
 * (for the downloaded report.md), and an escaped HTML section (for the PDF
 * pipeline). All three render ONLY when this run actually executed UIC
 * cycles — a run without session.domIntelPhaseReports.uiConsistency produces
 * a byte-identical report.
 *
 * Every value comes from the real cycle records stashed by the runner
 * (runUiConsistencyCycle): steps with {id, status, note}, subcategories with
 * {id, status, note}, summary counts, and finding candidates that were
 * published through the standard findings funnel. Nothing is simulated; a
 * subcategory the cycle marked 'planned' (cross-browser under the fan-out)
 * or 'skipped' is reported as exactly that, never as passed.
 *
 * Sensitive data: findings pass through the shared redaction pipeline before
 * persistence (engine addCandidates → redact); this module only re-renders
 * stored text defensively (bounded, tag-stripped).
 */
import { UI_CONSISTENCY_SUBCATEGORIES } from '../../../public/uiConsistencyScope.js';

const STATUS_ICON = Object.freeze({
	completed: '✓',
	inconclusive: '◐',
	failed: '✗',
	cancelled: '✗',
	skipped: '—',
	planned: '◌',
	refused: '—',
	pending: '…',
	running: '…'
});

const STATUS_LABEL = Object.freeze({
	completed: 'Completed',
	inconclusive: 'Inconclusive',
	failed: 'Failed',
	cancelled: 'Cancelled',
	skipped: 'Skipped',
	planned: 'Planned (executed by the cross-browser fan-out)',
	refused: 'Refused',
	pending: 'Pending',
	running: 'Running'
});

const LABEL_BY_SUBCATEGORY_ID = new Map(UI_CONSISTENCY_SUBCATEGORIES.map(sub => [sub.id, sub.label]));

function cyclesOf(session) {
	const cycles = Array.isArray(session?.domIntelPhaseReports?.uiConsistency) ? session.domIntelPhaseReports.uiConsistency : [];
	return cycles.filter(Boolean);
}

/** Bound + strip untrusted text (notes, reasons, titles) before rendering. */
function cleanText(value, max = 300) {
	const text = String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function subcategoryLabel(id) {
	return LABEL_BY_SUBCATEGORY_ID.get(id) ?? cleanText(id, 80);
}

function statusCounts(cycles) {
	const counts = {};
	for (const cycle of cycles) {
		for (const sub of cycle?.subcategories ?? []) {
			const status = String(sub?.status ?? 'inconclusive');
			counts[status] = (counts[status] ?? 0) + 1;
		}
	}
	return counts;
}

/**
 * JSON evidence block for the API surface. Null when the run executed no
 * UIC cycles (honest absence — never an empty placeholder).
 */
export function uiConsistencyReportBlock(session) {
	const cycles = cyclesOf(session);
	if (cycles.length === 0) return null;
	const subcategories = [];
	for (const cycle of cycles) {
		for (const sub of cycle?.subcategories ?? []) {
			subcategories.push({
				id: String(sub?.id ?? 'unknown'),
				label: subcategoryLabel(sub?.id),
				status: String(sub?.status ?? 'inconclusive'),
				statusLabel: STATUS_LABEL[sub?.status] ?? (cleanText(sub?.status, 40) || 'Unknown'),
				note: cleanText(sub?.note ?? '')
			});
		}
	}
	const last = cycles[cycles.length - 1];
	return {
		kind: 'cross-page-consistency',
		cycles: cycles.length,
		runStatus: String(last?.status ?? 'unknown'),
		summary: last?.summary ?? null,
		subcategoryVerdicts: subcategories,
		statusCounts: statusCounts(cycles),
		cycleSummaries: cycles.map(cycle => ({ status: String(cycle?.status ?? 'unknown'), summary: cycle?.summary ?? null }))
	};
}

/**
 * Markdown section for the downloaded report (report.md). Presence-guarded:
 * returns '' when no cycles ran, so unstamped runs stay byte-identical.
 */
export function uiConsistencyMarkdown(session) {
	const cycles = cyclesOf(session);
	if (cycles.length === 0) return '';
	const lines = [];
	lines.push('## Cross-Page UI Consistency', '');

	const last = cycles[cycles.length - 1];
	const summary = last?.summary ?? {};
	lines.push(`Executed over ${summary.pagesConsidered ?? 0} mapped page(s); ${summary.groups ?? 0} cross-page component group(s); ${summary.subcategories ?? 0} subcategory verdict(s) — ${summary.completed ?? 0} completed, ${summary.inconclusive ?? 0} inconclusive, ${summary.skipped ?? 0} skipped.`, '');
	if (summary.findings) lines.push(`${summary.findings} consistency defect finding(s) confirmed through the findings funnel; ${summary.informational ?? 0} informational diff(s) recorded (no applicable rule).`, '');
	if (last?.status && last.status !== 'completed') {
		lines.push(`Last cycle ended **${STATUS_LABEL[last.status] ?? last.status}**.`, '');
	}

	lines.push('### Subcategory verdicts', '');
	for (const cycle of cycles) {
		for (const sub of cycle?.subcategories ?? []) {
			const icon = STATUS_ICON[sub?.status] ?? '○';
			const label = subcategoryLabel(sub?.id);
			const note = cleanText(sub?.note ?? '', 200);
			lines.push(note ? `- ${icon} **${label}** — ${STATUS_LABEL[sub?.status] ?? sub?.status}: ${note}` : `- ${icon} **${label}** — ${STATUS_LABEL[sub?.status] ?? sub?.status}`);
		}
	}
	lines.push('');

	const honestNotes = cycles.flatMap(cycle => (Array.isArray(cycle?.notes) ? cycle.notes.map(note => cleanText(note, 240)) : []));
	if (honestNotes.length) {
		lines.push('### Honest limitations', '');
		for (const note of [...new Set(honestNotes)].slice(0, 10)) lines.push(`- ${note}`);
		lines.push('');
	}

	const steps = cycles.flatMap(cycle => (Array.isArray(cycle?.steps) ? cycle.steps : []));
	if (steps.length) {
		lines.push(`Steps executed: ${steps.length} (cycle records carry per-step id/status/note — see the QA evidence view for the full step timeline).`, '');
	}

	return lines.join('\n');
}

/** Escaped HTML section for the PDF pipeline. Presence-guarded. */
export function uiConsistencyHtml(session) {
	const block = uiConsistencyReportBlock(session);
	if (!block) return '';
	const escape = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
	const rows = block.subcategoryVerdicts
		.map(sub => `<tr><td>${escape(sub.label)}</td><td><span class="status-pill status-${escape(sub.status)}">${escape(sub.statusLabel)}</span></td><td>${escape(sub.note)}</td></tr>`)
		.join('');
	return `<section class="uic-report"><h2>Cross-Page UI Consistency</h2>
<p>Executed over ${escape(block.summary?.pagesConsidered ?? 0)} mapped page(s); ${escape(block.summary?.groups ?? 0)} component group(s); ${escape(block.summary?.findings ?? 0)} defect finding(s); ${escape(block.summary?.informational ?? 0)} informational diff(s).</p>
<table class="result-table"><thead><tr><th>Subcategory</th><th>Status</th><th>Note</th></tr></thead><tbody>${rows}</tbody></table>
<p class="muted">${escape(block.cycles)} cycle record(s); last cycle status ${escape(block.runStatus)}.</p></section>`;
}
