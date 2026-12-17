import { getDeviceProfile } from './deviceProfiles.js';
import { QA_SCOPE_OPTIONS } from '../public/qaScopeCatalog.js';
import { DOM_SCOPE_VALUES } from '../public/domScopeCatalog.js';
import { formatFeedbackTimestamp } from './displayTime.js';
import { sanitizeEvidenceText } from './qa/accessibility/htmlSanitize.js';
import { domIntelligenceMarkdown } from './domIntelligence/reporting.js';
import { uiConsistencyMarkdown } from './qa/uiConsistency/reporting.js';
import { buildA11ySectionMarkdown } from './accessibility/reportSection.js';

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info'];

const VERDICT_LABELS = {
	pass: 'Pass',
	pass_with_issues: 'Pass with issues',
	partial: 'Completed with gaps',
	fail: 'Fail',
	blocked: 'Blocked'
};

function deviceLine(session) {
	const profile = getDeviceProfile(session.device);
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
	const label = parts.join(' · ');
	// Phase 22: the execution label comes from RECORDED facts, never from the
	// catalog capability hint — a simulated run must never read "real device".
	const level = session.runtimeFacts?.executionLevel ?? session.executionLevel;
	const rawProvider = session.runtimeFacts?.provider ?? session.executionProviderActual;
	// D7: user-facing report text uses QASE-neutral provider labels; the raw
	// provider key stays internal (API contract unchanged).
	const provider = { browserstack: 'remote environment runtime', local: 'local runtime' }[rawProvider] ?? rawProvider;
	if (level === 'REAL_DEVICE') return `${label} — REAL DEVICE${provider ? ` (${provider})` : ''}`;
	if (level === 'VIRTUAL_DEVICE') return `${label} — VIRTUAL DEVICE${provider ? ` (${provider})` : ''}`;
	if (level === 'SIMULATED') return `${label} — SIMULATED${provider ? ` (${provider})` : ''}`;
	return provider ? `${label} — ${provider}` : label;
}

/** A deterministic completion reply, grounded in the saved QA results. */
export function buildQaChatReport(session) {
	const report = session.report;
	const brief = (value, limit) => {
		const text = String(value ?? '').replace(/\s+/g, ' ').trim();
		return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
	};
	const findings = [...(session.findings ?? [])].sort((a, b) =>
		SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
	const lines = [`**QA report — ${VERDICT_LABELS[report.verdict] ?? report.verdict}**`];
	if (report.summary) lines.push(brief(report.summary, 350));
	if (report.covered?.length) {
		lines.push(`Tested: ${report.covered.slice(0, 4).map(item => brief(item, 60)).join(', ')}${report.covered.length > 4 ? ` (+${report.covered.length - 4} more areas)` : ''}.`);
	}
	if (findings.length) {
		lines.push(`**${findings.length} finding${findings.length === 1 ? '' : 's'}:**`, ...findings.slice(0, 5).map(finding =>
			`- **${String(finding.severity).toUpperCase()}:** ${brief(finding.title, 140)}${finding.actual ? ` — ${brief(finding.actual, 180)}` : ''}`));
		if (findings.length > 5) lines.push(`${findings.length - 5} more findings in the Findings tab.`);
	} else {
		lines.push(report.verdict === 'blocked'
			? 'No findings recorded; testing was blocked.'
			: 'No issues found in the checks performed.');
	}
	if (report.notCovered?.length) {
		lines.push(`Not covered: ${report.notCovered.slice(0, 3).map(item => brief(item, 120)).join('; ')}${report.notCovered.length > 3 ? ` (+${report.notCovered.length - 3} more; see Report)` : ''}.`);
	}
	if (report.recommendations?.length) lines.push(`Next: ${brief(report.recommendations[0], 180)}`);
	lines.push('Full details and reproduction steps are in the Report and Findings tabs.');
	return lines.join('\n\n').replace(/\n\n- /g, '\n- ');
}

/** Renders the session as a QA report a human can file or paste into a ticket. */
/** Selected-coverage block for the QA report: what the user asked to test. */
function coverageSelectionLines(session) {
	const selected = Array.isArray(session?.scopeSelection) ? session.scopeSelection : null;
	if (!selected || selected.length === 0) return [];
	const lines = ['', '## What was tested — selected coverage', ''];
	for (const group of [{ key: 'uiux', label: 'UI & User Experience' }, { key: 'other', label: 'Other supported coverage' }]) {
		// Phase 13.1: individual DOM module scopes are listed once, as their
		// own group, instead of inflating the UI & User Experience block.
		const options = QA_SCOPE_OPTIONS.filter(option => option.group === group.key && !DOM_SCOPE_VALUES.includes(option.value));
		if (options.length === 0 || !options.some(option => selected.includes(option.value))) continue;
		lines.push(`**${group.label}**`, '');
		for (const option of options) {
			lines.push(`- ${selected.includes(option.value) ? '✓' : '✗'} ${option.friendly}`);
		}
		lines.push('');
	}
	// DOM Engine module scopes (incl. the umbrella) get their own block so a
	// report reader sees exactly which DOM capabilities were selected.
	const domOptions = QA_SCOPE_OPTIONS.filter(option => DOM_SCOPE_VALUES.includes(option.value) || option.value === 'dom-intelligence');
	if (domOptions.some(option => selected.includes(option.value))) {
		lines.push('**DOM Engine modules**', '');
		const umbrella = selected.includes('dom-intelligence');
		for (const option of domOptions) {
			lines.push(`- ${selected.includes(option.value) ? '✓' : '✗'} ${option.friendly}`);
		}
		lines.push('');
	}
	// PHASE 10N (#24353): Network & Runtime subcategory selection gets its own
	// block so a reader sees exactly which monitors were selected (full scan
	// renders "all 20 subcategories" when the category was checked).
	if (selected.includes('network-runtime')) {
		const runtimeOption = QA_SCOPE_OPTIONS.find(option => option.value === 'network-runtime');
		const subcategories = runtimeOption?.subcategories ?? [];
		const narrowing = Array.isArray(session?.networkRuntimeSelection) && session.networkRuntimeSelection.length > 0
			? session.networkRuntimeSelection
			: null;
		lines.push('**Microsoft Edge Network & Runtime Validation**', '');
		if (!narrowing) {
			lines.push('- ✓ Full scan — all 20 subcategories');
		} else {
			for (const subcategory of subcategories) {
				lines.push(`- ${narrowing.includes(subcategory.id) ? '✓' : '✗'} ${subcategory.label}`);
			}
		}
		lines.push('');
	}
	// UIC-01 (#24543): Cross-Page UI Consistency subcategory selection gets
	// its own block so a reader sees exactly which consistency lenses were
	// selected (full scan renders "all 20 subcategories" when the category
	// was checked).
	if (selected.includes('cross-page-consistency')) {
		const uicOption = QA_SCOPE_OPTIONS.find(option => option.value === 'cross-page-consistency');
		const uicSubcategories = uicOption?.subcategories ?? [];
		const uicNarrowing = Array.isArray(session?.uiConsistencySelection) && session.uiConsistencySelection.length > 0
			? session.uiConsistencySelection
			: null;
		lines.push('**Cross-Page UI Consistency**', '');
		if (!uicNarrowing) {
			lines.push('- ✓ Full scan — all 20 subcategories');
		} else {
			for (const subcategory of uicSubcategories) {
				lines.push(`- ${uicNarrowing.includes(subcategory.id) ? '✓' : '✗'} ${subcategory.label}`);
			}
		}
		lines.push('');
	}
	return lines;
}

export function buildReportMarkdown(session) {
	const report = session.report;
	const lines = [];

	lines.push(`# QA report — ${session.targetUrl ?? session.title}`);
	lines.push('');
	if (session.testCaseSnapshot?.title || session.testCaseId) {
		lines.push(`- **Test case:** ${session.testCaseSnapshot?.title ?? session.testCaseId}${session.testCaseSnapshot?.caseNumber ? ` (${session.testCaseSnapshot.caseNumber})` : ''}`);
	}
	lines.push(`- **Run:** ${new Date(session.createdAt).toLocaleString()}`);
	lines.push(`- **Verdict:** ${report ? VERDICT_LABELS[report.verdict] ?? report.verdict : 'Run not finished'}`);
	lines.push(`- **Findings:** ${session.findings.length}`);
	const environment = environmentLine(session) ?? deviceLine(session);
	if (environment) lines.push(`- **Environment:** ${environment}`);
	// Phase 22: execution level is always stated — from RECORDED facts, never
	// the requested level — so no simulated run can pass as real-device evidence.
	const execution = session.runtimeFacts?.executionLevel ?? session.executionLevel;
	if (execution) {
		const rawProvider = session.runtimeFacts?.provider ?? session.executionProviderActual;
		const provider = { browserstack: 'remote environment runtime', local: 'local runtime' }[rawProvider] ?? rawProvider;
		lines.push(`- **Execution:** ${execution === 'REAL_DEVICE' ? 'REAL DEVICE' : execution}${provider ? ` (${provider})` : ''}`);
		// R2 #14491: the runtime-authoritative browser identity — what the
		// runtime OBSERVED, never the catalog's claim.
		const identity = session.report?.runtimeIdentity;
		if (identity?.browserCode) {
			const observed = [identity.browserCode, identity.browserVersion].filter(Boolean).join(' ');
			const enginePart = identity.engine ? `, ${identity.engine} engine` : '';
			lines.push(`- **Runtime browser (observed):** ${observed}${enginePart}`);
		}
	} else if (session.environmentSnapshot) {
		lines.push('- **Execution:** NOT AVAILABLE FOR REAL EXECUTION');
	}
	if (session.tokenUsage && Number.isFinite(session.tokenUsage.totalTokens)) {
		const usage = session.tokenUsage;
		const fmt = value => (Number.isFinite(value) ? value.toLocaleString('en-US') : '—');
		lines.push(`- **Tokens:** ${fmt(usage.inputTokens)} prompt / ${fmt(usage.outputTokens)} completion / ${fmt(usage.totalTokens)} total${usage.estimated === true ? ' (estimated)' : ''}`);
	}
	lines.push('');

	if (report?.summary) {
		lines.push('## Summary', '', report.summary, '');
	}

	// #24400/#24401: navigation diagnostics — additive, only when the run
	// recorded a structured navigationFailure. .md parity with the web UI
	// card and the PDF section.
	const nav = report?.navigationFailure;
	if (nav?.category) {
		lines.push('## Navigation diagnostics', '');
		if (nav.headline) lines.push(nav.headline, '');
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
		for (const [label, value] of rows) lines.push(`- **${label}:** ${value}`);
		if (nav.recommendedAction) lines.push('', `**Recommended action:** ${nav.recommendedAction}`);
		lines.push('');
	}

	const todos = Array.isArray(session.todos) ? session.todos : [];
	if (todos.length > 0) {
		lines.push('## Test plan', '');
		for (const todo of todos) {
			const mark = todo.status === 'completed' ? 'x' : todo.status === 'in_progress' ? '/' : ' ';
			lines.push(`- [${mark}] ${todo.text}`);
		}
		lines.push('');
	}

	if (report?.covered?.length) {
		lines.push('## Covered', '', ...report.covered.map(item => `- ${item}`), '');
	}
	if (report?.notCovered?.length) {
		lines.push('## Not covered', '', ...report.notCovered.map(item => `- ${item}`), '');
	}
	if (coverageSelectionLines(session).length > 0) {
		lines.push(...coverageSelectionLines(session));
	}

	if (session.findings.length > 0) {
		lines.push('## Findings', '');
		const sorted = [...session.findings].sort(
			(a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity)
		);
		sorted.forEach((finding, index) => {
			lines.push(`### ${index + 1}. ${finding.title}`);
			lines.push('');
			lines.push(`**Severity:** ${finding.severity} · **Area:** ${finding.category}${finding.url ? ` · **URL:** ${finding.url}` : ''}`);
			lines.push('');
			if (finding.steps?.length) {
				lines.push('**Steps to reproduce**', '');
				finding.steps.forEach((step, stepIndex) => lines.push(`${stepIndex + 1}. ${step}`));
				lines.push('');
			}
			lines.push(`**Expected:** ${finding.expected}`);
			lines.push('');
			lines.push(`**Actual:** ${finding.actual}`);
			lines.push('');
			if (finding.evidence) {
				lines.push('**Evidence**', '', '```', finding.evidence, '```', '');
			}
		});
	} else {
		lines.push('## Findings', '', 'None recorded.', '');
	}

	if (report?.recommendations?.length) {
		lines.push('## Recommendations', '', ...report.recommendations.map(item => `- ${item}`), '');
	}

	// DOM Intelligence section (Phase 12, #22038): rendered ONLY when the
	// central orchestrator stashed session.domIntelligence — byte-identical
	// reports for runs with all module flags OFF.
	const domIntelSection = domIntelligenceMarkdown(session);
	if (domIntelSection) lines.push(domIntelSection);

	// UIC-13 (#24555): Cross-Page UI Consistency section — rendered ONLY when
	// the engine stashed real UIC cycles (session.domIntelPhaseReports.
	// uiConsistency); runs without the scope keep the report byte-identical.
	const uicSection = uiConsistencyMarkdown(session);
	if (uicSection) lines.push(uicSection);

	const matrixSection = buildMatrixSectionMarkdown(session);
	if (matrixSection) lines.push(matrixSection);

	const domSection = buildDomSectionMarkdown(session);
	if (domSection) lines.push(domSection);

	// Phase 6 (#24601): runtime verification matrix — additive; unstamped runs
	// keep the report byte-identical.
	const runtimeVerificationSection = buildRuntimeVerificationMarkdown(session);
	if (runtimeVerificationSection) lines.push(runtimeVerificationSection);

	// Phase 12 (#22884): confirmed bugs filed from this run's reviewed
	// findings — presence-guarded on session.reportedBugs (injected by the
	// report routes); absent → no section, report byte-identical.
	const bugSection = buildBugSectionMarkdown(session);
	if (bugSection) lines.push(bugSection);

	// Phase 13 S7 (#23586): Safari defect ladder — additive; unstamped runs
	// keep the report byte-identical.
	const safariDefectSection = buildSafariDefectSectionMarkdown(session);
	if (safariDefectSection) lines.push(safariDefectSection);

	// Phase 5 (#25217): dedicated accessibility section — fed by the run's
	// stored scan records (executor/bridge stashes), same honesty rules as
	// the a11y-analysis API. Presence-guarded: unstamped runs keep the
	// report byte-identical.
	const a11ySection = buildA11ySectionMarkdown(session);
	if (a11ySection) lines.push(a11ySection);

	const feedback = buildFeedbackSectionMarkdown(session);
	if (feedback) lines.push(feedback);

	return lines.join('\n');
}

/**
 * Matrix coverage gap section (#14652 NI04 spec item 3). Rendered only for
 * sessions spawned by a matrix run — the caller injects session.matrixCoverage
 * (the computeMatrixCoverage output for that run) before report generation,
 * mirroring the userFeedback injection pattern above. Every figure comes from
 * the recorded item statuses; nothing is hardcoded.
 */
/**
 * Runtime verification matrix section (Phase 6 #24601). Rendered only when the
 * run's report carries runtimeVerification — the stored output of
 * verifyRuntime(): real per-engine probe records. Every status comes from a
 * real probe (launch/session/navigation/DOM/screenshot); an untested engine is
 * BLOCKED and never reported as PASSED. Unstamped runs → no section,
 * byte-identical report.
 */
export function buildRuntimeVerificationMarkdown(session) {
	const matrix = session?.report?.runtimeVerification;
	if (!matrix || typeof matrix !== 'object' || !Array.isArray(matrix.engines)) return '';
	// Untrusted run data: sanitize and bound every string.
	const clean = value => sanitizeEvidenceText(String(value ?? '').replace(/<[^>]*>/g, ''), 300);
	const lines = ['## Browser runtime verification', ''];
	lines.push('Real launch verification of every configured browser engine (launch, session, navigation, DOM inspection, screenshot). Statuses are actual probe outcomes — an engine that was not tested is reported BLOCKED, never PASSED.', '');
	for (const record of matrix.engines.slice(0, 10)) {
		const label = clean(record.browserName ?? record.engine);
		const version = record.browserVersion ? ` ${clean(record.browserVersion)}` : '';
		const statuses = [
			['launch', record.launchStatus], ['session', record.sessionCreationStatus],
			['navigation', record.navigationExecutionStatus], ['DOM', record.domInspectionStatus],
			['screenshot', record.screenshotCaptureStatus]
		].map(([probe, status]) => `${probe}: ${clean(status ?? 'not_run')}`).join(', ');
		lines.push(`- **${label}${version}** — ${clean(record.automationFramework ?? '')} — ${statuses}.`);
		if (record.reason) lines.push(`  - Reason: ${clean(record.reason)}`);
		for (const issue of (record.issues ?? []).slice(0, 3)) lines.push(`  - Issue: ${clean(issue)}`);
	}
	const summary = matrix.summary;
	if (summary) lines.push('', `Engines verified: ${summary.passed ?? 0} passed all probes, ${summary.blocked ?? 0} blocked, ${summary.failed ?? 0} failed (of ${summary.total ?? matrix.engines.length}).`);
	return lines.join('\n') + '\n';
}

/**
 * DOM Engine summary section (Phase 12 T10). Rendered only when the run's
 * report carries a domSummary — the aggregate of the STORED dom-engine-audit
 * records the executor persisted. Every count comes from those records,
 * never recomputed here. No domSummary (DOM Engine off) → no section.
 */
export function buildDomSectionMarkdown(session) {
	const summary = session?.report?.domSummary ?? session?.report?.qaEngine?.domSummary;
	if (!summary || typeof summary !== 'object' || !(summary.pages > 0)) return '';
	// Reason/URL strings are untrusted run data: PII/token masking via the
	// existing a11y sanitizer (spec: "masking via existing htmlSanitize"),
	// then tag stripping so nothing HTML-shaped survives into markdown.
	const clean = value => sanitizeEvidenceText(String(value ?? '').replace(/<[^>]*>/g, ''), 200);
	const lines = [];
	const statusCounts = Object.entries(summary.statusCounts ?? {});
	const structure = summary.structure ?? {};
	lines.push('## DOM Engine', '');
	lines.push(`The DOM Engine inspected **${summary.pages} page${summary.pages === 1 ? '' : 's'}**${summary.moduleIds?.length ? ` (modules: ${summary.moduleIds.join(', ')})` : ''}. All counts are read from the run's stored audit records.`, '');
	if (statusCounts.length) {
		lines.push(`Page runs: ${statusCounts.map(([status, n]) => `${n} ${status.replace(/-/g, ' ')}`).join(', ')}.`, '');
	}
	if (structure.elements || structure.interactive || structure.forms) {
		lines.push(`Structure observed: ${structure.elements ?? 0} elements, ${structure.interactive ?? 0} interactive controls, ${structure.forms ?? 0} forms.`, '');
	}
	const moduleStatusCounts = Object.entries(summary.moduleStatusCounts ?? {});
	if (moduleStatusCounts.length) {
		lines.push(`Module outcomes: ${moduleStatusCounts.map(([key, n]) => `${n} ${key.replace(':', ' → ').replace(/-/g, ' ')}`).join(', ')}.`, '');
	}
	const rows = Array.isArray(summary.rows) ? summary.rows : [];
	const incomplete = rows.filter(row => row.status && row.status !== 'completed');
	if (incomplete.length) {
		lines.push('**Pages with non-completed module runs**', '');
		for (const row of incomplete.slice(0, 20)) {
			const bad = Object.entries(row.modules ?? {}).filter(([, status]) => status !== 'completed');
			const reasons = bad.map(([id]) => row.reasons?.[id] ?? 'no reason recorded').join('; ');
			lines.push(`- ${clean(row.url)}: ${clean(row.status)} — ${bad.map(([id, status]) => `${clean(id)} ${clean(status)}`).join(', ')} (${clean(reasons)}) — not reported as successful.`);
		}
		lines.push('');
	}
	if (Array.isArray(summary.coverageReasons) && summary.coverageReasons.length) {
		lines.push(...summary.coverageReasons.map(reason => `- ${clean(reason)}`), '');
	}
	// Phase 13.6: per-module results + findings summary + evidence references —
	// same stored sources as the PDF section (session.domIntelligence, the
	// run's published findings, summary.rows[].artifactId).
	const modules = Array.isArray(session?.domIntelligence?.modules) ? session.domIntelligence.modules : [];
	if (modules.length) {
		lines.push('**Module results**', '');
		for (const module of modules.slice(0, 12)) {
			const checks = module.checks;
			const checksText = checks && (checks.total !== null && checks.total !== undefined)
				? `${checks.passed ?? 0}/${checks.total ?? 0} checks passed${checks.failed ? `, ${checks.failed} failed` : ''}`
				: 'checks not measured';
			lines.push(`- ${clean(module.id)}: ${clean(module.status)} — ${checksText}, ${module.findings ?? 0} finding(s).`);
		}
		lines.push('');
	}
	const findings = Array.isArray(session?.findings) ? session.findings : [];
	const domFindings = findings.filter(finding => ['dom', 'accessibility', 'layout'].includes(String(finding?.category ?? '')));
	const domFindingsTotal = session?.domIntelligence?.findings?.total ?? domFindings.length;
	if (domFindingsTotal > 0) {
		const bySeverity = {};
		for (const finding of domFindings) bySeverity[String(finding.severity ?? 'info')] = (bySeverity[String(finding.severity ?? 'info')] ?? 0) + 1;
		const severityText = Object.entries(bySeverity).map(([severity, count]) => `${count} ${severity}`).join(', ');
		lines.push(`**DOM findings summary:** ${domFindingsTotal} total${severityText ? ` (${severityText})` : ''}.`, '');
		for (const finding of domFindings.slice(0, 10)) {
			lines.push(`- ${clean(finding.title)}`);
		}
		lines.push('');
	} else if (modules.length) {
		lines.push('**DOM findings summary:** modules completed with no findings.', '');
	}
	const evidenceRows = Array.isArray(summary.rows) ? summary.rows : [];
	if (evidenceRows.length) {
		lines.push('**DOM evidence references**', '');
		for (const row of evidenceRows.slice(0, 30)) {
			const label = clean(row.url ?? row.scenarioId ?? 'unknown page');
			const artifact = row.artifactId ? clean(row.artifactId) : 'evidence not captured';
			lines.push(`- ${label} — ${artifact}`);
		}
		const missing = evidenceRows.filter(row => !row.artifactId).length;
		if (missing > 0) lines.push(`${missing} page run(s) stored no evidence artifact.`, '');
		lines.push('');
	}
	return lines.join('\n');
}

export function buildMatrixSectionMarkdown(session) {
	const matrix = session.matrixCoverage;
	if (!matrix || !matrix.execution) return '';
	const exec = matrix.execution;
	const lines = [];
	lines.push('## Matrix coverage', '');
	lines.push(`Profiles requested ${exec.profilesRequested} · executed ${exec.profilesExecuted} · passed ${exec.passed} · failed ${exec.failed} · not run ${exec.notRun} · unavailable ${exec.unavailable} · not supported ${exec.notSupported} · blocked ${exec.blocked} · error ${exec.error}`, '');
	// RT5 (#14757): distinct coverage-state breakdown — every state listed
	// separately; unexecuted environments never appear as Passed.
	if (Array.isArray(exec.stateCounts) && exec.stateCounts.length) {
		lines.push('**Coverage states**', '');
		for (const state of exec.stateCounts) {
			lines.push(`- ${state.label}: ${state.count}`);
		}
		lines.push('');
	}
	lines.push('**Devices**', '');
	for (const category of matrix.deviceCategories ?? []) {
		const mark = category.covered ? '✓' : '⚠';
		lines.push(`- ${mark} ${category.label} — ${category.executed}/${category.requested} executed`);
	}
	lines.push('', '**Browsers**', '');
	for (const browser of matrix.browsers ?? []) {
		const mark = browser.covered ? '✓' : '⚠';
		const reason = !browser.covered && browser.gapReason ? ` — ${browser.gapReason}` : '';
		lines.push(`- ${mark} ${browser.browser} — ${browser.executed}/${browser.requested} executed${reason}`);
	}
	lines.push('');

	// #14942 (Phase 4): per-configuration rows + totals for the whole QA matrix
	// run, straight from the recorded items. Same honesty rules as the UI board:
	// an unexecuted configuration can never appear as a pass, and every
	// non-terminal item surfaces as a coverage gap with its recorded reason.
	const items = session.matrixCoverage?.runItems ?? session.matrixItems ?? null;
	if (Array.isArray(items) && items.length) {
		const passed = items.filter((item) => item.status === 'PASSED' && (item.verdict || item.sessionId));
		const failed = items.filter((item) => item.status === 'FAILED');
		const blocked = items.filter((item) => item.status === 'BLOCKED');
		const skipped = items.filter((item) => item.status === 'SKIPPED');
		const cancelled = items.filter((item) => item.status === 'CANCELLED');
		const terminal = ['PASSED', 'FAILED', 'BLOCKED', 'SKIPPED', 'CANCELLED', 'NOT_RUN', 'UNAVAILABLE', 'NOT_SUPPORTED', 'ERROR'];
		const gaps = items.filter((item) => !terminal.includes(item.status));

		lines.push('**Configurations**', '');
		const completedCount = items.filter((item) => terminal.includes(item.status)).length;
		lines.push(`Planned ${items.length} · completed ${completedCount} · passed ${passed.length} · failed ${failed.length} · blocked ${blocked.length} · skipped ${skipped.length} · cancelled ${cancelled.length} · coverage gaps ${gaps.length}`, '');
		for (const item of items) {
			const identity = [item.device, item.os, item.osVersion, item.browser ?? item.browserCode, item.browserVersion]
				.filter(Boolean).join(' · ');
			const facts = item.runtimeFacts ?? {};
			const actual = facts.launchedEngine || facts.engine
				? ` (engine: ${facts.launchedEngine ?? facts.engine}` +
					(facts.executionType || item.executionLevel ? `, execution: ${facts.executionType ?? item.executionLevel}` : '') + ')'
				: '';
			const reason = item.reason ? item.reason : '';
			const evidence = [
				Array.isArray(item.artifactRefs) && item.artifactRefs.length ? `📎 ${item.artifactRefs.length}` : null,
				Array.isArray(item.defects) && item.defects.length ? `🐞 ${item.defects.length}` : null
			].filter(Boolean).join(' ');
			const tail = [evidence, reason].filter(Boolean).join(' · ');
			lines.push(`- **${String(item.status ?? '')}** ${identity}${actual}${tail ? ` — ${tail}` : ''}`);
		}
		if (gaps.length) {
			lines.push('', '**Coverage gaps**', '');
			for (const item of gaps) {
				const identity = [item.device, item.os, item.browser ?? item.browserCode, item.browserVersion]
					.filter(Boolean).join(' · ');
				lines.push(`- ⚠ ${identity}: ${String(item.status ?? '').toLowerCase()}${item.reason ? ` — ${item.reason}` : ''}`);
			}
		}
		lines.push('');
	}
	return lines.join('\n');
}

/**
 * User Feedback section for downloaded reports. Rendered only when the run
 * has feedback attached (server injects it as session.userFeedback before
 * report generation); isolated per run by construction.
 */
export function buildFeedbackSectionMarkdown(session) {
	const feedback = session.userFeedback;
	if (!feedback || !Number.isFinite(feedback.rating)) return '';
	const stars = '★★★★★'.slice(0, feedback.rating) + '☆☆☆☆☆'.slice(0, 5 - feedback.rating);
	const lines = [];
	lines.push('## User feedback', '');
	lines.push(`- **Rating:** ${stars} ${feedback.rating}/5`);
	if (feedback.comments) {
		lines.push('', '>', ...String(feedback.comments).split('\n').map(line => `> ${line}`), '');
	}
	if (feedback.improvement) {
		lines.push('- **What should we improve:**', '', '> ', ...String(feedback.improvement).split('\n').map(line => `> ${line}`), '');
	}
		const submittedBy = feedback.userName || 'User';
		const submittedOn = feedback.submittedAtFormatted
			? feedback.submittedAtFormatted
			: formatFeedbackTimestamp(feedback.submittedAt, undefined);
		lines.push(`- **Submitted by:** ${submittedBy}`);
		lines.push(`- **Submitted on:** ${submittedOn}`);
		lines.push('');
		return lines.join('\n');
}

/**
 * Bug tracker section (Phase 12 #22884). Rendered only when the server
 * injects session.reportedBugs — the bugs filed from THIS run's reviewed
 * findings (the app route injects them before report generation, mirroring
 * the userFeedback/matrixCoverage injection pattern). Every field is read
 * from the stored bug records; nothing is recomputed or invented. Bugs
 * linked from OTHER runs are never rendered here — cross-run totals belong
 * to the bug tracker, not the per-run report. No session.reportedBugs →
 * no section (report byte-identical for runs without confirmed bugs).
 */
export function buildBugSectionMarkdown(session) {
	const bugs = Array.isArray(session?.reportedBugs) ? session.reportedBugs : [];
	if (!bugs.length) return '';
	// Bug strings are stored run/tenant data: PII/token masking via the
	// existing a11y sanitizer, then tag stripping (same contract as the
	// DOM Engine section).
	const clean = value => sanitizeEvidenceText(String(value ?? '').replace(/<[^>]*>/g, ''), 200);
	const lines = [];
	lines.push('## Confirmed bugs', '');
	lines.push(`${bugs.length} bug${bugs.length === 1 ? ' was' : 's were'} confirmed by review from this run's findings and filed in the bug tracker. All details are read from the filed bug records.`, '');
	for (const bug of bugs.slice(0, 20)) {
		const bits = [
			`**${clean(bug.bugNumber)}:** ${clean(bug.title)}`,
			bug.severity ? `severity ${clean(bug.severity)}` : null,
			bug.priority ? `priority ${clean(bug.priority)} (reviewer-set)` : null,
			bug.status ? `status ${clean(bug.status)}` : null,
			bug.defectCategory ? `category ${clean(bug.defectCategory)}` : (bug.category ? `category ${clean(bug.category)}` : null)
		].filter(Boolean);
		lines.push(`- ${bits.join(' · ')}.`);
		// Occurrence history is append-only — report counts, never rewrites.
		const occurrences = Array.isArray(bug.occurrences) ? bug.occurrences.length : 0;
		if (occurrences) lines.push(`  - observed ${occurrences} time${occurrences === 1 ? '' : 's'} across runs (append-only history)`);
		if (bug.verificationStatus) lines.push(`  - verification: ${clean(bug.verificationStatus)}`);
		if (bug.sourceModule) lines.push(`  - source: ${clean(bug.sourceModule)}`);
	}
	if (bugs.length > 20) lines.push('', `…and ${bugs.length - 20} more in the bug tracker.`);
	lines.push('');
	return lines.join('\n');
}

/**
 * Safari defect ladder section (Phase 13 S7, #23586): the run's
 * Safari-stamped findings with their 8-state ladder statuses, outcomes and
 * severities — additive; runs without a safariDefect stamp keep a
 * byte-identical report. Every value is read from the stamped finding rows
 * (already redacted at stamp/report time); priority stays null until a
 * reviewer sets it and is rendered as "not assigned".
 */
export function buildSafariDefectSectionMarkdown(session) {
	const findings = Array.isArray(session?.findings) ? session.findings.filter(finding => finding?.safariDefect) : [];
	if (!findings.length) return '';
	const clean = value => sanitizeEvidenceText(String(value ?? '').replace(/<[^>]*>/g, ''), 200);
	const LADDER_LABELS = {
		detected: 'detected', pending_review: 'pending review', needs_investigation: 'needs investigation',
		confirmed: 'confirmed', rejected_not_a_defect: 'rejected (not a defect)', duplicate: 'duplicate',
		approved_for_reporting: 'approved for reporting', reported_in_qase: 'reported in QASE',
	};
	const lines = [];
	lines.push('## Safari defect review', '');
	lines.push(`${findings.length} Safari-stamped finding${findings.length === 1 ? '' : 's'} on this run. The ladder statuses come from reviewer decisions and engine detection — a failed inspection or capability limit is never listed as a defect.`, '');
	const counts = {};
	for (const finding of findings) {
		const status = finding.safariDefect?.status ?? 'detected';
		counts[status] = (counts[status] ?? 0) + 1;
	}
	const summary = Object.entries(counts).map(([status, count]) => `${count} ${LADDER_LABELS[status] ?? status}`).join(', ');
	if (summary) lines.push(`Ladder: ${summary}.`, '');
	for (const finding of findings.slice(0, 30)) {
		const stamp = finding.safariDefect ?? {};
		const bits = [
			`**${clean(finding.title)}**`,
			stamp.outcome ? `outcome: ${clean(stamp.outcome).replaceAll('_', ' ')}` : null,
			stamp.category ? `category: ${clean(stamp.category)}` : null,
			finding.severity ? `severity: ${clean(finding.severity)}` : null,
			`ladder: ${LADDER_LABELS[stamp.status ?? 'detected'] ?? stamp.status}`,
			finding.linkedBugNumber ? `bug: ${clean(finding.linkedBugNumber)}` : null,
		].filter(Boolean);
		lines.push(`- ${bits.join(' · ')}.`);
		if (stamp.needsManualReview) lines.push('  - needs manual review');
		if (finding.evidenceManifest?.entries?.length) {
			const evidence = finding.evidenceManifest.entries
				.slice(0, 6)
				.map(entry => `${clean(entry.kind)} (${clean(entry.status)}${entry.artifactId ? ` · ${clean(entry.artifactId)}` : ''})`)
				.join(', ');
			lines.push(`  - evidence: ${evidence}`);
		}
	}
	if (findings.length > 30) lines.push('', `…and ${findings.length - 30} more on the run's Safari defect review surface.`);
	lines.push('');
	return lines.join('\n');
}
