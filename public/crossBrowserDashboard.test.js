import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCrossBrowserDashboard, appendCrossBrowserDashboardCard } from './crossBrowserDashboard.js';

const sub = (engine, status, extra = {}) => ({ engine, status, executionId: `xb-${engine}`, ...extra });

test('compute: null for single-engine runs (no dashboard fabricated)', () => {
	assert.equal(computeCrossBrowserDashboard({ crossBrowserData: { subExecutions: [] }, findings: [], primaryEngine: 'chromium' }), null);
	assert.equal(computeCrossBrowserDashboard({ crossBrowserData: null, findings: [], primaryEngine: 'chromium' }), null);
});

test('compute: browser-specific vs application-wide from real engine stamps', () => {
	const model = computeCrossBrowserDashboard({
		crossBrowserData: { subExecutions: [sub('firefox', 'completed')] },
		primaryEngine: 'chromium',
		findings: [
			{ id: 'f1', title: 'broken login button', severity: 'high', category: 'functional', url: 'http://x/login', engine: 'chromium', engines: ['chromium', 'firefox'], artifactId: 'ART-1' },
			{ id: 'f2', title: 'webkit-only overlap', severity: 'medium', category: 'layout', url: 'http://x/login', engine: 'webkit' }
		]
	});
	assert.ok(model);
	// webkit never executed → executed = [chromium, firefox]
	assert.deepEqual(model.executed.sort(), ['chromium', 'firefox']);
	// f1 seen on every executed engine → application-wide
	assert.deepEqual(model.applicationWide.map(f => f.id), ['f1']);
	// f2 engine webkit is NOT in executed set: single-observation... but its
	// engine was attempted only via subExecutions? No sub entry → not attempted.
	// It lands browser-specific only if engine is in attempted. webkit not
	// attempted here → excluded entirely.
	assert.deepEqual(model.browserSpecific.map(f => f.id), []);
	// per-browser rows: chromium primary, firefox sub.
	const chromium = model.browsers.find(b => b.engine === 'chromium');
	assert.equal(chromium.isPrimary, true);
	assert.equal(chromium.findings, 1);
	const firefox = model.browsers.find(b => b.engine === 'firefox');
	assert.equal(firefox.status, 'completed');
	assert.equal(firefox.findings, 1);
	assert.equal(firefox.screenshots, 1);
	// matrix: one page, counts per engine
	assert.deepEqual(model.matrix, [{ page: '/login', engines: { chromium: 1, firefox: 1 } }]);
	assert.equal(model.totals.applicationWide, 1);
	assert.equal(model.totals.browserSpecific, 0);
});

test('compute: blocked engine reports its reason, cell stays honest', () => {
	const model = computeCrossBrowserDashboard({
		crossBrowserData: { subExecutions: [sub('webkit', 'blocked', { reason: 'webkit needs a display server' })] },
		primaryEngine: 'chromium',
		findings: [{ id: 'f1', title: 'x', severity: 'low', category: 'layout', url: 'http://x/', engine: 'firefox' }]
	});
	const webkit = model.browsers.find(b => b.engine === 'webkit');
	assert.equal(webkit.status, 'blocked');
	assert.equal(webkit.reason, 'webkit needs a display server');
	assert.ok(!model.executed.includes('webkit'));
	// firefox finding, firefox not attempted → not counted anywhere
	assert.equal(model.totals.verifiedBugs, 0);
});

test('compute: legacy findings without engine are never counted', () => {
	const model = computeCrossBrowserDashboard({
		crossBrowserData: { subExecutions: [sub('firefox', 'completed')] },
		primaryEngine: 'chromium',
		findings: [{ id: 'legacy', title: 'old', severity: 'low', category: 'layout', url: 'http://x/' }]
	});
	assert.equal(model.totals.verifiedBugs, 0);
	assert.deepEqual(model.matrix, []);
});

test('render: card appends tiles, table, and honest empty matrix note', () => {
	const model = computeCrossBrowserDashboard({
		crossBrowserData: { subExecutions: [sub('firefox', 'completed')] },
		primaryEngine: 'chromium',
		findings: []
	});
	const created = [];
	const doc = { createElement: () => { const node = { children: [], append(...n) { this.children.push(...n); }, addEventListener() {}, set title(v) { this._t = v; } }; return node; } };
	const create = (tag, className, text) => { const node = doc.createElement(); node.tag = tag; node.className = className; node.text = text; created.push(node); return node; };
	const card = create('section', 'qe-card');
	appendCrossBrowserDashboardCard(card, create, model, {});
	assert.ok(created.some(n => n.tag === 'table'), 'per-browser table rendered');
	assert.ok(created.some(n => n.tag === 'div' && n.className === 'qe-xb-tiles'), 'tiles rendered');
	assert.ok(created.some(n => typeof n.text === 'string' && n.text.includes('No findings were recorded')), 'honest empty-matrix note');
});

test('render: null model renders nothing', () => {
	const created = [];
	const create = (tag, className, text) => { const node = { tag, className, text, children: [], append(...n) { this.children.push(...n); } }; created.push(node); return node; };
	const card = create('section', 'qe-card');
	appendCrossBrowserDashboardCard(card, create, null, {});
	assert.equal(card.children.length, 0);
});
