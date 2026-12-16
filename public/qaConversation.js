/**
 * QA conversation cards.
 *
 * The QA engine talks in the run conversation: short step messages
 * (kind "qa-step"), one card per confirmed finding ("qa-finding", message id
 * "qaf-<findingId>") and a final report card ("qa-report"). This module turns
 * those messages into DOM; app.js owns the transcript and the actions.
 */
import { isSqaComplianceRun, renderSqaReportCard } from './sqaComplianceView.js';
import { renderReportBrief } from './reportBrief.js';
import { isFounderReviewRun, renderFounderRecCard, renderFounderReportCard } from './founderReviewView.js';

export const QA_MESSAGE_KINDS = new Set(['qa-step', 'qa-finding', 'qa-report', 'sqa-report', 'founder-report', 'founder-rec']);

const SEVERITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };
const VERDICT = {
	fail: { label: 'Fail', tone: 'fail', line: 'Serious issues need fixing before release.' },
	pass_with_issues: { label: 'Pass with issues', tone: 'gap', line: 'Works, with issues worth fixing.' },
	partial: { label: 'Partly tested', tone: 'gap', line: 'Some areas could not be tested; see below.' },
	pass: { label: 'Pass', tone: 'pass', line: 'No verified defects.' },
	blocked: { label: 'Blocked', tone: 'fail', line: 'The site could not be tested.' }
};

/** True for QA, compliance and Founder engine messages this module renders. */
export function isQaConversationMessage(message, session) {
	const engineRun = session?.mode === 'qa' || isSqaComplianceRun(session) || isFounderReviewRun(session);
	return engineRun && QA_MESSAGE_KINDS.has(message?.kind) && ['agent', 'assistant'].includes(message.role);
}

function el(doc, tag, className, text) {
	const node = doc.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function button(doc, label, onClick, className = 'btn btn-ghost btn-sm') {
	const node = el(doc, 'button', className, label);
	node.type = 'button';
	node.addEventListener('click', onClick);
	return node;
}

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url ?? ''; }
}


/** A confirmed finding as a compact, scannable card. */
export function renderFindingCard(finding, session, { onOpen } = {}, doc = document) {
	// One compact line per finding: the conversation stays readable; the full
	// evidence, screenshot and fix prompt live in the Findings tab.
	const card = el(doc, 'article', 'qa-card qa-finding-card is-compact');
	card.dataset.severity = finding.severity;
	const row = el(doc, onOpen ? 'button' : 'div', 'qa-finding-row');
	if (onOpen) {
		row.type = 'button';
		row.title = 'Open this finding with its evidence and fix prompt';
		row.addEventListener('click', () => onOpen(finding.id));
	}
	row.append(el(doc, 'span', `qa-sev qa-sev-${finding.severity}`, SEVERITY_LABEL[finding.severity] ?? finding.severity));
	const text = el(doc, 'span', 'qa-finding-text');
	text.append(el(doc, 'span', 'qa-card-title', finding.title));
	const where = [pathOf(finding.url), finding.viewports?.length ? finding.viewports.join(', ') : ''].filter(Boolean).join(' · ');
	if (where) text.append(el(doc, 'span', 'qa-where', where));
	row.append(text);
	if (finding.artifactId) row.append(el(doc, 'span', 'qa-has-shot', 'Screenshot'));
	card.append(row);
	return card;
}

/** The final report card: verdict, counts, summary and the next actions. */
export function renderReportCard(session, message, { onOpenReport, onDownloadPdf, onCopyAll, onOpen, onFindings } = {}, doc = document) {
	const report = session.report ?? {};
	// Finished runs open on the brief: verdict, what to fix first, then the summary on demand.
	const brief = renderReportBrief(session, { document: doc, compact: true, onFinding: onOpen, onFindings });
	if (brief) {
		const card = el(doc, 'section', 'qa-card qa-report-card qa-report-brief');
		card.dataset.verdict = report.verdict ?? 'partial';
		card.append(el(doc, 'h4', 'qa-card-title qa-brief-heading', 'Test complete'), brief);
		card.append(reportActions(session, { onOpenReport, onDownloadPdf, onCopyAll }, doc));
		return card;
	}
	const verdict = VERDICT[report.verdict] ?? VERDICT.partial;
	const card = el(doc, 'section', 'qa-card qa-report-card');
	card.dataset.verdict = report.verdict ?? 'partial';
	const head = el(doc, 'div', 'qa-report-head');
	const badge = el(doc, 'span', `qa-verdict qa-verdict-${verdict.tone}`, verdict.label);
	const titles = el(doc, 'div');
	titles.append(el(doc, 'h4', 'qa-card-title', 'Test complete'), el(doc, 'p', 'qa-where', verdict.line));
	head.append(badge, titles);
	card.append(head);
	const counts = report.bySeverity ?? {};
	const row = el(doc, 'div', 'qa-counts');
	for (const severity of ['critical', 'high', 'medium', 'low', 'info']) {
		const cell = el(doc, 'div', `qa-count qa-count-${severity}${counts[severity] ? '' : ' is-zero'}`);
		cell.append(el(doc, 'strong', '', String(counts[severity] ?? 0)), el(doc, 'span', '', SEVERITY_LABEL[severity]));
		row.append(cell);
	}
	card.append(row);
	card.append(el(doc, 'p', 'qa-summary', report.summary ?? message.text ?? ''));
	const gaps = report.notCovered ?? [];
	if (gaps.length) {
		const list = el(doc, 'details', 'qa-gaps');
		list.append(el(doc, 'summary', '', `Not tested (${gaps.length})`));
		const items = el(doc, 'ul');
		for (const gap of gaps.slice(0, 6)) items.append(el(doc, 'li', '', gap));
		list.append(items);
		card.append(list);
	}
	const notes = report.notes ?? [];
	if (notes.length) {
		const list = el(doc, 'details', 'qa-gaps qa-notes');
		list.append(el(doc, 'summary', '', `Notes (${notes.length})`));
		const items = el(doc, 'ul');
		for (const line of notes.slice(0, 6)) items.append(el(doc, 'li', '', line));
		list.append(items);
		card.append(list);
	}
	card.append(reportActions(session, { onOpenReport, onDownloadPdf, onCopyAll }, doc));
	return card;
}

function reportActions(session, { onOpenReport, onDownloadPdf, onCopyAll }, doc) {
	const actions = el(doc, 'div', 'qa-card-actions');
	if (onOpenReport) actions.append(button(doc, 'View full results', onOpenReport, 'btn btn-primary btn-sm'));
	if (onDownloadPdf) actions.append(button(doc, 'Download PDF', onDownloadPdf));
	if (onCopyAll && (session.findings?.length ?? 0) > 0) {
		const label = 'Copy all fix prompts';
		const all = button(doc, label, () => onCopyAll(all, label));
		actions.append(all);
	}
	return actions;
}

/**
 * Renders the body of a QA engine message. `markdown` is the app's renderer.
 * Returns a node to place inside the message bubble.
 */
export function renderQaMessageBody(message, session, actions = {}, { markdown, doc = document } = {}) {
	if (message.kind === 'qa-finding') {
		const id = String(message.id ?? '').replace(/^qaf-/, '');
		const finding = session.findings?.find(item => item.id === id);
		if (finding) return renderFindingCard(finding, session, actions, doc);
	}
	if (message.kind === 'qa-report' && session.report) return renderReportCard(session, message, actions, doc);
	if (message.kind === 'sqa-report' && session.report) return renderSqaReportCard(session, message, actions, doc);
	if (message.kind === 'founder-report' && session.founder?.report) return renderFounderReportCard(session, message, actions, doc);
	if (message.kind === 'founder-rec' && session.founder?.report) return renderFounderRecCard(session, message, actions, doc);
	const body = el(doc, 'div', 'msg-body md');
	body.innerHTML = markdown ? markdown(message.text ?? '') : '';
	if (!markdown) body.textContent = message.text ?? '';
	return body;
}
