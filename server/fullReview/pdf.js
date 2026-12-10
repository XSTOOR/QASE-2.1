/**
 * The Full review as a PDF body: the final brief first (verdict, what it
 * means, the three answers, what to fix first and who should fix it, the
 * plan, what is good, what was checked), then every issue in one table.
 * Rendered by server/reportPdf.js with its shared stylesheet.
 */

function escapeHtml(value) {
	return String(value ?? '').replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]));
}

const TONE_CLASS = { bad: 'status-negative', warn: 'status-warning', good: 'status-positive', muted: 'status-neutral' };
const OVERALL_TONE = { action_needed: 'bad', issues_found: 'warn', clean: 'good', incomplete: 'muted' };
const SEVERITY_COLOR = { critical: '#7f1d1d', high: '#b91c1c', medium: '#b45309', low: '#475569', info: '#64748b' };

export const FULL_REVIEW_PDF_STYLES = [
	'.fr-cover { border-bottom: 1pt solid #0f172a; padding-bottom: 10pt; margin-bottom: 12pt; }',
	'.fr-kicker { font-size: 9pt; letter-spacing: 0.08em; text-transform: uppercase; color: #475569; }',
	'.fr-verdict { border-radius: 6pt; padding: 10pt 12pt; margin: 10pt 0; }',
	'.fr-verdict.tone-bad { background: #fef2f2; border-left: 4pt solid #b91c1c; }',
	'.fr-verdict.tone-warn { background: #fffbeb; border-left: 4pt solid #b45309; }',
	'.fr-verdict.tone-good { background: #f0fdf4; border-left: 4pt solid #15803d; }',
	'.fr-verdict.tone-muted { background: #f8fafc; border-left: 4pt solid #64748b; }',
	'.fr-verdict h2 { border: 0; margin: 0 0 4pt; padding: 0; font-size: 15pt; }',
	'table.fr-glance { width: 100%; border-collapse: collapse; margin: 6pt 0; }',
	'table.fr-glance td { border-bottom: 0.5pt solid #e2e8f0; padding: 6pt 6pt 6pt 0; vertical-align: top; }',
	'table.fr-glance td.q { width: 28%; font-weight: 700; }',
	'.fr-fix { border: 0.5pt solid #cbd5e1; border-radius: 5pt; padding: 7pt 10pt; margin: 6pt 0; break-inside: avoid; }',
	'.fr-fix h3 { margin: 0 0 3pt; font-size: 11pt; }',
	'.fr-fix .meta { color: #475569; font-size: 9pt; }',
	'.fr-plan { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6pt; margin: 6pt 0; }',
	'.fr-plan div { border: 0.5pt solid #e2e8f0; border-radius: 4pt; padding: 6pt 8pt; }',
	'.fr-plan strong { display: block; font-size: 16pt; }',
	'.fr-plan span { color: #475569; font-size: 9pt; }',
	'.fr-sev { color: white; font-size: 7.5pt; font-weight: 700; padding: 1pt 5pt; border-radius: 999pt; text-transform: uppercase; letter-spacing: 0.04em; white-space: nowrap; }',
	'ul.fr-ok { list-style: none; margin-left: 0; padding: 0; }',
	'ul.fr-ok li { padding: 3pt 0 3pt 14pt; position: relative; }',
	'ul.fr-ok li::before { content: "✓"; position: absolute; left: 0; color: #15803d; font-weight: 700; }'
].join('\n');

function sev(severity) {
	return `<span class="fr-sev" style="background:${SEVERITY_COLOR[severity] ?? '#475569'}">${escapeHtml(severity)}</span>`;
}

export function buildFullReviewHtml(session) {
	const report = session.fullReview?.report;
	if (!report) return '<h1>Full review</h1><p>The Full review has not finished yet.</p>';
	const brief = report.brief;
	const date = new Date(report.ts ?? Date.now()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
	const parts = [];
	parts.push(`<div class="fr-cover"><div class="fr-kicker">QASE Full review · QA testing, compliance and Founder review</div><h1>${escapeHtml(brief?.host ?? report.targetUrl)}</h1><div class="muted">${escapeHtml(report.targetUrl ?? '')} · ${escapeHtml(date)}</div></div>`);
	if (brief) {
		parts.push(`<div class="fr-verdict tone-${OVERALL_TONE[report.overall] ?? 'muted'}"><h2>${escapeHtml(brief.headline)}</h2><p>${escapeHtml(brief.meaning)}</p></div>`);
		parts.push('<h2>At a glance</h2><table class="fr-glance">' + brief.glance.map(part => `<tr><td class="q">${escapeHtml(part.question)}<div class="muted">${escapeHtml(part.name)}</div></td><td><span class="status-pill ${TONE_CLASS[part.tone] ?? 'status-neutral'}">${escapeHtml(part.status)}</span><div>${escapeHtml(part.fact)}</div>${part.detail ? `<div class="muted">${escapeHtml(part.detail)}</div>` : ''}</td></tr>`).join('') + '</table>');
		if (brief.topFixes.length) {
			parts.push('<h2>Fix these first</h2>' + brief.topFixes.map((item, index) => `<div class="fr-fix"><h3>${index + 1}. ${escapeHtml(item.title)} ${sev(item.severity)}</h3><p>${escapeHtml(item.why)}</p><div class="meta">Who: ${escapeHtml(item.owner)} · Found by ${escapeHtml(item.foundBy.join(' and '))}${item.laws.length ? ` · Affects: ${escapeHtml(item.laws.join(', '))}` : ''}${item.where ? ` · ${escapeHtml(item.where)}` : ''}</div>${item.fix ? `<p class="muted">How to fix: ${escapeHtml(item.fix)}</p>` : ''}</div>`).join(''));
		}
		parts.push(`<h2>Plan</h2><div class="fr-plan"><div><strong>${brief.plan.beforeLaunch}</strong><span>Before launch</span></div><div><strong>${brief.plan.soonAfter}</strong><span>Soon after</span></div><div><strong>${brief.plan.whenYouCan}</strong><span>When you can</span></div></div><p class="muted">By owner: ${escapeHtml(brief.plan.owners.map(owner => `${owner.owner} ${owner.count}`).join(' · '))}</p>`);
		if (brief.working.length) parts.push('<h2>What is working well</h2><ul class="fr-ok">' + brief.working.map(item => `<li><strong>${escapeHtml(item.text)}</strong>${item.why ? ` — ${escapeHtml(item.why)}` : ''} <span class="muted">(${escapeHtml(item.from)})</span></li>`).join('') + '</ul>');
		if (brief.checked.length) parts.push('<h2>What was checked</h2><ul>' + brief.checked.map(item => `<li>${escapeHtml(item)}</li>`).join('') + '</ul>');
		if (brief.notChecked.length) parts.push('<h2>Not checked</h2><ul>' + brief.notChecked.map(item => `<li>${escapeHtml(item)}</li>`).join('') + '</ul>');
	} else {
		parts.push(`<p>${escapeHtml(report.summary)}</p>`);
	}
	parts.push(`<h2>All issues (${report.issues.length})</h2><table class="result-table"><thead><tr><th>Severity</th><th>Issue</th><th>Found by</th><th>Page</th></tr></thead><tbody>`
		+ report.issues.map(issue => `<tr><td>${sev(issue.severity)}</td><td>${escapeHtml(issue.title)}${issue.requirement ? `<div class="muted">Requirement: ${escapeHtml(issue.requirement)}</div>` : ''}</td><td>${escapeHtml(issue.sources.map(source => source.label).join(' + '))}</td><td class="code">${escapeHtml(issue.url ?? '')}</td></tr>`).join('')
		+ '</tbody></table>');
	parts.push(`<div class="boundary"><h2>About this report</h2><p>${escapeHtml(brief?.disclaimer ?? 'This is an automated review of what visitors can see. It is not legal advice or a certification.')}</p><p class="muted">Each part — QA testing, compliance and the Founder review — has its own detailed report with evidence in QASE.</p></div>`);
	return parts.join('\n');
}
