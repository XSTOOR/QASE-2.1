/**
 * Phase 5 (#25217): dedicated ACCESSIBILITY sections for downloaded reports
 * (.md and .pdf), all run modes (QA / SQA / Founder).
 *
 * Contract (mirrors the a11y-analysis API + the established report-section
 * patterns like buildBugSectionMarkdown / safariDefectSectionHtml):
 *   - fed by the SAME persisted records the API reads — session.a11yScans
 *     (QA executor stash, Phase 4) and session.accessibilityAnalysis (SQA/
 *     Founder bridge stash, Phases 3-4). Nothing is recomputed or invented.
 *   - presence-guarded: a run with no a11y records at all renders NO section
 *     (byte-identical report for unstamped runs). A run whose mode DID
 *     perform a11y scans renders an honest section even when the records
 *     are empty (never a silent gap).
 *   - same honesty rules as publicA11yScan: no-conformance-claim disclaimer,
 *     partial scans show their reason, findings show severity / rule /
 *     WCAG SC / element selector / evidence.
 *
 * Every string from the session is sanitized (sanitizeEvidenceText, tag
 * strip) and bounded — untrusted run data, same defense as the bug section.
 */
import { sanitizeEvidenceText } from '../qa/accessibility/htmlSanitize.js';

const MAX_SCANS = 20;
const MAX_FINDINGS_PER_SCAN = 20;
const MAX_REASON_LINES = 5;
const NO_CONFORMANCE_CLAIM = 'These are automated accessibility checks, not a full WCAG conformance audit. A failed check is a defect to verify; a passed check covers only the pages and elements actually scanned.';

/** Scan record shape normalization shared by md + html paths. Accepts both
 * the executor stash shape (scanStatus/stepId/pageUrl) and the bridge stash
 * shape (status/findings candidates). */
function normalizeScan(scan) {
	if (!scan || typeof scan !== 'object') return null;
	const scanId = scan.scanId ?? null;
	const status = scan.scanStatus ?? scan.status ?? null;
	if (!scanId && status === null && !Array.isArray(scan.findings)) return null;
	const findings = (Array.isArray(scan.findings) ? scan.findings : [])
		.filter(f => f && typeof f === 'object');
	return {
		scanId,
		pageUrl: scan.pageUrl ?? scan.url ?? null,
		testStep: scan.testStep ?? scan.stepId ?? null,
		status,
		axeVersion: scan.axeVersion ?? null,
		ruleTags: Array.isArray(scan.ruleTags) ? scan.ruleTags.map(String).slice(0, 12) : [],
		counts: (scan.counts && typeof scan.counts === 'object') ? scan.counts : {},
		reasons: (Array.isArray(scan.reasons) ? scan.reasons : [])
			.map(reason => clean(String(reason))).filter(Boolean).slice(0, MAX_REASON_LINES),
		durationMs: Number.isFinite(scan.durationMs) ? scan.durationMs : 0,
		timestamp: scan.scannedAt ?? scan.timestamp ?? null,
		findings: findings.map(normalizeFinding).filter(Boolean).slice(0, MAX_FINDINGS_PER_SCAN),
		findingCount: findings.length,
	};
}

/** Finding shape: accepts the API's publicA11yFinding projection AND the
 * Phase 3 candidate rows stored on the bridge stash. */
function normalizeFinding(finding) {
	const rule = finding.rule ?? finding.data?.rule ?? finding.detector ?? null;
	const severity = finding.severity ?? 'medium';
	if (!rule && !finding.title) return null;
	const wcagList = Array.isArray(finding.wcag) ? finding.wcag : [];
	const wcag = wcagList
		.map(criterion => {
			if (!criterion || typeof criterion !== 'object') return null;
			const sc = criterion.sc ?? null;
			if (!sc) return null;
			return { sc: String(sc).slice(0, 12), version: criterion.version ? String(criterion.version).slice(0, 12) : null, level: criterion.level ? String(criterion.level).slice(0, 8) : null };
		})
		.filter(Boolean).slice(0, 4);
	const element = finding.element ?? {};
	const evidenceText = evidenceOf(finding);
	return {
		findingId: finding.findingId ?? finding.fingerprint ?? finding.id ?? null,
		rule: rule ? clean(rule) : null,
		title: finding.title ? clean(finding.title) : null,
		severity: clean(severity),
		classification: finding.classification ?? null,
		wcag,
		tag: element.tag ?? null,
		selector: element.cssSelector ?? element.selector ?? finding.selector ?? null,
		evidence: evidenceText,
	};
}

function evidenceOf(finding) {
	if (typeof finding.evidence === 'string') return clean(finding.evidence);
	const nested = finding.evidence;
	if (nested && typeof nested === 'object') {
		const evidence = nested.evidence ?? nested.actual ?? nested.title ?? null;
		if (evidence) return clean(String(evidence));
	}
	if (finding.title) return clean(String(finding.title));
	return null;
}

/** Bound + sanitize one untrusted string for report output. Same contract
 * as the bug section's clean(): mask emails/tokens, strip HTML tags, cap
 * length, collapse whitespace. */
function clean(text) {
	return sanitizeEvidenceText(String(text ?? ''), 300)
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

/** Markdown table-cell escaping on top of clean(): a pipe or newline in the
 * raw evidence cannot be allowed to break the table row layout. */
function mdCell(text) {
	return clean(text).replace(/\|/g, '\\|');
}

/** Collect the run's a11y scan records from the session stashes. Shared by
 * the md and html builders so both formats see identical data. */
export function a11yReportRecords(session) {
	const scans = [];
	// QA executor stash (Phase 4): one row per performed scan, newest last.
	if (Array.isArray(session?.a11yScans)) {
		for (const scan of session.a11yScans) {
			const normalized = normalizeScan(scan);
			if (normalized) scans.push(normalized);
		}
	}
	// SQA/Founder bridge stash (Phases 3-4): the LATEST committed report,
	// carrying scan identity since Phase 4.
	const stash = session?.accessibilityAnalysis;
	if (stash && typeof stash === 'object') {
		const normalized = normalizeScan(stash);
		if (normalized && !scans.some(scan => scan.scanId && scan.scanId === normalized.scanId)) {
			scans.push(normalized);
		}
	}
	return scans;
}

/** Whether the run performed a11y scans AT ALL — drives the honest empty
 * state. A mode that ran the executor or the bridge but recorded zero scans
 * still gets the honest 'not scanned' note, not silence. */
export function a11yScanAttempted(session) {
	if (Array.isArray(session?.a11yScans) && session.a11yScans.length > 0) return true;
	const stash = session?.accessibilityAnalysis;
	return Boolean(stash && typeof stash === 'object' && (stash.status || stash.findings));
}

/** Markdown section (QA .md report, appended to SQA/Founder .md). */
export function buildA11ySectionMarkdown(session) {
	const scans = a11yReportRecords(session);
	const attempted = a11yScanAttempted(session);
	if (!scans.length && !attempted) return '';
	const lines = ['## Accessibility', ''];
	if (!scans.length) {
		lines.push('_Accessibility analysis ran but recorded no scans for this run._', '');
		lines.push(`_${NO_CONFORMANCE_CLAIM}_`, '');
		return lines.join('\n');
	}
	const shown = scans.slice(-MAX_SCANS);
	const totalFindings = scans.reduce((sum, scan) => sum + scan.findingCount, 0);
	lines.push(`${scans.length} scan${scans.length === 1 ? '' : 's'} performed · ${totalFindings} finding${totalFindings === 1 ? '' : 's'} recorded.`, '');
	for (const scan of shown) {
		const scanLabel = scan.scanId ? `scan \`${scan.scanId}\`` : 'scan';
		const page = scan.pageUrl ? ` on ${scan.pageUrl}` : '';
		const step = scan.testStep ? ` (step ${scan.testStep})` : '';
		lines.push(`### ${scanLabel}${page}${step}`, '');
		const meta = [
			`- **Status:** ${scan.status ?? 'unknown'}`,
			scan.axeVersion ? `- **Axe version:** ${scan.axeVersion}` : null,
			scan.ruleTags.length ? `- **Rule tags:** ${scan.ruleTags.join(', ')}` : null,
			`- **Findings:** ${scan.findingCount}`,
			scan.durationMs ? `- **Duration:** ${Math.round(scan.durationMs / 100) / 10}s` : null,
		].filter(Boolean);
		lines.push(...meta);
		for (const reason of scan.reasons) lines.push(`- _Reason:_ ${reason}`);
		if (scan.findings.length) {
			lines.push('', '| Severity | Rule | WCAG | Element | Evidence |', '| --- | --- | --- | --- | --- |');
			for (const finding of scan.findings) {
				const wcag = finding.wcag.map(criterion => `${criterion.sc}${criterion.level ? ` (${criterion.level})` : ''}`).join(', ') || '—';
				const element = finding.tag ?? finding.selector ?? '—';
				lines.push(`| ${mdCell(finding.severity)} | ${mdCell(finding.rule ?? finding.title)} | ${mdCell(wcag)} | ${mdCell(element)} | ${mdCell(finding.evidence)} |`);
			}
		}
		lines.push('');
	}
	if (scans.length > shown.length) {
		lines.push(`_…and ${scans.length - shown.length} earlier scan${scans.length - shown.length === 1 ? '' : 's'} not shown._`, '');
	}
	lines.push(`_${NO_CONFORMANCE_CLAIM}_`, '');
	return lines.join('\n');
}

/** HTML section for the PDF path. Same data, PDF-safe markup using the
 * shared stylesheet classes (section/h2/h3, table.meta, .muted, .code).
 * The caller escapes nothing here — this builder escapes EVERYTHING. */
export function buildA11ySectionHtml(session) {
	const scans = a11yReportRecords(session);
	const attempted = a11yScanAttempted(session);
	if (!scans.length && !attempted) return '';
	const esc = text => String(text ?? '')
		.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
	if (!scans.length) {
		return '<section><h2>Accessibility</h2>'
			+ '<p>Accessibility analysis ran but recorded no scans for this run.</p>'
			+ '<p class="muted">' + esc(NO_CONFORMANCE_CLAIM) + '</p></section>';
	}
	const shown = scans.slice(-MAX_SCANS);
	const totalFindings = scans.reduce((sum, scan) => sum + scan.findingCount, 0);
	const parts = ['<section><h2>Accessibility</h2>',
		'<p>' + scans.length + ' scan' + (scans.length === 1 ? '' : 's') + ' performed · '
		+ totalFindings + ' finding' + (totalFindings === 1 ? '' : 's') + ' recorded.</p>'];
	for (const scan of shown) {
		const rows = [
			'<tr><th>Status</th><td>' + esc(scan.status ?? 'unknown') + '</td></tr>',
			'<tr><th>Findings</th><td>' + scan.findingCount + '</td></tr>',
		];
		if (scan.pageUrl) rows.push('<tr><th>Page</th><td>' + esc(scan.pageUrl) + '</td></tr>');
		if (scan.testStep) rows.push('<tr><th>Step</th><td>' + esc(scan.testStep) + '</td></tr>');
		if (scan.axeVersion) rows.push('<tr><th>Axe version</th><td>' + esc(scan.axeVersion) + '</td></tr>');
		if (scan.ruleTags.length) rows.push('<tr><th>Rule tags</th><td>' + esc(scan.ruleTags.join(', ')) + '</td></tr>');
		if (scan.durationMs) rows.push('<tr><th>Duration</th><td>' + (Math.round(scan.durationMs / 100) / 10) + 's</td></tr>');
		for (const reason of scan.reasons) {
			rows.push('<tr><th>Reason</th><td>' + esc(reason) + '</td></tr>');
		}
		parts.push('<h3>Scan ' + esc(scan.scanId ?? '—') + '</h3>'
			+ '<table class="meta">' + rows.join('') + '</table>');
		if (scan.findings.length) {
			const findingRows = scan.findings.map(finding => {
				const wcag = finding.wcag.map(criterion => esc(criterion.sc) + (criterion.level ? ' (' + esc(criterion.level) + ')' : '')).join(', ') || '—';
				const element = finding.tag ?? finding.selector ?? '—';
				return '<tr><td>' + esc(finding.severity) + '</td><td>' + esc(finding.rule ?? finding.title ?? '—')
					+ '</td><td>' + wcag + '</td><td>' + esc(element) + '</td><td>'
					+ (finding.evidence ? '<span class="code">' + esc(finding.evidence) + '</span>' : '—') + '</td></tr>';
			}).join('');
			parts.push('<table class="result-table"><thead><tr><th>Severity</th><th>Rule</th><th>WCAG</th><th>Element</th><th>Evidence</th></tr></thead><tbody>'
				+ findingRows + '</tbody></table>');
		}
	}
	if (scans.length > shown.length) {
		parts.push('<p class="muted">…and ' + (scans.length - shown.length) + ' earlier scan' + (scans.length - shown.length === 1 ? '' : 's') + ' not shown.</p>');
	}
	parts.push('<p class="muted">' + esc(NO_CONFORMANCE_CLAIM) + '</p></section>');
	return parts.join('');
}
