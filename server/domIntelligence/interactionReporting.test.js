/**
 * Unified DOM Interaction Testing — Phase 3 report-surface tests (#25136).
 * Covers: reporting.js md/html interaction section (presence, taxonomy,
 * per-engine appendix, honest absence, escaping), the env documentation
 * contract, and the report-surface regression baseline.
 * Run: node --test server/domIntelligence/interactionReporting.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { domIntelligenceMarkdown, domIntelligenceHtml, domIntelligenceReportBlock } from './reporting.js';

/** A session with an executed interaction module + raw cycles stashed. */
function stashSession() {
	return {
		domIntelligence: {
			version: '1.0.0',
			status: 'partially completed',
			modules: [
				{ id: 'inspection', status: 'completed', checks: { total: 40, passed: 40, failed: 0 }, findings: 0 },
				{ id: 'interaction', status: 'partially completed', checks: { total: 12, passed: 7, failed: 2, skipped: 2, unavailable: 1 }, findings: 0 }
			],
			findings: { total: 0 }
		},
		domIntelPhaseReports: {
			interaction: [
				{
					interactionRunId: 'interaction-chromium-run-1-1700000000000',
					engine: 'chromium',
					status: 'partially completed',
					summary: { stepsExecuted: 12, stepsTotal: 12, passed: 7, failed: 2, refused: 2, skipped: 0 },
					steps: [
						{ verb: 'click', locator: '#save <script>alert(1)</script>', status: 'Passed', timings: { durationMs: 120 } },
						{ verb: 'fill', locator: '#name', status: 'Refused', reason: 'Duplicate-submission prevention' }
					],
					crossEngine: [{ engine: 'firefox', status: 'environment_not_available', reason: 'No action router registered for engine "firefox" on this host.' }],
					safariWebDriver: { available: false, status: 'environment_not_available', reason: "host platform 'linux' cannot run safaridriver (requires macOS)" }
				}
			]
		}
	};
}

test('markdown: interaction module renders with label, taxonomy and per-engine appendix', () => {
	const md = domIntelligenceMarkdown(stashSession());
	assert.ok(md.includes('## DOM Intelligence Engine'));
	assert.ok(md.includes('**Unified DOM Interaction Testing:** Partially completed'), 'labeled module row');
	assert.ok(md.includes('Steps: 12 step(s) executed, 7 passed, 2 failed, 2 refused/skipped, 1 unavailable'), 'taxonomy line');
	assert.ok(md.includes('Cross-engine fan-out — firefox: environment_not_available'), 'fan-out row');
	assert.ok(md.includes('Safari WebDriver: environment_not_available'), 'safari note');
	assert.ok(md.includes('Engine chromium: 12 step(s), 2 refused'), 'per-engine line');
});

test('markdown: OFF-state byte-identity preserved (no interaction section)', () => {
	assert.equal(domIntelligenceMarkdown({}), '');
	assert.equal(domIntelligenceHtml({}), '');
	const plain = { domIntelligence: { modules: [{ id: 'inspection', status: 'completed', checks: { total: 1, passed: 1 } }] } };
	const md = domIntelligenceMarkdown(plain);
	assert.ok(!md.includes('Interaction Testing'));
	assert.ok(!md.includes('Steps:'));
});

test('markdown: interaction module without raw stash renders no appendix (honest, not fabricated)', () => {
	const session = stashSession();
	delete session.domIntelPhaseReports;
	const md = domIntelligenceMarkdown(session);
	assert.ok(md.includes('**Unified DOM Interaction Testing:**'));
	assert.ok(!md.includes('Cross-engine fan-out'));
	assert.ok(!md.includes('Safari WebDriver'));
	assert.ok(md.includes('Steps: 12 step(s) executed'), 'taxonomy still renders from module checks');
});

test('html: interaction row + per-engine appendix, escaped', () => {
	const html = domIntelligenceHtml(stashSession());
	assert.ok(html.includes('<strong>Unified DOM Interaction Testing</strong>'), 'table row label');
	assert.ok(html.includes('per-engine detail'), 'appendix present');
	assert.ok(html.includes('Engine <strong>chromium</strong>: 12 step(s) executed, 2 refused'));
	assert.ok(html.includes('Fan-out <strong>firefox</strong>: environment_not_available'));
	assert.ok(html.includes('Safari WebDriver: environment_not_available'));
	assert.ok(!html.includes('<script>alert'), 'escaped');
	assert.ok(!html.includes('</script>'));
});

test('html: OFF-state and no-interaction runs unchanged (no appendix)', () => {
	const plain = { domIntelligence: { modules: [{ id: 'inspection', status: 'completed', checks: { total: 1, passed: 1 } }] } };
	const html = domIntelligenceHtml(plain);
	assert.ok(!html.includes('per-engine detail'));
	assert.ok(!html.includes('Interaction Testing'));
});

test('report block: interaction module label resolves and raw rides along', () => {
	const block = domIntelligenceReportBlock(stashSession());
	const interaction = block.modules.find(m => m.id === 'interaction');
	assert.equal(interaction.label, 'Unified DOM Interaction Testing');
	assert.equal(Array.isArray(interaction.__interactionRaw), true);
	assert.equal(interaction.__interactionRaw.length, 1);
});

test('.env.example documents every new interaction key in the existing style', () => {
	const text = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
	const keys = [
		'QASE_INTERACTION_ENABLED',
		'QASE_QA_INTERACTION_TESTS',
		'QASE_SQA_INTERACTION_TESTS',
		'QASE_FOUNDER_INTERACTION_TESTS',
		'QASE_INTERACTION_MAX_STEPS',
		'QASE_INTERACTION_STEP_TIMEOUT_MS',
		'QASE_INTERACTION_MAX_DURATION_MS',
		'QASE_INTERACTION_POLL_INTERVAL_MS',
		'QASE_INTERACTION_RETRIES',
		'QASE_INTERACTION_KEY_BUDGET',
		'QASE_INTERACTION_MIN_INTERVAL_MS',
		'QASE_INTERACTION_RETENTION_PER_RUN',
		'QASE_INTERACTION_SCREENSHOT_MODE',
		'QASE_INTERACTION_ALLOW_EXTERNAL_NAVIGATION',
		'QASE_INTERACTION_FAILURE_POLICY'
	];
	for (const key of keys) {
		assert.ok(text.includes(`# ${key}=`), `${key} documented as commented assignment`);
	}
	// The opt-in default decision is stated.
	assert.ok(/QASE_INTERACTION_ENABLED=false\s+# master gate/.test(text), 'opt-in default documented');
	assert.ok(/read-mode|non-mutating/i.test(text), 'SQA/Founder read-mode documented');
	// The documented screenshot default matches the code default (config.js).
	assert.ok(/# QASE_INTERACTION_SCREENSHOT_MODE=always/.test(text), 'screenshot default matches code (always)');
	assert.ok(/# QASE_INTERACTION_FAILURE_POLICY=continue/.test(text), 'failure policy documented');
});
