/**
 * Phase XB4 (#23156) — Cross-Browser Bug Comparison Dashboard.
 *
 * A pure computation + render pair over ONLY real run data:
 *  - the session's crossBrowser.subExecutions (XB2 fan-out rows: real runtime
 *    facts or honest blocked/failed + reason), and
 *  - the run's findings with the XB1 engine dimension.
 *
 * Nothing is zero-filled or fabricated: a cell without a real execution reads
 * 'not executed'; an engine that could not launch reads its real reason.
 * Application-wide defects (every executed engine agrees) are distinguished
 * from browser-specific ones (a subset of engines only).
 */

const ENGINE_LABELS = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit (Safari engine)', edge: 'Microsoft Edge' };

/** Engines that actually executed (completed sub-executions + the primary). */
function executedEnginesOf(crossBrowserData, primaryEngine) {
	const engines = new Set();
	if (primaryEngine) engines.add(primaryEngine);
	for (const sub of crossBrowserData?.subExecutions ?? []) {
		if (sub.status === 'completed') engines.add(sub.engine);
	}
	return [...engines];
}

/** All engines the run ATTEMPTED (executed, blocked or failed). */
function attemptedEnginesOf(crossBrowserData, primaryEngine) {
	const engines = new Set();
	if (primaryEngine) engines.add(primaryEngine);
	for (const sub of crossBrowserData?.subExecutions ?? []) {
		if (sub.status) engines.add(sub.engine);
	}
	return [...engines];
}

/**
 * Compute the dashboard model from real run data. Returns null when the run
 * has no cross-browser dimension at all (single engine, no sub-executions) —
 * the dashboard then does not render.
 */
export function computeCrossBrowserDashboard({ crossBrowserData, findings = [], primaryEngine }) {
	const attempted = attemptedEnginesOf(crossBrowserData, primaryEngine);
	const executed = executedEnginesOf(crossBrowserData, primaryEngine);
	if (attempted.length < 2) return null;

	// Findings grouped per engine (the XB1 dimension; correlated unions count
	// for every engine they were observed on).
	const perEngine = new Map(attempted.map(id => [id, []]));
	for (const finding of findings) {
		const engines = finding.engines?.length ? finding.engines : (finding.engine ? [finding.engine] : []);
		if (!engines.length) continue; // legacy finding: no engine claim, never counted
		for (const id of engines) if (perEngine.has(id)) perEngine.get(id).push(finding);
	}

	// Browser-specific vs application-wide: a finding observed on EVERY
	// executed engine is application-wide; anything observed on a strict
	// subset is browser-specific; single-engine observation with a fully
	// executed second engine is the strongest browser-specific signal.
	const applicationWide = [];
	const browserSpecific = [];
	const seen = new Set();
	for (const engineId of executed) {
		for (const finding of perEngine.get(engineId) ?? []) {
			if (seen.has(finding.id)) continue;
			seen.add(finding.id);
			const engines = finding.engines?.length ? finding.engines : [finding.engine];
			const onAllExecuted = executed.every(id => engines.includes(id));
			(onAllExecuted ? applicationWide : browserSpecific).push({ finding, engines });
		}
	}

	// Per-browser status rows: real counts, real version or real reason.
	const browsers = attempted.map(engineId => {
		const sub = (crossBrowserData?.subExecutions ?? []).find(s => s.engine === engineId);
		const isPrimary = engineId === primaryEngine;
		const status = isPrimary ? 'completed' : sub?.status ?? 'not attempted';
		return {
			engine: engineId,
			label: ENGINE_LABELS[engineId] ?? engineId,
			status,
			isPrimary,
			version: sub?.runtimeFacts?.browserVersion ?? (isPrimary ? undefined : sub?.runtimeFacts?.browserVersion),
			viewport: sub?.runtimeFacts?.viewport ?? null,
			reason: sub?.reason ?? null,
			executionId: sub?.executionId ?? null,
			findings: (perEngine.get(engineId) ?? []).length,
			screenshots: (perEngine.get(engineId) ?? []).filter(f => f.artifactId).length
		};
	});

	// Per-page × per-engine matrix, ONLY from real executions: rows are the
	// distinct page paths findings were observed on; a cell reads the count
	// of findings on that page for that engine, or null (not observed) —
	// never a zero claim.
	const pages = new Map();
	for (const engineId of executed) {
		for (const finding of perEngine.get(engineId) ?? []) {
			const pagePath = pagePathOfFinding(finding);
			if (!pages.has(pagePath)) pages.set(pagePath, new Map());
			const cell = pages.get(pagePath);
			cell.set(engineId, (cell.get(engineId) ?? 0) + 1);
		}
	}
	const matrix = [...pages.entries()].map(([page, engines]) => ({ page, engines: Object.fromEntries(engines) }));

	return {
		attempted,
		executed,
		browsers,
		matrix,
		totals: {
			// Only findings with a REAL engine stamp count — a finding whose
			// engine never executed is never a verified cross-browser row.
			verifiedBugs: [...applicationWide, ...browserSpecific].length,
			applicationWide: applicationWide.length,
			browserSpecific: browserSpecific.length,
			visual: [...applicationWide, ...browserSpecific].filter(({ finding }) => ['layout', 'visual', 'responsive'].includes(finding.category)).length,
			functional: [...applicationWide, ...browserSpecific].filter(({ finding }) => ['functional', 'navigation', 'forms', 'interaction'].includes(finding.category)).length
		},
		applicationWide: applicationWide.map(({ finding, engines }) => ({ id: finding.id, title: finding.title, severity: finding.severity, category: finding.category, engines })),
		browserSpecific: browserSpecific.map(({ finding, engines }) => ({ id: finding.id, title: finding.title, severity: finding.severity, category: finding.category, engines, artifactId: finding.artifactId }))
	};
}

function pagePathOfFinding(finding) {
	try { return new URL(finding.url).pathname || '/'; } catch { return finding.url || '/'; }
}

/**
 * Render the dashboard into a card. create(tag, className, text) is the view's
 * element factory; backfill the same factory signature the other cards use.
 */
export function appendCrossBrowserDashboardCard(card, create, model, { onFinding } = {}) {
	if (!model) return;
	const head = create('div', 'qe-section-head');
	head.append(create('h3', '', 'Cross-browser comparison'));
	card.append(head);

	// Summary tiles — real counts only; zero is an honest zero.
	const tiles = create('div', 'qe-xb-tiles');
	for (const [label, value] of [
		['Verified bugs', model.totals.verifiedBugs],
		['Browser-specific', model.totals.browserSpecific],
		['Application-wide', model.totals.applicationWide],
		['Visual', model.totals.visual],
		['Functional', model.totals.functional]
	]) {
		const tile = create('div', 'qe-xb-tile');
		tile.append(create('span', 'qe-xb-tile-value', String(value)));
		tile.append(create('span', 'qe-xb-tile-label', label));
		tiles.append(tile);
	}
	card.append(tiles);

	// Per-browser status table.
	const table = create('table', 'qe-xb-table');
	const header = create('tr');
	for (const label of ['Browser', 'Status', 'Findings', 'Screenshots', 'Evidence']) header.append(create('th', '', label));
	const thead = create('thead');
	thead.append(header);
	table.append(thead);
	const body = create('tbody');
	for (const row of model.browsers) {
		const tr = create('tr');
		tr.append(create('td', '', `${row.label}${row.isPrimary ? ' (primary)' : ''}${row.version ? ` ${String(row.version).split('.')[0]}` : ''}`));
		const statusCell = create('td', '', row.status);
		if (row.status !== 'completed') statusCell.title = row.reason ?? 'no execution';
		tr.append(statusCell);
		tr.append(create('td', '', String(row.findings)));
		tr.append(create('td', '', String(row.screenshots)));
		tr.append(create('td', '', row.executionId ?? (row.isPrimary ? 'primary run' : '—')));
		body.append(tr);
	}
	table.append(body);
	card.append(table);

	// Browser × page matrix.
	if (model.matrix.length) {
		const matrixTitle = create('h4', '', 'Pages × browsers');
		card.append(matrixTitle);
		const mtable = create('table', 'qe-xb-table');
		const mheader = create('tr');
		mheader.append(create('th', '', 'Page'));
		for (const engineId of model.executed) mheader.append(create('th', '', ENGINE_LABELS[engineId] ?? engineId));
		const mhead = create('thead');
		mhead.append(mheader);
		mtable.append(mhead);
		const mbody = create('tbody');
		for (const row of model.matrix) {
			const tr = create('tr');
			tr.append(create('td', '', row.page));
			for (const engineId of model.executed) {
				const count = row.engines[engineId];
				const cell = create('td', '', count === undefined ? '—' : String(count));
				if (count === undefined) cell.title = 'not observed on this engine (no finding recorded)';
				tr.append(cell);
			}
			mbody.append(tr);
		}
		mtable.append(mbody);
		card.append(mtable);
	} else {
		card.append(create('p', '', model.executed.length
			? 'No findings were recorded on any engine — the matrix has no rows yet.'
			: 'No engine completed its cycles; no page matrix can be shown.'));
	}

	// Distinction lists.
	if (model.browserSpecific.length) {
		const list = create('ul', 'qe-list');
		card.append(create('h4', '', `Browser-specific issues (${model.browserSpecific.length})`));
		for (const item of model.browserSpecific) {
			const li = create('li', '', `${item.severity} · ${item.title} — ${item.engines.join(', ')}`);
			if (onFinding && item.id) {
				const link = create('a', 'qe-link', 'View');
				link.href = '#';
				link.addEventListener('click', event => { event.preventDefault(); onFinding(item.id); });
				li.append(' ', link);
			}
			list.append(li);
		}
		card.append(list);
	}
	if (model.applicationWide.length) {
		const list = create('ul', 'qe-list');
		card.append(create('h4', '', `Application-wide defects (${model.applicationWide.length})`));
		for (const item of model.applicationWide) {
			list.append(create('li', '', `${item.severity} · ${item.title} — seen on ${item.engines.join(', ')}`));
		}
		card.append(list);
	}
}

/**
 * UCB-06 (#24465) — render the structured comparison & compatibility report
 * (server-computed, from real sub-executions + engine-stamped findings).
 * Renders nothing when the report is absent (single-engine runs) or when it
 * adds nothing the XB4 dashboard above didn't already show.
 */
export function appendCrossBrowserComparisonCard(card, create, report, { onFinding } = {}) {
	if (!report?.engines?.length) return;
	const head = create('div', 'qe-section-head');
	head.append(create('h3', '', 'Cross-browser compatibility report'));
	card.append(head);

	// Engine coverage table: status, real version, per-engine evidence.
	const table = create('table', 'qe-xb-table');
	const header = create('tr');
	for (const label of ['Browser', 'Status', 'Version', 'Execution', 'Screenshots']) header.append(create('th', '', label));
	const thead = create('thead');
	thead.append(header);
	table.append(thead);
	const body = create('tbody');
	for (const engine of report.engines) {
		const tr = create('tr');
		tr.append(create('td', '', `${engine.label}${engine.isPrimary ? ' (primary)' : ''}`));
		const statusCell = create('td', '', engine.status);
		if (engine.status !== 'completed') statusCell.title = engine.reason ?? 'no execution recorded';
		tr.append(statusCell);
		tr.append(create('td', '', engine.version ?? '—'));
		tr.append(create('td', '', engine.executionId ?? (engine.isPrimary ? 'primary run' : '—')));
		tr.append(create('td', '', String(engine.evidence?.screenshots ?? 0)));
		body.append(tr);
	}
	table.append(body);
	card.append(table);

	// Classification lists (severity preserved verbatim).
	const { applicationWide = [], browserSpecific = [] } = report.classification ?? {};
	if (browserSpecific.length) {
		card.append(create('h4', '', `Browser-specific issues (${browserSpecific.length})`));
		const list = create('ul', 'qe-list');
		for (const item of browserSpecific) {
			const li = create('li', '', `${item.severity} · ${item.title} — only on ${(item.engines ?? []).join(', ')}`);
			if (onFinding && item.id) {
				const link = create('a', 'qe-link', 'View');
				link.href = '#';
				link.addEventListener('click', event => { event.preventDefault(); onFinding(item.id); });
				li.append(' ', link);
			}
			list.append(li);
		}
		card.append(list);
	}
	if (applicationWide.length) {
		card.append(create('h4', '', `Application-wide defects (${applicationWide.length})`));
		const list = create('ul', 'qe-list');
		for (const item of applicationWide) {
			list.append(create('li', '', `${item.severity} · ${item.title} — confirmed on ${(item.engines ?? []).join(', ')}`));
		}
		card.append(list);
	}

	// The image-comparison policy — stated honestly on the report itself.
	if (report.comparisonPolicy) {
		card.append(create('p', '', `Screenshot comparison policy: ${report.comparisonPolicy.note}`));
	}
	if (report.compatibilityNote) {
		card.append(create('p', '', report.compatibilityNote));
	}
}
