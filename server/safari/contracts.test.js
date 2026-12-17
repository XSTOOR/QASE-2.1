'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	CAPABILITY_LEVELS,
	isCapabilityLevel,
	validateCapabilityReport,
	validateSafariSessionRecord,
	validateAdapterResult,
	implementsSafariAdapter
} from './contracts.js';

// ---------------------------------------------------------------------------
// Capability reports
// ---------------------------------------------------------------------------

const fullCapability = () => ({
	capability: 'javascript_execution',
	level: 'full',
	supported: true,
	status: 'initialized'
});

const partialCapability = () => ({
	capability: 'screenshot_full_page',
	level: 'partial',
	supported: true,
	limitation: 'safaridriver does not natively support full-page screenshots via W3C WebDriver.',
	affectedOperation: 'Full-page screenshot capture',
	alternative: 'Viewport scroll-and-stitch composition.',
	status: 'partially_supported'
});

const noneCapability = () => ({
	capability: 'network_monitoring_cdp',
	level: 'none',
	supported: false,
	limitation: 'Safari does not support the Chrome DevTools Protocol.',
	affectedOperation: 'CDP Network domain monitoring',
	status: 'capability_unsupported'
});

test('a well-formed full capability report passes', () => {
	assert.doesNotThrow(() => validateCapabilityReport(fullCapability()));
});

test('a well-formed partial report with limitation+alternative passes', () => {
	assert.doesNotThrow(() => validateCapabilityReport(partialCapability()));
});

test('a none-level report with no alternative passes (status must be capability_unsupported)', () => {
	assert.doesNotThrow(() => validateCapabilityReport(noneCapability()));
});

test('non-object report is rejected', () => {
	assert.throws(() => validateCapabilityReport(null), /plain object/);
	assert.throws(() => validateCapabilityReport('network'), /plain object/);
	assert.throws(() => validateCapabilityReport([]), /plain object/);
});

test('report missing status is rejected', () => {
	const report = fullCapability();
	delete report.status;
	assert.throws(() => validateCapabilityReport(report), /Invalid Safari execution status/);
});

test('partial/none entries without limitation are rejected', () => {
	const report = partialCapability();
	delete report.limitation;
	assert.throws(() => validateCapabilityReport(report), /"limitation" is required/);
});

test('partial/none entries without affectedOperation are rejected', () => {
	const report = noneCapability();
	delete report.affectedOperation;
	assert.throws(() => validateCapabilityReport(report), /"affectedOperation" is required/);
});

test('none-level entry with wrong status is rejected', () => {
	const report = noneCapability();
	report.status = 'partially_supported';
	assert.throws(() => validateCapabilityReport(report), /must carry status "capability_unsupported"/);
});

test('partial-level entry with wrong status is rejected', () => {
	const report = partialCapability();
	report.status = 'ready_for_next_phase';
	assert.throws(() => validateCapabilityReport(report), /must carry status "partially_supported"/);
});

test('supported boolean inconsistent with level is rejected', () => {
	const report = fullCapability();
	report.supported = false;
	assert.throws(() => validateCapabilityReport(report), /"supported" must be a boolean/);
});

test('CAPABILITY_LEVELS is frozen and isCapabilityLevel works', () => {
	assert.throws(() => { CAPABILITY_LEVELS.push('partial-plus'); }, TypeError);
	assert.equal(isCapabilityLevel('partial'), true);
	assert.equal(isCapabilityLevel('half'), false);
});

// ---------------------------------------------------------------------------
// Session records
// ---------------------------------------------------------------------------

const sessionRecord = () => ({
	sessionId: 'saf-001',
	engineId: 'safari',
	browserName: 'Safari',
	browserVersion: '18.2',
	os: 'macOS 15',
	startedAt: new Date().toISOString(),
	status: 'initialized',
	capabilities: [fullCapability(), partialCapability()]
});

test('a session record aligned with artifactStore sidecar fields passes', () => {
	assert.doesNotThrow(() => validateSafariSessionRecord(sessionRecord()));
});

test('a session record missing a required field is rejected naming the field', () => {
	const record = sessionRecord();
	delete record.browserVersion;
	assert.throws(() => validateSafariSessionRecord(record), /"browserVersion" is required/);
});

test('engineId must be safari (never webkit-as-Safari)', () => {
	const record = sessionRecord();
	record.engineId = 'webkit';
	assert.throws(() => validateSafariSessionRecord(record), /must be 'safari'/);
});

test('invalid session status is rejected', () => {
	const record = sessionRecord();
	record.status = 'running';
	assert.throws(() => validateSafariSessionRecord(record), /Invalid Safari execution status/);
});

test('invalid startedAt is rejected', () => {
	const record = sessionRecord();
	record.startedAt = 'not-a-date';
	assert.throws(() => validateSafariSessionRecord(record), /"startedAt" must be an ISO-8601/);
});

test('malformed nested capability entries are rejected with index context', () => {
	const record = sessionRecord();
	record.capabilities[1].limitation = undefined;
	assert.throws(() => validateSafariSessionRecord(record), /capabilities\[1\].*"limitation" is required/);
});

test('unknown-typed capabilities field is rejected', () => {
	const record = sessionRecord();
	record.capabilities = 'all';
	assert.throws(() => validateSafariSessionRecord(record), /"capabilities" must be an array/);
});

test('endedAt must be ISO-8601 when present', () => {
	const record = sessionRecord();
	record.endedAt = '31-12-2026';
	assert.throws(() => validateSafariSessionRecord(record), /"endedAt" must be an ISO-8601/);
});

// ---------------------------------------------------------------------------
// Adapter result envelope
// ---------------------------------------------------------------------------

test('success envelope passes', () => {
	assert.doesNotThrow(() => validateAdapterResult({ status: 'initialized', data: { x: 1 } }));
	assert.doesNotThrow(() => validateAdapterResult({ status: 'ready_for_next_phase' }));
});

test('failure statuses must carry a reason — errors are never hidden', () => {
	assert.throws(() => validateAdapterResult({ status: 'connection_failed' }), /must carry a non-empty "reason"/);
	assert.throws(() => validateAdapterResult({ status: 'webdriver_not_available', reason: '' }), /must carry a non-empty "reason"/);
	assert.doesNotThrow(() => validateAdapterResult({ status: 'connection_failed', reason: 'endpoint unreachable' }));
});

test('unknown status is rejected', () => {
	assert.throws(() => validateAdapterResult({ status: 'good' }), /Invalid Safari execution status/);
	assert.throws(() => validateAdapterResult(null), /plain object/);
});

test('data must be a plain object when present', () => {
	assert.throws(() => validateAdapterResult({ status: 'initialized', data: 'x' }), /"data" must be a plain object/);
	assert.throws(() => validateAdapterResult({ status: 'initialized', data: ['a'] }), /"data" must be a plain object/);
});

// ---------------------------------------------------------------------------
// Adapter interface shape
// ---------------------------------------------------------------------------

test('implementsSafariAdapter checks the full method surface', () => {
	const adapter = {
		initialize() { return Promise.resolve({ status: 'initialized' }); },
		connect() { return Promise.resolve({ status: 'initialized' }); },
		createSession() { return Promise.resolve({ status: 'initialized' }); },
		executeScript() { return Promise.resolve({ status: 'initialized' }); },
		captureScreenshot() { return Promise.resolve({ status: 'initialized' }); },
		capabilities() { return []; },
		terminate() { return Promise.resolve({ status: 'initialized' }); },
		status() { return 'initialized'; }
	};
	assert.equal(implementsSafariAdapter(adapter), true);
	delete adapter.captureScreenshot;
	assert.equal(implementsSafariAdapter(adapter), false);
	assert.equal(implementsSafariAdapter(null), false);
	assert.equal(implementsSafariAdapter({}), false);
});
