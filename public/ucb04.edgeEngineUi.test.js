/**
 * UCB-04 (#24463) — Edge engine id presentation + cross-browser dashboard
 * label. Launcher-side companions to the server-side engine id:
 *  - browserExecutionEngine recognizes 'edge' (branded binary engine)
 *  - crossBrowserDashboard ENGINE_LABELS renders 'Microsoft Edge'
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { browserExecutionEngine } from './qaBrowserStatus.js';
import { computeCrossBrowserDashboard } from './crossBrowserDashboard.js';

test('browserExecutionEngine recognizes the edge engine id (UCB-04)', () => {
	assert.equal(browserExecutionEngine({ executionEngine: 'edge' }), 'edge');
	assert.equal(browserExecutionEngine({ browserSupport: { engine: 'edge' } }), 'edge');
	// Existing engines unchanged.
	assert.equal(browserExecutionEngine({ executionEngine: 'chromium' }), 'chromium');
	assert.equal(browserExecutionEngine({ executionEngine: 'firefox' }), 'firefox');
	assert.equal(browserExecutionEngine({ executionEngine: 'webkit' }), 'webkit');
	// Honest null for anything else — never a guess.
	assert.equal(browserExecutionEngine({ executionEngine: 'msedge' }), null);
	assert.equal(browserExecutionEngine({}), null);
});

test('cross-browser dashboard labels the edge engine as Microsoft Edge (UCB-04)', () => {
	const model = computeCrossBrowserDashboard({
		primaryEngine: 'edge',
		crossBrowserData: {
			subExecutions: [
				{ engine: 'firefox', status: 'completed', runtimeFacts: { browserVersion: '153.0' } },
				{ engine: 'chromium', status: 'completed', runtimeFacts: { browserVersion: '156.0' } }
			]
		},
		findings: []
	});
	assert.ok(model, 'dashboard renders for a 3-engine attempt');
	const edgeRow = model.browsers.find(row => row.engine === 'edge');
	assert.equal(edgeRow.label, 'Microsoft Edge');
	assert.equal(edgeRow.status, 'completed');
	assert.equal(edgeRow.isPrimary, true);
	const firefox = model.browsers.find(row => row.engine === 'firefox');
	assert.equal(firefox.label, 'Firefox');
});
