/**
 * PHASE 14 · P14-3 (#25130) — real-Edge deployment compatibility pin.
 *
 * Runs ONLY when QASE_RUN_BROWSER_TESTS === '1' AND QASE_EDGE_ENABLED ===
 * 'true' (the project-wide gated-test convention). Launches the REAL
 * Microsoft Edge binary from the local browser registry (never bundled
 * Chromium — the brand check enforces it) and pins the full compatibility
 * contract measured on this host.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localBrowserEntry } from '../localBrowserRegistry.js';
import { validateEdgeDeploymentCompatibility } from './deploymentCompatibility.js';

const GATED = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.QASE_EDGE_ENABLED === 'true';

test('EDGE-DEPLOY-COMPAT real Edge deployment compatibility validation', { skip: !GATED }, async () => {
	const registry = await localBrowserEntry('edge');
	assert.ok(registry.status === 'present', `real Edge must be installed for this gated test (registry: ${JSON.stringify(registry).slice(0, 200)})`);

	const report = await validateEdgeDeploymentCompatibility({ env: process.env });

	// Launch: real, attempted, succeeded.
	assert.equal(report.edge.available, true, `launch must succeed on a real Edge host — reason: ${report.edge.launch.reason}`);
	assert.equal(report.edge.launch.attempted, true);
	assert.ok(report.edge.launch.browserVersion, 'browser.version() must be resolved');
	// Version honesty: matches the registry --version output exactly.
	assert.equal(report.edge.launch.browserVersion, registry.version);

	// Automation facts: all measured.
	const a = report.edge.automation;
	assert.equal(a.contextCreation.ok, true);
	assert.equal(a.navigation.ok, true);
	assert.equal(a.navigation.url, 'about:blank');
	assert.equal(a.screenshot.ok, true);
	assert.ok(a.screenshot.byteLength > 0, 'screenshot must be real bytes, never a placeholder');
	assert.equal(a.scriptExecution.ok, true);
	// Brand honesty: a real Edge build reports Edg/ — catches Chromium substitution.
	assert.equal(a.scriptExecution.userAgentContainsEdg, true, `UA: ${a.scriptExecution.userAgent}`);
	assert.ok(/Edg\//.test(a.scriptExecution.userAgent));

	// CDP: enable-attempt evidence recorded (honest per-domain records).
	assert.ok(a.cdpCapabilities);
	assert.ok(!a.cdpCapabilities.error, `CDP detection error: ${a.cdpCapabilities?.error}`);
	assert.ok(a.cdpCapabilities.domains.Page.enabled === true, 'Page domain must enable on real Edge');

	// Shutdown: no orphaned msedge processes.
	assert.equal(a.shutdown.ok, true);
	assert.equal(a.shutdown.orphanProcessCount, 0, 'no live msedge orphans after close');

	// Report shape + honesty.
	assert.ok(Object.isFrozen(report));
	assert.match(report.honesty, /honest null-with-reason/);
	assert.ok(report.launchArgs.includes('--no-sandbox'), 'documented launch-arg set (decision: docs/edge-security/launch-args-decision.md)');
});
