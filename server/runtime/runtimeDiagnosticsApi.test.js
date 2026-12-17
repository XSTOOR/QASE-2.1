/**
 * Phase 10 Stage 3 (#23962): GET /api/sessions/:id/runtime-diagnostics route.
 *
 * Proves over HTTP (real express app + route factory):
 *   - local mode: run with stashed runtime cycles → executed:true + records
 *     + summary counts (§9.1) + monitor coverage (attached/drained)
 *   - honest empty state when the run recorded nothing (executed:false)
 *   - unknown run → 404
 *   - postgres mode rows are projected verbatim (severity/class kept)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createRuntimeDiagnosticsRoutes } from '../runtimeDiagnosticsApi.js';

const SESSION_ID = '99999999-8888-7777-6666-555555555555';

function runtimeSession({ withCycles = true } = {}) {
	return {
		id: SESSION_ID,
		targetUrl: 'https://qa.example/start',
		domIntelPhaseReports: withCycles ? {
			runtime: [{
				runtimeVersion: '2.0.0',
				status: 'completed',
				monitor: { attached: true, drained: true, cycles: 1, coverage: { requests: { aggregate: 'full' } }, limitations: [] },
				summary: { diagnostics: 3 },
				records: [
					{ diagnosticId: 'rt-1', kind: 'http_response', diagnosticClass: 'HTTP Server Error', severity: 'high', httpStatus: 500, pageUrl: 'https://qa.example/register', text: 'POST /api/register 500', details: { status: 500 }, observedAt: '2026-12-10T02:00:00.000Z' },
					{ diagnosticId: 'rt-2', kind: 'unhandledrejection', diagnosticClass: 'Promise Failure', severity: 'medium', text: 'Request failed during registration', observedAt: '2026-12-10T02:00:01.000Z' },
					{ diagnosticId: 'rt-3', kind: 'http_response', diagnosticClass: 'Successful response', severity: 'informational', httpStatus: 200, text: 'GET /api/items 200', details: { status: 200 }, observedAt: '2026-12-10T02:00:02.000Z' },
				],
				findings: [],
			}],
		} : {},
	};
}

function buildApp({ session, repository = null }) {
	const app = express();
	app.use(express.json());
	const onError = (request, response, error) => response.status(error?.status ?? 500).json({ error: error?.message ?? String(error) });
	createRuntimeDiagnosticsRoutes({
		services: { runs: { get: async () => session } },
		repository,
		onError,
	})(app);
	return app;
}

async function dispatch(app, path) {
	const { default: http } = await import('node:http');
	const server = http.createServer(app);
	await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = server.address().port;
	try {
		const response = await fetch(`http://127.0.0.1:${port}${path}`);
		const text = await response.text();
		let json = null;
		try { json = JSON.parse(text); } catch { /* non-JSON */ }
		return { status: response.status, body: json, text, headers: response.headers };
	} finally {
		await new Promise(resolve => server.close(resolve));
	}
}

test('runtime-diagnostics: stashed cycles → executed:true, records + summary + monitor', async () => {
	const app = buildApp({ session: runtimeSession({ withCycles: true }) });
	const response = await dispatch(app, `/api/sessions/${SESSION_ID}/runtime-diagnostics`);
	assert.equal(response.status, 200);
	assert.equal(response.body.executed, true);
	assert.equal(response.body.source, 'session:domIntelPhaseReports.runtime');
	assert.equal(response.body.diagnostics.length, 3);
	assert.equal(response.body.summary.records, 3);
	assert.equal(response.body.summary.http5xx, 1);
	assert.equal(response.body.summary.successful, 1);
	assert.equal(response.body.summary.promiseRejections, 1);
	assert.equal(response.body.monitor.attached, true);
	assert.equal(response.body.monitor.drained, true);
	assert.ok(response.headers.get('cache-control').includes('no-store'));
	const first = response.body.diagnostics[0];
	assert.equal(first.severity, 'high', 'severity kept verbatim');
	assert.equal(first.httpStatus, 500);
});

test('runtime-diagnostics: no cycles → honest empty state', async () => {
	const app = buildApp({ session: runtimeSession({ withCycles: false }) });
	const response = await dispatch(app, `/api/sessions/${SESSION_ID}/runtime-diagnostics`);
	assert.equal(response.status, 200);
	assert.equal(response.body.executed, false);
	assert.equal(response.body.status, 'not_executed');
	assert.match(response.body.reason, /No runtime diagnostics/);
	assert.deepEqual(response.body.diagnostics, []);
	assert.equal(response.body.summary, null);
});

test('runtime-diagnostics: unknown run → 404', async () => {
	const app = buildApp({ session: null });
	const response = await dispatch(app, `/api/sessions/${SESSION_ID}/runtime-diagnostics`);
	assert.equal(response.status, 404);
});

test('runtime-diagnostics: postgres rows projected verbatim', async () => {
	const repository = {
		listRuntimeDiagnostics: async () => ([
			{ diagnosticId: 'rt-pg-1', kind: 'http_response', diagnosticClass: 'HTTP Client Error', severity: 'medium', httpStatus: 404, pageUrl: 'https://qa.example/x', text: 'GET /missing 404', details: {}, observedAt: 1765300000000 },
		]),
	};
	const app = buildApp({ session: runtimeSession({ withCycles: false }), repository });
	const response = await dispatch(app, `/api/sessions/${SESSION_ID}/runtime-diagnostics`);
	assert.equal(response.status, 200);
	assert.equal(response.body.executed, true);
	assert.equal(response.body.source, 'postgres:qa_runtime_diagnostics');
	assert.equal(response.body.diagnostics.length, 1);
	assert.equal(response.body.diagnostics[0].diagnosticClass, 'HTTP Client Error');
	assert.equal(response.body.diagnostics[0].httpStatus, 404);
});
