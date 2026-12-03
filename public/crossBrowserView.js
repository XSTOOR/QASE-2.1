/**
 * Cross-browser comparison grid for a multi-browser run: one row per check,
 * one column per browser, Passed / Failed / Blocked in each cell. Rows where
 * browsers disagree come first and can be shown on their own.
 */

const CELL = {
	passed: { text: 'Pass', label: 'Passed' },
	failed: { text: 'Fail', label: 'Failed' },
	blocked: { text: 'Blocked', label: 'Blocked' },
	skipped: { text: '—', label: 'Not run' },
	running: { text: '…', label: 'Running' },
	pending: { text: '…', label: 'Up next' }
};
const PAGE = 40;

function pathOf(url) {
	try { const parsed = new URL(url); return `${parsed.pathname}${parsed.search}` || '/'; } catch { return url ?? ''; }
}

/**
 * Renders the comparison card, or undefined when fewer than two browsers ran.
 * onOpen(sessionId) opens one browser's run.
 */
export function renderCrossBrowser(comparison, { document: doc = globalThis.document, onOpen, onlyDiffers } = {}) {
	if (!comparison || (comparison.summary?.browsersRun ?? 0) < 2 || !comparison.rows?.length) return undefined;
	const create = (tag, className, text) => {
		const node = doc.createElement(tag);
		if (className) node.className = className;
		if (text != null) node.textContent = text;
		return node;
	};
	const { browsers, rows, summary } = comparison;
	const columns = browsers.filter(column => column.ran);
	const card = create('section', 'xb');
	card.setAttribute('aria-label', 'Cross-browser comparison');
	const head = create('div', 'xb-head');
	const titles = create('div');
	titles.append(create('h4', 'xb-title', 'Cross-browser comparison'));
	titles.append(create('p', 'xb-sub', summary.differ
		? `${summary.differ} of ${summary.checks} checks give different results across ${columns.length} browsers.`
		: `All ${summary.checks} checks give the same result in ${columns.length} browsers.`));
	head.append(titles);
	let differsOnly = onlyDiffers ?? summary.differ > 0;
	let limit = PAGE;
	const toggle = create('label', 'xb-toggle');
	const box = create('input');
	box.type = 'checkbox';
	box.checked = differsOnly;
	box.disabled = !summary.differ;
	box.onchange = () => { differsOnly = box.checked; limit = PAGE; draw(); };
	toggle.append(box, doc.createTextNode(' Only differences'));
	head.append(toggle);
	card.append(head);

	const scroller = create('div', 'xb-scroll');
	const table = create('table', 'xb-table');
	const thead = create('thead');
	const headRow = create('tr');
	headRow.append(create('th', 'xb-check', 'Check'));
	for (const column of columns) {
		const th = create('th', 'xb-browser');
		th.scope = 'col';
		if (onOpen && column.sessionId) {
			const link = create('button', 'xb-open', column.label);
			link.type = 'button';
			link.title = `Open the ${column.label} run`;
			link.onclick = () => onOpen(column.sessionId);
			th.append(link);
		} else th.textContent = column.label;
		headRow.append(th);
	}
	thead.append(headRow);
	const tbody = create('tbody');
	table.append(thead, tbody);
	scroller.append(table);
	const more = create('button', 'btn btn-ghost btn-sm xb-more');
	more.type = 'button';
	more.onclick = () => { limit += PAGE; draw(); };
	card.append(scroller, more);

	function draw() {
		const shown = rows.filter(row => !differsOnly || row.differs);
		tbody.replaceChildren();
		for (const row of shown.slice(0, limit)) {
			const tr = create('tr', row.differs ? 'xb-row is-diff' : 'xb-row');
			const name = create('th', 'xb-check');
			name.scope = 'row';
			name.append(create('span', 'xb-check-title', row.title));
			const page = row.page ? pathOf(row.page) : '';
			const meta = [String(row.title).startsWith(row.kind ?? '\u0000') ? '' : row.kind, page && !String(row.title).includes(page) ? page : ''].filter(Boolean).join(' · ');
			if (meta) name.append(create('span', 'xb-check-meta', meta));
			tr.append(name);
			for (const column of columns) {
				const cell = row.cells[column.id];
				const info = CELL[cell?.outcome] ?? { text: '—', label: 'Not in this run' };
				const td = create('td', 'xb-cell');
				td.dataset.outcome = cell?.outcome ?? 'none';
				const issues = cell?.issues ? ` · ${cell.issues} issue${cell.issues === 1 ? '' : 's'}` : '';
				td.title = `${column.label}: ${info.label}${issues}${cell?.findings?.length ? `\n${cell.findings.map(item => `• ${item.title}`).join('\n')}` : ''}${cell?.reason ? `\n${cell.reason}` : ''}`;
				td.append(create('span', 'xb-pill', info.text));
				if (cell?.issues) td.append(create('span', 'xb-issues', String(cell.issues)));
				tr.append(td);
			}
			tbody.append(tr);
		}
		if (!shown.length) {
			const tr = create('tr');
			const td = create('td', 'xb-empty', 'No differences between browsers.');
			td.colSpan = columns.length + 1;
			tr.append(td);
			tbody.append(tr);
		}
		more.hidden = shown.length <= limit;
		more.textContent = `Show ${Math.min(PAGE, shown.length - limit)} more`;
	}
	draw();
	return card;
}
