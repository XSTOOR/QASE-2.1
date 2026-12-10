/**
 * The combined Full review report: one summary across QA, compliance and the
 * Founder review, and one list of issues where the same problem found by two
 * modes is shown once (an accessibility bug QA found and the WCAG/ADA
 * requirement it breaks are one fix, not two).
 */
import { MODE_LABEL, childVerdict } from './state.js';

const SEVERITY_RANK = ['critical', 'high', 'medium', 'low', 'info'];
const rank = severity => { const index = SEVERITY_RANK.indexOf(severity); return index < 0 ? SEVERITY_RANK.length : index; };

/**
 * Topics that two different modes can both report. A QA finding and a
 * compliance finding merge only when they share one of these topics and the
 * same page (or one of them is about the whole site); business advice merges
 * with a QA finding only on page speed. Anything else stays separate.
 */
export const OVERLAP_TOPICS = Object.freeze([
	['contrast', /\bcontrast\b/i],
	['alt_text', /\balt\b(?! key)|alternative text|text alternative|images? (?:without|missing|lack) (?:a )?(?:text|description)/i],
	['form_labels', /\b(?:unlabel+ed|form labels?|missing labels?|labels? (?:is|are) missing|no (?:accessible )?label|without (?:a )?labels?)\b/i],
	['keyboard', /\bkeyboard\b|focus (?:order|indicator|outline|visible)|tab order|focus trap/i],
	['language', /\blang(?:uage)? (?:attribute|is not declared|not declared)|page language/i],
	['captions', /\bcaptions?\b|\btranscripts?\b|audio description/i],
	['skip_link', /skip (?:link|to (?:main )?content)|\blandmarks?\b/i],
	['touch_targets', /touch targets?|target size|tap targets?/i],
	['zoom', /\bzoom\b|user-scalable|maximum-scale|pinch/i],
	['cookie_consent', /\bcookie (?:consent|banner|notice)|consent (?:banner|prompt)|tracking before consent|sets cookies before/i],
	['privacy_policy', /privacy (?:policy|notice)/i],
	['https', /\bhsts\b|strict-transport|not served over https|redirect to https|mixed content/i],
	['security_headers', /content-security-policy|\bcsp\b|x-frame-options|clickjack|x-content-type-options|nosniff/i],
	['accessibility_statement', /accessibility statement/i],
	['speed', /\bslow\b|load(?:ing)? time|largest contentful paint|\blcp\b|page speed|takes? \d+(?:\.\d+)? ?s(?:econds)? to load/i]
]);

const BUSINESS_TOPICS = new Set(['speed', 'privacy_policy', 'cookie_consent', 'accessibility_statement']);

/**
 * What the issue list shows as the title. Compliance findings are titled with the
 * requirement they test ("1.4.3: Text has sufficient contrast"), which reads like a
 * pass in a list of problems; their observed problem ("1 text element has
 * insufficient colour contrast — …") leads instead, and the requirement follows.
 */
export function issueTitle(mode, finding) {
	if (mode !== 'sqa') return finding.title;
	const headline = String(finding.actual ?? '').split(' — ')[0].trim();
	return headline && headline.length <= 160 ? headline : finding.title;
}

export function findingTopics(finding) {
	const text = `${finding.title ?? ''} ${finding.actual ?? ''}`;
	return OVERLAP_TOPICS.filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
}

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.host}${parsed.pathname.replace(/\/+$/, '') || '/'}`; } catch { return undefined; }
}

/** Two findings point at the same place: the same page, or one is about the whole site (its home page). */
function samePlace(a, b) {
	const pa = pathOf(a.url), pb = pathOf(b.url);
	if (!pa || !pb) return true;
	if (pa === pb) return true;
	const home = value => value.endsWith('/') && value.indexOf('/') === value.length - 1;
	return pa.split('/')[0] === pb.split('/')[0] && (home(pa) || home(pb));
}

/**
 * One list of issues across the three modes. Each entry keeps every source
 * finding (mode, run, finding id) so the reader can open the original.
 */
export function mergeFindings(children) {
	const entries = [];
	for (const { mode, sessionId, findings } of children) {
		for (const finding of findings ?? []) {
			if (finding.status === 'wont_fix') continue;
			entries.push({ mode, sessionId, finding, topics: findingTopics(finding) });
		}
	}
	const groups = [];
	for (const entry of entries) {
		// Never merge two findings of the same mode: each engine already merges its own duplicates.
		const match = groups.find(group => !group.modes.has(entry.mode)
			&& entry.topics.some(topic => group.topics.has(topic) && (entry.mode === 'founder' || group.modes.has('founder') ? BUSINESS_TOPICS.has(topic) : true))
			&& group.items.some(item => samePlace(item.finding, entry.finding)));
		if (match) {
			match.items.push(entry);
			match.modes.add(entry.mode);
			for (const topic of entry.topics) match.topics.add(topic);
		} else {
			groups.push({ items: [entry], modes: new Set([entry.mode]), topics: new Set(entry.topics) });
		}
	}
	return groups.map(group => {
		const items = [...group.items].sort((a, b) => rank(a.finding.severity) - rank(b.finding.severity));
		const lead = items[0].finding;
		const requirement = items.find(item => item.mode === 'sqa')?.finding.title;
		return {
			title: issueTitle(items[0].mode, lead),
			...(requirement ? { requirement } : {}),
			severity: lead.severity ?? 'medium',
			category: lead.category,
			url: lead.url,
			fix: lead.fix,
			modes: [...group.modes],
			merged: items.length > 1,
			topics: [...group.topics],
			sources: items.map(({ mode, sessionId, finding }) => ({ mode, label: MODE_LABEL[mode], sessionId, findingId: finding.id, title: issueTitle(mode, finding), severity: finding.severity }))
		};
	}).sort((a, b) => rank(a.severity) - rank(b.severity) || b.sources.length - a.sources.length);
}

const OVERALL = {
	incomplete: 'Part of the review did not finish',
	action_needed: 'Action needed before launch',
	issues_found: 'Issues to fix',
	clean: 'No issues found'
};

/** The parent's report, built from the three children's finished runs. */
export function buildFullReviewReport({ parent, children, now = Date.now() }) {
	const parts = children.map(({ mode, sessionId, session, status }) => {
		const verdict = session ? childVerdict(mode, session) : undefined;
		const finished = session?.status === 'done' && Boolean(verdict);
		return {
			mode, label: MODE_LABEL[mode], sessionId,
			status: session?.status ?? status ?? 'missing',
			finished,
			verdict: verdict?.id, verdictLabel: verdict?.label ?? (session?.status === 'error' ? 'Did not finish' : 'Not finished'),
			summary: String((mode === 'founder' ? session?.founder?.report?.summary : session?.report?.summary) ?? '').slice(0, 1200),
			findings: (session?.findings ?? []).length,
			...(mode === 'founder' ? { readiness: session?.founder?.report?.readiness ?? null } : {}),
			...(session?.status === 'error' ? { error: String(session.statusDetail ?? 'The run stopped with an error.').slice(0, 300) } : {})
		};
	});
	const issues = mergeFindings(children.map(({ mode, sessionId, session }) => ({ mode, sessionId, findings: session?.findings ?? [] })));
	const counts = Object.fromEntries(SEVERITY_RANK.map(severity => [severity, issues.filter(item => item.severity === severity).length]));
	const byPart = Object.fromEntries(parts.map(part => [part.mode, part]));
	const serious = issues.some(item => ['critical', 'high'].includes(item.severity))
		|| byPart.qa?.verdict === 'fail' || byPart.sqa?.verdict === 'non_compliant' || ['not_ready', 'major_gaps'].includes(byPart.founder?.verdict);
	const overall = parts.some(part => !part.finished) ? 'incomplete' : serious ? 'action_needed' : issues.length ? 'issues_found' : 'clean';
	const total = children.reduce((sum, { session }) => sum + (session?.findings?.length ?? 0), 0);
	const mergedAway = total - issues.length;
	const summary = [
		`${OVERALL[overall]}.`,
		...parts.map(part => `${part.label}: ${part.verdictLabel}${part.mode === 'founder' && part.readiness !== null && part.readiness !== undefined ? ` (${part.readiness}/100)` : ''}${part.finished ? `, ${part.findings} finding${part.findings === 1 ? '' : 's'}` : ''}.`),
		issues.length ? `${issues.length} issue${issues.length === 1 ? '' : 's'} to act on${mergedAway > 0 ? ` (${mergedAway} found by more than one part of the review, shown once)` : ''}.` : ''
	].filter(Boolean).join(' ');
	return {
		ts: now,
		engine: 'qase-full-review',
		targetUrl: parent.fullReview?.targetUrl ?? parent.targetUrl,
		overall, overallLabel: OVERALL[overall],
		summary,
		parts,
		issues,
		counts,
		totals: { findings: total, issues: issues.length, merged: Math.max(0, mergedAway) },
		notCovered: parts.filter(part => !part.finished).map(part => `${part.label} did not finish${part.error ? `: ${part.error}` : '.'} Its findings so far are included.`)
	};
}

/** Markdown export of the combined report. */
export function buildFullReviewMarkdown(parent) {
	const report = parent.fullReview?.report;
	if (!report) return undefined;
	const brief = report.brief;
	const lines = [`# Full review — ${report.targetUrl ?? parent.title}`, ''];
	if (brief) {
		lines.push(`## ${brief.headline}`, '', brief.meaning, '', '| | Result | |', '| --- | --- | --- |');
		for (const part of brief.glance) lines.push(`| ${part.question} | ${part.status} | ${part.fact} |`);
		if (brief.topFixes.length) {
			lines.push('', '## Fix these first', '');
			brief.topFixes.forEach((item, index) => lines.push(`${index + 1}. **${item.title.replace(/\|/g, '\\|')}** — ${item.why} *Who: ${item.owner}.*${item.laws.length ? ` *Affects: ${item.laws.join(', ')}.*` : ''}`));
		}
		lines.push('', '## Plan', '', `- Before launch: ${brief.plan.beforeLaunch}`, `- Soon after: ${brief.plan.soonAfter}`, `- When you can: ${brief.plan.whenYouCan}`, `- By owner: ${brief.plan.owners.map(owner => `${owner.owner} ${owner.count}`).join(', ')}`);
		if (brief.working.length) lines.push('', '## What is working well', '', ...brief.working.map(item => `- ${item.text}${item.why ? ` — ${item.why}` : ''}`));
		if (brief.checked.length) lines.push('', '## What was checked', '', ...brief.checked.map(item => `- ${item}`));
		if (brief.notChecked.length) lines.push('', '## Not checked', '', ...brief.notChecked.map(item => `- ${item}`));
		lines.push('', `_${brief.disclaimer}_`, '');
	} else {
		lines.push(`**${report.overallLabel}.** ${report.summary.replace(/^[^.]*\.\s*/, '')}`, '');
	}
	lines.push('## Results by part', '', '| Part | Result | Findings |', '| --- | --- | --- |');
	for (const part of report.parts) lines.push(`| ${part.label} | ${part.verdictLabel}${part.mode === 'founder' && part.readiness != null ? ` (${part.readiness}/100)` : ''} | ${part.finished ? part.findings : '—'} |`);
	lines.push('', '## All issues', '');
	if (!report.issues.length) lines.push('None.');
	for (const issue of report.issues) {
		lines.push(`- **[${issue.severity}] ${issue.title.replace(/\|/g, '\\|')}** — ${issue.sources.map(source => source.label).join(' + ')}${issue.url ? ` · ${issue.url}` : ''}`);
		if (issue.requirement) lines.push(`  - Requirement: ${issue.requirement}`);
		if (issue.merged) for (const source of issue.sources.slice(1)) lines.push(`  - Also: ${source.label}: ${source.title}`);
		if (issue.fix) lines.push(`  - Fix: ${String(issue.fix).replace(/\s+/g, ' ').slice(0, 400)}`);
	}
	for (const part of report.parts) if (part.summary) lines.push('', `## ${part.label}`, '', part.summary);
	if (report.notCovered.length && !brief) lines.push('', '## Not covered', '', ...report.notCovered.map(item => `- ${item}`));
	return `${lines.join('\n')}\n`;
}
