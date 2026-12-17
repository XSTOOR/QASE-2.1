/**
 * UCB-06 (#24465) — appendCrossBrowserComparisonCard render tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendCrossBrowserComparisonCard } from './crossBrowserDashboard.js';

// Mock DOM factory — the same pattern as crossBrowserDashboard.test.js (no
// jsdom dependency; the render functions only use createElement/append/
// addEventListener/title).
const createFactory = () => {
	const created = [];
	const node = () => ({ tag: '', className: '', text: '', children: [], _title: '', append(...n) { this.children.push(...n); }, addEventListener() {}, set title(v) { this._title = v; } });
	const create = (tag, className, text) => { const n = node(); n.tag = tag; n.className = className; n.text = text ?? ''; created.push(n); return n; };
	const textOf = root => {
		const walk = n => [n.text ?? '', ...(n.children ?? []).flatMap(c => walk(c))];
		return walk(root).join(' ');
	};
	return { create, created, textOf, byTag: tag => created.filter(n => n.tag === tag), links: () => created.filter(n => n.tag === 'a') };
};

const report = {
	engines: [
		{ engine: 'chromium', label: 'Chromium', family: 'chromium', status: 'completed', isPrimary: true, version: '156.0.8078.47', viewport: { width: 1280, height: 720 }, executionId: null, evidence: { screenshots: 2 } },
		{ engine: 'edge', label: 'Microsoft Edge', family: 'chromium', status: 'completed', isPrimary: false, version: '142.0.3595.94', viewport: { width: 1280, height: 720 }, executionId: 'xb-edge-1', evidence: { screenshots: 1 } },
		{ engine: 'firefox', label: 'Firefox', family: 'gecko', status: 'blocked', isPrimary: false, reason: 'The firefox engine is not available on this server.', executionId: 'xb-firefox-2', evidence: { screenshots: 0 } }
	],
	classification: {
		applicationWide: [{ id: 'f3', title: 'Broken pricing link', severity: 'low', category: 'navigation', engines: ['chromium', 'edge'], evidence: { artifactId: 'art-3' } }],
		browserSpecific: [{ id: 'f1', title: 'Layout shift on hero', severity: 'high', category: 'layout', engines: ['edge'], evidence: { artifactId: 'art-1' } }]
	},
	comparisonPolicy: { images: 'same-engine-family-and-viewport-only', note: 'Screenshots are compared pixel-wise only within the same engine family and identical viewport; anything else is compared by metadata only.' },
	totals: { findingsClassified: 2, applicationWide: 1, browserSpecific: 1 },
	compatibilityNote: 'Cross-browser comparison is PARTIAL: 2 of 3 attempted engines completed their cycles.'
};

test('render: engine coverage rows + classification + policy note + honest reason', () => {
	const { create, textOf, byTag, links } = createFactory();
	const card = create('section', 'qe-card');
	appendCrossBrowserComparisonCard(card, create, report, { onFinding: () => {} });
	const text = textOf(card);
	assert.match(text, /Cross-browser compatibility report/);
	assert.match(text, /Microsoft Edge/);
	assert.match(text, /142\.0\.3595\.94/);
	assert.match(text, /Browser-specific issues \(1\)/);
	assert.match(text, /high · Layout shift on hero — only on edge/);
	assert.match(text, /Application-wide defects \(1\)/);
	assert.match(text, /low · Broken pricing link — confirmed on chromium, edge/);
	assert.match(text, /Screenshot comparison policy/);
	assert.match(text, /PARTIAL: 2 of 3/);
	// per-engine table rendered
	assert.ok(byTag('table').length >= 1, 'engine coverage table rendered');
	// View links wired through onFinding
	assert.equal(links().length, 1);
});

test('render: absent report renders nothing (single-engine runs)', () => {
	const { create, created } = createFactory();
	const card = create('section', 'qe-card');
	appendCrossBrowserComparisonCard(card, create, null);
	assert.equal(card.children.length, 0);
	appendCrossBrowserComparisonCard(card, create, {});
	assert.equal(card.children.length, 0);
	assert.equal(created.length, 1, 'only the card node itself was created');
});

test('render: no HTML injection — textContent only, never innerHTML', () => {
	const { create, textOf } = createFactory();
	const malicious = { engines: [{ engine: 'edge', label: 'Edge', family: 'chromium', status: 'completed', isPrimary: false, version: '1', evidence: {} }], classification: { browserSpecific: [{ id: 'x', title: '<img src=x onerror=alert(1)>', severity: 'high', engines: ['edge'] }] }, comparisonPolicy: { note: '<script>' } };
	const card = create('section', 'qe-card');
	appendCrossBrowserComparisonCard(card, create, malicious);
	const text = textOf(card);
	assert.ok(text.includes('<img src=x'), 'malicious title stays inert text');
	// the factory records every created node; none is an img or script tag
	// (create() only produces what the renderer asks for — and the renderer
	// only asks for div/h3/h4/table/ul/li/p/a/thead/tbody/tr/th/td).
	assert.ok(!card.children.some(n => ['img', 'script'].includes(n.tag)));
});
