'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSafariAdapter } from './adapter.js';
import { createSafariWebDriverManager } from './webDriverManager.js';
import { createSafariSessionManager } from './sessionManager.js';
import { createSafariExecutionManager } from './executionManager.js';
import { safariErrorToResult, safariResult, SafariError } from './errors.js';
import { createSafariLogger, safariEvent } from './logging.js';
import { validateAdapterResult, validateCapabilityReport, validateSafariSessionRecord } from './contracts.js';

/** A fake WebDriver whose behavior tests control. */
function fakeDriver(overrides = {}) {
	const calls = { quit: 0, executeScript: 0, takeScreenshot: 0 };
	return Object.assign({
		calls,
		executeScript(script) { calls.executeScript++; return `eval:${script}`; },
		takeScreenshot() { calls.takeScreenshot++; return Buffer.from('fake-jpeg'); },
		quit() { calls.quit++; return Promise.resolve(); }
	}, overrides);
}

/** Manager backed by a fake factory (no real selenium). connect() is called lazily by tests needing a live driver. */
function fakeManager({ connectResult = 'ok' } = {}) {
	const driver = fakeDriver();
	const factory = () => connectResult === 'ok' ? Promise.resolve(driver) : Promise.reject(new Error('ECONNREFUSED connect refused'));
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac-host:4444',
		env: {},
		driverFactory: factory,
		commandTimeoutMs: 250,
		logger: quietLogger()
	});
	return { manager, driver };
}

const quietLogger = () => createSafariLogger({ sink: () => {} });

// ---------------------------------------------------------------------------
// webDriverManager
// ---------------------------------------------------------------------------

test('connect with no endpoint on Linux reports environment_not_available', async () => {
	const manager = createSafariWebDriverManager({ env: {}, logger: quietLogger() });
	const result = await manager.connect();
	assert.equal(result.status, 'environment_not_available');
	assert.ok(result.reason.includes('remote macOS WebDriver endpoint'));
	validateAdapterResult(result);
});

test('connect with no endpoint on macOS reports webdriver_not_available', async () => {
	const original = process.platform;
	Object.defineProperty(process, 'platform', { value: 'darwin' });
	try {
		const manager = createSafariWebDriverManager({ env: {}, logger: quietLogger() });
		const result = await manager.connect();
		assert.equal(result.status, 'webdriver_not_available');
	} finally {
		Object.defineProperty(process, 'platform', { value: original });
	}
});

test('connect against a live fake driver succeeds; executeScript works', async () => {
	const { manager, driver } = fakeManager();
	const connected = await manager.connect();
	assert.equal(connected.status, 'initialized');
	const executed = await manager.execute('execute-script', (d) => d.executeScript('document.title'));
	assert.equal(executed.status, 'initialized');
	assert.equal(executed.data.value, 'eval:document.title');
	assert.equal(driver.calls.executeScript, 1);
});

test('connect failure maps to connection_failed with reason (never a raw throw)', async () => {
	const { manager } = fakeManager({ connectResult: 'fail' });
	const result = await manager.connect();
	assert.equal(result.status, 'connection_failed');
	assert.ok(result.reason.includes('ECONNREFUSED'));
	validateAdapterResult(result);
});

test('execute without connect reports webdriver_not_available', async () => {
	const manager = createSafariWebDriverManager({ env: {}, logger: quietLogger() });
	const result = await manager.execute('x', () => {});
	assert.equal(result.status, 'webdriver_not_available');
});

test('slow commands are bounded — never hang', async () => {
	const manager = createSafariWebDriverManager({
		webdriverUrl: 'http://mac:4444',
		env: {},
		commandTimeoutMs: 120,
		logger: quietLogger(),
		driverFactory: () => new Promise(resolve => setTimeout(() => resolve(fakeDriver()), 5000))
	});
	const result = await manager.connect();
	assert.equal(result.status, 'connection_failed');
	assert.match(result.reason, /timed out after 120ms/);
});

test('quit is idempotent and clears the driver', async () => {
	const { manager } = fakeManager();
	await manager.connect();
	const first = await manager.quit();
	assert.equal(first.status, 'initialized');
	const second = await manager.quit();
	assert.equal(second.data.alreadyClosed, true);
	assert.equal(manager.isAlive(), false);
});

// ---------------------------------------------------------------------------
// sessionManager
// ---------------------------------------------------------------------------

function liveSessionManager() {
	const { manager, driver } = fakeManager();
	const sessions = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	return { manager, driver, sessions, connect: () => manager.connect() };
}

test('create session requires a live driver — honest status otherwise', async () => {
	const sessions = createSafariSessionManager({ webDriverManager: null, logger: quietLogger() });
	const result = await sessions.create({});
	assert.equal(result.status, 'environment_not_available');
	assert.ok(result.reason);
});

test('session lifecycle: create → lookup → terminate; record validates against the contract', async () => {
	const { sessions, connect } = liveSessionManager();
	await connect();
	const created = await sessions.create({ browserVersion: '18.2', os: 'macOS 15' });
	assert.equal(created.status, 'initialized');
	const record = created.data;
	validateSafariSessionRecord(record);
	assert.equal(record.engineId, 'safari');
	assert.equal(sessions.lookup(record.sessionId).status, 'initialized');
	const terminated = await sessions.terminate(record.sessionId);
	assert.equal(terminated.status, 'initialized');
	assert.ok(terminated.data.endedAt);
	assert.equal(sessions.liveCount(), 0);
});

test('abort signal terminates the session (dispose contract)', async () => {
	const { sessions, connect } = liveSessionManager();
	await connect();
	const controller = new AbortController();
	const created = await sessions.create({ controller });
	const sessionId = created.data.sessionId;
	// attach a driver so quit is exercised
	const driver = fakeDriver();
	sessions.attachDriver(sessionId, driver);
	controller.abort();
	await new Promise(resolve => setTimeout(resolve, 20));
	assert.equal(sessions.liveCount(), 0);
	assert.equal(driver.calls.quit, 1, 'attached driver must be quit on abort');
	const after = sessions.lookup(sessionId);
	assert.equal(after.status, 'initialization_failed');
});

test('terminate is idempotent; terminating unknown id reports reason', async () => {
	const { sessions, connect } = liveSessionManager();
	await connect();
	const created = await sessions.create({});
	const id = created.data.sessionId;
	await sessions.terminate(id, 'first');
	const second = await sessions.terminate(id, 'second');
	assert.equal(second.data.alreadyTerminated, true);
	const unknown = await sessions.terminate('saf-nope');
	assert.equal(unknown.status, 'webdriver_not_available');
	assert.ok(unknown.reason.includes('No Safari session'));
});

// ---------------------------------------------------------------------------
// adapter
// ---------------------------------------------------------------------------

function adapterWith({ enabled = 'true', connectResult = 'ok' } = {}) {
	const { manager, driver } = fakeManager({ connectResult });
	const sessions = createSafariSessionManager({ webDriverManager: manager, logger: quietLogger() });
	const adapter = createSafariAdapter({ webDriverManager: manager, sessionManager: sessions, env: { QASE_SAFARI_ENABLED: enabled }, logger: quietLogger() });
	return { adapter, manager, driver, sessions };
}

test('adapter.initialize() with no endpoint on Linux honestly returns environment_not_available', async () => {
	const adapter = createSafariAdapter({ env: {}, logger: quietLogger() });
	const result = await adapter.initialize();
	assert.equal(result.status, 'environment_not_available');
	assert.ok(result.reason.includes('default-off'));
	assert.equal(adapter.status(), 'environment_not_available');
});

test('adapter with live fake driver: connect → createSession → executeScript → screenshot', async () => {
	const { adapter, driver } = adapterWith({});
	const connected = await adapter.connect();
	assert.equal(connected.status, 'ready_for_next_phase');
	const created = await adapter.createSession({ browserVersion: '18.2', os: 'macOS 15' });
	assert.equal(created.status, 'initialized');
	const sessionId = created.data.sessionId;
	const script = await adapter.executeScript(sessionId, 'document.title');
	assert.equal(script.status, 'initialized');
	assert.equal(script.data.value, 'eval:document.title');
	const shot = await adapter.captureScreenshot(sessionId);
	assert.equal(shot.status, 'initialized');
	assert.ok(Buffer.isBuffer(shot.data.value) || typeof shot.data.value === 'string');
	assert.equal(driver.calls.takeScreenshot, 1);
});

test('adapter capability-gates scripts and screenshots when no driver is live', async () => {
	const adapter = createSafariAdapter({ env: { QASE_SAFARI_ENABLED: 'true' }, logger: quietLogger() });
	const script = await adapter.executeScript('saf-1', 'x');
	assert.equal(script.status, 'webdriver_not_available');
	const shot = await adapter.captureScreenshot('saf-1');
	assert.equal(shot.status, 'capability_unsupported');
	assert.ok(shot.data?.limitation);
});

test('adapter.capabilities() reports honest environment status when no endpoint', () => {
	const adapter = createSafariAdapter({ env: {}, logger: quietLogger() });
	const report = adapter.capabilities();
	assert.equal(report.length, 1);
	assert.equal(report[0].level, 'none');
	validateCapabilityReport(report[0]);
});

test('adapter terminate cleans sessions and driver', async () => {
	const { adapter, driver } = adapterWith({});
	await adapter.connect();
	await adapter.createSession({});
	const result = await adapter.terminate();
	assert.equal(result.status, 'initialized');
	assert.equal(driver.calls.quit, 1);
	assert.equal(adapter.status(), 'initialized');
});

// ---------------------------------------------------------------------------
// executionManager
// ---------------------------------------------------------------------------

test('execution manager on Linux (default-off env) records honest status', async () => {
	const execution = createSafariExecutionManager({ env: {}, logger: quietLogger() });
	const result = await execution.run();
	assert.equal(result.status, 'environment_not_available');
	assert.equal(execution.status(), 'environment_not_available');
});

test('execution manager with live fake driver reaches ready_for_next_phase', async () => {
	const { adapter } = adapterWith({});
	const execution = createSafariExecutionManager({ adapter, logger: quietLogger() });
	const result = await execution.run();
	assert.equal(result.status, 'ready_for_next_phase');
	assert.equal(execution.status(), 'ready_for_next_phase');
});

// ---------------------------------------------------------------------------
// errors + logging
// ---------------------------------------------------------------------------

test('safariResult refuses failure statuses without a reason', () => {
	assert.throws(() => safariResult('connection_failed', {}), /requires a reason/);
	assert.doesNotThrow(() => safariResult('connection_failed', { reason: 'x' }));
});

test('safariErrorToResult maps SafariError, network errors, and unexpected errors', () => {
	const safariError = safariErrorToResult(new SafariError('capability_unsupported', 'no CDP on Safari'));
	assert.equal(safariError.status, 'capability_unsupported');
	const networkError = safariErrorToResult(new Error('fetch failed: ECONNREFUSED'));
	assert.equal(networkError.status, 'connection_failed');
	const unexpected = safariErrorToResult(new Error('boom'));
	assert.equal(unexpected.status, 'initialization_failed');
});

test('logging redacts sensitive keys and URL query strings', () => {
	const record = safariEvent('session.created', {
		url: 'https://example.com/path?token=SECRETTOKEN123',
		password: 'hunter2',
		browserVersion: '18.2'
	});
	assert.equal(record.url, 'https://example.com/path');
	assert.equal(record.password, '[redacted]');
	assert.equal(record.browserVersion, '18.2');
	assert.ok(record.event.startsWith('safari.'));
});

test('createSafariLogger never throws on a broken sink', () => {
	const logger = createSafariLogger({ sink: () => { throw new Error('sink down'); } });
	assert.doesNotThrow(() => logger.info('x', { a: 1 }));
});
