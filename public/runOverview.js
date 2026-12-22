import { resultsSummaryModel } from './resultsSummary.js';
import { reportBriefModel } from './reportBrief.js';

const icons = {
	pages: 'M5 3h10l4 4v14H5z M14 3v5h5 M9 12h6 M9 16h4',
	controls: 'M5 4l15 8-7 1-2 7z M3 10H1 M10 3V1 M4 4L2 2',
	forms: 'M4 4h16v16H4z M8 9h8 M8 13h5 M8 16h3',
	views: 'M18 9V4H2v12h10 M5 20h7 M9 16v4 M15 9h7v12h-7z',
	download: 'M12 3v12 M7 10l5 5 5-5 M4 15v5h16v-5',
	arrow: 'M5 12h14 M13 6l6 6-6 6',
	search: 'M17 17l5 5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
	copy: 'M9 9h12v12H9z M5 15H3V3h12v2',
};
function el(tag, cls, text) {
	const node = document.createElement(tag);
	if (cls) node.className = cls;
	if (text != null) node.textContent = text;
	return node;
}
function icon(name) {
	const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('aria-hidden', 'true');
	const path = document.createElementNS(svg.namespaceURI, 'path');
	path.setAttribute('d', icons[name]);
	svg.append(path);
	return svg;
}
function button(label, fn, glyph) {
	const node = el('button', 'ro-button', label);
	node.type = 'button';
	if (glyph) node.prepend(icon(glyph));
	node.onclick = fn;
	return node;
}

export function testedViews(views) {
	const groups = new Map();
	for (const view of views) {
		const [browser, screen] = (view.label ?? '').replace(/\s+\d+×\d+$/, '').split(' · ');
		if (!browser) continue;
		if (!groups.has(browser)) groups.set(browser, new Set());
		if (screen) groups.get(browser).add(screen);
	}
	return [...groups].map(([browser, sizes]) => sizes.size ? browser + ' · ' + [...sizes].join(', ') : browser).join(' / ');
}

export function overviewData(session) {
	const { total, counts } = resultsSummaryModel(session);
	const brief = reportBriefModel(session);
	const coverage = session.hybrid?.coverage ?? {};
	const other = total - counts.passed - counts.failed;
	return { ...brief, checks: total, passed: counts.passed, failed: counts.failed, other,
		metrics: [['pages', 'Pages', coverage.pages], ['controls', 'Controls', coverage.interactions],
			['forms', 'Forms', coverage.forms], ['views', 'Views', session.hybrid?.views?.length ?? coverage.viewports?.length]]
			.filter(([, , value]) => Number.isFinite(value)) };
}

export function renderOverview(root, session, actions) {
	const m = overviewData(session);
	const heading = el('div', 'ro-heading');
	heading.append(el('h2', '', 'Run overview'));
	const time = new Date(session.runCompletedAt ?? session.completedAt ?? session.updatedAt);
	if (Number.isFinite(time.getTime())) heading.append(el('span', '', time.toLocaleString(undefined, { month:'short', day:'numeric', hour:'numeric', minute:'2-digit' })));
	const card = el('section', 'ro-card');
	const stats = el('div', 'ro-stats');
	if (m.checks) {
		const ring = el('div','ro-ring');
		ring.style.setProperty('--passed', 100 * m.passed / m.checks + '%');
		ring.style.setProperty('--review', 100 * (m.passed + m.failed) / m.checks + '%');
		ring.append(el('strong','',String(m.checks)), el('span','','Checks'));
		stats.append(ring);
		const legend = el('div', 'ro-legend');
		for (const [key,label,count] of [['pass','Passed',m.passed],['issue','Failed',m.failed],['other','Not verified',m.other]]) {
			const line = el('div', 'ro-' + key);
			line.append(el('span','', label),el('b','',count));
			legend.append(line);
		}
		stats.append(legend);
		card.append(stats);
	}
	const intro = m.tone === 'blocked' ? 'Testing was blocked. Review the report for details.'
		: m.gaps.length || session.report.coverageGaps || session.coverageIncomplete
			? 'Coverage is incomplete. ' + (m.gaps.length ? 'Review the gaps below.' : 'Review the report for details.')
			: m.headline;
	card.append(el('p','ro-intro', intro));
	const metrics = el('div','ro-metrics');
	for (const [key,label,value] of m.metrics) {
		const item = el('div','ro-metric');
		item.append(icon(key),el('strong','',value),el('span','',label));
		metrics.append(item);
	}
	metrics.hidden = !m.metrics.length;
	const group = el('div', 'ro-actions');
	const findings = button(m.total ? 'Review findings (' + m.total + ')' : m.checks ? 'Review checks' : 'View results', m.total ? actions.findings : actions.checks);
	findings.classList.add('ro-primary');
	findings.append(icon('arrow'));
	group.append(findings, button('Download PDF',actions.download,'download'));
	const details = el('div','ro-details');
	for (const [title, lines, open] of [['Coverage gaps',m.gaps,true],['Summary',[m.summary].filter(Boolean),false],['Run notes',m.notes,false]]) {
		if (!lines.length) continue;
		const block = el('details',open?'ro-alert':'');
		block.open = open;
		block.append(el('summary','',title + (title==='Summary'?'':' ('+lines.length+')')));
		for (const line of lines) block.append(el('p','',line));
		details.append(block);
	}
	const more = el('div','ro-more');
	more.append(button('Full report',actions.full,'pages'));
	if (m.total) more.append(button('Copy all fixes',actions.copy,'copy'));
	root.replaceChildren(heading,card,metrics,group,details,more);
	root.scrollTop = 0;
}

export function findingFilters(findings, onChange) {
	const root = el('div','ro-filters');
	const label = el('label','ro-search');
	const search = el('input');
	search.type = 'search';
	search.placeholder = 'Search findings';
	search.setAttribute('aria-label','Search findings by title, category or page');
	label.append(icon('search'),search);
	const select = el('select');
	select.setAttribute('aria-label','Filter by severity');
	select.add(new Option('All severities',''));
	for (const level of ['critical','high','medium','low','info']) {
		const n = findings.filter(f => f.severity === level).length;
		if (n) select.add(new Option(level[0].toUpperCase()+level.slice(1)+' ('+n+')',level));
	}
	const update = () => {
		const term = search.value.trim().toLowerCase();
		onChange(f => (!select.value || f.severity===select.value) && [f.title,f.category,f.url,f.severity].join(' ').toLowerCase().includes(term));
	};
	search.oninput = select.onchange = update;
	root.append(label,select);
	return {root, reset(){ search.value = select.value = ''; update(); }};
}
