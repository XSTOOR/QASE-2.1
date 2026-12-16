/**
 * The report brief: the first thing anyone reads about a finished QA run.
 *
 * It answers, in order: is the site OK, what to fix first, how much was
 * tested, and (on demand) the full written summary, gaps and notes. The
 * verdict sentence is computed from the verified counts, so it always agrees
 * with the numbers beside it. Shared by the chat result card and the Results
 * panel so both say the same thing in the same words.
 */

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
const RANK = Object.fromEntries(SEVERITIES.map((severity, index) => [severity, index]));
export const SEVERITY_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', info: 'Info' };

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return String(url ?? ''); }
}

/** Where a finding is: site-wide checks (server headers, site files) are about the whole site, not "/". */
export function whereOf(finding) {
	const path = pathOf(finding?.url);
	return path === '/' && /^(security|site|seo)\./.test(String(finding?.detector ?? '')) ? 'Whole site' : path;
}

function durationLabel(session) {
	const seconds = Number.isFinite(session?.durationSeconds) ? session.durationSeconds
		: Number.isFinite(session?.runCompletedAt) && Number.isFinite(session?.runStartedAt) ? Math.round((session.runCompletedAt - session.runStartedAt) / 1000) : undefined;
	if (!(seconds > 0)) return '';
	const minutes = Math.floor(seconds / 60);
	return minutes ? `${minutes} min ${seconds % 60 ? `${seconds % 60} s` : ''}`.trim() : `${seconds} s`;
}

/** Screens and browsers the run used, in plain words ("Desktop, Tablet, Mobile", "Chrome"). */
function viewsOf(session) {
	const views = session?.hybrid?.views;
	if (!Array.isArray(views) || !views.length) return {};
	const browsers = [...new Set(views.map(view => String(view.label ?? '').split(' · ')[0]).filter(Boolean))];
	const screens = [...new Set(views.map(view => String(view.label ?? '').split(' · ')[1]?.replace(/\s+\d+×\d+$/, '')).filter(Boolean))];
	return { browsers, screens };
}

/** Everything the brief shows, derived from the session; undefined while the run is still going. */
export function reportBriefModel(session) {
	const report = session?.report;
	if (!report || session?.status === 'running') return undefined;
	const findings = [...(session.findings ?? [])].sort((a, b) => (RANK[a.severity] ?? 9) - (RANK[b.severity] ?? 9));
	const counts = Object.fromEntries(SEVERITIES.map(severity => [severity, findings.filter(item => item.severity === severity).length]));
	const serious = counts.critical + counts.high;
	const minor = counts.low + counts.info;
	const coverage = session.hybrid?.coverage ?? {};
	// Reports from before the coverageGaps flag treat every "not covered" line as a gap, as the status label does.
	const gaps = report.coverageGaps === false ? [] : (report.notCovered ?? []);
	const notes = report.coverageGaps === false ? [...(report.notCovered ?? []), ...(report.notes ?? [])] : (report.notes ?? []);

	let tone;
	let verdict;
	let headline;
	if (report.verdict === 'blocked') {
		tone = 'blocked';
		verdict = 'Could not test';
		headline = report.notCovered?.[0] ?? 'QASE could not open the site to test it.';
	} else if (serious) {
		tone = 'fail';
		verdict = 'Failed';
		headline = `${plural(serious, 'serious issue')} to fix before release${counts.medium + minor ? `, plus ${plural(counts.medium + minor, 'smaller one')}` : ''}.`;
	} else if (counts.medium) {
		tone = 'warn';
		verdict = 'Passed with issues';
		headline = `No serious issues. ${plural(counts.medium, 'medium issue')} worth fixing${minor ? ` and ${plural(minor, 'minor one')}` : ''}.`;
	} else if (minor) {
		tone = 'ok';
		verdict = 'Passed with issues';
		headline = `No serious issues, only ${plural(minor, 'minor improvement')}.`;
	} else {
		tone = 'pass';
		verdict = 'Passed';
		headline = coverage.pages ? `No issues found on the ${plural(coverage.pages, 'page')} tested.` : 'No issues found.';
	}
	if (gaps.length && tone !== 'blocked') headline += ' Some areas could not be tested (listed below).';

	const { browsers = [], screens = [] } = viewsOf(session);
	const scope = [
		coverage.pages ? plural(coverage.pages, 'page') : '',
		screens.length ? screens.join(', ') : '',
		browsers.length ? browsers.join(', ') : '',
		coverage.interactions ? plural(coverage.interactions, 'control') : '',
		coverage.securityChecks ? plural(coverage.securityChecks, 'security check') : '',
		durationLabel(session)
	].filter(Boolean);

	return {
		tone, verdict, headline, counts, total: findings.length,
		top: findings.filter(item => item.severity !== 'info').slice(0, 3),
		scope, summary: String(report.summary ?? '').trim(), gaps, notes
	};
}

/**
 * Renders the brief. `compact` is the chat-card version (no scope chips, the
 * summary folded away); `onFinding(id)` opens one finding, `onFindings()` the list.
 */
export function renderReportBrief(session, { document: doc = globalThis.document, onFinding, onFindings, compact = false } = {}) {
	const model = reportBriefModel(session);
	if (!model || !doc) return undefined;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const root = create('section', `brief${compact ? ' brief-compact' : ''}`);
	root.dataset.tone = model.tone;
	root.setAttribute('aria-label', 'Result');

	const verdict = create('p', 'brief-verdict');
	verdict.append(create('span', 'brief-dot'), create('strong', '', model.verdict));
	root.append(verdict, create('p', 'brief-headline', model.headline));

	// One bar for all findings, sized by count, so the mix reads at a glance.
	if (model.total) {
		const bar = create('div', 'brief-bar');
		bar.setAttribute('role', 'img');
		bar.setAttribute('aria-label', SEVERITIES.filter(severity => model.counts[severity]).map(severity => `${model.counts[severity]} ${severity}`).join(', '));
		const legend = create('ul', 'brief-legend');
		for (const severity of SEVERITIES) {
			const count = model.counts[severity];
			if (count) {
				const part = create('span', 'brief-bar-part');
				part.dataset.sev = severity;
				part.setAttribute('style', `flex-grow: ${count}`);
				bar.append(part);
			}
			const item = create('li', count ? '' : 'is-zero');
			item.dataset.sev = severity;
			item.append(create('span', 'brief-key'), create('strong', '', String(count)), create('span', '', ` ${SEVERITY_LABEL[severity]}`));
			legend.append(item);
		}
		root.append(bar, legend);
	}

	if (model.top.length) {
		const block = create('div', 'brief-block');
		block.append(create('h4', 'brief-label', model.top.length === 1 ? 'Fix this' : 'Fix these first'));
		const list = create('ol', 'brief-top');
		for (const finding of model.top) {
			const item = create('li');
			const row = create(onFinding ? 'button' : 'div', 'brief-top-row');
			if (onFinding) { row.type = 'button'; row.onclick = () => onFinding(finding.id); }
			const chip = create('span', 'brief-sev', SEVERITY_LABEL[finding.severity] ?? finding.severity);
			chip.dataset.sev = finding.severity;
			const text = create('span', 'brief-top-text');
			text.append(create('span', 'brief-top-title', finding.title));
			const pages = (finding.urls?.length ?? 0) > 1 ? ` and ${plural(finding.urls.length - 1, 'other page')}` : '';
			text.append(create('span', 'brief-top-where', `${whereOf(finding)}${pages}`));
			row.append(chip, text);
			item.append(row);
			list.append(item);
		}
		block.append(list);
		if (onFindings && model.total > model.top.length) {
			const all = create('button', 'brief-all', `See all ${plural(model.total, 'finding')}`);
			all.type = 'button';
			all.onclick = () => onFindings();
			block.append(all);
		}
		root.append(block);
	}

	if (!compact && model.scope.length) {
		const scope = create('ul', 'brief-scope');
		scope.setAttribute('aria-label', 'What was tested');
		for (const fact of model.scope) scope.append(create('li', '', fact));
		root.append(scope);
	}

	if (model.gaps.length) {
		const gaps = create('div', 'brief-gaps');
		gaps.append(create('h4', 'brief-label', 'Not tested'));
		const list = create('ul');
		for (const line of model.gaps.slice(0, 6)) list.append(create('li', '', line));
		gaps.append(list);
		root.append(gaps);
	}

	if (model.summary) {
		const more = create('details', 'brief-more');
		more.append(create('summary', '', 'Read the full summary'), create('p', '', model.summary));
		root.append(more);
	}
	if (model.notes.length) {
		const notes = create('details', 'brief-more brief-notes');
		notes.append(create('summary', '', `Notes on this run (${model.notes.length})`));
		const list = create('ul');
		for (const line of model.notes.slice(0, 8)) list.append(create('li', '', line));
		notes.append(list);
		root.append(notes);
	}
	return root;
}
