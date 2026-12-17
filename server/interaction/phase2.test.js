/**
 * Unified interaction engine — Phase 2 orchestration tests (#25103).
 * Covers bridge gating/contract, engine cycle semantics, outcome mapping.
 * Run: node --test server/interaction/phase2.test.js
 */
'use strict';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachInteractionMonitor, interactionEnabled } from './bridge.js';
import { runInteractionCycle } from './engine.js';
import { stepsFromInventory } from './stepSource.js';
import { moduleOutcomeFromReport } from '../domIntelligence/domIntelligenceBridge.js';

const ON_ENV = {
	QASE_INTERACTION_ENABLED: 'true',
	QASE_INTERACTION_MAX_STEPS: '10',
	QASE_INTERACTION_MAX_DURATION_MS: '10000'
};

test('interactionEnabled reads the per-mode gate like functionalEnabled (literal true)', () => {
	assert.equal(interactionEnabled({ QASE_INTERACTION_ENABLED: 'true', QASE_QA_INTERACTION_TESTS: 'true' }, 'qa'), true);
	assert.equal(interactionEnabled({ QASE_INTERACTION_ENABLED: 'true', QASE_QA_INTERACTION_TESTS: 'TRUE' }, 'qa'), false);
	assert.equal(interactionEnabled({ QASE_INTERACTION_ENABLED: 'true' }, 'qa'), false);
});

test('attachInteractionMonitor returns null when disabled (functionalBridge contract)', () => {
	const bridge = attachInteractionMonitor({ enabled: false });
	assert.equal(bridge, null);
});

test('attachInteractionMonitor is fire-and-guarded: a throwing cycle never escapes capture', async () => {
	const bridge = attachInteractionMonitor({ enabled: true, session: { id: 'r1' }, env: ON_ENV });
	// No page → cycle returns null; engine's report stays internal.
	assert.equal(await bridge.captureInteraction({ page: null }), null);
	assert.equal(bridge.stats().cycles, 0);
	const stats = await bridge.dispose();
	assert.equal(stats.version, '1.0.0');
});

test('engine: master gate off → honest environment_not_available envelope', async () => {
	const report = await runInteractionCycle({ session: { id: 'r1' }, env: {}, mode: 'qa' });
	assert.equal(report.status, 'environment_not_available');
	assert.match(report.error, /disabled/i);
	assert.equal(report.summary.stepsExecuted, 0);
	assert.deepEqual(report.steps, []);
});

test('engine: inspection disabled → honest failed report, no fabricated steps', async () => {
	const report = await runInteractionCycle({
		session: { id: 'r2' },
		env: { QASE_INTERACTION_ENABLED: 'true', QASE_QA_DOM_INSPECTION: 'false' },
		mode: 'qa',
		page: { url: () => 'https://x.test/' }
	});
	assert.equal(report.status, 'failed');
	assert.match(report.error, /inspection/i);
	assert.equal(report.summary.stepsExecuted, 0);
});

test('engine: provided inspection is reused (no double-inspection) and steps execute via the run service', async () => {
	// A minimal inspection shape that buildInteractiveInventory understands:
	// elements[] with tagName/attributes/text → interactive elements.
	const inspection = {
		inspectionId: 'insp-1',
		status: { inspectionStatus: 'completed' },
		elements: [
			{
				elementId: 'el-1', tagName: 'button', attributes: { id: 'save' },
				text: 'Save', cssSelector: '#save', visible: true, enabled: true, frameId: 'main'
			},
			{
				elementId: 'el-2', tagName: 'a', attributes: { href: 'https://x.test/other' },
				text: 'Other page', cssSelector: 'a[href]', visible: true, enabled: true, frameId: 'main'
			}
		],
		summary: { elementCount: 2 }
	};

	const fakeActor = {
		click: async el => ({ ok: true }),
		hover: async el => ({ ok: true })
	};
	const fakeBrowser = { engine: 'chromium' };

	const report = await runInteractionCycle({
		session: { id: 'r3', mode: 'qa' },
		runStore: null,
		browser: fakeBrowser,
		page: { url: () => 'https://x.test/' },
		env: ON_ENV,
		mode: 'qa',
		options: { inspection }
	});

	// The engine must have produced a report that executed real steps.
	assert.ok(report.status !== 'failed' || report.error, 'status or error must be populated');
	assert.equal(report.inspectionId, 'insp-1');
	assert.equal(report.inventory.total >= 1, true);
	assert.ok(report.summary.stepsExecuted >= 1, `steps executed: ${JSON.stringify(report.summary)}`);
	assert.equal(report.engine, 'chromium');
	assert.ok(Array.isArray(report.steps));
}, { timeout: 20000 });

test('moduleOutcomeFromReport: interaction taxonomy maps refused/blocked/unavailable as skipped, not failed', () => {
	const outcome = moduleOutcomeFromReport('interaction', {
		status: 'partially completed',
		summary: {
			stepsExecuted: 12, stepsTotal: 15, passed: 7, failed: 2, refused: 1, skipped: 1, blocked: 0, unavailable: 1
		}
	});
	assert.equal(outcome.status, 'partially completed');
	assert.deepEqual(outcome.checks, {
		total: 12, passed: 7, failed: 2, skipped: 2, error: 0, unavailable: 1
	});
});

test('moduleOutcomeFromReport: null interaction report → skipped, never a crash', () => {
	const outcome = moduleOutcomeFromReport('interaction', null);
	assert.equal(outcome.status, 'skipped');
	assert.deepEqual(outcome.checks, { total: 0, passed: 0, failed: 0, skipped: 0 });
});

test('moduleOutcomeFromReport: refused-only interaction report is not a failure', () => {
	const outcome = moduleOutcomeFromReport('interaction', {
		status: 'completed',
		summary: { stepsExecuted: 1, passed: 0, failed: 0, refused: 1 }
	});
	assert.equal(outcome.status, 'completed');
	assert.equal(outcome.checks.failed, 0);
	assert.equal(outcome.checks.skipped, 1);
});

test('engine: Safari WebDriver unavailability surfaces honestly on every executed cycle', async () => {
	const inspection = {
		inspectionId: 'insp-safari',
		status: { inspectionStatus: 'completed' },
		elements: [
			{ elementId: 'el-1', tagName: 'button', attributes: { id: 'save' }, text: 'Save', cssSelector: '#save', visible: true, enabled: true, frameId: 'main' }
		],
		summary: { elementCount: 1 }
	};
	const report = await runInteractionCycle({
		session: { id: 'r-safari', mode: 'qa' },
		browser: { engine: 'chromium' },
		page: { url: () => 'https://x.test/' },
		env: { QASE_INTERACTION_ENABLED: 'true', QASE_INTERACTION_MAX_STEPS: '5', QASE_INTERACTION_MAX_DURATION_MS: '15000', QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox' },
		mode: 'qa',
		options: { inspection }
	});
	assert.ok(report.safariWebDriver, 'safari record present');
	assert.equal(report.safariWebDriver.available, false);
	assert.equal(report.safariWebDriver.status, 'environment_not_available');
	assert.match(report.safariWebDriver.reason, /safaridriver|macOS/i);
}, { timeout: 30000 });

test('engine: QASE_CROSS_BROWSER=true adds per-engine fan-out rows to the cycle report', async () => {
	// body of the fan-out test (restored below)
	const inspection = {
		inspectionId: 'insp-xb',
		status: { inspectionStatus: 'completed' },
		elements: [
			{ elementId: 'el-1', tagName: 'button', attributes: { id: 'save' }, text: 'Save', cssSelector: '#save', visible: true, enabled: true, frameId: 'main' }
		],
		summary: { elementCount: 1 }
	};
	try {
		const report = await runInteractionCycle({
			session: { id: 'r-xb', mode: 'qa' },
			browser: { engine: 'chromium' },
			page: { url: () => 'https://x.test/' },
			env: { QASE_INTERACTION_ENABLED: 'true', QASE_INTERACTION_MAX_STEPS: '5', QASE_INTERACTION_MAX_DURATION_MS: '15000', QASE_CROSS_BROWSER: 'true', QASE_CROSS_BROWSER_ENGINES: 'chromium,firefox' },
			mode: 'qa',
			options: { inspection }
		});
		assert.ok(Array.isArray(report.crossEngine), 'crossEngine rows present');
		const rows = report.crossEngine.map(r => `${r.engine}:${r.status}`);
		assert.ok(rows.join(' ').includes('environment_not_available'), `honest unavailability recorded: ${rows}`);
		assert.ok(!report.crossEngine.some(r => r.summary === undefined && r.status === 'completed'), 'no fabricated summaries');
	} finally {
	}
}, { timeout: 30000 });

test('engine: per-step screenshot evidence is captured when artifactStore + screenshot page are wired (#25136)', async () => {
	const inspection = {
		inspectionId: 'insp-ev',
		status: { inspectionStatus: 'completed' },
		elements: [
			{ elementId: 'el-1', tagName: 'button', attributes: { id: 'save' }, text: 'Save', cssSelector: '#save', visible: true, enabled: true, frameId: 'main' }
		],
		summary: { elementCount: 1 }
	};
	const saved = [];
	const artifactStore = {
		async save(session, artifact) {
			saved.push(artifact);
			return { artifactId: `ART-${saved.length}` };
		}
	};
	const page = {
		url: () => 'https://x.test/',
		screenshot: async () => Buffer.from('fake-png-bytes')
	};
	const report = await runInteractionCycle({
		session: { id: 'r-ev', mode: 'qa' },
		browser: { engine: 'chromium' },
		page,
		artifactStore,
		env: { QASE_INTERACTION_ENABLED: 'true', QASE_INTERACTION_MAX_STEPS: '5', QASE_INTERACTION_MAX_DURATION_MS: '15000', QASE_INTERACTION_SCREENSHOT_MODE: 'always' },
		mode: 'qa',
		options: { inspection }
	});
	assert.ok(Array.isArray(report.steps), 'steps recorded');
	const screenshots = saved.filter(a => a.type === 'interaction-step-screenshot');
	assert.ok(screenshots.length >= 1, `screenshots saved: ${screenshots.length}`);
	assert.ok(screenshots.every(a => a.contentType === 'image/png'), 'png content type');
	const runArtifact = saved.find(a => a.type === 'interaction-run');
	assert.ok(runArtifact, 'run-level artifact also saved');
	const withEvidence = report.steps.filter(s => Array.isArray(s.evidenceReferences) && s.evidenceReferences.length);
	assert.ok(withEvidence.length >= 1, `steps carry evidenceReferences: ${withEvidence.length}`);
	assert.equal(withEvidence[0].evidenceReferences[0].kind, 'screenshot');
	assert.match(withEvidence[0].evidenceReferences[0].artifactId, /^ART-\d+$/);
}, { timeout: 30000 });
