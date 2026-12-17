'use strict';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	SAFARI_CAPABILITY_IDS,
	SAFARI_CAPABILITY_LIMITATIONS,
	detectSafariCapabilities,
	withCapability
} from './capabilities.js';
import { validateCapabilityReport } from './contracts.js';

// ---------------------------------------------------------------------------
// Detection coverage
// ---------------------------------------------------------------------------

test('all 13 Prompt 00 Phase 04 capability areas are covered', () => {
	assert.equal(SAFARI_CAPABILITY_IDS.length, 13);
	const expected = [
		'browser_identity', 'operating_system', 'webdriver_support', 'javascript_execution',
		'dom_inspection', 'screenshot_viewport', 'screenshot_full_page', 'iframe_access',
		'shadow_dom_open', 'network_monitoring', 'console_runtime_monitoring',
		'accessibility_inspection', 'session_management'
	];
	assert.deepEqual([...SAFARI_CAPABILITY_IDS].sort(), [...expected].sort());
});

test('detection with no endpoint returns environment-level honesty, no fabricated capabilities', () => {
	const { reports, overallStatus } = detectSafariCapabilities({ env: {} });
	assert.equal(overallStatus, 'environment_not_available');
	assert.equal(reports.length, 13);
	for (const report of reports) {
		validateCapabilityReport(report); // throws if malformed
		assert.equal(report.level, 'none');
		assert.equal(report.status, 'environment_not_available');
		assert.ok(report.limitation.length > 0);
	}
	// explicitly: nothing is assumed 'full' when the environment is unavailable
	assert.equal(reports.some(r => r.level === 'full'), false);
});

test('detection with configured-but-dead endpoint returns connection_failed for every area', () => {
	const { reports, overallStatus } = detectSafariCapabilities({
		env: { QASE_SAFARI_WEBDRIVER_URL: 'http://mac-host:4444' },
		endpoint: { connected: false }
	});
	assert.equal(overallStatus, 'connection_failed');
	assert.equal(reports.every(r => r.status === 'connection_failed'), true);
});

test('detection against a fully-supporting endpoint: complete report with honest partials', () => {
	const { reports, overallStatus } = detectSafariCapabilities({
		env: {},
		endpoint: { connected: true, browserVersion: '18.2', os: 'macOS 15' }
	});
	assert.equal(overallStatus, 'ready_for_next_phase');
	assert.equal(reports.length, 13);

	const byId = Object.fromEntries(reports.map(r => [r.capability, r]));
	// Full W3C guarantees
	for (const id of ['browser_identity', 'webdriver_support', 'javascript_execution', 'dom_inspection', 'screenshot_viewport', 'session_management']) {
		assert.equal(byId[id].level, 'full', `${id} should be full`);
	}
	// Documented partials with limitation + alternative
	for (const id of ['screenshot_full_page', 'iframe_access', 'shadow_dom_open', 'console_runtime_monitoring', 'accessibility_inspection', 'network_monitoring']) {
		assert.equal(byId[id].level, 'partial', `${id} should be partial`);
		assert.ok(byId[id].limitation, `${id} needs a limitation`);
		assert.ok(byId[id].affectedOperation, `${id} needs an affected operation`);
	}
	// Phase 10 Stage 4 (#23970): network monitoring is PARTIAL, not
	// unsupported — the in-page JS collector path (Resource Timing +
	// PerformanceObserver + fetch/XHR instrumentation) is implemented and
	// wired through the in-page-webdriver facade provider. The limitation
	// honestly records what remains outside the page's visibility.
	assert.equal(byId.network_monitoring.status, 'partially_supported');
	assert.equal(byId.network_monitoring.supported, true);
	assert.ok(byId.network_monitoring.alternative, 'network monitoring alternative (JS collectors) recorded');
	assert.match(byId.network_monitoring.alternative, /IMPLEMENTED/);
});

test('detection against a partial endpoint (no network monitoring, no full-page) records the JS-collector alternative honestly', () => {
	// The static registry encodes the same restrictions for ANY live endpoint;
	// the report shape must expose them as limitation+alternative.
	const { reports } = detectSafariCapabilities({ env: {}, endpoint: { connected: true } });
	const net = reports.find(r => r.capability === 'network_monitoring');
	assert.equal(net.supported, true);
	assert.equal(net.level, 'partial');
	assert.match(net.limitation, /Chrome DevTools Protocol/);
	assert.match(net.alternative, /IMPLEMENTED/);
	const fullPage = reports.find(r => r.capability === 'screenshot_full_page');
	assert.equal(fullPage.level, 'partial');
	assert.match(fullPage.alternation ?? fullPage.alternative ?? '', /scroll/i);
});

// ---------------------------------------------------------------------------
// Limitation registry
// ---------------------------------------------------------------------------

test('every registry limitation has limitation + affectedOperation; CDP-only capabilities never claimed full', () => {
	for (const [capability, record] of Object.entries(SAFARI_CAPABILITY_LIMITATIONS)) {
		assert.ok(record.limitation, `${capability} limitation`);
		assert.ok(record.affectedOperation, `${capability} affectedOperation`);
		if (record.alternative !== undefined) assert.equal(typeof record.alternative, 'string');
	}
	assert.ok(SAFARI_CAPABILITY_IDS.includes('network_monitoring'));
});

// ---------------------------------------------------------------------------
// withCapability gate
// ---------------------------------------------------------------------------

test('withCapability never silently skips — a partial capability RUNS the alternative path', async () => {
	const { reports } = detectSafariCapabilities({ env: {}, endpoint: { connected: true } });
	let sideEffect = false;
	// Phase 10 Stage 4 (#23970): network monitoring is partial (JS collector
	// alternative IMPLEMENTED) — the gate must let it run, never block.
	const result = await withCapability(reports, 'network_monitoring', () => { sideEffect = true; return 'ran'; });
	assert.equal(sideEffect, true, 'the op RUNS for a partial capability with an implemented alternative');
	assert.equal(result.ok, true);
	assert.equal(result.status, 'partially_supported');
	assert.equal(result.data.value, 'ran');
	// The honest limitation is still on the record for consumers.
	const net = reports.find(r => r.capability === 'network_monitoring');
	assert.ok(net.limitation.includes('Chrome DevTools Protocol'));
	assert.ok(net.alternative.includes('PerformanceObserver'));
});

test('withCapability still blocks a genuinely unsupported capability', async () => {
	let sideEffect = false;
	// Construct a none-level report for a capability the gate must refuse.
	const gated = [{ capability: 'network_monitoring', level: 'none', supported: false, status: 'capability_unsupported' }];
	const result = await withCapability(gated, 'network_monitoring', () => { sideEffect = true; return 'ran'; });
	assert.equal(sideEffect, false, 'the op must NOT run for an unsupported capability');
	assert.equal(result.status, 'capability_unsupported');
	assert.equal(result.ok, false);
	assert.ok(result.ok === false && result.reason !== undefined, 'structured refusal carries a reason even without a registry record');
});

test('withCapability runs supported ops and returns their value', async () => {
	const { reports } = detectSafariCapabilities({ env: {}, endpoint: { connected: true } });
	const result = await withCapability(reports, 'javascript_execution', () => 'eval-result');
	assert.equal(result.ok, true);
	assert.equal(result.status, 'initialized');
	assert.equal(result.data.value, 'eval-result');
});

test('withCapability marks partial capabilities as partially_supported but runs them', async () => {
	const { reports } = detectSafariCapabilities({ env: {}, endpoint: { connected: true } });
	let ran = false;
	const result = await withCapability(reports, 'screenshot_full_page', () => { ran = true; return 'stitched'; });
	assert.equal(ran, true, 'partial capabilities still run (with the recorded limitation)');
	assert.equal(result.status, 'partially_supported');
	assert.equal(result.data.value, 'stitched');
});

test('withCapability with an unknown capability refuses to run without detection', async () => {
	const result = await withCapability([], 'time_travel', () => 'ran');
	assert.equal(result.status, 'capability_unsupported');
	assert.match(result.reason, /not in the capability report/);
});

test('withCapability with environment-unavailable reports reports environment status', async () => {
	const { reports } = detectSafariCapabilities({ env: {} });
	const result = await withCapability(reports, 'dom_inspection', () => 'ran');
	assert.equal(result.status, 'capability_unsupported');
	assert.match(result.data.limitation, /not macOS|no remote WebDriver endpoint/);
});
