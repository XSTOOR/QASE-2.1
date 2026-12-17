/**
 * Phase 6 (#24601) — Runtime Verification REAL browser tests.
 *
 * Every assertion here is backed by an actual browser launch on this host:
 *   - chromium, firefox, webkit (Playwright engines) run the full five-probe
 *     sequence for real;
 *   - edge launches the REAL branded Microsoft Edge binary when present
 *     (skipped honestly when not installed);
 *   - the matrix never reports an untested engine as PASSED.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';

import {
	verifyEngine,
	verifyRuntime,
	PROBE_STATUSES
} from './runtimeVerification.js';

const ALL_PASSED = {
	launch: 'launchStatus',
	session: 'sessionCreationStatus',
	navigation: 'navigationExecutionStatus',
	dom: 'domInspectionStatus',
	screenshot: 'screenshotCaptureStatus'
};

function assertAllRealPassed(record) {
	for (const [probe, field] of Object.entries(ALL_PASSED)) {
		assert.equal(
			record[field], PROBE_STATUSES.PASSED,
			`${probe} probe on ${record.engine} must be a REAL pass, got ${record[field]}`
		);
	}
	assert.ok(record.browserVersion, 'version captured from the real launch');
	assert.ok(record.timestamp, 'timestamp captured');
}

test('chromium: real launch, real session, real navigation, real DOM probe, real screenshot', { timeout: 120_000 }, async () => {
	const record = await verifyEngine('chromium');
	assertAllRealPassed(record);
	assert.equal(record.engine, 'chromium');
	assert.match(record.browserName, /Chromium/);
	// DOM probe must have executed on a real document (about:blank is a real
	// document with readyState).
	const matrix = await verifyRuntime({ engines: ['chromium'] });
	const [row] = matrix.coverageMatrix;
	assert.equal(row.verifiedStatus, 'PASSED');
	assert.equal(row.runtimeVerified, true);
	assert.equal(row.screenshotAvailability, 'available');
});

test('firefox: real native headless launch with version', { timeout: 120_000 }, async () => {
	const record = await verifyEngine('firefox');
	assertAllRealPassed(record);
	assert.match(record.browserName, /Firefox/);
});

test('webkit: real launch, reported AS WebKit and never as Safari', { timeout: 120_000 }, async () => {
	const record = await verifyEngine('webkit');
	assertAllRealPassed(record);
	assert.match(record.browserName, /WebKit/);
	assert.match(record.browserName, /NOT real Safari/);
	assert.match(record.automationFramework, /Playwright/);
	// The honest Safari distinction rides the limitations.
	assert.ok(record.issues !== undefined);
});

test('edge: REAL branded Microsoft Edge binary launch (skipped honestly when absent)', { timeout: 180_000 }, async () => {
	const entry = await import('../localBrowserRegistry.js').then(m => m.localBrowserEntry('edge')).catch(() => null);
	if (!entry || entry.status !== 'present' || !entry.executablePath) {
		// Honest skip — the branded binary is not installed on this host.
		const record = await verifyEngine('edge');
		assert.equal(record.launchStatus, PROBE_STATUSES.BLOCKED);
		assert.match(record.reason, /Microsoft Edge binary/);
		return;
	}
	const record = await verifyEngine('edge');
	assertAllRealPassed(record);
	assert.equal(record.browserName, 'Microsoft Edge');
	// The executable must be the branded binary, never bundled chromium.
	assert.equal(record.executable, entry.executablePath);
	assert.match(record.executable, /(?:^|[\\/])(?:msedge(?:\.exe)?|microsoft-edge(?:-stable)?|Microsoft Edge)$/i);
	assert.equal(record.channel, 'branded-binary');
	assert.ok(record.browserVersion, 'branded Edge version captured from the real launch');
});

test('safari: honest BLOCKED on this Linux host — never a WebKit relabel', { timeout: 60_000 }, async () => {
	const record = await verifyEngine('safari', { env: process.env });
	// No remote macOS WebDriver configured on this host → BLOCKED, and the
	// record must still be a native-SafariDriver row, not WebKit in disguise.
	assert.equal(record.launchStatus, PROBE_STATUSES.BLOCKED);
	assert.match(record.browserName, /native SafariDriver/);
	assert.ok(!record.automationFramework.includes('Playwright'), 'native Safari row never claims Playwright WebKit');
	assert.match(record.reason, /Safari/);
});

test('full default matrix: every engine row present, untested ones never PASSED', { timeout: 300_000 }, async () => {
	const result = await verifyRuntime({ env: process.env });
	const byEngine = Object.fromEntries(result.engines.map(r => [r.engine, r]));
	// All four Playwright engines + the safari row exist.
	for (const id of ['chromium', 'firefox', 'webkit', 'edge', 'safari']) {
		assert.ok(byEngine[id], `matrix must contain the ${id} row`);
	}
	// Safari is untested here (no macOS WebDriver) — must NOT be PASSED.
	assert.notEqual(
		byEngine.safari.launchStatus, PROBE_STATUSES.PASSED,
		'untested Safari must never be reported as passed'
	);
	// The summary counts only real outcomes.
	assert.equal(result.summary.total, result.engines.length);
	assert.equal(
		result.summary.passed + result.summary.blocked + result.summary.failed,
		result.engines.filter(r => r.launchStatus !== 'not_run').length
	);
});
