/**
 * Edge capability detection tests (PROMPT 00, ticket #24334).
 * EDGE-CAP-001…
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	detectEdgeCapabilities,
	withEdgeCapability,
	EDGE_CAPABILITY_IDS,
	EDGE_CAPABILITY_STATES,
	validateEdgeCapabilityReport,
} from './capabilities.js';

const ENV_ON = { QASE_EDGE_ENABLED: 'true' };
const GOOD_LAUNCH = {
	ok: true,
	status: 'ready_for_next_phase',
	data: { version: '124.0.2478.67', strategy: 'executable-path', executablePath: '/edge/msedge', registryVersion: '124.0.2478.67' },
};
const NO_EDGE = {
	ok: false,
	status: 'edge_not_available',
	reason: 'Microsoft Edge is not available.',
	data: {},
};

test('EDGE-CAP-001 disabled layer → every area NOT_CONFIGURED, nothing claimed', () => {
	const { reports, overallStatus } = detectEdgeCapabilities({ env: {} });
	assert.equal(overallStatus, 'NOT_CONFIGURED');
	assert.equal(reports.length, EDGE_CAPABILITY_IDS.length);
	for (const r of reports) assert.equal(r.state, 'NOT_CONFIGURED', `${r.capability} should be NOT_CONFIGURED`);
});

test('EDGE-CAP-002 no launch attempted → browser-dependent areas are UNKNOWN, never SUPPORTED', () => {
	const { reports } = detectEdgeCapabilities({ env: ENV_ON, launchResult: null });
	const byArea = Object.fromEntries(reports.map(r => [r.capability, r.state]));
	assert.equal(byArea.connection_status, 'UNKNOWN');
	assert.equal(byArea.browser_version, 'UNKNOWN');
	assert.equal(byArea.executable_availability, 'UNKNOWN');
	assert.equal(byArea.screenshots, 'UNKNOWN');
	assert.equal(byArea.dom_inspection, 'UNKNOWN');
	assert.equal(byArea.cdp_domains, 'UNKNOWN');
	// Environment-independent facts stay honest:
	assert.equal(byArea.browser_identity, 'SUPPORTED');
});

test('EDGE-CAP-003 missing Edge → BLOCKED areas with reasons, never simulated support', () => {
	const { reports, overallStatus } = detectEdgeCapabilities({ env: ENV_ON, launchResult: NO_EDGE });
	assert.equal(overallStatus, 'BLOCKED');
	const byArea = Object.fromEntries(reports.map(r => [r.capability, r.state]));
	assert.equal(byArea.connection_status, 'BLOCKED');
	assert.equal(byArea.executable_availability, 'BLOCKED');
	for (const r of reports) {
		if (r.state === 'BLOCKED') assert.ok(r.reason, `${r.capability} BLOCKED needs a reason`);
	}
});

test('EDGE-CAP-004 successful launch, CDP unprobed → CDP areas UNKNOWN, Playwright areas SUPPORTED', () => {
	const { reports, overallStatus } = detectEdgeCapabilities({
		env: ENV_ON,
		launchResult: GOOD_LAUNCH,
		cdpResult: null,
		playwrightVersion: '1.62.0',
	});
	assert.equal(overallStatus, 'PARTIALLY_SUPPORTED'); // honest: CDP unprobed
	const byArea = Object.fromEntries(reports.map(r => [r.capability, r.state]));
	assert.equal(byArea.dom_inspection, 'SUPPORTED');
	assert.equal(byArea.screenshots, 'SUPPORTED');
	assert.equal(byArea.browser_version, 'SUPPORTED');
	assert.equal(byArea.playwright_version, 'SUPPORTED');
	assert.equal(byArea.cdp_domains, 'UNKNOWN');
	assert.equal(byArea.network_monitoring, 'UNKNOWN'); // CDP Network unverified
	assert.equal(byArea.runtime_diagnostics, 'UNKNOWN');
});

test('EDGE-CAP-005 CDP domain results feed the related areas honestly', () => {
	const { reports } = detectEdgeCapabilities({
		env: ENV_ON,
		launchResult: GOOD_LAUNCH,
		cdpResult: {
			domains: {
				DOM: { enabled: true },
				Network: { enabled: false, reason: "'Network.enable' wasn't found", unsupported: true },
				Runtime: { enabled: true },
			},
			failures: { Network: "'Network.enable' wasn't found" },
		},
	});
	const byArea = Object.fromEntries(reports.map(r => [r.capability, r.state]));
	assert.equal(byArea.cdp_domains, 'SUPPORTED'); // detection ran (evidence carries per-domain states)
	assert.equal(byArea.network_monitoring, 'UNKNOWN'); // unsupported CDP domain → degraded, not claimed
	assert.equal(byArea.runtime_diagnostics, 'SUPPORTED'); // verified Runtime domain
	const cdpReport = reports.find(r => r.capability === 'cdp_domains');
	assert.equal(cdpReport.evidence.domains.Network, 'UNSUPPORTED');
	assert.equal(cdpReport.evidence.domains.DOM, 'SUPPORTED');
});

test('EDGE-CAP-006 headless unverified stays UNKNOWN', () => {
	const { reports } = detectEdgeCapabilities({ env: ENV_ON, launchResult: GOOD_LAUNCH, headlessVerified: null });
	assert.equal(reports.find(r => r.capability === 'headless_execution').state, 'UNKNOWN');
	const verified = detectEdgeCapabilities({ env: ENV_ON, launchResult: GOOD_LAUNCH, headlessVerified: true });
	assert.equal(verified.reports.find(r => r.capability === 'headless_execution').state, 'SUPPORTED');
});

test('EDGE-CAP-007 withEdgeCapability gates operations and never silently skips', async () => {
	const reports = detectEdgeCapabilities({ env: ENV_ON, launchResult: GOOD_LAUNCH }).reports;
	const gatedOk = await withEdgeCapability(reports, 'dom_inspection', () => 'ran');
	assert.equal(gatedOk.ok, true);
	assert.equal(gatedOk.data.value, 'ran');

	const gatedUnknown = await withEdgeCapability(reports, 'cdp_domains', () => 'SHOULD-NOT-RUN');
	assert.equal(gatedUnknown.ok, false);
	assert.equal(gatedUnknown.status, 'capability_unsupported');
	assert.match(gatedUnknown.reason, /UNKNOWN/);

	const gatedMissing = await withEdgeCapability(reports, 'not-an-area', () => 'SHOULD-NOT-RUN');
	assert.equal(gatedMissing.ok, false);
	assert.equal(gatedMissing.status, 'capability_unsupported');
});

test('EDGE-CAP-008 report validation rejects bad shapes (loud, not silent)', () => {
	assert.throws(() => validateEdgeCapabilityReport({ capability: 'nope', state: 'SUPPORTED' }), /unknown Edge capability/);
	assert.throws(() => validateEdgeCapabilityReport({ capability: 'dom_inspection', state: 'MAYBE' }), /invalid capability state/);
	assert.throws(() => validateEdgeCapabilityReport({ capability: 'dom_inspection', state: 'BLOCKED' }), /requires a reason/);
});

test('EDGE-CAP-009 the required PROMPT 00 areas are all covered by the catalogue', () => {
	const required = [
		'browser_identity', 'browser_version', 'executable_availability', 'playwright_version',
		'connection_status', 'cdp_domains', 'cdp_methods', 'screenshots', 'dom_inspection',
		'network_monitoring', 'runtime_diagnostics', 'headless_execution',
	];
	for (const area of required) assert.ok(EDGE_CAPABILITY_IDS.includes(area), `missing area ${area}`);
	assert.equal(EDGE_CAPABILITY_STATES.length, 5); // SUPPORTED/UNSUPPORTED/UNKNOWN/NOT_CONFIGURED/BLOCKED
});
