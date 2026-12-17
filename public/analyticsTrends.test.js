/**
 * UCB-11 (#24470) — analyticsTrends render + SVG geometry tests.
 * Pure helpers (sparklinePoints, statusMixRows, browserRows) run without a
 * DOM. renderTrendsSection runs against a minimal createElementNS mock
 * installed on globalThis.document (same spirit as crossBrowserDashboard's
 * mock-DOM pattern — no jsdom dependency).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	browserRows,
	renderTrendsSection,
	sparklinePoints,
	statusMixRows,
	statusBar
} from './analyticsTrends.js';

test('sparklinePoints maps series to coordinates inside the viewBox', () => {
	const points = sparklinePoints([0, 5, 10, 5], { width: 120, height: 32, padding: 2 });
	const list = points.split(' ').map(pair => pair.split(',').map(Number));
	assert.equal(list.length, 4);
	for (const [x, y] of list) {
		assert.ok(x >= 2 && x <= 118, `x=${x} inside padding`);
		assert.ok(y >= 2 && y <= 30, `y=${y} inside padding`);
	}
	// Monotonic x, first and last at the padding edges.
	assert.ok(list[1][0] > list[0][0]);
	assert.ok(list.every(([x]) => x >= 2));
});

test('sparklinePoints returns empty string under 2 points or junk', () => {
	assert.equal(sparklinePoints([3]), '');
	assert.equal(sparklinePoints([]), '');
	assert.equal(sparklinePoints(null), '');
});

test('sparklinePoints collapses a flat series without dividing by zero', () => {
	const points = sparklinePoints([4, 4, 4]);
	assert.equal(points.split(' ').length, 3);
	assert.ok(points.length > 0);
});

test('statusMixRows caps at 14 rows and preserves findings counts', () => {
	const buckets = Array.from({ length: 20 }, (_, i) => ({
		day: `2026-12-${String(i + 1).padStart(2, '0')}`,
		total: 1,
		byStatus: { Passed: 1 },
		findings: i,
		criticalFindings: 0
	}));
	const rows = statusMixRows(buckets);
	assert.equal(rows.length, 14);
	assert.equal(rows[0].day, '2026-12-07');
	assert.equal(rows[0].findings, 6);
});

test('statusMixRows tolerates junk input', () => {
	assert.deepEqual(statusMixRows(null), []);
	assert.deepEqual(statusMixRows(undefined), []);
});

test('browserRows aggregates totals and sorts descending', () => {
	const browsers = {
		edge: [{ day: '2026-12-12', total: 3 }, { day: '2026-12-13', total: 1 }],
		chromium: [{ day: '2026-12-12', total: 9 }]
	};
	const rows = browserRows(browsers);
	assert.equal(rows.length, 2);
	assert.equal(rows[0].engine, 'chromium');
	assert.equal(rows[0].total, 9);
	assert.equal(rows[1].engine, 'edge');
	assert.equal(rows[1].days, 2);
	assert.deepEqual(browserRows(undefined), []);
});

// ---------------------------------------------------------------------------
// Minimal DOM mock for createElementNS-based rendering.
// ---------------------------------------------------------------------------
function mockDocument() {
	const nodes = [];
	const make = (tag, attributes = {}) => {
		const node = {
			tag, attributes: { ...attributes }, children: [], _text: '',
			classNames: '',
			setAttribute(name, value) { this.attributes[name] = String(value); },
			appendChild(child) { this.children.push(child); return child; },
			append(...children) { this.children.push(...children); },
			replaceChildren(...children) { this.children = children; }
		};
		Object.defineProperty(node, 'className', {
			get() { return this.classNames; },
			set(value) { this.classNames = value; }
		});
		Object.defineProperty(node, 'textContent', {
			get() { return this._text; },
			set(value) { this._text = String(value ?? ''); }
		});
		nodes.push(node);
		return node;
	};
	return {
		nodes,
		createElementNS(_ns, tag) { return make(tag); },
		createElement(tag) { return make(tag); }
	};
}

const textOf = root => {
	const walk = node => [node._text ?? node.text ?? '', ...(node.children ?? []).flatMap(walk)];
	return walk(root).join(' ');
};

test('renderTrendsSection renders cards, mix bars, browsers, unified summary', () => {
	const document = mockDocument();
	globalThis.document = document;
	try {
		const container = document.createElement('div');
		const trends = {
			days: 14,
			runCount: 3,
			trend: [
				{ day: '2026-12-12', total: 2, byStatus: { Passed: 1, Failed: 1 }, findings: 2, criticalFindings: 1, byEngine: { chromium: 2 } },
				{ day: '2026-12-13', total: 1, byStatus: { Skipped: 1 }, findings: 0, criticalFindings: 0, byEngine: { edge: 1 } }
			],
			browsers: { chromium: [{ day: '2026-12-12', total: 2 }], edge: [{ day: '2026-12-13', total: 1 }] },
			summary: { counts: { Passed: 1, Failed: 1, Skipped: 1, unmapped: 0 } },
			defectRate: 0.5
		};
		renderTrendsSection(container, trends);
		const text = textOf(container);
		assert.match(text, /Trends/);
		assert.match(text, /Last 14 days · 3 runs/);
		assert.match(text, /Runs/);
		assert.match(text, /Critical findings/);
		assert.match(text, /Defect rate/);
		assert.match(text, /50%/);
		assert.match(text, /2026-12-12 · 2 runs/);
		assert.match(text, /chromium: 2 runs across 1 day/);
		assert.match(text, /edge: 1 run across 1 day/);
		assert.match(text, /Skipped: 1/);
		assert.match(text, /Passed: 1/);
		// SVG elements exist (sparklines + status bars).
		const svgs = document.nodes.filter(node => node.tag === 'svg');
		assert.ok(svgs.length >= 3, `svg nodes rendered (got ${svgs.length})`);
		const polylines = document.nodes.filter(node => node.tag === 'polyline');
		assert.ok(polylines.length >= 1, 'sparkline polylines rendered');
	} finally {
		delete globalThis.document;
	}
});

test('renderTrendsSection without trends renders honest note, never throws', () => {
	const document = mockDocument();
	globalThis.document = document;
	try {
		const container = document.createElement('div');
		renderTrendsSection(container, undefined);
		assert.match(textOf(container), /Trend data is not available\./);
		const withEmpty = document.createElement('div');
		renderTrendsSection(withEmpty, null);
		assert.match(textOf(withEmpty), /Trend data is not available\./);
	} finally {
		delete globalThis.document;
	}
});

test('statusBar builds stacked rects only for present statuses', () => {
	const document = mockDocument();
	globalThis.document = document;
	try {
		const bar = statusBar({ Passed: 2, Failed: 2, Skipped: 0 });
		const rects = bar.children.filter(node => node.tag === 'rect');
		// Skipped: 0 must NOT render a rect (only present statuses).
		assert.equal(rects.length, 2);
		// Zero statuses → placeholder rect.
		const emptyBar = statusBar({});
		assert.equal(emptyBar.children.filter(node => node.tag === 'rect').length, 1);
	} finally {
		delete globalThis.document;
	}
});
