import { isSqaEngineSession } from './sqa/engine.js';
import { isFounderEngineSession } from './founder/engine.js';
import { buildFounderHtml } from './founder/report.js';
import { buildSqaHtml } from './sqa/report.js';
import { chromium } from 'playwright';
import { buildFindingFixPrompt } from './fixPromptBuilder.js';
import { getDeviceProfile } from './deviceProfiles.js';
import { DOM_SCOPE_VALUES } from '../public/domScopeCatalog.js';
import { QA_SCOPE_OPTIONS } from '../public/qaScopeCatalog.js';
import { formatFeedbackTimestamp } from './displayTime.js';
import { buildFullReviewHtml, FULL_REVIEW_PDF_STYLES } from './fullReview/pdf.js';
import { domIntelligenceHtml } from './domIntelligence/reporting.js';
import { uiConsistencyHtml } from './qa/uiConsistency/reporting.js';
import { buildA11ySectionHtml as a11ySectionHtml } from './accessibility/reportSection.js';

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];
const SEVERITY_COLOR = {
	critical: '#b91c1c',
	high: '#c2410c',
	medium: '#a16207',
	low: '#166534',
	info: '#334155'
};
const VERDICT_LABEL = {
	pass: 'Pass',
	pass_with_issues: 'Pass with issues',
	partial: 'Completed with gaps',
	fail: 'Fail',
	blocked: 'Blocked'
};

function escapeHtml(value) {
	return String(value ?? '').replace(/[&<>"']/g, ch => ({
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
		'"': '&quot;',
		"'": '&#39;'
	})[ch]);
}

function paragraphs(text) {
	if (!text) return '';
	return String(text)
		.split(/\n{2,}/)
		.map(block => '<p>' + escapeHtml(block).replace(/\n/g, '<br>') + '</p>')
		.join('');
}

function deviceLine(session) {
	const profile = getDeviceProfile(session.device);
	if (profile.kind === 'desktop') return 'Desktop (1440\u00d7900)';
	const width = session.deviceLandscape ? profile.viewport.height : profile.viewport.width;
	const height = session.deviceLandscape ? profile.viewport.width : profile.viewport.height;
	const orientation = session.deviceLandscape ? 'landscape' : 'portrait';
	return profile.label + ' (' + orientation + ', ' + width + '\u00d7' + height + ', DPR ' + profile.deviceScaleFactor + ', touch)';
}

function environmentLine(session) {
	const snapshot = session.environmentSnapshot;
	if (!snapshot) return undefined;
	const parts = [
		snapshot.device ?? snapshot.deviceLabel,
		snapshot.osVersion,
		[snapshot.browser, snapshot.browserVersion].filter(Boolean).join(' ')
	].filter(Boolean);
	const label = parts.join(' \u00b7 ');
	// Phase 22: the execution label comes from RECORDED facts, never from the
	// catalog capability hint — a simulated run must never read "real device".
	const level = session.runtimeFacts?.executionLevel ?? session.executionLevel;
	const rawProvider = session.runtimeFacts?.provider ?? session.executionProviderActual;
	// D7: user-facing PDF text uses QASE-neutral provider labels.
	const provider = { browserstack: 'remote environment runtime', local: 'local runtime' }[rawProvider] ?? rawProvider;
	if (level === 'REAL_DEVICE') return `${label} \u2014 REAL DEVICE${provider ? ` (${provider})` : ''}`;
	if (level === 'VIRTUAL_DEVICE') return `${label} \u2014 VIRTUAL DEVICE${provider ? ` (${provider})` : ''}`;
	if (level === 'SIMULATED') return `${label} \u2014 SIMULATED${provider ? ` (${provider})` : ''}`;
	return provider ? `${label} \u2014 ${provider}` : label;
}

function headerBlock(session, title, verdictText) {
	const created = new Date(session.createdAt).toISOString();
	const finished = session.updatedAt ? new Date(session.updatedAt).toISOString() : '\u2014';
		const rows = [
			['Run ID', session.id],
			['Test case', session.testCaseSnapshot?.title
				? `${session.testCaseSnapshot.title}${session.testCaseSnapshot.caseNumber ? ` (${session.testCaseSnapshot.caseNumber})` : ''}`
				: (session.testCaseId ?? '\u2014')],
			['Target', session.targetUrl ?? '\u2014'],
			['Device', environmentLine(session) ?? deviceLine(session)],
			['Started', created],
			['Updated', finished]
		];
	// Phase 22: an explicit Execution row so every PDF states the level.
	const pdfLevel = session.runtimeFacts?.executionLevel ?? session.executionLevel;
	if (pdfLevel) {
		const rawPdfProvider = session.runtimeFacts?.provider ?? session.executionProviderActual;
		const pdfProvider = { browserstack: 'remote environment runtime', local: 'local runtime' }[rawPdfProvider] ?? rawPdfProvider;
		rows.push(['Execution', `${pdfLevel === 'REAL_DEVICE' ? 'REAL DEVICE' : pdfLevel}${pdfProvider ? ` (${pdfProvider})` : ''}`]);
	} else if (session.environmentSnapshot) {
		rows.push(['Execution', 'NOT AVAILABLE FOR REAL EXECUTION']);
	}
	if (verdictText) rows.push(['Verdict', verdictText]);
	if (session.tokenUsage && Number.isFinite(session.tokenUsage.totalTokens)) {
		const usage = session.tokenUsage;
		const fmt = value => (Number.isFinite(value) ? value.toLocaleString('en-US') : '—');
		rows.push(['Tokens', `${fmt(usage.inputTokens)} prompt / ${fmt(usage.outputTokens)} completion / ${fmt(usage.totalTokens)} total`
			+ (usage.estimated === true ? ' (estimated)' : '')]);
	}
	return '<table class="meta"><tbody>' + rows.map(([k, v]) =>
		'<tr><th>' + escapeHtml(k) + '</th><td>' + escapeHtml(v) + '</td></tr>'
	).join('') + '</tbody></table>';
}

function findingsSection(findings, session) {
	if (!Array.isArray(findings) || findings.length === 0) return '';
	const sorted = [...findings].sort((a, b) => {
		const s = SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity);
		return s !== 0 ? s : String(a.title).localeCompare(String(b.title));
	});
	const rows = sorted.map((finding, index) => {
		const fixPrompt = buildFindingFixPrompt(finding, {
			targetUrl: session && session.targetUrl,
			mode: session && session.mode
		});
		const color = SEVERITY_COLOR[finding.severity] ?? '#334155';
		const steps = Array.isArray(finding.steps) && finding.steps.length > 0
			? '<ol>' + finding.steps.map(step => '<li>' + escapeHtml(step) + '</li>').join('') + '</ol>'
			: '<p class="muted">No steps recorded.</p>';
		const evidence = finding.evidence
			? '<pre class="evidence">' + escapeHtml(finding.evidence) + '</pre>'
			: '';
		return '<article class="finding">'
			+ '<header>'
			+ '<span class="severity" style="background:' + color + '">' + escapeHtml((finding.severity || 'info').toUpperCase()) + '</span>'
			+ '<h3>' + escapeHtml((index + 1) + '. ' + finding.title) + '</h3>'
			+ '</header>'
			+ '<dl class="finding-meta">'
			+ (finding.category ? '<dt>Area</dt><dd>' + escapeHtml(finding.category) + '</dd>' : '')
			+ (finding.url ? '<dt>URL</dt><dd>' + escapeHtml(finding.url) + '</dd>' : '')
			+ '</dl>'
			+ '<h4>Steps</h4>' + steps
			+ (finding.expected ? '<h4>Expected</h4><p>' + escapeHtml(finding.expected) + '</p>' : '')
			+ (finding.actual ? '<h4>Actual</h4><p>' + escapeHtml(finding.actual) + '</p>' : '')
			+ (evidence ? '<h4>Evidence</h4>' + evidence : '')
			+ '<h4>Fix prompt</h4><pre class="fix-prompt">' + escapeHtml(fixPrompt) + '</pre>'
			+ '</article>';
	}).join('');
	return '<section><h2>Findings (' + sorted.length + ')</h2>' + rows + '</section>';
}

function plainList(items, heading) {
	if (!Array.isArray(items) || items.length === 0) return '';
	return '<section><h2>' + escapeHtml(heading) + '</h2><ul>'
		+ items.map(item => '<li>' + escapeHtml(item) + '</li>').join('')
		+ '</ul></section>';
}

function navigationFailureHtml(report) {
	const nav = report?.navigationFailure;
	if (!nav?.category) return '';
	const rows = [
		['Target URL', nav.targetUrl],
		['Browser', [nav.browser, nav.browserVersion].filter(Boolean).join(' ') || null],
		['Engine', nav.engine],
		['Execution host', nav.executionHost],
		['Execution stage', nav.executionStage],
		['Error category', nav.category],
		['Original error', nav.originalError ? String(nav.originalError).split('\n')[0] : null],
		['HTTP status', Number.isFinite(nav.httpStatus) ? nav.httpStatus : null],
		['Retry attempts', Array.isArray(nav.attempts) ? `${nav.attempts.length} (${nav.attempts.map(a => `#${a.attempt} ${a.category}`).join(', ')})` : (nav.attemptCount ?? 0) || null],
		['Final URL', nav.finalUrl && nav.finalUrl !== nav.targetUrl ? nav.finalUrl : null],
		['Document readiness', nav.readiness],
		['Timestamp', nav.ts ? new Date(nav.ts).toISOString() : null]
	].filter(([, value]) => value !== undefined && value !== null && value !== '');
	const table = '<table class="bug-report"><tbody>'
		+ rows.map(([label, value]) => '<tr><th>' + escapeHtml(label) + '</th><td>' + escapeHtml(String(value)) + '</td></tr>').join('')
		+ '</tbody></table>';
	const action = nav.recommendedAction ? '<p>' + escapeHtml('Recommended action: ' + nav.recommendedAction) + '</p>' : '';
	return '<section><h2>Navigation diagnostics</h2>' + (nav.headline ? paragraphs(nav.headline) : '') + table + action + '</section>';
}

function values(items) {
	return Array.isArray(items) ? items.filter(item => item !== undefined && item !== null) : [];
}

function bulletList(items, { empty = '' } = {}) {
	const list = values(items);
	if (list.length === 0) return empty ? '<p class="muted">' + escapeHtml(empty) + '</p>' : '';
	return '<ul>' + list.map(item => '<li>' + escapeHtml(item) + '</li>').join('') + '</ul>';
}

function statusLabel(value) {
	return String(value ?? 'not recorded').replaceAll('_', ' ');
}

function statusPill(value) {
	const normalized = String(value ?? 'not_recorded').toLowerCase();
	const tone = ['pass', 'complete'].includes(normalized)
		? 'positive'
		: ['fail', 'critical', 'high'].includes(normalized)
			? 'negative'
			: ['blocked', 'medium', 'not_assessed'].includes(normalized)
				? 'warning'
				: 'neutral';
	return '<span class="status-pill status-' + tone + '">' + escapeHtml(statusLabel(normalized).toUpperCase()) + '</span>';
}

function metricGrid(items) {
	return '<div class="metric-grid">' + items.map(([label, value]) =>
		'<div class="metric"><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(value) + '</strong></div>'
	).join('') + '</div>';
}

function traceabilityBlock(item = {}) {
	const evidenceIds = values(item.evidenceObservationIds ?? item.evidence_observation_ids);
	const assumptions = values(item.assumptions);
	if (evidenceIds.length === 0 && assumptions.length === 0) return '';
	return '<div class="traceability">'
		+ (evidenceIds.length > 0
			? '<div><strong>Evidence observations</strong>' + bulletList(evidenceIds) + '</div>'
			: '')
		+ (assumptions.length > 0
			? '<div><strong>Assumptions to validate</strong>' + bulletList(assumptions) + '</div>'
			: '')
		+ '</div>';
}

function titledList(title, items, empty = '') {
	const content = bulletList(items, { empty });
	return content ? '<h3>' + escapeHtml(title) + '</h3>' + content : '';
}

/**
 * "What was tested — selected coverage" section: the persisted scopeSelection
 * with per-option marks, so selected coverage is distinguishable from the
 * agent-executed Covered / Not covered lists above it.
 */
function coverageSelectionHtml(session) {
	const selected = Array.isArray(session?.scopeSelection) ? session.scopeSelection : null;
	if (!selected || selected.length === 0) return '';
	const blocks = [];
	for (const group of [{ key: 'uiux', label: 'UI &amp; User Experience' }, { key: 'other', label: 'Other supported coverage' }]) {
		// Phase 13.1: DOM module scopes are listed in their own block, not
		// inflated into the UI &amp; User Experience group.
		const options = QA_SCOPE_OPTIONS.filter(option => option.group === group.key && !DOM_SCOPE_VALUES.includes(option.value));
		if (options.length === 0 || !options.some(option => selected.includes(option.value))) continue;
		blocks.push('<h3>' + group.label + '</h3><ul class="coverage">'
			+ options.map(option => '<li data-on="' + (selected.includes(option.value) ? '1' : '0') + '">'
				+ '<span class="coverage-mark">' + (selected.includes(option.value) ? '\u2713' : '\u2717') + '</span>'
				+ escapeHtml(option.friendly) + '</li>').join('') + '</ul>');
	}
	const domOptions = QA_SCOPE_OPTIONS.filter(option => DOM_SCOPE_VALUES.includes(option.value) || option.value === 'dom-intelligence');
	if (domOptions.some(option => selected.includes(option.value))) {
		blocks.push('<h3>DOM Engine modules</h3><ul class="coverage">'
			+ domOptions.map(option => '<li data-on="' + (selected.includes(option.value) ? '1' : '0') + '">'
				+ '<span class="coverage-mark">' + (selected.includes(option.value) ? '\u2713' : '\u2717') + '</span>'
				+ escapeHtml(option.friendly) + '</li>').join('') + '</ul>');
	}
	// PHASE 10N (#24353): Network & Runtime subcategory selection block.
	if (selected.includes('network-runtime')) {
		const runtimeOption = QA_SCOPE_OPTIONS.find(option => option.value === 'network-runtime');
		const subcategories = runtimeOption?.subcategories ?? [];
		const narrowing = Array.isArray(session?.networkRuntimeSelection) && session.networkRuntimeSelection.length > 0
			? session.networkRuntimeSelection
			: null;
		const items = !narrowing
			? '<li data-on="1"><span class="coverage-mark">\u2713</span>Full scan \u2014 all 20 subcategories</li>'
			: subcategories.map(subcategory => '<li data-on="' + (narrowing.includes(subcategory.id) ? '1' : '0') + '">'
				+ '<span class="coverage-mark">' + (narrowing.includes(subcategory.id) ? '\u2713' : '\u2717') + '</span>'
				+ escapeHtml(subcategory.label) + '</li>').join('');
		blocks.push('<h3>Microsoft Edge Network &amp; Runtime Validation</h3><ul class="coverage">' + items + '</ul>');
	}
	// UIC-01 (#24543): Cross-Page UI Consistency subcategory selection block.
	if (selected.includes('cross-page-consistency')) {
		const uicOption = QA_SCOPE_OPTIONS.find(option => option.value === 'cross-page-consistency');
		const uicSubcategories = uicOption?.subcategories ?? [];
		const uicNarrowing = Array.isArray(session?.uiConsistencySelection) && session.uiConsistencySelection.length > 0
			? session.uiConsistencySelection
			: null;
		const uicItems = !uicNarrowing
			? '<li data-on="1"><span class="coverage-mark">\u2713</span>Full scan \u2014 all 20 subcategories</li>'
			: uicSubcategories.map(subcategory => '<li data-on="' + (uicNarrowing.includes(subcategory.id) ? '1' : '0') + '">'
				+ '<span class="coverage-mark">' + (uicNarrowing.includes(subcategory.id) ? '\u2713' : '\u2717') + '</span>'
				+ escapeHtml(subcategory.label) + '</li>').join('');
		blocks.push('<h3>Cross-Page UI Consistency</h3><ul class="coverage">' + uicItems + '</ul>');
	}
	if (blocks.length === 0) return '';
	return '<section><h2>What was tested \u2014 selected coverage</h2>' + blocks.join('') + '</section>';
}

/**
 * Phase 13.6 — per-module results table for the PDF DOM section. Built from
 * session.domIntelligence.modules (the orchestrator's stored aggregate —
 * the same source the live view and report section read). Bounded to 12
 * modules; honest nulls preserved (checks.total === null → 'not measured').
 */
function domModuleResultsHtml(session) {
	const modules = Array.isArray(session?.domIntelligence?.modules) ? session.domIntelligence.modules : [];
	if (modules.length === 0) return '';
	const rows = modules.slice(0, 12).map(module => {
		const checks = module.checks;
		const checksText = checks && (checks.total !== null && checks.total !== undefined)
			? `${checks.passed ?? 0}/${checks.total ?? 0} passed${checks.failed ? `, ${checks.failed} failed` : ''}`
			: 'not measured';
		return '<tr><td>' + escapeHtml(String(module.id ?? '')) + '</td>'
			+ '<td>' + escapeHtml(String(module.status ?? '')) + '</td>'
			+ '<td>' + escapeHtml(checksText) + '</td>'
			+ '<td>' + escapeHtml(String(module.findings ?? 0)) + '</td>'
			+ '</tr>';
	}).join('');
	if (!rows) return '';
	return '<h3>DOM Engine module results</h3><table class="dom-modules"><thead><tr>'
		+ '<th>Module</th><th>Status</th><th>Checks</th><th>Findings</th>'
		+ '</tr></thead><tbody>' + rows + '</tbody></table>';
}

/**
 * Phase 13.6 — DOM findings summary (counts by severity) + evidence
 * references for the PDF. Findings counted from the run's published
 * findings where the DOM modules own them (category 'dom' /
 * 'accessibility' / 'layout' detector prefixes), evidence references from
 * the stored dom-engine audit artifact ids. Missing evidence is surfaced
 * transparently — 'not captured' — never omitted silently.
 */
function domFindingsSummaryHtml(session) {
	const findings = Array.isArray(session?.findings) ? session.findings : [];
	const domFindings = findings.filter(finding => {
		const category = String(finding?.category ?? '');
		return category === 'dom' || category === 'accessibility' || category === 'layout';
	});
	const bySeverity = {};
	for (const finding of domFindings) {
		const severity = String(finding.severity ?? 'info');
		bySeverity[severity] = (bySeverity[severity] ?? 0) + 1;
	}
	const summary = session?.domIntelligence?.findings;
	const total = summary?.total ?? domFindings.length;
	const parts = [];
	if (total > 0) {
		const severityText = Object.entries(bySeverity).map(([severity, count]) => `${count} ${severity}`).join(', ');
		parts.push('<p>DOM Engine modules reported <strong>' + escapeHtml(String(total)) + '</strong> finding' + (total === 1 ? '' : 's')
			+ (severityText ? ' (' + escapeHtml(severityText) + ')' : '') + '.</p>');
		const top = domFindings.slice(0, 10).map(finding => '<li>' + escapeHtml(String(finding.title ?? 'untitled')) + '</li>').join('');
		if (top) parts.push('<ul class="dom-findings">' + top + '</ul>');
	} else if (session?.domIntelligence?.modules?.length) {
		parts.push('<p>DOM Engine modules completed with no findings.</p>');
	}
	return parts.length ? '<h3>DOM findings summary</h3>' + parts.join('') : '';
}

/**
 * Phase 13.6 — evidence references: artifact ids from the stored dom-engine
 * audit rows (summary.rows[].artifactId). Each is a reference (the artifact
 * payload stays in the artifact store — never inlined into the PDF).
 * Rows without an artifact id say so honestly.
 */
function domEvidenceReferencesHtml(session) {	const summary = session?.report?.domSummary ?? session?.report?.qaEngine?.domSummary;
	const rows = Array.isArray(summary?.rows) ? summary.rows : [];
	const withArtifact = rows.filter(row => row.artifactId);
	if (rows.length === 0) return '';
	const items = rows.slice(0, 30).map(row => {
		const label = String(row.url ?? row.scenarioId ?? 'unknown page');
		const artifact = row.artifactId
			? '<code>' + escapeHtml(String(row.artifactId)) + '</code>'
			: '<span class="muted">evidence not captured</span>';
		return '<li>' + escapeHtml(label) + ' — ' + artifact + '</li>';
	}).join('');
	return '<h3>DOM evidence references</h3><ul class="dom-evidence">' + items + '</ul>'
		+ (withArtifact.length < rows.length ? '<p class="muted">' + escapeHtml(String(rows.length - withArtifact.length)) + ' page run(s) stored no evidence artifact.</p>' : '');
}

/**
 * DOM Engine summary section (Phase 12 T10). Rendered only when the run's
 * report carries a domSummary — the aggregate of the STORED dom-engine-audit
 * records. Every count comes from those records, never recomputed. No
 * domSummary (DOM Engine off) → no section, PDF byte-identical.
 * Phase 13.6: the section now also carries per-module results (from
 * session.domIntelligence), the DOM findings summary and evidence
 * references — still only from stored data.
 */
function domSectionHtml(session) {
	const summary = session?.report?.domSummary ?? session?.report?.qaEngine?.domSummary;
	if (!summary || typeof summary !== 'object' || !(summary.pages > 0)) return '';
	const rows = [];
	const statusCounts = Object.entries(summary.statusCounts ?? {});
	if (statusCounts.length) {
		rows.push('<tr><th>Page runs</th><td>' + escapeHtml(statusCounts.map(([status, n]) => `${n} ${status.replace(/-/g, ' ')}`).join(', ')) + '</td></tr>');	}
	if (Array.isArray(summary.moduleIds) && summary.moduleIds.length) {
		rows.push('<tr><th>Modules</th><td>' + escapeHtml(summary.moduleIds.join(', ')) + '</td></tr>');
	}
	const structure = summary.structure ?? {};
	if (structure.elements || structure.interactive || structure.forms) {
		rows.push('<tr><th>Structure observed</th><td>' + escapeHtml(`${structure.elements ?? 0} elements, ${structure.interactive ?? 0} interactive controls, ${structure.forms ?? 0} forms`) + '</td></tr>');
	}
	const moduleStatusCounts = Object.entries(summary.moduleStatusCounts ?? {});
	if (moduleStatusCounts.length) {
		rows.push('<tr><th>Module outcomes</th><td>' + escapeHtml(moduleStatusCounts.map(([key, n]) => `${n} ${key.replace(':', ' \u2192 ').replace(/-/g, ' ')}`).join(', ')) + '</td></tr>');
	}
	let list = '';
	const incomplete = (Array.isArray(summary.rows) ? summary.rows : []).filter(row => row.status && row.status !== 'completed');
	if (incomplete.length) {
		list = '<h3>Pages with non-completed module runs</h3><ul>' + incomplete.slice(0, 20).map(row => {
			const bad = Object.entries(row.modules ?? {}).filter(([, status]) => status !== 'completed');
			const reasons = bad.map(([id]) => row.reasons?.[id] ?? 'no reason recorded').join('; ');
			return '<li><code>' + escapeHtml(String(row.url ?? '')) + '</code>: ' + escapeHtml(bad.map(([id, status]) => `${id} ${status}`).join(', ')) + ' (' + escapeHtml(reasons) + ') \u2014 not reported as successful.</li>';
		}).join('') + '</ul>';
	}
	const reasons = Array.isArray(summary.coverageReasons) ? summary.coverageReasons : [];
	const reasonList = reasons.length ? '<ul>' + reasons.map(reason => '<li>' + escapeHtml(reason) + '</li>').join('') + '</ul>' : '';
	return '<section><h2>DOM Engine</h2>'
		+ '<p>The DOM Engine inspected ' + escapeHtml(String(summary.pages)) + (summary.pages === 1 ? ' page' : ' pages')
		+ '. All counts are read from the run\u2019s stored audit records.</p>'
		+ (rows.length ? '<table>' + rows.join('') + '</table>' : '')
		+ domModuleResultsHtml(session)
		+ domFindingsSummaryHtml(session)
		+ domEvidenceReferencesHtml(session)
		+ list + reasonList + '</section>';
}

/**
 * Confirmed bugs section (Phase 12 #22884). Rendered only when the server
 * injects session.reportedBugs (bugs filed from THIS run's reviewed
 * findings — the Option A human-review outcome). Every field comes from the
 * stored bug records; escaping is applied to every string; absent fields
 * stay absent (never fabricated). No reportedBugs → no section, PDF
 * byte-identical. Because buildSqaBody/buildFounderBody fall back to
 * buildQaBody, the section propagates to those reports too.
 */
function bugSectionHtml(session) {
		const bugs = Array.isArray(session?.reportedBugs) ? session.reportedBugs : [];
		if (!bugs.length) return '';
		const rows = bugs.slice(0, 20).map(bug => {
			// Absent fields stay ABSENT — same honesty contract as the markdown
			// section (never fabricated defaults, pre-migration rows render
			// only what they actually store).
			const parts = [
				'<tr><th>' + escapeHtml(String(bug.bugNumber ?? '')) + '</th>'
				+ '<td>' + escapeHtml(String(bug.title ?? '')) + '</td></tr>'
			];
			if (bug.severity) parts.push('<tr><th>Severity</th><td>' + escapeHtml(String(bug.severity)) + '</td></tr>');
			if (bug.priority) parts.push('<tr><th>Priority</th><td>' + escapeHtml(String(bug.priority)) + ' (reviewer-set)</td></tr>');
			if (bug.status) parts.push('<tr><th>Status</th><td>' + escapeHtml(String(bug.status).replace(/_/g, ' ')) + '</td></tr>');
			if (bug.defectCategory ?? bug.category) parts.push('<tr><th>Category</th><td>' + escapeHtml(String(bug.defectCategory ?? bug.category)) + '</td></tr>');
			const occurrences = Array.isArray(bug.occurrences) ? bug.occurrences.length : 0;
			if (occurrences) parts.push('<tr><th>Observed</th><td>' + escapeHtml(String(occurrences)) + ' time' + (occurrences === 1 ? '' : 's') + ' across runs (append-only history)</td></tr>');
			if (bug.verificationStatus) parts.push('<tr><th>Verification</th><td>' + escapeHtml(String(bug.verificationStatus)) + '</td></tr>');
			if (bug.sourceModule) parts.push('<tr><th>Source</th><td>' + escapeHtml(String(bug.sourceModule)) + '</td></tr>');
			return '<table class="bug-report">' + parts.join('') + '</table>';
		}).join('');
	const overflow = bugs.length > 20
		? '<p class="muted">\u2026and ' + escapeHtml(String(bugs.length - 20)) + ' more in the bug tracker.</p>'
		: '';
	return '<section><h2>Confirmed bugs</h2>'
		+ '<p>' + escapeHtml(String(bugs.length)) + ' bug' + (bugs.length === 1 ? ' was' : 's were')
		+ ' confirmed by review from this run\u2019s findings and filed in the bug tracker. All details are read from the filed bug records.</p>'
		+ rows + overflow + '</section>';
}

function buildQaBody(session) {
	const report = session.report ?? {};
	const parts = [
		'<h1>QA report</h1>',
		headerBlock(session, 'QA', VERDICT_LABEL[report.verdict] ?? 'Run not finished')
	];
	if (report.summary) parts.push('<section><h2>Summary</h2>' + paragraphs(report.summary) + '</section>');
	if (Array.isArray(session.todos) && session.todos.length > 0) {
		parts.push('<section><h2>Test plan</h2><ul class="plan">'
			+ session.todos.map(todo => '<li data-status="' + escapeHtml(todo.status ?? '') + '">'
				+ '<span class="plan-status">' + escapeHtml(todo.status ?? '').replace('_', ' ') + '</span>'
				+ '<span class="plan-text">' + escapeHtml(todo.text ?? '') + '</span>'
			+ '</li>').join('') + '</ul></section>');
	}
	parts.push(plainList(report.covered, 'Covered'));
	parts.push(plainList(report.notCovered, 'Not covered'));
	parts.push(navigationFailureHtml(report));
	parts.push(coverageSelectionHtml(session));
	parts.push(domSectionHtml(session));
	parts.push(bugSectionHtml(session));
	parts.push(findingsSection(session.findings ?? [], session));
	parts.push(plainList(report.recommendations, 'Recommendations'));
	// DOM Intelligence section (Phase 12, #22038): only when the
	// orchestrator stashed session.domIntelligence.
	parts.push(domIntelligenceHtml(session));
	// UIC-13 (#24555): Cross-Page UI Consistency section — only when the
	// engine stashed real UIC cycles; absent runs keep the PDF byte-identical.
	parts.push(uiConsistencyHtml(session));
	// Phase 13 S7 (#23586): Safari defect ladder — additive, HTML-escaped,
	// absent for unstamped runs (PDF byte-identical otherwise).
	parts.push(safariDefectSectionHtml(session));
	// Phase 5 (#25217): dedicated accessibility section — same records as
	// the .md report and the a11y-analysis API; presence-guarded, escaped.
	parts.push(a11ySectionHtml(session));
	parts.push(feedbackSectionHtml(session));
	return parts.join('');
}

/**
 * User Feedback section for the PDF report. Rendered only when the run has
 * feedback attached (server injects it as session.userFeedback); content is
 * escaped, isolated per run by construction.
 */
function feedbackSectionHtml(session) {
	const feedback = session.userFeedback;
	if (!feedback || !Number.isFinite(feedback.rating)) return '';
	const stars = '\u2605'.repeat(feedback.rating) + '\u2606'.repeat(5 - feedback.rating);
	const submittedBy = escapeHtml(feedback.userName || 'User');
	const submittedOn = feedback.submittedAtFormatted
		? feedback.submittedAtFormatted
		: formatFeedbackTimestamp(feedback.submittedAt, undefined);
	const description = feedback.comments
		? '<p>' + paragraphs(String(feedback.comments)) + '</p>'
		: '';
	const improvement = feedback.improvement
		? '<p>' + paragraphs(String(feedback.improvement)) + '</p>'
		: '';
	return '<section><h2>User feedback</h2>'
		+ '<table class="meta"><tr><th>Rating</th><td>' + escapeHtml(stars) + ' ' + escapeHtml(feedback.rating) + '/5</td></tr>'
		+ (description ? '<tr><th>Description</th><td>' + description + '</td></tr>' : '')
		+ (improvement ? '<tr><th>What should we improve</th><td>' + improvement + '</td></tr>' : '')
		+ '<tr><th>Submitted by</th><td>' + submittedBy + '</td></tr>'
		+ '<tr><th>Submitted on</th><td>' + escapeHtml(submittedOn) + '</td></tr></table></section>';
}

function buildSqaBody(session) {
	// Assessments by the previous SQA engine have no compliance state; they render like a QA run.
	// Phase 5 (#25217): the a11y section is appended for every mode here —
	// buildQaBody already embeds it, so engine sessions get it after their
	// own body (bridge scans), non-engine sessions fall through to buildQaBody.
	const body = isSqaEngineSession(session) ? buildSqaHtml(session) : buildQaBody(session);
	return isSqaEngineSession(session) ? body + a11ySectionHtml(session) : body;
}

function buildFounderBody(session) {
	// Reviews made by the previous Founder pipeline render like a QA run.
	const body = isFounderEngineSession(session)
		? buildFounderHtml(session) + feedbackSectionHtml(session)
		: buildQaBody(session);
	return isFounderEngineSession(session) ? body + a11ySectionHtml(session) : body;
}

export function buildReportHtml(session) {
	if (session.mode === 'full') {
		return '<!doctype html><html><head><meta charset="utf-8"><title>Qase Full review</title><style>'
			+ getStylesheet() + '\n' + FULL_REVIEW_PDF_STYLES + '</style></head><body>' + buildFullReviewHtml(session) + '</body></html>';
	}
	const body = session.mode === 'sqa'
		? buildSqaBody(session)
		: session.mode === 'founder'
			? buildFounderBody(session)
			: buildQaBody(session);
	return '<!doctype html><html><head><meta charset="utf-8"><title>Qase report</title><style>'
		+ getStylesheet() + '</style></head><body>' + body + '</body></html>';
}

function getStylesheet() {
	return [
		'@page { size: A4; margin: 20mm 18mm 22mm 18mm; }',
		'body { font: 11pt/1.5 -apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif; color: #0f172a; }',
		'h1 { font-size: 22pt; margin: 0 0 6pt; letter-spacing: -0.01em; }',
		'h2 { font-size: 14pt; margin: 18pt 0 6pt; border-bottom: 0.5pt solid #cbd5e1; padding-bottom: 4pt; }',
		'h3 { font-size: 12pt; margin: 12pt 0 4pt; }',
		'h4 { font-size: 10.5pt; margin: 8pt 0 2pt; color: #334155; }',
		'p { margin: 4pt 0; }',
		'table.meta { width: 100%; border-collapse: collapse; margin-top: 8pt; }',
		'table.meta th { text-align: left; width: 26%; padding: 3pt 6pt 3pt 0; font-weight: 600; color: #475569; vertical-align: top; }',
		'table.meta td { padding: 3pt 0; word-break: break-word; }',
		'.muted { color: #64748b; font-size: 10pt; }',
		'.code { color: #475569; font: 8.5pt/1.35 "SFMono-Regular", Menlo, Consolas, monospace; overflow-wrap: anywhere; }',
		'.outcome { border: 0.75pt solid #94a3b8; border-radius: 6pt; padding: 10pt 12pt; margin-top: 12pt; }',
		'.outcome h2 { margin-top: 0; }',
		'.outcome-line { display: flex; align-items: center; gap: 8pt; margin: 4pt 0 8pt; }',
		'.metric-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6pt; margin: 8pt 0; }',
		'.metric { border: 0.5pt solid #e2e8f0; border-radius: 4pt; padding: 6pt 8pt; }',
		'.metric span { display: block; color: #64748b; font-size: 8.5pt; }',
		'.metric strong { display: block; margin-top: 1pt; font-size: 12pt; }',
		'.status-pill { display: inline-block; border-radius: 999pt; padding: 2pt 6pt; font-size: 7.5pt; font-weight: 700; letter-spacing: 0.04em; white-space: nowrap; }',
		'.status-positive { color: #166534; background: #dcfce7; }',
		'.status-negative { color: #991b1b; background: #fee2e2; }',
		'.status-warning { color: #92400e; background: #fef3c7; }',
		'.status-neutral { color: #334155; background: #e2e8f0; }',
		'.callout, .boundary { background: #f8fafc; border-left: 3pt solid #64748b; padding: 7pt 9pt; color: #334155; }',
		'.boundary { margin-top: 16pt; }',
		'.boundary h2 { margin-top: 0; }',
		'.card-list { display: grid; gap: 7pt; }',
		'.report-card { border: 0.5pt solid #cbd5e1; border-radius: 5pt; padding: 8pt 10pt; break-inside: avoid; }',
		'.sqa-evidence-card { break-inside: avoid; page-break-inside: avoid; margin-bottom: 10pt; }',
		'.sqa-evidence-card td { overflow-wrap: anywhere; word-break: break-word; }',
		'.report-card.compact { padding: 6pt 9pt; }',
		'.report-card h3, .report-card h4 { margin-top: 0; }',
		'.card-heading { display: flex; align-items: flex-start; gap: 7pt; }',
		'.card-heading h3 { margin: 0; flex: 1; }',
		'.rank { display: inline-flex; width: 18pt; height: 18pt; border-radius: 50%; align-items: center; justify-content: center; background: #0f172a; color: white; font-size: 8.5pt; font-weight: 700; }',
		'.traceability { margin-top: 6pt; padding: 6pt 8pt; background: #f8fafc; border-radius: 4pt; color: #475569; font-size: 9pt; }',
		'.traceability > div + div { margin-top: 4pt; }',
		'.traceability ul, .evidence-list { margin-top: 2pt; }',
		'.finding { border: 0.5pt solid #cbd5e1; border-radius: 4pt; padding: 10pt 12pt; margin: 8pt 0; page-break-inside: avoid; }',
		'.finding header { display: flex; align-items: center; gap: 8pt; margin-bottom: 6pt; }',
		'.finding header h3 { margin: 0; }',
		'.severity { color: white; font-size: 8pt; font-weight: 700; letter-spacing: 0.06em; padding: 2pt 6pt; border-radius: 999pt; }',
		'.finding-meta { display: grid; grid-template-columns: auto 1fr; column-gap: 8pt; row-gap: 2pt; margin: 4pt 0 6pt; font-size: 10pt; color: #334155; }',
		'.finding-meta dt { font-weight: 600; }',
		'.finding-meta dd { margin: 0; word-break: break-word; }',
		'.evidence { background: #f1f5f9; border-radius: 4pt; padding: 8pt; font: 9.5pt/1.45 "SFMono-Regular", Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }',
		'.fix-prompt { background: #0f172a; color: #e2e8f0; border-radius: 4pt; padding: 8pt 10pt; font: 9pt/1.5 "SFMono-Regular", Menlo, Consolas, monospace; white-space: pre-wrap; word-break: break-word; }',
		'ul, ol { margin: 4pt 0 4pt 18pt; }',
		'ul.plan { list-style: none; margin-left: 0; padding: 0; }',
		'ul.plan li { display: grid; grid-template-columns: 90pt 1fr; column-gap: 8pt; padding: 2pt 0; border-bottom: 0.25pt solid #e2e8f0; }',
		'.plan-status { text-transform: uppercase; font-size: 8.5pt; letter-spacing: 0.06em; color: #475569; }',
		'ul.sqa-list { list-style: none; padding: 0; margin-left: 0; }',
		'ul.sqa-list li { padding: 4pt 0; border-bottom: 0.25pt solid #e2e8f0; }',
		'table.result-table { width: 100%; border-collapse: collapse; margin-top: 7pt; font-size: 9pt; }',
		'table.result-table thead { display: table-header-group; }',
		'table.result-table th { text-align: left; color: #475569; border-bottom: 1pt solid #94a3b8; padding: 4pt; }',
		'table.result-table td { vertical-align: top; border-bottom: 0.25pt solid #e2e8f0; padding: 4pt; }',
		'section { page-break-inside: auto; }'
	].join('\n');
}

export async function renderReportPdf(session) {
	const html = buildReportHtml(session);
	let browser;
	try {
		browser = await chromium.launch({ headless: true });
	} catch (error) {
		const message = 'PDF rendering requires the bundled Chromium. Run "npm run install-browser". (' + (error?.message ?? error) + ')';
		const enriched = new Error(message);
		enriched.code = 'QASE_PDF_BROWSER_UNAVAILABLE';
		throw enriched;
	}
	try {
		const context = await browser.newContext();
		const page = await context.newPage();
		await page.setContent(html, { waitUntil: 'networkidle', timeout: 15_000 });
		return await page.pdf({
			format: 'A4',
			printBackground: true,
			margin: { top: '20mm', bottom: '22mm', left: '18mm', right: '18mm' },
			displayHeaderFooter: true,
			headerTemplate: '<div style="font-size:8pt; width:100%; padding:0 18mm; color:#64748b;"><span>Qase \u2014 ' + escapeHtml(session.mode === 'sqa' ? 'SQA' : session.mode === 'founder' ? 'Founder' : session.mode === 'full' ? 'Full review' : 'QA') + ' report</span></div>',
			footerTemplate: '<div style="font-size:8pt; width:100%; padding:0 18mm; color:#64748b; display:flex; justify-content:space-between;"><span>' + escapeHtml(session.targetUrl ?? '') + '</span><span class="pageNumber"></span></div>'
		});
	} finally {
		await browser.close().catch(() => undefined);
	}
}

function safariDefectSectionHtml(session) {
	const findings = Array.isArray(session?.findings) ? session.findings.filter(finding => finding?.safariDefect) : [];
	if (!findings.length) return '';
	const LADDER_LABELS = {
		detected: 'detected', pending_review: 'pending review', needs_investigation: 'needs investigation',
		confirmed: 'confirmed', rejected_not_a_defect: 'rejected (not a defect)', duplicate: 'duplicate',
		approved_for_reporting: 'approved for reporting', reported_in_qase: 'reported in QASE',
	};
	const counts = {};
	for (const finding of findings) {
		const status = finding.safariDefect?.status ?? 'detected';
		counts[status] = (counts[status] ?? 0) + 1;
	}
	const summary = Object.entries(counts).map(([status, count]) => `${count} ${LADDER_LABELS[status] ?? status}`).join(', ');
	const rows = findings.slice(0, 20).map(finding => {
		const stamp = finding.safariDefect ?? {};
		const parts = [
			'<tr><th>' + escapeHtml(String(finding.title ?? '')) + '</th>'
			+ '<td>' + escapeHtml(LADDER_LABELS[stamp.status ?? 'detected'] ?? String(stamp.status ?? 'detected')) + '</td></tr>'
		];
		if (stamp.outcome) parts.push('<tr><th>Outcome</th><td>' + escapeHtml(String(stamp.outcome).replace(/_/g, ' ')) + '</td></tr>');
		if (stamp.category) parts.push('<tr><th>Category</th><td>' + escapeHtml(String(stamp.category)) + '</td></tr>');
		if (finding.severity) parts.push('<tr><th>Severity</th><td>' + escapeHtml(String(finding.severity)) + '</td></tr>');
		if (stamp.priority) parts.push('<tr><th>Priority</th><td>' + escapeHtml(String(stamp.priority)) + ' (reviewer-set)</td></tr>');
		if (finding.linkedBugNumber) parts.push('<tr><th>Linked bug</th><td>' + escapeHtml(String(finding.linkedBugNumber)) + '</td></tr>');
		if (stamp.needsManualReview) parts.push('<tr><th>Needs manual review</th><td>yes</td></tr>');
		const entries = finding.evidenceManifest?.entries;
		if (Array.isArray(entries) && entries.length) {
			const evidence = entries.slice(0, 6)
				.map(entry => `${entry.kind ?? 'evidence'} (${entry.status ?? 'unknown'}${entry.artifactId ? ` · ${entry.artifactId}` : ''})`)
				.join(', ');
			parts.push('<tr><th>Evidence</th><td>' + escapeHtml(evidence) + '</td></tr>');
		}
		return '<table class="bug-report">' + parts.join('') + '</table>';
	}).join('');
	const overflow = findings.length > 20
		? '<p class="muted">\u2026and ' + escapeHtml(String(findings.length - 20)) + ' more on the run\u2019s Safari defect review surface.</p>'
		: '';
	return '<section><h2>Safari defect review</h2>'
		+ '<p>' + escapeHtml(String(findings.length)) + ' Safari-stamped finding' + (findings.length === 1 ? '' : 's')
		+ ' on this run. Ladder: ' + escapeHtml(summary || 'none') + '.</p>'
		+ rows + overflow + '</section>';
}
