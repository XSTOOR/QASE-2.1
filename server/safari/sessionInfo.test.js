/**
 * Phase 02 · ticket #23526 — W3C session info capture, run association,
 * capability classification tests.
 * SAF-CON-006 (session details), SAF-CON-002 (Safari installation honesty).
 */
'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateSafariSessionRecord, CAPABILITY_CLASSIFICATION_VALUES, SAFARI_CONNECTION_CAPABILITY_ROWS } from './contracts.js';
import { classifyConnectionCapabilities, assertClassificationRows, withCapabilityClassifications } from './connectionCapabilities.js';
import { createSafariWebDriverManager } from './webDriverManager.js';
import { createSafariSessionManager } from './sessionManager.js';
import { createSafariAdapter } from './adapter.js';

const quietLogger = () => ({ info() {}, event() { return {}; } });

const W3C_CAPS = { browserName: 'Safari', browserVersion: '18.2', platformName: 'macOS', 'safari:deviceUDID': undefined };

function fakeDriver({ caps = W3C_CAPS, sessionId = 'w3c-abc-123' } = {}) {
	const seleniumCaps = {
		get(key) { return W3C_CAPS[key]; },
		toJSON() { return { ...caps }; }
	};
	return {
		executeScript() { return { ok: true, status: 'initialized', value: undefined }; },
		takeScreenshot() { return { ok: true, status: 'initialized', value: 'Zg==' }; },
		getCurrentUrl() { return { ok: true, status: 'initialized', value: 'https://example.com/' }; },
		getCapabilities() { return Promise.resolve(seleniumCaps); },
		getSession() { return { getId: () => sessionId }; },
		quit() { return Promise.resolve(true); }
	};
}

function liveManager(driver = fakeDriver()) {
	return createSafariWebDriverManager({
		webdriverUrl: 'http://mac-host:4444/wd/hub',
		env: {},
		logger: quietLogger(),
		driverFactory: () => Promise.resolve(driver)
	});
}

async function connectedManager(driver) {
	const manager = liveManager(driver);
	await manager.connect();
	return manager;
}

// ---------------------------------------------------------------------------
// Contract extension (backward compatibility)
// ---------------------------------------------------------------------------

test('session record validates with all new association/identity fields', () => {
	const record = {
		sessionId: 'saf-abc123',
		engineId: 'safari',
		browserName: 'Safari',
		browserVersion: '18.2',
		os: 'macOS',
		startedAt: new Date().toISOString(),
		status: 'initialized',
		webdriverSessionId: 'w3c-abc',
		webdriverUrl: 'http://mac:4444',
		platformName: 'macOS',
		w3cCapabilities: { browserName: 'Safari' },
		runId: 'run-42',
		projectId: 'proj-7',
		ownerUserId: 'user-9',
		initDurationMs: 120,
		capabilityClassifications: [{ capability: 'browser_launch', classification: 'supported' }],
		health: { status: 'connected' }
	};
	assert.deepEqual(validateSafariSessionRecord(record), record);
});

test('legacy Safari 00 records (no new fields) still validate', () => {
	const legacy = {
		sessionId: 'saf-old1',
		engineId: 'safari',
		browserName: 'Safari',
		browserVersion: '',
		os: '',
		startedAt: '2026-12-01T00:00:00.000Z',
		status: 'initialized'
	};
	assert.deepEqual(validateSafariSessionRecord(legacy), legacy);
});

test('invalid new fields are rejected by name (initDurationMs, classification)', () => {
	const base = {
		sessionId: 'saf-x', engineId: 'safari', browserName: 'Safari', browserVersion: '', os: '',
		startedAt: new Date().toISOString(), status: 'initialized'
	};
	assert.throws(() => validateSafariSessionRecord({ ...base, initDurationMs: -5 }), /initDurationMs/);
	assert.throws(() => validateSafariSessionRecord({ ...base, initDurationMs: 'fast' }), /initDurationMs/);
	assert.throws(() => validateSafariSessionRecord({ ...base, capabilityClassifications: [{ capability: 'browser_launch', classification: 'bogus' }] }), /classification/);
	assert.throws(() => validateSafariSessionRecord({ ...base, capabilityClassifications: [{ capability: 'not-a-row', classification: 'supported' }] }), /not one of the 11/);
	assert.throws(() => validateSafariSessionRecord({ ...base, runId: 42 }), /runId/);
	assert.throws(() => validateSafariSessionRecord({ ...base, w3cCapabilities: 'x' }), /w3cCapabilities/);
});

// ---------------------------------------------------------------------------
// W3C session info capture (SAF-CON-006)
// ---------------------------------------------------------------------------

test('session record carries the ACTUAL W3C capabilities reported by the endpoint', async () => {
	const manager = await connectedManager(fakeDriver({ sessionId: 'w3c-live-9' }));
	const sessionManager = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	const result = await sessionManager.create({});
	assert.equal(result.ok, true);
	const record = result.data;
	assert.equal(record.browserName, 'Safari');
	assert.equal(record.browserVersion, '18.2');
	assert.equal(record.platformName, 'macOS');
	assert.equal(record.os, 'macOS');
	assert.equal(record.webdriverSessionId, 'w3c-live-9');
	assert.equal(record.webdriverUrl, 'http://mac-host:4444/wd/hub');
	assert.deepEqual(record.w3cCapabilities, { ...W3C_CAPS });
	assert.equal(record.initDurationMs >= 0, true);
	assert.ok(record.startedAt);
});

test('capabilities read failure stays honest — identity unknown, never invented', async () => {
	const badCapsDriver = fakeDriver();
	badCapsDriver.getCapabilities = () => Promise.reject(new Error('session capabilities unavailable'));
	const manager = await connectedManager(badCapsDriver);
	const sessionManager = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	const result = await sessionManager.create({ browserVersion: '' });
	assert.equal(result.ok, true);
	assert.equal(result.data.browserVersion, '', 'no invented version');
	assert.ok(!result.data.platformName, 'no invented platform');
	assert.ok(!record_has_caps(result.data), 'no invented raw capabilities');
});
function record_has_caps(record) { return Boolean(record.w3cCapabilities); }

test('no endpoint (Linux default): create refuses honestly, no fabricated session', async () => {
	const manager = createSafariWebDriverManager({ env: {}, logger: quietLogger() });
	const sessionManager = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	const result = await sessionManager.create({});
	assert.equal(result.ok, false);
	assert.equal(result.status, 'environment_not_available');
	assert.match(result.reason, /no live WebDriver connection/i);
});

// ---------------------------------------------------------------------------
// Run/project/owner association
// ---------------------------------------------------------------------------

test('session create accepts runId/projectId/ownerUserId association', async () => {
	const manager = await connectedManager();
	const sessionManager = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	const result = await sessionManager.create({ runId: 'run-42', projectId: 'proj-7', ownerUserId: 'user-9' });
	assert.equal(result.data.runId, 'run-42');
	assert.equal(result.data.projectId, 'proj-7');
	assert.equal(result.data.ownerUserId, 'user-9');
});

// ---------------------------------------------------------------------------
// Capability classification (SAF-CON row coverage)
// ---------------------------------------------------------------------------

test('classification without a live driver: all 11 rows honest, none supported', () => {
	const rows = classifyConnectionCapabilities({ webDriverManager: { isAlive: () => false }, logger: quietLogger() });
	assert.equal(rows.length, 11);
	for (const row of rows) {
		assert.equal(row.classification, 'environment_dependent');
		assert.match(row.reason, /No live Safari WebDriver connection/);
	}
	assertClassificationRows(rows);
});

test('classification with a live driver: W3C-guaranteed rows supported, driver-variable rows environment_dependent', async () => {
	const manager = await connectedManager();
	const rows = classifyConnectionCapabilities({ webDriverManager: manager, logger: quietLogger() });
	assert.equal(rows.length, 11);
	const byCap = Object.fromEntries(rows.map(r => [r.capability, r.classification]));
	assert.equal(byCap.session_creation, 'supported');
	assert.equal(byCap.javascript_execution, 'supported');
	assert.equal(byCap.dom_access, 'supported');
	assert.equal(byCap.element_identification, 'supported');
	assert.equal(byCap.screenshot_capture, 'supported');
	assert.equal(byCap.session_deletion, 'supported');
	assert.equal(byCap.browser_launch, 'environment_dependent');
	assert.equal(byCap.page_navigation, 'environment_dependent');
	assert.equal(byCap.element_interaction, 'environment_dependent');
	assert.equal(byCap.window_management, 'environment_dependent');
	assert.equal(byCap.viewport_configuration, 'partially_supported');
	assert.ok(byCap.viewport_configuration);
	assertClassificationRows(rows);
});

test('the 11 rows and 5 classification values are frozen and complete', () => {
	assert.equal(SAFARI_CONNECTION_CAPABILITY_ROWS.length, 11);
	assert.equal(CAPABILITY_CLASSIFICATION_VALUES.length, 5);
	assert.deepEqual([...CAPABILITY_CLASSIFICATION_VALUES].sort(),
		['environment_dependent', 'not_verified', 'partially_supported', 'supported', 'unsupported']);
});

test('withCapabilityClassifications attaches validated rows to a record', () => {
	const rows = classifyConnectionCapabilities({ webDriverManager: { isAlive: () => false } });
	const record = { sessionId: 'saf-1', engineId: 'safari', browserName: 'Safari', browserVersion: '', os: '', startedAt: new Date().toISOString(), status: 'initialized' };
	const enriched = withCapabilityClassifications(record, rows);
	assert.equal(enriched.capabilityClassifications.length, 11);
	assert.equal(record.capabilityClassifications, undefined, 'original untouched');
	assert.throws(() => withCapabilityClassifications(record, [{ capability: 'x', classification: 'y' }]), /not one of the 11/);
});

// ---------------------------------------------------------------------------
// Adapter integration — classification attached to createSession
// ---------------------------------------------------------------------------

test('adapter.createSession attaches the 11 classification rows and records association', async () => {
	const adapter = createSafariAdapter({
		env: { QASE_SAFARI_ENABLED: 'true', QASE_SAFARI_WEBDRIVER_URL: 'http://mac-host:4444/wd/hub' },
		logger: quietLogger(),
		webDriverManager: await connectedManager()
	});
	const result = await adapter.createSession({ runId: 'run-77', projectId: 'proj-1', ownerUserId: 'user-1' });
	assert.equal(result.ok, true);
	assert.equal(result.data.capabilityClassifications.length, 11);
	assert.equal(result.data.runId, 'run-77');
	assert.equal(result.data.browserVersion, '18.2');
});
