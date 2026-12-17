import test from 'node:test';
import assert from 'node:assert/strict';
import { computeNetworkRuntimeDashboard, appendNetworkRuntimeDashboardCard, NETWORK_RUNTIME_METRICS } from './networkRuntimeDashboard.js';

test('#24415: exactly 21 spec metrics in canonical order', () => {
	assert.equal(NETWORK_RUNTIME_METRICS.length, 21);
	assert.equal(NETWORK_RUNTIME_METRICS[0].id, 'requests.total');
	assert.equal(NETWORK_RUNTIME_METRICS.at(-1).id, 'issues.criticalHigh');
	// ids unique
	assert.equal(new Set(NETWORK_RUNTIME_METRICS.map(m => m.id)).size, 21);
});

test('#24415: no cycles → null model (dashboard never fabricated)', () => {
	assert.equal(computeNetworkRuntimeDashboard({}), null);
	assert.equal(computeNetworkRuntimeDashboard(null), null);
	assert.equal(computeNetworkRuntimeDashboard({ domIntelPhaseReports: {} }), null);
	assert.equal(computeNetworkRuntimeDashboard({ domIntelPhaseReports: { networkRuntime: [] } }), null);
});

test('#24415: metrics computed from real cycle records only', () => {
	const model = computeNetworkRuntimeDashboard({
		domIntelPhaseReports: {
			networkRuntime: [{
				startedAt: '2026-12-10T10:00:00Z',
				completedAt: '2026-12-10T10:00:08Z',
				subcategoryIds: ['console-error', 'websocket-monitoring'],
				engine: { name: 'Microsoft Edge' },
				monitor: { state: 'completed', coverage: { requests: { aggregate: 'full' }, runtimeErrors: { aggregate: 'partial' }, security: { aggregate: 'none' } }, limitations: ['font-api-unavailable'] },
				security: { observations: [
					{ class: 'cors-observation', state: 'observed' },
					{ class: 'mixed-content', state: 'loaded' },
					{ class: 'csp-violation', state: 'enforced' }
				] },
				records: [
					{ kind: 'console-error', text: 'boom' },
					{ kind: 'response-failure', status: 500, resourceType: 'document' },
					{ kind: 'response-failure', status: 404, resourceType: 'script' },
					{ kind: 'aborted-request' },
					{ kind: 'response', status: 200, latencyMs: 2500, slowResponseMs: 1500 },
					{ kind: 'response', status: 301 },
				],
				issues: [
					{ severity: 'high' },
					{ severity: 'medium' },
					{ severity: 'high', status: 'open' }
				],
				websockets: { sockets: [{ state: 'closed' }, { state: 'failed' }], failedSockets: 1 },
				apiValidation: { failed: 2 },
				webVitals: { observations: [{ severity: 'warning' }, { severity: 'info' }] },
				resourceSizes: { findings: [{ severity: 'info', category: 'cache-hit' }] }
			}]
		}
	});
	assert.ok(model);
	assert.equal(model.cycles, 1);
	// The console error is NOT a request — 5 of the 6 records are request-shaped.
	assert.equal(model.metrics['requests.total'], 5);
	assert.equal(model.metrics['requests.successful'], 1);
	assert.equal(model.metrics['requests.http4xx'], 1);
	assert.equal(model.metrics['requests.http5xx'], 1);
	assert.equal(model.metrics['requests.redirects'], 1);
	assert.equal(model.metrics['requests.cancelled'], 1);
	assert.equal(model.metrics['requests.slow'], 1);
	assert.equal(model.metrics['requests.failed'], 2);
	assert.equal(model.metrics['resources.jsFailed'], 1);
	assert.equal(model.metrics['runtime.consoleErrors'], 1);
	assert.equal(model.metrics['sockets.wsFailures'], 1);
	assert.equal(model.metrics['api.failures'], 2);
	assert.equal(model.metrics['performance.warnings'], 1); // info-severity cache-hit must NOT count
	assert.equal(model.metrics['issues.criticalHigh'], 2);
	assert.equal(model.metrics['security.cors'], 1);
	assert.equal(model.metrics['security.mixedContent'], 1);
	assert.equal(model.websockets, 2);
	assert.equal(model.subcategories.length, 2);
	assert.deepEqual(model.severity, { high: 2, medium: 1 });
	assert.equal(model.monitor.attached, true); // state 'completed' means attached
	assert.equal(model.monitor.state, 'completed');
	assert.deepEqual(model.monitor.coverage, { requests: 'full', runtimeErrors: 'partial' }); // 'none' dropped
	assert.deepEqual(model.monitor.limitations, ['font-api-unavailable']);
});

test('#24415: rerun cycles counted separately, never double-counted in metrics', () => {
	const primary = {
		records: [{ kind: 'console-error', text: 'x' }],
		issues: [{ severity: 'low' }],
		websockets: { sockets: [], failedSockets: 0 }
	};
	const rerun = { ...primary, rerunOf: { mode: 'subcategory', subcategory: 'console-error' } };
	const model = computeNetworkRuntimeDashboard({ domIntelPhaseReports: { networkRuntime: [primary, rerun] } });
	assert.equal(model.cycles, 1);
	assert.equal(model.reruns, 1);
	assert.equal(model.metrics['runtime.consoleErrors'], 1);
	assert.equal(model.metrics['requests.total'], 0);});

test('#24415: absent data → 0 counts (not undefined) for real zero-observation cycles', () => {
	const model = computeNetworkRuntimeDashboard({ domIntelPhaseReports: { networkRuntime: [{ records: [] }] } });
	assert.ok(model);
	assert.equal(model.metrics['requests.total'], 0);
	assert.equal(model.metrics['runtime.consoleErrors'], 0);
	assert.equal(model.metrics['sockets.wsFailures'], 0);
});

test('#24415: render — card only when model exists; 21 metric nodes with data-metric ids', () => {
	const seen = [];
	function create(tag, cls, text) {
		const node = {
			tag, cls, text, children: [], dataset: {},
			setAttribute(k, v) { this[k] = v; },
			append(...kids) { this.children.push(...kids); }
		};
		if (text !== undefined) seen.push(text);
		return node;
	}
	const model = computeNetworkRuntimeDashboard({
		domIntelPhaseReports: { networkRuntime: [{ records: [{ kind: 'console-error' }], issues: [{ severity: 'high' }] }] }
	});
	const root = create('section');
	appendNetworkRuntimeDashboardCard(root, create, model);
	assert.equal(root.children.length, 1);
	const card = root.children[0];
	const grid = card.children.find(n => n.tag === 'dl');
	assert.ok(grid, 'metric grid rendered');
	const metricNodes = grid.children.filter(n => n.tag === 'div');
	assert.equal(metricNodes.length, 21);
	assert.ok(metricNodes.every(n => n.dataset.metric !== undefined || n.children.length === 2));

	// absent model → no card
	const emptyRoot = create('section');
	appendNetworkRuntimeDashboardCard(emptyRoot, create, null);
	assert.equal(emptyRoot.children.length, 0);
});

test('#24415: slow-response fallback counts explicit slow classifications', () => {
	const model = computeNetworkRuntimeDashboard({
		domIntelPhaseReports: {
			networkRuntime: [{ records: [
				{ kind: 'response', status: 200, class: 'slow' },
				{ kind: 'response', status: 200 }
			] }]
		}
	});
	assert.equal(model.metrics['requests.slow'], 1);
});
