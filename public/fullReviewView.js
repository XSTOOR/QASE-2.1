/**
 * Full review view: the three parts of the review (QA testing, Compliance,
 * Founder review) while they run, then the combined report — one summary and
 * one list of issues, where a problem found by two parts is shown once.
 *
 * The parent run's state is `session.fullReview` (server/fullReview/state.js).
 * Each part is an ordinary run that opens in its own view. Built with DOM APIs
 * only: titles and summaries come from the site and the models.
 */

export const PART_LABEL = { qa: 'QA testing', sqa: 'Compliance', founder: 'Founder review' };

const PART_PURPOSE = {
	qa: 'Bugs, accessibility, performance and security in the browser',
	sqa: 'The laws and standards that apply to the product',
	founder: 'What helps or stops visitors from signing up'
};

const OVERALL_TONE = { action_needed: 'fail', issues_found: 'gap', clean: 'pass', incomplete: 'muted' };
const BRIEF_TONE = { bad: 'fail', warn: 'gap', good: 'pass', muted: 'muted' };

export function isFullReviewRun(session) {
	return session?.mode === 'full' && Boolean(session.fullReview);
}

/** The Report tab badge: open issues once finished, otherwise parts done. */
export function fullReviewBadge(session) {
	if (!isFullReviewRun(session)) return '';
	const report = session.fullReview.report;
	if (report) return report.issues.length ? String(report.issues.length) : '✓';
	const children = session.fullReview.children ?? [];
	return `${children.filter(child => child.phase === 'finished').length}/${children.length}`;
}

function node(doc, tag, className, text) {
	const item = doc.createElement(tag);
	if (className) item.className = className;
	if (text !== undefined && text !== null) item.textContent = String(text);
	return item;
}

/** What one part is doing, in words a person reads at a glance. */
export function partState(child) {
	if (child.phase === 'waiting') return { tone: 'muted', label: 'Waiting to start' };
	if (child.phase === 'running') {
		if (child.waitingFor) return { tone: 'gap', label: 'Waiting for your answer' };
		if (child.status === 'interrupted') return { tone: 'gap', label: 'Resuming after a restart' };
		return { tone: 'info', label: child.detail && child.detail !== 'running' ? child.detail : 'Running' };
	}
	if (child.status === 'done') return { tone: 'pass', label: 'Finished' };
	if (child.status === 'idle') return { tone: 'muted', label: child.detail || 'Not started' };
	return { tone: 'fail', label: child.detail ? `Did not finish: ${child.detail}` : 'Did not finish' };
}

function partRow(doc, child, part, actions) {
	const row = node(doc, 'li', 'fr-part');
	row.dataset.mode = child.mode;
	const head = node(doc, 'div', 'fr-part-head');
	const name = node(doc, 'div', 'fr-part-name');
	name.append(node(doc, 'strong', '', PART_LABEL[child.mode]), node(doc, 'span', 'fr-part-purpose', PART_PURPOSE[child.mode]));
	head.append(name);
	if (actions?.openRun) {
		const open = node(doc, 'button', 'fr-open', `Open ${PART_LABEL[child.mode]}`);
		open.type = 'button';
		open.onclick = () => actions.openRun(child.sessionId);
		head.append(open);
	}
	const facts = node(doc, 'div', 'fr-part-facts');
	const state = partState(child);
	const status = node(doc, 'span', 'fr-status', state.label);
	status.dataset.tone = state.tone;
	facts.append(status);
	const verdictLabel = part?.verdictLabel ?? child.verdictLabel;
	if (verdictLabel && child.phase === 'finished') {
		const verdict = node(doc, 'span', 'fr-verdict', child.mode === 'founder' && (part?.readiness ?? child.readiness) != null ? `${verdictLabel} · ${part?.readiness ?? child.readiness}/100` : verdictLabel);
		facts.append(verdict);
	}
	if (child.phase !== 'waiting' && Number.isFinite(child.findings)) facts.append(node(doc, 'span', 'fr-count', `${child.findings} finding${child.findings === 1 ? '' : 's'}`));
	row.append(head, facts);
	return row;
}

function issueItem(doc, issue, actions) {
	const item = node(doc, 'li', 'fr-issue');
	const head = node(doc, 'div', 'fr-issue-head');
	const severity = node(doc, 'span', 'fr-sev', issue.severity);
	severity.dataset.severity = issue.severity;
	head.append(severity, node(doc, 'span', 'fr-issue-title', issue.title));
	item.append(head);
	if (issue.requirement) item.append(node(doc, 'div', 'fr-issue-req', `Requirement: ${issue.requirement}`));
	const meta = node(doc, 'div', 'fr-issue-meta');
	meta.append(node(doc, 'span', 'fr-issue-found', issue.merged ? `Found by ${issue.sources.map(source => source.label).join(' and ')}` : `Found by ${issue.sources[0].label}`));
	if (issue.url) meta.append(node(doc, 'span', 'fr-issue-url', issue.url));
	item.append(meta);
	if (issue.merged || issue.fix) {
		const more = node(doc, 'details', 'fr-issue-more');
		more.append(node(doc, 'summary', '', issue.merged ? 'How each part reported it' : 'How to fix it'));
		if (issue.merged) {
			const list = node(doc, 'ul', 'fr-sources');
			for (const source of issue.sources) {
				const entry = node(doc, 'li');
				entry.append(node(doc, 'strong', '', `${source.label}: `), doc.createTextNode(source.title));
				if (actions?.openRun) {
					const open = node(doc, 'button', 'fr-link', 'Open');
					open.type = 'button';
					open.onclick = () => actions.openRun(source.sessionId, source.findingId);
					entry.append(doc.createTextNode(' '), open);
				}
				list.append(entry);
			}
			more.append(list);
		}
		if (issue.fix) more.append(node(doc, 'p', 'fr-fix', issue.fix));
		item.append(more);
	}
	return item;
}

/**
 * The final brief (server/fullReview/brief.js): the verdict, what it means, the
 * three answers, what to fix first and who should fix it, the plan, what is
 * working, and what was and was not checked. `variant: 'chat'` is the card
 * posted in the conversation; `'panel'` is the top of the Full review tab.
 */
export function renderFinalBrief(brief, actions = {}, { variant = 'panel', overall, doc = document } = {}) {
	const chat = variant === 'chat';
	const wrap = node(doc, 'section', `fr-brief fr-brief--${variant}`);
	wrap.setAttribute('aria-label', 'Final report');
	const head = node(doc, 'header', 'fr-brief-head');
	head.append(node(doc, 'div', 'fr-kicker', chat ? 'Final report · Full review' : 'Final report'));
	const title = node(doc, chat ? 'h3' : 'h2', 'fr-title', brief.headline);
	title.dataset.tone = OVERALL_TONE[overall ?? brief.overall] ?? 'muted';
	head.append(title, node(doc, 'p', 'fr-meaning', brief.meaning));
	wrap.append(head);

	const glance = node(doc, 'div', 'fr-glance');
	glance.setAttribute('aria-label', 'At a glance');
	for (const part of brief.glance ?? []) {
		const row = node(doc, 'div', 'fr-glance-row');
		const question = node(doc, 'div', 'fr-glance-q');
		question.append(node(doc, 'strong', '', part.question), node(doc, 'span', '', part.name));
		const answer = node(doc, 'div', 'fr-glance-a');
		const pill = node(doc, 'span', 'fr-pill', part.status);
		pill.dataset.tone = BRIEF_TONE[part.tone] ?? 'muted';
		answer.append(pill, node(doc, 'span', 'fr-glance-fact', part.fact));
		if (part.detail && !chat) answer.append(node(doc, 'p', 'fr-glance-detail', part.detail));
		row.append(question, answer);
		if (actions.openRun && part.sessionId) {
			const open = node(doc, 'button', 'fr-link', 'Open');
			open.type = 'button';
			open.setAttribute('aria-label', `Open ${part.name}`);
			open.onclick = () => actions.openRun(part.sessionId);
			row.append(open);
		}
		glance.append(row);
	}
	wrap.append(glance);

	const fixes = (brief.topFixes ?? []).slice(0, chat ? 3 : 5);
	if (fixes.length) {
		const section = node(doc, 'section', 'fr-fixes');
		section.append(node(doc, chat ? 'h4' : 'h3', '', 'Fix these first'));
		const list = node(doc, 'ol', 'fr-fix-list');
		for (const item of fixes) {
			const entry = node(doc, 'li', 'fr-fix');
			const top = node(doc, 'div', 'fr-fix-top');
			const severity = node(doc, 'span', 'fr-sev', item.severity);
			severity.dataset.severity = item.severity;
			top.append(node(doc, 'strong', 'fr-fix-title', item.title), severity);
			entry.append(top, node(doc, 'p', 'fr-fix-why', item.why));
			const meta = [`Who: ${item.owner}`, item.laws?.length ? `Affects ${item.laws.join(', ')}` : '', `Found by ${item.foundBy.join(' and ')}`].filter(Boolean).join(' · ');
			entry.append(node(doc, 'div', 'fr-fix-meta', meta));
			if (item.fix && !chat) {
				const more = node(doc, 'details', 'fr-issue-more');
				more.append(node(doc, 'summary', '', 'How to fix it'), node(doc, 'p', 'fr-fix', item.fix));
				entry.append(more);
			}
			list.append(entry);
		}
		section.append(list);
		if (chat && (brief.topFixes?.length ?? 0) > fixes.length) section.append(node(doc, 'p', 'fr-note', `${brief.totals.toFix - fixes.length} more in the full report.`));
		wrap.append(section);
	}

	const plan = node(doc, 'section', 'fr-plan');
	plan.append(node(doc, chat ? 'h4' : 'h3', '', 'Plan'));
	const tiles = node(doc, 'div', 'fr-plan-tiles');
	for (const [count, label, tone] of [[brief.plan.beforeLaunch, 'Before launch', 'fail'], [brief.plan.soonAfter, 'Soon after', 'gap'], [brief.plan.whenYouCan, 'When you can', 'muted']]) {
		const tile = node(doc, 'div', 'fr-plan-tile');
		tile.dataset.tone = count ? tone : 'muted';
		tile.append(node(doc, 'strong', '', count), node(doc, 'span', '', label));
		tiles.append(tile);
	}
	plan.append(tiles);
	if (brief.plan.owners?.length) plan.append(node(doc, 'p', 'fr-note', `By owner: ${brief.plan.owners.map(owner => `${owner.owner} ${owner.count}`).join(' · ')}`));
	wrap.append(plan);

	const working = (brief.working ?? []).slice(0, chat ? 3 : 5);
	if (working.length) {
		const section = node(doc, 'section', 'fr-working');
		section.append(node(doc, chat ? 'h4' : 'h3', '', 'What’s working well'));
		const list = node(doc, 'ul', 'fr-ok');
		for (const item of working) {
			const entry = node(doc, 'li');
			entry.append(node(doc, 'strong', '', item.text));
			if (item.why && !chat) entry.append(doc.createTextNode(` — ${item.why}`));
			list.append(entry);
		}
		section.append(list);
		wrap.append(section);
	}

	const scope = node(doc, chat ? 'details' : 'section', 'fr-scope');
	if (chat) scope.append(node(doc, 'summary', '', 'What was checked'));
	else scope.append(node(doc, 'h3', '', 'What was checked'));
	const checked = node(doc, 'ul');
	for (const line of brief.checked ?? []) checked.append(node(doc, 'li', '', line));
	scope.append(checked);
	if (brief.notChecked?.length) {
		scope.append(node(doc, 'h4', '', 'Not checked'));
		const missing = node(doc, 'ul');
		for (const line of brief.notChecked) missing.append(node(doc, 'li', '', line));
		scope.append(missing);
	}
	wrap.append(scope);
	wrap.append(node(doc, 'p', 'fr-disclaimer', brief.disclaimer));

	const bar = node(doc, 'div', 'fr-actions');
	if (chat && actions.openReport) bar.append(actionButton(doc, 'Open the full report', actions.openReport, 'btn btn-primary btn-sm'));
	if (actions.downloadPdf) bar.append(actionButton(doc, 'Download PDF', actions.downloadPdf, chat ? 'btn btn-ghost btn-sm' : 'fr-download'));
	if (actions.downloadMarkdown) bar.append(actionButton(doc, 'Download Markdown', actions.downloadMarkdown, chat ? 'btn btn-ghost btn-sm' : 'fr-download'));
	if (bar.children.length) wrap.append(bar);
	return wrap;
}

function actionButton(doc, label, onClick, className) {
	const item = node(doc, 'button', className, label);
	item.type = 'button';
	item.onclick = () => onClick();
	return item;
}

export function renderFullReview(session, actions = {}, doc = document) {
	const wrap = node(doc, 'section', 'fr');
	wrap.setAttribute('aria-label', 'Full review');
	if (!isFullReviewRun(session)) { wrap.append(node(doc, 'p', 'feed-empty', 'This is not a Full review.')); return wrap; }
	const state = session.fullReview;
	const report = state.report;
	const children = state.children ?? [];
	const parts = new Map((report?.parts ?? []).map(part => [part.mode, part]));

	if (report?.brief) {
		wrap.append(renderFinalBrief(report.brief, { openRun: actions.openRun, downloadPdf: actions.downloadPdf, downloadMarkdown: actions.downloadMarkdown }, { variant: 'panel', overall: report.overall, doc }));
		const partsHeading = node(doc, 'h3', 'fr-section-title', 'The three parts');
		wrap.append(partsHeading);
	}
	const head = node(doc, 'header', 'fr-head');
	if (report?.brief) head.hidden = true;
	const title = node(doc, 'h2', 'fr-title', report ? report.overallLabel : `Reviewing ${state.targetUrl ?? session.targetUrl ?? 'the product'}`);
	if (report) title.dataset.tone = OVERALL_TONE[report.overall] ?? 'muted';
	head.append(title);
	const done = children.filter(child => child.phase === 'finished').length;
	head.append(node(doc, 'p', 'fr-sub', report
		? report.summary.replace(/^[^.]*\.\s*/, '')
		: `${done} of ${children.length} parts done. Each part is a full run of its own; open one to follow it in detail. The combined report appears here when all three finish.`));
	if (report && actions.downloadMarkdown) {
		const download = node(doc, 'button', 'fr-download', 'Download report (Markdown)');
		download.type = 'button';
		download.onclick = () => actions.downloadMarkdown();
		head.append(download);
	}
	wrap.append(head);

	const list = node(doc, 'ol', 'fr-parts');
	list.setAttribute('aria-label', 'Parts of the review');
	for (const child of children) list.append(partRow(doc, child, parts.get(child.mode), actions));
	wrap.append(list);

	if (report) {
		const issues = node(doc, 'section', 'fr-issues');
		issues.append(node(doc, 'h3', '', report.brief ? `All issues (${report.issues.length})` : report.issues.length ? `Issues to act on (${report.issues.length})` : 'Issues to act on'));
		if (report.totals?.merged > 0) issues.append(node(doc, 'p', 'fr-note', `${report.totals.merged} finding${report.totals.merged === 1 ? ' was' : 's were'} reported by more than one part and ${report.totals.merged === 1 ? 'is' : 'are'} shown once.`));
		if (!report.issues.length) issues.append(node(doc, 'p', 'fr-note', 'No part of the review found an issue to act on.'));
		const items = node(doc, 'ol', 'fr-issue-list');
		for (const issue of report.issues) items.append(issueItem(doc, issue, actions));
		issues.append(items);
		wrap.append(issues);
		if (report.notCovered?.length && !report.brief) {
			const missing = node(doc, 'section', 'fr-missing');
			missing.append(node(doc, 'h3', '', 'Not covered'));
			const ul = node(doc, 'ul');
			for (const line of report.notCovered) ul.append(node(doc, 'li', '', line));
			missing.append(ul);
			wrap.append(missing);
		}
	}
	return wrap;
}

/** The note a part shows in its chat once its Full review has finished. */
export function renderFullReviewPointer(message, { openParent, doc = document } = {}) {
	const card = node(doc, 'div', 'fr-pointer');
	card.append(node(doc, 'div', 'fr-kicker', 'Full review'), node(doc, 'p', '', message.text ?? ''));
	if (openParent) {
		const open = node(doc, 'button', 'btn btn-primary btn-sm', 'Open the final report');
		open.type = 'button';
		open.onclick = () => openParent();
		card.append(open);
	}
	return card;
}
