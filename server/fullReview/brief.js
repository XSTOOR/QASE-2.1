/**
 * The Full review's final brief: the combined result of QA testing, the
 * compliance assessment and the Founder review, written for a reader who is
 * not technical — an owner, a manager, a client.
 *
 * Everything here is derived from the three parts' own results, without a
 * model: every number, issue and law named in the brief traces back to a
 * finding or a report field, so the brief never says more than the review
 * found. It answers, in order: what is the verdict, what does it mean, what
 * should be fixed first and by whom, what is already good, and what was and
 * was not checked.
 */
import { findingTopics, issueTitle } from './report.js';

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const rank = severity => SEVERITY_RANK[severity] ?? 5;

/** Long names of laws and standards, shortened to the abbreviation they already carry. */
const KNOWN_SHORT_NAMES = [[/\bEU Artificial Intelligence Act\b/g, 'EU AI Act'], [/\bArtificial Intelligence Act\b/g, 'AI Act']];

export function shortLawNames(text) {
	let value = String(text ?? '');
	for (const [pattern, short] of KNOWN_SHORT_NAMES) value = value.replace(pattern, short);
	return value
		.replace(/\b([A-Z][A-Za-z,'’.\- ]{6,90}?)\s+\(([A-Z][A-Za-z0-9/.\- ]{1,14})\)/g, (_match, _long, abbreviation) => abbreviation)
		.replace(/\s{2,}/g, ' ')
		.trim();
}

/** The law or standard a compliance finding belongs to, by its short name. */
export function lawOf(finding) {
	const short = shortLawNames(finding?.title ?? '');
	const head = short.split(/\s+(?:Art\.|Article|Req\.|§|Annex|Section|Rule|Principle|Recital|\d)/)[0].split(':')[0].trim();
	return head && head.length <= 40 ? head : undefined;
}

/** Who usually fixes this kind of problem. */
export function ownerOf(mode, finding) {
	const text = `${finding?.title ?? ''} ${finding?.actual ?? ''}`;
	if (mode === 'founder') return 'Product & marketing';
	if (mode === 'sqa') {
		if (/\b(WCAG|ADA|EAA|Section 508|EN 301 549|accessib)/i.test(text) && !/statement|policy|feedback mechanism/i.test(text)) return 'Developer';
		if (/\b(PCI|OWASP|HTTPS|TLS|HSTS|Content-Security-Policy|CSP|header|encrypt|clickjack|frame)/i.test(text)) return 'Developer';
		if (/\b(AI Act|artificial intelligence|model|training data)/i.test(text)) return 'Product & legal';
		return 'Legal & privacy';
	}
	if (['seo', 'content'].includes(finding?.category)) return 'Marketing & content';
	return 'Developer';
}

const TOPIC_WHY = {
	https: 'Information visitors send to the site can be read or changed on the way, and browsers may show the site as not secure.',
	security_headers: 'Browsers get no instructions to block common attacks, such as harmful scripts or your pages being shown inside other sites.',
	contrast: 'Some text is hard to read, especially for people with low vision or on a bright screen.',
	alt_text: 'People who use screen readers are not told what the images show.',
	form_labels: 'People who use screen readers cannot tell what to type into the form.',
	keyboard: 'People who cannot use a mouse cannot reach or use part of the site.',
	language: 'Screen readers may read the page aloud in the wrong language.',
	captions: 'Deaf and hard-of-hearing visitors miss what is said in videos.',
	skip_link: 'Keyboard users have to move through the whole menu on every page.',
	touch_targets: 'Buttons and links are hard to tap accurately on a phone.',
	zoom: 'Visitors cannot zoom in to read small text.',
	cookie_consent: 'Tracking visitors before they agree breaks EU and UK privacy rules and can lead to fines.',
	privacy_policy: 'Visitors are not told clearly how their data is used, which privacy laws require.',
	accessibility_statement: 'Disabled visitors have no way to report problems, which several accessibility laws require.',
	speed: 'Slow or jumpy pages lose visitors before they see your offer.'
};

const CATEGORY_WHY = {
	security: 'Leaves the site and its visitors more exposed to common attacks.',
	functional: 'Something on the site does not work the way visitors expect.',
	interaction: 'Something on the site does not work the way visitors expect.',
	animation: 'The page moves or changes in a way that gets in visitors’ way.',
	layout: 'The page looks broken or is hard to use on some screens.',
	visual: 'The page looks broken or is hard to use on some screens.',
	responsive: 'The page looks broken or is hard to use on phones or tablets.',
	performance: 'Slow or jumpy pages lose visitors before they see your offer.',
	accessibility: 'Some visitors with disabilities cannot fully use this part of the site.',
	forms: 'Visitors can get stuck or send wrong information in a form.',
	navigation: 'Visitors cannot reach some pages the way they expect.',
	seo: 'The site is harder to find in search engines.',
	content: 'Visitors see wrong, missing or confusing text.'
};

/** Why an issue matters, in one plain sentence. */
export function whyItMatters(mode, finding) {
	if (mode === 'founder') {
		return /^\s*avoid\b/i.test(finding?.title ?? '')
			? 'Doing this now would waste money or hurt trust.'
			: 'Directly affects how many visitors become customers.';
	}
	const topic = findingTopics(finding).find(item => TOPIC_WHY[item]);
	if (topic) return TOPIC_WHY[topic];
	if (mode === 'sqa') {
		const text = `${finding?.title ?? ''}`;
		if (/GDPR|PECR|ePrivacy|Data Protection Act|FADP|nDSG/i.test(text)) return 'Falls short of European data-protection law, which can lead to fines and loss of customer trust.';
		if (/CCPA|CPRA|California/i.test(text)) return 'Falls short of California privacy law for visitors from the US.';
		if (/AI Act/i.test(text)) return 'Falls short of the EU AI Act’s transparency duties for AI products.';
		if (/PCI/i.test(text)) return 'Falls short of the security standard for taking card payments.';
		if (/WCAG|ADA|EAA|508|EN 301 549|accessib/i.test(text)) return 'Some visitors with disabilities cannot fully use the site, which accessibility laws require.';
		return 'A legal or industry requirement that applies to the product is not met yet.';
	}
	return CATEGORY_WHY[finding?.category] ?? 'Affects how well the site works for visitors.';
}

/** A title a non-technical reader understands. */
export function plainTitle(mode, finding) {
	if (mode === 'founder') return String(finding?.title ?? '').replace(/^\s*(do now|do next|later|next)\s*:\s*/i, '').trim();
	return plainRequirement(shortLawNames(issueTitle(mode, finding)));
}

/**
 * A compliance requirement with no observed problem ('GDPR Art. 27: EU
 * representative designated') reads like a pass in a list of things to fix:
 * say it is not met, name the law, and drop the article numbers.
 */
export function plainRequirement(title) {
	const match = String(title ?? '').match(/^(.{2,60}?)\s+(?:Art\.|Article|Req\.|§|Annex|Section|Rule|Recital|Principle|\d)[^:]{0,80}:\s*(.+)$/);
	if (!match) return title;
	return `Not met (${match[1].trim()}): ${match[2].trim()}`;
}

function hostOf(url) {
	try { return new URL(url).host.replace(/^www\./, ''); } catch { return url ?? 'the product'; }
}

function pathOf(url) {
	try { const parsed = new URL(url); return parsed.pathname === '/' ? 'Home page' : parsed.pathname; } catch { return undefined; }
}

/**
 * The issues to act on, with problems the same part reported under several
 * laws shown once (and every law listed), most serious first.
 */
export function actionItems(issues) {
	const items = [];
	for (const issue of issues ?? []) {
		const lead = issue.sources?.[0];
		const mode = lead?.mode ?? 'qa';
		if (mode === 'founder' && /^\s*(avoid|keep)\b/i.test(issue.title)) continue;
		const finding = { title: issue.title, actual: '', category: issue.category, url: issue.url };
		const title = mode === 'founder' ? plainTitle('founder', { title: issue.title }) : plainRequirement(shortLawNames(issue.title));
		const laws = (issue.sources ?? []).filter(source => source.mode === 'sqa').map(() => lawOf({ title: issue.requirement ?? '' })).filter(Boolean);
		const key = title.toLowerCase();
		const existing = items.find(item => item.key === key);
		if (existing) {
			for (const law of laws) if (!existing.laws.includes(law)) existing.laws.push(law);
			for (const label of issue.sources.map(source => source.label)) if (!existing.foundBy.includes(label)) existing.foundBy.push(label);
			if (rank(issue.severity) < rank(existing.severity)) existing.severity = issue.severity;
			existing.count++;
			continue;
		}
		items.push({
			key,
			title,
			severity: issue.severity,
			why: whyItMatters(mode, { ...finding, title: `${issue.title} ${issue.requirement ?? ''}` }),
			owner: ownerOf(mode, { ...finding, title: `${issue.title} ${issue.requirement ?? ''}` }),
			foundBy: [...new Set((issue.sources ?? []).map(source => source.label))],
			laws,
			where: pathOf(issue.url),
			fix: issue.fix ? clamp(issue.fix, 420) : undefined,
			count: 1,
			sources: (issue.sources ?? []).map(({ mode: from, sessionId, findingId }) => ({ mode: from, sessionId, findingId }))
		});
	}
	return items
		.sort((a, b) => rank(a.severity) - rank(b.severity) || b.foundBy.length - a.foundBy.length || b.laws.length - a.laws.length)
		.map(({ key: _key, ...item }) => item);
}

/**
 * The few fixes to lead with: the most serious overall, but always including
 * the most important item from each part, so an owner sees the product,
 * legal and engineering sides together.
 */
export function topFixes(items, limit = 5) {
	const chosen = [];
	for (const mode of ['founder', 'qa', 'sqa']) {
		const best = items.find(item => item.sources[0]?.mode === mode && rank(item.severity) <= 2);
		if (best && !chosen.includes(best)) chosen.push(best);
	}
	for (const item of items) {
		if (chosen.length >= limit) break;
		if (!chosen.includes(item)) chosen.push(item);
	}
	return chosen.slice(0, limit).sort((a, b) => items.indexOf(a) - items.indexOf(b));
}

const PART = {
	qa: { question: 'Does it work?', name: 'QA testing' },
	sqa: { question: 'Is it compliant?', name: 'Compliance' },
	founder: { question: 'Will it win customers?', name: 'Founder review' }
};

const QA_PLAIN = {
	pass: 'Works well',
	pass_with_issues: 'Works, with some problems to fix',
	partial: 'Works, with some problems to fix; a few checks did not finish',
	fail: 'Has problems that break parts of the site',
	blocked: 'Could not be tested'
};

const SQA_PLAIN = {
	non_compliant: 'Serious compliance gaps',
	gaps_found: 'Some compliance gaps',
	no_gaps_found: 'No gaps found in what was checked',
	not_assessed: 'Could not be assessed'
};

function qaGlance(session) {
	const report = session?.report ?? {};
	const pages = Number(String(report.covered?.[0] ?? '').match(/(\d+)\s+pages?/)?.[1]) || undefined;
	const findings = (session?.findings ?? []).length;
	return {
		status: QA_PLAIN[report.verdict] ?? 'Did not finish',
		tone: report.verdict === 'fail' ? 'bad' : ['pass_with_issues', 'partial'].includes(report.verdict) ? 'warn' : report.verdict === 'pass' ? 'good' : 'muted',
		fact: report.verdict ? `${findings} problem${findings === 1 ? '' : 's'} found${pages ? ` across ${pages} pages` : ''}` : 'No result',
		detail: firstSentence(report.summary)
	};
}

function sqaGlance(session) {
	const report = session?.report ?? {};
	const counts = report.counts ?? {};
	const laws = (report.frameworks ?? []).map(framework => shortLawNames(framework.name)).filter(Boolean);
	const facts = [
		Number.isFinite(counts.fail) ? `${counts.fail} not met` : '',
		Number.isFinite(counts.partial) && counts.partial ? `${counts.partial} partly met` : '',
		Number.isFinite(counts.pass) ? `${counts.pass} met` : ''
	].filter(Boolean);
	return {
		status: SQA_PLAIN[report.verdict] ?? report.verdictLabel ?? 'Did not finish',
		tone: report.verdict === 'non_compliant' ? 'bad' : report.verdict === 'gaps_found' ? 'warn' : report.verdict === 'no_gaps_found' ? 'good' : 'muted',
		fact: facts.length ? `Requirements: ${facts.join(', ')}` : 'No result',
		detail: laws.length ? `Checked against ${listWords(laws.slice(0, 6))}${laws.length > 6 ? ` and ${laws.length - 6} more` : ''}.` : '',
		laws,
		needsDocuments: counts.needs_documents ?? 0
	};
}

function founderGlance(session) {
	const report = session?.founder?.report ?? {};
	const score = Number.isFinite(report.readiness) ? report.readiness : undefined;
	return {
		status: report.verdictLabel ?? 'Did not finish',
		tone: ['not_ready', 'major_gaps'].includes(report.verdict) ? 'bad' : report.verdict === 'polish' ? 'warn' : report.verdict === 'ready' ? 'good' : 'muted',
		fact: score !== undefined ? `Readiness ${score}/100` : 'No result',
		detail: report.verdictLine ?? firstSentence(report.summary),
		score
	};
}

function firstSentence(text) {
	const value = String(text ?? '').replace(/\s+/g, ' ').trim();
	if (!value) return '';
	const match = value.match(/^.{20,260}?[.!?](?=\s+[A-Z(“"]|$)(?<!\b(?:e\.g|i\.e|vs|etc)\.)/);
	return (match ? match[0] : value.slice(0, 220)).trim();
}

/** Whole text when short; otherwise cut at a word boundary with an ellipsis. */
function clamp(text, max) {
	const value = String(text ?? '').replace(/\s+/g, ' ').trim();
	if (value.length <= max) return value;
	return `${value.slice(0, value.lastIndexOf(' ', max - 1)).replace(/[,;:.\s]+$/, '')}…`;
}

function listWords(items) {
	if (items.length <= 1) return items.join('');
	return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

function plural(count, word) {
	return `${count} ${word}${count === 1 ? '' : 's'}`;
}

const HEADLINE = {
	action_needed: 'Fix the most serious problems before launch',
	issues_found: 'Ready to launch, with fixes to schedule',
	clean: 'No problems found',
	incomplete: 'Part of the review did not finish'
};

/**
 * The final brief. `report` is the combined report (report.js); `children`
 * are the three parts' sessions.
 */
export function buildFinalBrief({ parent, report, children }) {
	const byMode = Object.fromEntries(children.map(child => [child.mode, child.session]));
	const target = report.targetUrl ?? parent.targetUrl;
	const host = hostOf(target);
	const items = actionItems(report.issues);
	const now = items.filter(item => rank(item.severity) <= 1);
	const soon = items.filter(item => item.severity === 'medium');
	const later = items.filter(item => rank(item.severity) >= 3);
	const owners = {};
	for (const item of items) owners[item.owner] = (owners[item.owner] ?? 0) + 1;
	const glance = {
		qa: byMode.qa ? qaGlance(byMode.qa) : undefined,
		sqa: byMode.sqa ? sqaGlance(byMode.sqa) : undefined,
		founder: byMode.founder ? founderGlance(byMode.founder) : undefined
	};

	const meaning = [
		`We checked ${host} three ways: whether it works, whether it meets the laws and standards that apply to it, and how well it turns visitors into customers.`,
		items.length
			? `We found ${plural(items.length, 'thing')} to fix: ${now.length} before launch, ${soon.length} soon after and ${later.length} when you can.`
			: 'None of the three parts found anything to fix.',
		report.overall === 'incomplete' ? 'One part did not finish, so this picture is not complete yet; see what was not covered.' : ''
	].filter(Boolean).join(' ');

	const working = [];
	for (const keep of byMode.founder?.founder?.report?.keep ?? []) {
		const title = String(keep.title ?? '').replace(/^\s*keep\s+(the\s+)?/i, '').trim();
		if (title) working.push({ text: title.charAt(0).toUpperCase() + title.slice(1), why: clamp(keep.why, 240), from: 'Founder review' });
		if (working.length >= 3) break;
	}
	const passed = byMode.sqa?.report?.counts?.pass;
	if (Number.isFinite(passed) && passed > 0) working.push({ text: `${passed} compliance requirements are already met`, from: 'Compliance' });
	const qaFindings = byMode.qa?.findings ?? [];
	if (byMode.qa?.report?.verdict && !qaFindings.some(finding => ['critical', 'high'].includes(finding.severity) && !['security', 'compliance'].includes(finding.category))) {
		working.push({ text: 'No serious functional bugs were found in the pages tested', from: 'QA testing' });
	}

	const checked = [];
	const covered = String(byMode.qa?.report?.covered?.[0] ?? '');
	const pages = Number(covered.match(/(\d+)\s+pages?/)?.[1]);
	if (pages) {
		const screens = ['desktop', /tablet/i.test(covered) ? 'tablet' : '', /mobile|phone/i.test(covered) ? 'phone' : ''].filter(Boolean);
		checked.push(`QA testing: ${plural(pages, 'page')} on ${listWords(screens)} screen sizes, for broken features, layout, accessibility, speed and security.`);
	}
	if (glance.sqa?.laws?.length) checked.push(`Compliance: ${glance.sqa.laws.length} laws and standards that apply to the product (${listWords(glance.sqa.laws.slice(0, 4))}${glance.sqa.laws.length > 4 ? ', …' : ''}).`);
	const lenses = byMode.founder?.founder?.report?.lenses?.length;
	if (lenses) checked.push(`Founder review: ${lenses} business areas, from first impression to pricing and trust.`);

	const notChecked = [];
	for (const part of report.parts ?? []) {
		if (!part.finished) notChecked.push(`${part.label} did not finish${part.error ? `: ${part.error}` : '.'}`);
	}
	const qaGaps = byMode.qa?.report?.notCovered?.length ?? 0;
	if (qaGaps) notChecked.push(`Some QA checks did not finish in the time available. The QA testing report lists them.`);
	if (glance.sqa?.needsDocuments) notChecked.push(`${plural(glance.sqa.needsDocuments, 'compliance requirement')} can only be confirmed with your own documents (policies, contracts, records), which the review cannot see.`);

	return {
		version: 1,
		target,
		host,
		overall: report.overall,
		headline: HEADLINE[report.overall] ?? report.overallLabel,
		meaning,
		glance: ['qa', 'sqa', 'founder'].filter(mode => glance[mode]).map(mode => ({
			mode, question: PART[mode].question, name: PART[mode].name,
			sessionId: children.find(child => child.mode === mode)?.sessionId,
			...glance[mode], laws: undefined, needsDocuments: undefined
		})),
		topFixes: topFixes(items),
		plan: {
			beforeLaunch: now.length,
			soonAfter: soon.length,
			whenYouCan: later.length,
			owners: Object.entries(owners).sort((a, b) => b[1] - a[1]).map(([owner, count]) => ({ owner, count }))
		},
		working: working.slice(0, 5),
		checked,
		notChecked,
		totals: { toFix: items.length, findings: report.totals?.findings ?? 0 },
		disclaimer: 'This is an automated review of what visitors can see. It is not legal advice or a certification. Compliance items that need documents can only be confirmed by you.'
	};
}

/** The brief as plain text: the chat fallback and the Markdown export's opening. */
/** The note each part shows once the Full review it belongs to has finished. */
export function pointerMessage(parentId, brief) {
	return {
		role: 'agent', kind: 'full-review-pointer', parentRunId: parentId,
		text: `This run was part of a Full review of ${brief.host}. The final report, which combines QA testing, compliance and the Founder review, is ready: ${brief.headline.toLowerCase()}.`
	};
}

export function briefText(brief) {
	const lines = [`${brief.headline}.`, '', brief.meaning, ''];
	for (const part of brief.glance) lines.push(`${part.question} ${part.status}. ${part.fact}.`);
	if (brief.topFixes.length) {
		lines.push('', 'Fix these first:');
		brief.topFixes.forEach((item, index) => lines.push(`${index + 1}. ${item.title} (${item.owner}). ${item.why}`));
	}
	return lines.join('\n');
}
