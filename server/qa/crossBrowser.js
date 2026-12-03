/**
 * Cross-browser comparison: the same checks across the browsers of one
 * multi-browser (matrix) run, as a check × browser grid.
 *
 * Each browser's run has its own plan; checks are matched by their id (page
 * checks and page journeys are named after the page, so they line up). A row
 * "differs" when at least two browsers that ran it disagree, which is what
 * people look for: works in Chrome, broken in Safari.
 */
import { resultsSummaryModel } from '../../public/resultsSummary.js';

const RANK = { failed: 0, blocked: 1, passed: 2 };

/** Short label for one browser column. */
export function browserLabel(item) {
	const browser = [item.browser, item.browserVersion].filter(Boolean).join(' ');
	return [browser || item.engine || 'Browser', item.device].filter(Boolean).join(' · ');
}

/**
 * items: [{ id, browser, browserVersion, device, status, sessionId }]
 * sessions: Map sessionId → session (missing = not run yet).
 */
export function compareBrowsers(items = [], sessions = new Map()) {
	const browsers = [];
	const rows = new Map();
	for (const item of items) {
		const session = item.sessionId ? sessions.get(item.sessionId) : undefined;
		const model = session ? resultsSummaryModel(session) : undefined;
		const column = { id: item.id, label: browserLabel(item), sessionId: item.sessionId ?? null, status: item.status, ran: Boolean(model?.total), counts: model?.counts ?? null };
		browsers.push(column);
		for (const check of model?.checks ?? []) {
			if (!rows.has(check.id)) rows.set(check.id, { id: check.id, title: check.title, kind: check.kind, page: check.page, cells: {} });
			rows.get(check.id).cells[item.id] = { outcome: check.outcome, issues: check.findings.length, findings: check.findings.map(finding => ({ id: finding.id, title: finding.title, severity: finding.severity })), reason: check.reason };
		}
	}
	const list = [...rows.values()].map(row => {
		const outcomes = new Set(Object.values(row.cells).map(cell => cell.outcome).filter(outcome => outcome in RANK));
		const worst = Math.min(...[...outcomes].map(outcome => RANK[outcome]), 9);
		return { ...row, differs: outcomes.size > 1, worst: Object.keys(RANK).find(key => RANK[key] === worst) ?? 'none' };
	});
	// Differences first, then failures, then the rest.
	list.sort((a, b) => (b.differs - a.differs) || ((RANK[a.worst] ?? 9) - (RANK[b.worst] ?? 9)) || String(a.title).localeCompare(String(b.title)));
	return {
		browsers,
		rows: list,
		summary: {
			checks: list.length,
			differ: list.filter(row => row.differs).length,
			failSomewhere: list.filter(row => Object.values(row.cells).some(cell => cell.outcome === 'failed')).length,
			browsersRun: browsers.filter(column => column.ran).length
		}
	};
}
