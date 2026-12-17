/**
 * UCB-06 (#24465) — cross-browser comparison & compatibility report unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCrossBrowserComparison, comparableScreenshotPairs, COMPARISON_IMAGE_POLICY } from './crossBrowserComparison.js';

const subExecutions = [
	{ engine: 'edge', status: 'completed', reason: null, executionId: 'xb-edge-1', runtimeFacts: { browserVersion: '142.0.3595.94', viewport: { width: 1280, height: 720 } } },
	{ engine: 'firefox', status: 'blocked', reason: 'The firefox engine is not available on this server.', executionId: 'xb-firefox-2', runtimeFacts: {} },
	{ engine: 'webkit', status: 'completed', reason: null, executionId: 'xb-webkit-3', runtimeFacts: { browserVersion: '16.0', viewport: { width: 1280, height: 720 } } }
];

const finding = (id, engine, overrides = {}) => ({
	id, engine, title: `finding ${id}`, severity: 'high', category: 'layout', url: 'https://t.test/x', artifactId: `art-${id}`, ...overrides
});

test('single-engine run returns null — no comparison fabricated', () => {
	assert.equal(buildCrossBrowserComparison({ crossBrowserData: null, findings: [finding('a', 'chromium')], primaryEngine: 'chromium' }), null);
	assert.equal(buildCrossBrowserComparison({ crossBrowserData: { subExecutions: [] }, primaryEngine: 'chromium' }), null);
});

test('engine coverage rows carry real status, version, reason, evidence counts', () => {
	const report = buildCrossBrowserComparison({
		crossBrowserData: { subExecutions },
		findings: [],
		primaryEngine: 'chromium',
		artifactsByEngine: { edge: [{ artifactId: 'e1', viewport: { width: 1280, height: 720 } }] }
	});
	assert.ok(report);
	const edge = report.engines.find(e => e.engine === 'edge');
	assert.equal(edge.status, 'completed');
	assert.equal(edge.version, '142.0.3595.94');
	assert.equal(edge.evidence.screenshots, 1);
	const firefox = report.engines.find(e => e.engine === 'firefox');
	assert.equal(firefox.status, 'blocked');
	assert.match(firefox.reason, /not available/);
	const chrome = report.engines.find(e => e.engine === 'chromium');
	assert.equal(chrome.isPrimary, true);
	assert.equal(chrome.status, 'completed');
});

test('classification: application-wide vs browser-specific, severity preserved', () => {
	const findings = [
		finding('1', 'chromium'), // chrome only — browser-specific (edge+webkit executed)
		finding('2', 'edge', { severity: 'critical' }),
		finding('3', 'webkit', { engines: ['chromium', 'edge', 'webkit'], severity: 'low' }) // union → application-wide
	];
	const report = buildCrossBrowserComparison({ crossBrowserData: { subExecutions }, findings, primaryEngine: 'chromium' });
	// executed = chromium (primary) + edge + webkit. finding 2 observed on
	// edge + (via union) 3 on all — but 2 is edge-only among executed.
	const wide = report.classification.applicationWide.map(r => r.id);
	const specific = report.classification.browserSpecific.map(r => r.id);
	assert.deepEqual(wide, ['3']);
	assert.ok(specific.includes('1') && specific.includes('2'));
	// severity preserved verbatim, never re-ranked
	assert.equal(report.classification.applicationWide[0].severity, 'low');
	assert.equal(report.classification.browserSpecific.find(r => r.id === '2').severity, 'critical');
});

test('legacy findings without an engine stamp are never classified', () => {
	const findings = [{ id: 'l1', title: 'legacy', severity: 'medium', category: 'console', url: 'https://t.test/x' }];
	const report = buildCrossBrowserComparison({ crossBrowserData: { subExecutions }, findings, primaryEngine: 'chromium' });
	assert.equal(report.totals.findingsClassified, 0);
	assert.deepEqual(report.classification.applicationWide, []);
	assert.deepEqual(report.classification.browserSpecific, []);
});

test('blocked engine honesty: compatibility note says PARTIAL, no cell filled by assumption', () => {
	const report = buildCrossBrowserComparison({ crossBrowserData: { subExecutions }, findings: [], primaryEngine: 'chromium' });
	assert.match(report.compatibilityNote, /PARTIAL: 3 of 4/);
	assert.ok(report.engines.every(e => e.status !== 'completed' ? ('reason' in e) : true));
});

test('screenshot pairs policy: same family + same viewport only', () => {
	const artifactsByEngine = {
		chromium: [{ artifactId: 'c1', viewport: { width: 1280, height: 720 } }],
		edge: [{ artifactId: 'e1', viewport: { width: 1280, height: 720 } }],
		webkit: [{ artifactId: 'w1', viewport: { width: 1280, height: 720 } }],
		firefox: [{ artifactId: 'f1', viewport: { width: 1024, height: 768 } }]
	};
	const pairs = comparableScreenshotPairs(artifactsByEngine);
	assert.ok(pairs.length >= 6);
	const pair = (a, b) => pairs.find(p => (p.a.engine === a && p.b.engine === b) || (p.a.engine === b && p.b.engine === a));
	// chromium/edge: same family, same viewport → allowed
	assert.equal(pair('chromium', 'edge').allowed, true);
	// chromium/webkit: different family → not allowed, honest basis
	assert.equal(pair('chromium', 'webkit').allowed, false);
	assert.match(pair('chromium', 'webkit').basis, /different engine family/);
	// chromium/firefox: different family AND viewport
	assert.equal(pair('chromium', 'firefox').allowed, false);
	// same family but viewport differs is still disallowed (none here across
	// chromium/edge since both 1280x720) — construct one:
	const pairs2 = comparableScreenshotPairs({ chromium: [{ artifactId: 'c', viewport: { width: 1280, height: 720 } }], edge: [{ artifactId: 'e', viewport: { width: 390, height: 844 } }] });
	assert.equal(pairs2[0].allowed, false);
	assert.match(pairs2[0].basis, /viewport differs/);
	assert.equal(COMPARISON_IMAGE_POLICY, 'same-engine-family-and-viewport-only');
});

test('report carries the image policy + per-engine evidence links', () => {
	const report = buildCrossBrowserComparison({
		crossBrowserData: { subExecutions },
		findings: [finding('1', 'edge')],
		primaryEngine: 'chromium',
		artifactsByEngine: { edge: [{ artifactId: 'e1' }], chromium: [{ artifactId: 'c1' }] }
	});
	assert.equal(report.comparisonPolicy.images, COMPARISON_IMAGE_POLICY);
	assert.match(report.comparisonPolicy.note, /metadata only/);
	// a single artifact per engine yields exactly one pair
	assert.equal(report.screenshotPairs.length, 1);
	assert.equal(report.classification.browserSpecific[0].evidence.artifactId, 'art-1');
});
