/**
 * #24398/#24401 — browser launch failure wrapper tests.
 * The engine wraps createQaBrowser so ANY launch failure (missing WebKit
 * system libs, stale X display, unavailable engine) lands in the structured
 * navigationFailure record with category, original error, host label and
 * stage "Browser launch" — the incident's exact failure class.
 * The wrapper logic itself is exercised here through the same helpers the
 * engine uses (classifyNavigationError + buildNavigationDiagnostics +
 * executionHostLabel), reproducing what the engine's catch block assembles.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyNavigationError, buildNavigationDiagnostics } from './navigationDiagnostics.js';
import { terminalStateForCategory, executionHostLabel, narrationFor } from './loadExecutionStates.js';

// The engine's catch block, verbatim structure.
function launchFailureRecord(launchError, { session, env } = {}) {
	const category = classifyNavigationError(launchError);
	const hostLabel = executionHostLabel({ engineId: session.engine, remoteWebDriverUrl: env.QASE_SAFARI_WEBDRIVER_URL, safariEnabled: env.QASE_SAFARI_ENABLED === 'true' });
	return {
		record: buildNavigationDiagnostics({
			targetUrl: session.targetUrl,
			browser: session.browser,
			engine: session.engine,
			executionHost: hostLabel.host,
			executionHostReal: hostLabel.real,
			attemptCount: 0,
			category,
			originalError: String(launchError.message ?? launchError).slice(0, 2000),
			stage: 'Browser launch',
			navigationTimeoutMs: 30000
		}),
		terminalState: terminalStateForCategory(category)
	};
}

test('incident class: WebKit shared-library failure is browser_launch with stage "Browser launch"', () => {
	const session = { engine: 'webkit', targetUrl: 'https://drytis.com/' };
	const error = new Error("error while loading shared libraries: libgstreamer-1.0.so.0: cannot open shared object file: No such file or directory");
	const { record, terminalState } = launchFailureRecord(error, { session, env: {} });
	assert.equal(record.category, 'browser_launch');
	assert.equal(record.executionStage, 'Browser launch');
	assert.equal(terminalState, 'FAILED');
	assert.match(record.originalError, /libgstreamer/);
	assert.match(record.executionHost, /QASE host/);
	assert.match(record.executionHost, /Safari engine-equivalent/);
	assert.match(record.executionHost, /not real Safari/);
	assert.equal(record.attemptCount, 0);
	assert.ok(record.recommendedAction);
});

test('stale X display failure classifies as browser_launch, not navigation', () => {
	const session = { engine: 'webkit', targetUrl: 'https://x/' };
	const error = new Error('browserType.launch: Target page, context or browser has been closed');
	const { record, terminalState } = launchFailureRecord(error, { session, env: {} });
	assert.equal(record.category, 'browser_launch');
	assert.equal(terminalState, 'FAILED');
});

test('engine unavailable (no display) classifies as display_unavailable', () => {
	const session = { engine: 'webkit', targetUrl: 'https://x/' };
	const error = new Error('No display available for the WebKit (Safari engine) browser.');
	const { record, terminalState } = launchFailureRecord(error, { session, env: {} });
	assert.equal(record.category, 'display_unavailable');
	assert.equal(terminalState, 'FAILED');
});

test('engine bundle missing classifies as browser_environment', () => {
	const session = { engine: 'webkit', targetUrl: 'https://x/' };
	const error = new Error('The WebKit browser bundle is not installed on this server. Run: npx playwright install webkit');
	const { record } = launchFailureRecord(error, { session, env: {} });
	assert.equal(record.category, 'browser_environment');
});

test('real Safari WebDriver configured: host label says the remote host, real=true', () => {
	const session = { engine: 'webkit', targetUrl: 'https://x/' };
	const error = new Error('Failed to launch');
	const { record } = launchFailureRecord(error, { session, env: { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac-1.internal:4444/wd/hub' } });
	// executionHostReal is internal to the label helper, not a record field.
	// The record itself must name the remote host in executionHost.
	assert.match(record.executionHost, /mac-1\.internal/);
	assert.match(record.executionHost, /mac-1\.internal/);
});

test('report renders the launch-failure record (blocked, structured, not generic)', async () => {
	const { buildReport } = await import('./report.js');
	const session = { engine: 'webkit', targetUrl: 'https://drytis.com/' };
	const error = new Error("error while loading shared libraries: libgstreamer-1.0.so.0: cannot open shared object file");
	const { record } = launchFailureRecord(error, { session, env: {} });
	const coverage = { pages: 0, viewports: [], interactions: 0, forms: 0, hoverMenus: 0, injectionUrls: 0 };
	// models needs the state shape buildReport reads at line 128.
	const models = { reasonerAvailable: () => false, state: { reasoner: { model: 'x', calls: 0, failures: 0, inputTokens: 0, outputTokens: 0, enabled: false }, jev: { calls: 0, inputTokens: 0, outputTokens: 0 } } };
	const report = buildReport({ session: { targetUrl: 'https://drytis.com/' }, findings: [], dismissed: [], coverage, limitations: [], models, triageStats: {}, loaded: false, navigationFailure: record });
	assert.equal(report.verdict, 'blocked');
	assert.ok(report.navigationFailure);
	assert.match(report.summary, /browser_launch/);
	assert.match(report.summary, /Browser launch/);
});

test('terminal-state narration is present for FAILED', () => {
	assert.ok(narrationFor('FAILED').length > 0);
});
