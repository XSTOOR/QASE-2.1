/**
 * PROMPT B · Phase 2 (#25016) — E2E runner real-Edge lifecycle test.
 *
 * Gated on QASE_BROWSER_TESTS=1 (plus the branded Edge binary). When the
 * gate is off, the runner is still exercised for its honest-Blocked path:
 * no scenario may report Passed without a real browser session.
 *
 * Run: QASE_BROWSER_TESTS=1 node --test server/edgeE2eValidation/runner.lifecycle.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runEdgeE2eValidationSuite } from './runner.js';
import { E2E_SCENARIO_ROWS } from './registry.js';

const GATED = process.env.QASE_BROWSER_TESTS === '1';

test('E2E-RUN-001 ungated: every browser scenario reports Blocked (never Passed)', async () => {
	const result = await runEdgeE2eValidationSuite({ env: { QASE_BROWSER_TESTS: '0' } });
	assert.equal(result.gate.browserTestsEnabled, false);
	assert.equal(result.browser.available, false);
	for (const s of result.scenarios) {
		assert.notEqual(s.status, 'Passed', `${s.id} must not pass without a browser session`);
		assert.ok(['Blocked', 'Skipped', 'Failed'].includes(s.status), `${s.id} unexpected ungated status ${s.status}`);
	}
	// every registered scenario appears exactly once
	assert.equal(result.scenarios.length, E2E_SCENARIO_ROWS.length);
	const ids = new Set(result.scenarios.map(s => s.id));
	assert.equal(ids.size, E2E_SCENARIO_ROWS.length, 'duplicate scenario records');
});

test('E2E-RUN-002 real Edge: session-lifecycle scenarios execute with evidence', { timeout: 600_000, skip: GATED ? false : 'QASE_BROWSER_TESTS=1 and the branded Edge binary required' }, async () => {
	const result = await runEdgeE2eValidationSuite({ env: process.env });
	assert.equal(result.gate.browserTestsEnabled, true);

	// Every scenario record present exactly once.
	assert.equal(result.scenarios.length, E2E_SCENARIO_ROWS.length);
	const byId = Object.fromEntries(result.scenarios.map(s => [s.id, s]));

	// Browser facts from the REAL session.
	assert.ok(result.browser.available, 'real Edge must be available under the gate');
	assert.ok(result.browser.registryEntry.executablePath.includes('msedge'), 'branded Edge binary path');
	assert.match(result.browser.userAgent ?? '', /Edg(e|A)?\//i, 'real Edge user-agent');

	// Launch evidence recorded, not fabricated.
	assert.ok(Number.isFinite(result.browser.launchDurationMs) && result.browser.launchDurationMs > 0);
	assert.ok(result.browser.connectedAfterClose === false, 'browser must be closed after the suite');

	// Spot-check the key lifecycle scenarios produced real evidence.
	for (const id of ['E2E-SLC-001', 'E2E-SLC-002', 'E2E-SLC-003', 'E2E-SLC-005', 'E2E-SLC-007', 'E2E-SLC-008', 'E2E-SLC-010']) {
		const s = byId[id];
		assert.ok(s, `${id} missing`);
		assert.ok(s.evidence && Object.keys(s.evidence).length > 0, `${id} carries no evidence`);
	}

	// The report builder consumes the result without inventing status.
	const { buildE2eValidationReport } = await import('./report.js');
	const report = buildE2eValidationReport(result);
	assert.equal(report.summary.totalScenarios, E2E_SCENARIO_ROWS.length);
	// Every scenario's status is carried through into the report counts —
	// including honest 'Not Supported' rows (Safari webdriver absent), which
	// are valid outcomes, never relabeled.
	const counted = Object.values(report.summary.counts).reduce((sum, n) => sum + n, 0);
	assert.equal(counted, result.scenarios.length);

	// SEC-004 must have produced a REAL post-teardown scan — a regression to
	// the pre-fix TDZ shape (status Error / evidence null) must fail here.
	const sec4 = byId['E2E-SEC-004'];
	assert.ok(sec4, 'E2E-SEC-004 missing');
	assert.equal(sec4.status, 'Passed', `SEC-004 gated status must be Passed, got ${sec4.status} (${sec4.reason})`);
	assert.ok(sec4.evidence, 'SEC-004 must carry evidence (deferred teardown scan)');
	assert.ok(sec4.evidence.scannedScenarioRecords > 0, 'SEC-004 must have scanned scenario records');
	assert.ok(sec4.evidence.scannedExtraRecords >= 3, 'SEC-004 must have scanned the suite-level records (browserFacts, teardown, scenarioServer)');
	assert.equal(sec4.evidence.positiveControl?.plantedDetected, true, 'SEC-004 positive control must fire');
	assert.equal(sec4.evidence.secretHits?.length ?? 0, 0, 'SEC-004 found secrets in the validation artifacts');

	// PRF-006 must have executed the 3 stability cycles for real.
	const prf6 = byId['E2E-PRF-006'];
	assert.ok(prf6, 'E2E-PRF-006 missing');
	assert.equal(prf6.status, 'Passed', `PRF-006 gated status must be Passed, got ${prf6.status} (${prf6.reason})`);
	assert.equal(prf6.evidence?.runs?.length, 3, 'PRF-006 must record exactly 3 run cycles');
	assert.deepEqual(prf6.evidence?.runs?.map(r => r.pagesBeforeClose), [1, 1, 1], 'each cycle must end with exactly 1 page');
	assert.ok(prf6.evidence?.runs?.every(r => r.browserConnectedAfterClose === false), 'browser must disconnect after each cycle');
});
