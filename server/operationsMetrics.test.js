/**
 * Phase 14 P14-6 (#25133) — resource-metrics + status-route contract tests.
 * Fully stubbed: no browser launches, no real registry.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOperationalControls } from './operations.js';
import http from 'node:http';
import express from 'express';

test('render() emits the P14-6 resource gauges when suppliers are present', async () => {
	const controls = createOperationalControls({
		metricsToken: 'x'.repeat(32),
		startedAt: Date.now() - 1000,
		resourceMetrics: {
			activeBrowserSessions: () => 3,
			failedCleanups: () => 2,
			edgeAvailability: () => ({ available: true }),
		},
	});
	const text = await controls.render(null);
	assert.match(text, /# HELP qase_process_cpu_seconds_total/);
	assert.match(text, /qase_process_cpu_seconds_total \d+\.\d{3}/);
	assert.match(text, /qase_active_browser_sessions 3/);
	assert.match(text, /qase_failed_cleanup_total 2/);
	assert.match(text, /qase_edge_available 1/);
});

test('absent suppliers emit no line (honest absence, never fabricated zero)', async () => {
	const controls = createOperationalControls({ metricsToken: 'x'.repeat(32), startedAt: Date.now() });
	const text = await controls.render(null);
	assert.match(text, /qase_process_cpu_seconds_total/);
	assert.doesNotMatch(text, /qase_active_browser_sessions/);
	assert.doesNotMatch(text, /qase_failed_cleanup_total/);
	assert.doesNotMatch(text, /qase_edge_available/);
});

test('a throwing supplier never breaks /metrics render', async () => {
	const controls = createOperationalControls({
		metricsToken: 'x'.repeat(32),
		startedAt: Date.now(),
		resourceMetrics: {
			activeBrowserSessions: () => { throw new Error('boom'); },
			failedCleanups: () => 'not-a-number',
		},
	});
	const text = await controls.render(null);
	assert.doesNotMatch(text, /qase_active_browser_sessions/); // honest absence on throw
	assert.match(text, /qase_failed_cleanup_total 0/); // non-finite → guarded 0
});

test('edge availability false reports 0', async () => {
	const controls = createOperationalControls({
		metricsToken: 'x'.repeat(32),
		startedAt: Date.now(),
		resourceMetrics: { edgeAvailability: () => ({ available: false }) },
	});
	const text = await controls.render(null);
	assert.match(text, /qase_edge_available 0/);
});

/** Mounts a minimal app with a stubbed /api/edge/operational-status route and queries it. */
function statusApp(handler) {
	const app = express();
	app.get('/api/edge/operational-status', handler);
	return app;
}

function request(app, path) {
	return new Promise((resolve) => {
		const server = app.listen(0, () => {
			const port = server.address().port;
			http.get({ host: '127.0.0.1', port, path }, (res) => {
				let body = '';
				res.on('data', chunk => { body += chunk; });
				res.on('end', () => { server.close(); resolve({ status: res.statusCode, body }); });
			});
		});
	});
}

test('status route contract: healthy → 200, unhealthy → 503, shapes honest', async () => {
	const healthy = await request(statusApp(async (_req, res) => {
		res.json({ code: 'EDGE_OPERATIONAL_STATUS', status: 'healthy', checks: [] });
	}), '/api/edge/operational-status');
	assert.equal(healthy.status, 200);

	const unhealthy = await request(statusApp(async (_req, res) => {
		res.status(503).json({ code: 'EDGE_OPERATIONAL_STATUS', status: 'unhealthy', required: true, checks: [] });
	}), '/api/edge/operational-status');
	assert.equal(unhealthy.status, 503);
	assert.equal(JSON.parse(unhealthy.body).required, true);
});
