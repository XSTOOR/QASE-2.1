/**
 * Phase 6 (#24601) — Runtime Verification Engine unit tests.
 * Real-browser launches are covered in runtimeVerification.browser.test.js;
 * these tests cover vocabulary, honest BLOCKED semantics, Safari dispatch
 * gating, unknown engines, and the coverage-matrix rules (never PASSED when
 * untested/unavailable) with injected probes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	PROBE_STATUSES,
	verifyEngine,
	verifyRuntime,
	buildCoverageMatrix
} from './runtimeVerification.js';

const ENV_OFF = { QASE_SAFARI_ENABLED: 'false' };

test('PROBE_STATUSES vocabulary is frozen and honest (no "assumed" state)', () => {
	assert.deepEqual(Object.keys(PROBE_STATUSES), ['PASSED', 'FAILED', 'BLOCKED']);
	assert.equal(PROBE_STATUSES.PASSED, 'passed');
});

test('unknown engine id → all probes BLOCKED with a named reason', async () => {
	const record = await verifyEngine('chrome-relabeled', {});
	assert.equal(record.launchStatus, 'blocked');
	assert.equal(record.sessionCreationStatus, 'blocked');
	assert.equal(record.navigationExecutionStatus, 'blocked');
	assert.equal(record.domInspectionStatus, 'blocked');
	assert.equal(record.screenshotCaptureStatus, 'blocked');
	assert.match(record.reason, /Unknown engine id "chrome-relabeled"/);
});

test('safari row: layer disabled → BLOCKED with the WebKit distinction named', async () => {
	const record = await verifyEngine('safari', { env: ENV_OFF });
	assert.equal(record.launchStatus, 'blocked');
	assert.match(record.reason, /QASE_SAFARI_ENABLED is not "true"/);
	assert.match(record.reason, /reported separately as WebKit/);
	// Identity: WebKit is NEVER claimed here.
	assert.match(record.browserName, /Safari \(native SafariDriver\)/);
	assert.equal(record.automationFramework.includes('Selenium'), true);
});

test('safari row: layer enabled, endpoint unreachable → BLOCKED with endpoint reason', async () => {
	const record = await verifyEngine('safari', {
		env: { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac-host:4444/wd/hub' },
		availabilityResolver: async () => ({ ready: false, reason: 'Cannot reach the remote Safari WebDriver endpoint (timeout).', endpoint: 'http://mac-host:4444/wd/hub' })
	});
	assert.equal(record.launchStatus, 'blocked');
	assert.equal(record.sessionCreationStatus, 'blocked');
	assert.match(record.reason, /Cannot reach the remote Safari WebDriver endpoint/);
});

test('safari row: reachable endpoint → launch/session PASSED from the real handshake, version captured', async () => {
	const record = await verifyEngine('safari', {
		env: { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac-host:4444/wd/hub' },
		availabilityResolver: async () => ({ ready: true, reason: 'reachable', endpoint: 'http://mac-host:4444/wd/hub' }),
		probeWebdriver: async () => ({ ok: true, version: 'safaridriver 17.4', reason: null })
	});
	assert.equal(record.launchStatus, 'passed');
	assert.equal(record.sessionCreationStatus, 'passed');
	assert.equal(record.browserVersion, 'safaridriver 17.4');
	// In-page probes are honestly BLOCKED, never PASSED without execution.
	assert.equal(record.navigationExecutionStatus, 'blocked');
	assert.equal(record.domInspectionStatus, 'blocked');
	assert.equal(record.screenshotCaptureStatus, 'blocked');
});

test('firefox row: missing bundle → honest BLOCKED naming the dependency (injected exists:false)', async () => {
	const record = await verifyEngine('firefox', { resolveEngineDeps: { exists: () => false } });
	assert.equal(record.launchStatus, 'blocked');
	assert.match(record.reason, /Firefox browser bundle is not installed/);
	assert.equal(record.sessionCreationStatus, 'blocked');
});

test('edge row: no branded binary → honest BLOCKED, never Chromium relabeled (injected localEntry:null)', async () => {
	const record = await verifyEngine('edge', { resolveEngineDeps: { localEntry: async () => null } });
	assert.equal(record.launchStatus, 'blocked');
	assert.match(record.reason, /branded Microsoft Edge binary is not installed/);
	// Identity stays Edge even when blocked — no silent chromium relabel.
	assert.equal(record.browserName, 'Microsoft Edge');
	assert.equal(record.runtimeRelabeled, undefined);
});

test('coverage matrix: untested/unavailable engines are never PASSED', () => {
	const records = [
		{ engine: 'chromium', browserName: 'Chromium (Chrome)', launchStatus: 'passed', sessionCreationStatus: 'passed', navigationExecutionStatus: 'passed', domInspectionStatus: 'passed', screenshotCaptureStatus: 'passed', browserVersion: '151.0', issues: [] },
		{ engine: 'edge', browserName: 'Microsoft Edge', launchStatus: 'blocked', sessionCreationStatus: 'blocked', navigationExecutionStatus: 'blocked', domInspectionStatus: 'blocked', screenshotCaptureStatus: 'blocked', browserVersion: null, issues: ['The branded Microsoft Edge binary is not installed on this server.'] },
		{ engine: 'safari', browserName: 'Safari (native SafariDriver)', launchStatus: 'blocked', sessionCreationStatus: 'blocked', navigationExecutionStatus: 'blocked', domInspectionStatus: 'blocked', screenshotCaptureStatus: 'blocked', browserVersion: null, issues: ['Native SafariDriver verification disabled by configuration.'] }
	];
	const matrix = buildCoverageMatrix(records, { chromium: { total: 10, passed: 9, failed: 1 } });
	const byEngine = Object.fromEntries(matrix.map(row => [row.browser, row]));
	assert.equal(byEngine.chromium.verifiedStatus, 'PASSED');
	assert.equal(byEngine.chromium.tests.total, 10);
	assert.equal(byEngine.edge.verifiedStatus, 'BLOCKED');
	assert.equal(byEngine.edge.availability, 'not_available');
	assert.equal(byEngine.edge.runtimeVerified, false);
	assert.equal(byEngine.safari.verifiedStatus, 'BLOCKED');
	assert.ok(byEngine.edge.outstandingIssues.length >= 1);
});

test('coverage matrix: failed probe → FAILED, never PASSED', () => {
	const records = [
		{ engine: 'firefox', browserName: 'Firefox', launchStatus: 'passed', sessionCreationStatus: 'passed', navigationExecutionStatus: 'failed', domInspectionStatus: 'blocked', screenshotCaptureStatus: 'blocked', browserVersion: '153.0', issues: ['Navigation probe failed: net error'] }
	];
	const [row] = buildCoverageMatrix(records);
	assert.equal(row.verifiedStatus, 'FAILED');
	assert.equal(row.runtimeVerified, false);
	assert.equal(row.screenshotAvailability, 'unavailable');
});

test('verifyRuntime default list includes the safari row honestly (blocked, not absent)', async () => {
	const result = await verifyRuntime({ engines: null, env: ENV_OFF, availabilityResolver: async () => ({ ready: false, reason: 'not configured' }) });
	// Default list is ENGINE_IDS + safari. With env off, the safari row must
	// still exist and be blocked — never silently missing.
	const ids = result.engines.map(r => r.engine);
	assert.ok(ids.includes('safari'));
	assert.equal(result.engines.find(r => r.engine === 'safari').launchStatus, 'blocked');
	assert.ok(result.summary.total >= 5);
	assert.equal(result.generatedAt != null, true);
});

test('verifyRuntime dedupes nothing silently and skips invalid ids', async () => {
	const result = await verifyRuntime({ engines: ['nonsense', 'safari'], env: ENV_OFF });
	assert.equal(result.engines.length, 1);
	assert.equal(result.engines[0].engine, 'safari');
});

test('webkit identity: browserName explicitly says Playwright WebKit, NOT real Safari', async () => {
	const record = await verifyEngine('webkit', { resolveEngineDeps: { exists: () => false } });
	assert.match(record.browserName, /Playwright WebKit, NOT real Safari/);
	assert.match(record.automationFramework, /Playwright \(WebKit\)/);
	assert.equal(record.launchStatus, 'blocked');
});
