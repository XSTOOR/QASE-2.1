/**
 * UCB-11 (#24470) · Analytics trends — inline SVG charts (no dependencies).
 *
 * Renders the trend model from GET /api/analytics/trends into the existing
 * Analytics dialog: sparkline metric cards, per-day status-mix bars on the
 * unified 8-status vocabulary (Skipped shown explicitly, never folded into
 * Passed), and per-browser daily count rows.
 *
 * XSS safety: all text is inserted via textContent / createElementNS —
 * never innerHTML with data. SVG nodes are built with the SVG namespace.
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Unified statuses, colored consistently (matches report badges). */
const STATUS_COLORS = Object.freeze({
	'Passed': '#16a34a',
	'Failed': '#dc2626',
	'In Progress': '#2563eb',
	'Blocked': '#b45309',
	'Skipped': '#71717a',
	'Inconclusive': '#a855f7',
	'Requires Revalidation': '#db2777',
	'Not Started': '#a1a1aa',
	'unmapped': '#d4d4d8'
});

const METRIC_COLORS = Object.freeze({
	runs: '#2563eb',
	findings: '#d97706',
	critical: '#dc2626',
	defectRate: '#7c3aed'
});

function svgElement(tag, attributes = {}) {
	const node = document.createElementNS(SVG_NS, tag);
	for (const [name, value] of Object.entries(attributes)) {
		if (value !== undefined && value !== null) node.setAttribute(name, String(value));
	}
	return node;
}

/**
 * Sparkline: pure geometry → polyline points for the given series.
 * Returns the `points` attribute string (empty string when <2 points).
 */
export function sparklinePoints(values, { width = 120, height = 32, padding = 2 } = {}) {
	const series = (values ?? []).map(value => Number(value) || 0);
	if (series.length < 2) return '';
	const max = Math.max(...series);
	const min = Math.min(...series);
	const span = max - min || 1;
	const innerWidth = Math.max(1, width - padding * 2);
	const innerHeight = Math.max(1, height - padding * 2);
	return series
		.map((value, index) => {
			const x = padding + (index / (series.length - 1)) * innerWidth;
			const y = padding + innerHeight - ((value - min) / span) * innerHeight;
			return `${x.toFixed(1)},${y.toFixed(1)}`;
		})
		.join(' ');
}

/** Build the sparkline SVG element for a metric card. */
export function sparkline(values, options = {}) {
	const { width = 120, height = 32, accent = '#2563eb', label = '' } = options;
	const svg = svgElement('svg', {
		viewBox: `0 0 ${width} ${height}`,
		width: '100%',
		height: String(height),
		role: 'img',
		'aria-label': label || 'trend sparkline'
	});
	const points = sparklinePoints(values, { width, height });
	if (points) {
		svg.appendChild(svgElement('polyline', {
			points, fill: 'none', stroke: accent, 'stroke-width': '2',
			'stroke-linejoin': 'round', 'stroke-linecap': 'round'
		}));
	}
	return svg;
}

/**
 * Per-day status-mix bar rows (grouped by day). Each row: a horizontal
 * stacked bar of unified statuses + a text label `day · total runs`.
 * Skipped is visible with its own color — never counted as Passed.
 */
export function statusMixRows(trend = []) {
	return (trend ?? []).slice(-14).map(bucket => ({
		day: bucket.day,
		total: Number(bucket.total ?? 0),
		byStatus: { ...(bucket.byStatus ?? {}) },
		findings: Number(bucket.findings ?? 0),
		criticalFindings: Number(bucket.criticalFindings ?? 0)
	}));
}

/** Build one stacked status bar as an SVG element. */
export function statusBar(byStatus, { width = 240, height = 14 } = {}) {
	const svg = svgElement('svg', {
		viewBox: `0 0 ${width} ${height}`,
		width: '100%',
		height: String(height),
		role: 'img',
		'aria-label': 'daily status mix'
	});
	const entries = Object.entries(byStatus ?? {})
		.filter(([, count]) => Number(count) > 0);
	const total = entries.reduce((sum, [, count]) => sum + Number(count), 0);
	let x = 0;
	for (const [status, count] of entries) {
		const share = total > 0 ? (Number(count) / total) * width : 0;
		if (share > 0) {
			svg.appendChild(svgElement('rect', {
				x: x.toFixed(1), y: 0, width: share.toFixed(1), height,
				fill: STATUS_COLORS[status] ?? STATUS_COLORS.unmapped,
				'aria-hidden': 'true'
			}));
			x += share;
		}
	}
	if (total === 0) {
		svg.appendChild(svgElement('rect', {
			x: 0, y: 0, width, height, fill: '#e4e4e7', 'aria-hidden': 'true'
		}));
	}
	return svg;
}

/** Per-browser daily counts → compact rows [{ engine, total, days: N }]. */
export function browserRows(browsers = {}) {
	return Object.entries(browsers ?? {}).map(([engine, days]) => ({
		engine,
		days: (days ?? []).length,
		total: (days ?? []).reduce((sum, day) => sum + Number(day.total ?? 0), 0)
	})).sort((a, b) => b.total - a.total);
}

function metricCard(title, valueText, series, accent) {
	const card = document.createElement('div');
	card.className = 'qa-analytics-trend-card';
	const heading = document.createElement('div');
	heading.className = 'qa-analytics-trend-label';
	heading.textContent = title;
	const value = document.createElement('div');
	value.className = 'qa-analytics-trend-value';
	value.textContent = valueText;
	card.appendChild(heading);
	card.appendChild(sparkline(series, { accent, label: `${title} trend` }));
	card.appendChild(value);
	return card;
}

function appendRow(container, label, node) {
	const row = document.createElement('div');
	row.className = 'qa-analytics-trend-row';
	const labelNode = document.createElement('span');
	labelNode.className = 'qa-analytics-trend-row-label';
	labelNode.textContent = label;
	row.appendChild(labelNode);
	row.appendChild(node);
	container.appendChild(row);
}

/**
 * Render the whole trends section into `container`.
 * `trends` is the GET /api/analytics/trends model (may be undefined →
 * renders an honest "not available" note, never blocks the dashboard).
 */
export function renderTrendsSection(container, trends) {
	if (!container) return;
	const section = document.createElement('section');
	section.className = 'qa-analytics-trends';
	const heading = document.createElement('h4');
	heading.textContent = 'Trends';
	section.appendChild(heading);

	if (!trends || !Array.isArray(trends.trend)) {
		const note = document.createElement('p');
		note.className = 'qa-analytics-trend-empty';
		note.textContent = 'Trend data is not available.';
		section.appendChild(note);
		container.appendChild(section);
		return;
	}

	const windowNote = document.createElement('p');
	windowNote.className = 'qa-analytics-trend-window';
	windowNote.textContent = `Last ${trends.days} days · ${trends.runCount} runs`;
	section.appendChild(windowNote);

	// Metric cards: runs, findings, critical, defect rate.
	const cards = document.createElement('div');
	cards.className = 'qa-analytics-trend-cards';
	const days = trends.trend.map(bucket => bucket.day);
	const runSeries = trends.trend.map(bucket => Number(bucket.total ?? 0));
	const findingSeries = trends.trend.map(bucket => Number(bucket.findings ?? 0));
	const criticalSeries = trends.trend.map(bucket => Number(bucket.criticalFindings ?? 0));
	cards.appendChild(metricCard('Runs', String(trends.runCount ?? 0), runSeries, METRIC_COLORS.runs));
	cards.appendChild(metricCard('Findings',
		String(findingSeries.reduce((sum, value) => sum + value, 0)), findingSeries, METRIC_COLORS.findings));
	cards.appendChild(metricCard('Critical findings',
		String(criticalSeries.reduce((sum, value) => sum + value, 0)), criticalSeries, METRIC_COLORS.critical));
	const defect = trends.defectRate;
	cards.appendChild(metricCard('Defect rate',
		typeof defect === 'number' ? `${(defect * 100).toFixed(0)}%` : '—',
		// Defect-rate series per day is not meaningful; show runs-with-findings
		// shape via the findings series for the card sparkline.
		findingSeries, METRIC_COLORS.defectRate));
	section.appendChild(cards);

	// Daily status mix — unified statuses, Skipped explicit.
	const mixTitle = document.createElement('h5');
	mixTitle.textContent = 'Daily status mix';
	section.appendChild(mixTitle);
	const rows = statusMixRows(trends.trend);
	for (const row of rows) {
		const bar = statusBar(row.byStatus);
		appendRow(section, `${row.day} · ${row.total} run${row.total === 1 ? '' : 's'}`, bar);
	}

	// Per-browser totals.
	const browserTitle = document.createElement('h5');
	browserTitle.textContent = 'Runs per browser';
	section.appendChild(browserTitle);
	const browsers = browserRows(trends.browsers);
	if (browsers.length === 0) {
		const empty = document.createElement('p');
		empty.textContent = 'No browser-scoped runs in this window.';
		section.appendChild(empty);
	} else {
		const list = document.createElement('ul');
		list.className = 'qa-analytics-trend-browsers';
		for (const browser of browsers) {
			const item = document.createElement('li');
			item.textContent = `${browser.engine}: ${browser.total} run${browser.total === 1 ? '' : 's'} across ${browser.days} day${browser.days === 1 ? '' : 's'}`;
			list.appendChild(item);
		}
		section.appendChild(list);
	}

	// Unified summary — honest counts incl. unmapped.
	if (trends.summary) {
		const summaryTitle = document.createElement('h5');
		summaryTitle.textContent = 'Unified status summary';
		section.appendChild(summaryTitle);
		const counts = trends.summary.counts ?? {};
		const summaryList = document.createElement('ul');
		summaryList.className = 'qa-analytics-trend-status-list';
		for (const [status, count] of Object.entries(counts)) {
			const item = document.createElement('li');
			const dot = svgElement('svg', { viewBox: '0 0 10 10', width: 10, height: 10 });
			dot.appendChild(svgElement('circle', {
				cx: 5, cy: 5, r: 4, fill: STATUS_COLORS[status] ?? STATUS_COLORS.unmapped
			}));
			item.appendChild(dot);
			const label = document.createElement('span');
			label.textContent = `${status}: ${count}`;
			item.appendChild(label);
			summaryList.appendChild(item);
		}
		section.appendChild(summaryList);
	}

	container.appendChild(section);
}
