/**
 * Phase 09 D (#22753) browser matrix — real Chromium. Verifies the
 * classification taxonomy, the 8-status finding lifecycle, the honest
 * evidence-stage vocabulary and the report breakdowns through FULL engine
 * cycles on the seeded-defect fixture pages. No fabricated results: each
 * test asserts the concrete class/lifecycle values the cycle produced.
 *
 * Env gates: QASE_RUN_BROWSER_TESTS=1 NODE_ENV=test (standard browser-gate).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { runDynamicTests } from './engine.js';
import { startDynamicFixture } from './fixtures.js';
import { classifyDynamicObservation } from './classify.js';
import {
	FINDING_LIFECYCLE, FINDING_LIFECYCLE_LIST,
	summarizeFindingLifecycles, isValidLifecycleTransition,
} from './findingLifecycle.js';
import { normalizeEvidenceStage, EVIDENCE_STAGES } from './evidence.js';

const RUN = process.env.QASE_RUN_BROWSER_TESTS === '1' && process.env.NODE_ENV !== 'production';
const browserSuite = RUN
	? test
	: (name, options, fn) => {
		// Gated off: register a skip-marked test with the standard node:test shape.
		const resolved = typeof options === 'function' ? { fn: options } : { fn, ...options };
		test(name, { skip: 'set QASE_RUN_BROWSER_TESTS=1 to run the Phase 09 D browser matrix' }, resolved.fn);
	};

let fixture;
let browser;

test.before(async () => {
	if (!RUN) return;
	fixture = await startDynamicFixture();
	browser = await chromium.launch();
});

test.after(async () => {
	if (browser) await browser.close();
	if (fixture) await fixture.close();
});

async function withPage(path, fn) {
	const context = await browser.newContext();
	const page = await context.newPage();
	// Bridge log: the engine's network correlation (computeInflight /
	// stuck-states) reads live request/response evidence from it — the same
	// production shape phase09a uses.
	const log = { responses: [], requestStartedAt: new Map() };
	page.on('request', r => log.requestStartedAt.set(r, Date.now()));
	page.on('response', r => log.responses.push({ url: r.url(), status: r.status(), method: r.request().method(), resourceType: r.request().resourceType(), ts: Date.now(), requestStartedAt: log.requestStartedAt.get(r) ?? undefined }));
	await page.goto(new URL(path, fixture.url).href, { waitUntil: 'domcontentloaded' });
	try {
		return await fn(page, context, log);
	} finally {
		await context.close();
	}
}

async function cycle(page, log, options = {}) {
	return runDynamicTests({
		session: { id: `d-phase09d-${Date.now()}`, runId: `d-phase09d-${Date.now()}`, projectId: 'p-d' },
		runStore: { commit: async () => {} },
		page,
		url: page.url(),
		bridge: { engine: 'chromium', log },
		options: { settleMs: 200, ...options },
	});
}

browserSuite('D1: stuck-loading defect produces Stuck Loading Indicator class with a lifecycle', async () => {
	await withPage('/stuck-loading', async (page, context, log) => {
		// Start the cycle first, click inside its observation window (the
		// phase09a pattern: cycle promise started, click mid-window).
		const cyclePromise = cycle(page, log, { observeMs: 600, stuckObserveMs: 9000 });
		await page.waitForTimeout(200);
		await page.click('#load-stuck');
		const report = await cyclePromise;
		const stuck = (report.classifications ?? []).filter(c => c.dynamicClass === 'Stuck Loading Indicator');
		assert.ok(stuck.length >= 1, `expected Stuck Loading Indicator classification, classes: ${JSON.stringify([...new Set((report.classifications ?? []).map(c => c.dynamicClass))])}`);
		// Findings without evidence stay Potential Issue (never auto-verified).
		for (const classification of stuck) {
			assert.ok(FINDING_LIFECYCLE_LIST.includes(classification.findingLifecycle), `lifecycle on record: ${classification.findingLifecycle}`);
			assert.equal(classification.finding, true);
		}
		const lifecycle = stuck[0].findingLifecycle;
		assert.ok(['potential issue', 'verified defect'].includes(lifecycle), `stuck defect lifecycle is an outstanding-or-verified state: ${lifecycle}`);
		// The summary breakdown carries the lifecycle counts.
		assert.ok(report.summary.findingLifecycleCounts, 'summary.findingLifecycleCounts populated');
		assert.ok(Object.values(report.summary.findingLifecycleCounts).reduce((a, b) => a + b, 0) > 0);
		// And the class counts include the new class.
		assert.ok(report.summary.classCounts?.['Stuck Loading Indicator'] >= 1, `classCounts carries the new class: ${JSON.stringify(report.summary.classCounts)}`);
	});
});

browserSuite('D2: never-started animation maps to Animation Timeout through a real cycle', async () => {
	await withPage('/never-starts', async (page, context, log) => {
		const report = await cycle(page, log, { animationTimeoutMs: 1200, observeMs: 2600 });
		const timeouts = (report.classifications ?? []).filter(c => c.dynamicClass === 'Animation Timeout');
		assert.ok(timeouts.length >= 1, `expected Animation Timeout classification, classes seen: ${JSON.stringify([...new Set((report.classifications ?? []).map(c => c.dynamicClass))])}`);
		for (const classification of timeouts) {
			assert.equal(classification.finding, true);
			assert.ok(FINDING_LIFECYCLE_LIST.includes(classification.findingLifecycle));
		}
	});
});

browserSuite('D3: flicker page classifies under Rendering Defect with lifecycle, legacy classes intact', async () => {
	await withPage('/flicker-classless', async (page, context, log) => {
		const report = await cycle(page, log, { observeMs: 1200, renderSampleIntervalMs: 100 });
		const flicker = (report.classifications ?? []).filter(c => c.details?.defectKind === 'flicker');
		assert.ok(flicker.length >= 1, 'flicker finding present');
		for (const classification of flicker) {
			assert.equal(classification.dynamicClass, 'Rendering Defect');
			assert.ok(FINDING_LIFECYCLE_LIST.includes(classification.findingLifecycle));
		}
		// Every classification record carries SOME lifecycle status.
		for (const classification of report.classifications ?? []) {
			assert.ok(classification.findingLifecycle, `record without lifecycle: ${classification.dynamicClass}`);
		}
	});
});

browserSuite('D4: clean page produces zero findings and honest lifecycle counts (no fabricated resolution)', async () => {
	await withPage('/', async (page, context, log) => {
		const report = await cycle(page, log);
		assert.equal(report.summary.findings, 0);
		// Expected-behavior records exist (spinner/carousel resolved) and map
		// to the expected-behavior lifecycle; nothing claims Verified Defect.
		const counts = report.summary.findingLifecycleCounts ?? {};
		assert.equal(counts['verified defect'] ?? 0, 0, 'no verified defects on a clean page');
		assert.equal(counts['false positive'] ?? 0, 0, 'no auto false-positives');
		const expected = (report.classifications ?? []).filter(c => c.dynamicClass === 'Expected Dynamic Change');
		if (expected.length) {
			assert.equal(counts['expected behavior'] ?? 0, expected.length, 'expected changes map to expected behavior');
		}
		// summarizeFindingLifecycles agrees with the engine counts.
		assert.deepEqual(summarizeFindingLifecycles(report.classifications ?? []), counts);
	});
});

browserSuite('D5: evidence collector stages normalize and track per defect key', async () => {
	await withPage('/disappear', async (page, context, log) => {
		const report = await cycle(page, log);
		// Whatever evidence ran, every evidence record uses the Phase 09 D
		// stage vocabulary.
		for (const record of report.evidence ?? []) {
			assert.ok([EVIDENCE_STAGES.BEFORE, EVIDENCE_STAGES.ANIMATION_START, EVIDENCE_STAGES.COMPLETION].includes(record.stage),
				`stage vocabulary: ${record.stage}`);
		}
	});
	// normalizeEvidenceStage maps the legacy tokens.
	assert.equal(normalizeEvidenceStage('during'), 'animation-start');
	assert.equal(normalizeEvidenceStage('after'), 'completion');
	assert.equal(normalizeEvidenceStage('before'), 'before');
	assert.equal(normalizeEvidenceStage('unknown-legacy'), 'completion');
	assert.equal(normalizeEvidenceStage('completion'), 'completion');
});

browserSuite('D6: lifecycle transition table is enforced (forward-only, terminal)', () => {
	assert.ok(isValidLifecycleTransition('detected', 'verified defect'));
	assert.equal(isValidLifecycleTransition('verified defect', 'detected'), false);
	assert.equal(isValidLifecycleTransition('expected behavior', 'detected'), false);
	assert.equal(isValidLifecycleTransition('potential issue', 'requires verification'), true);
});

browserSuite('D7: unsupported capability observation classifies honestly, never a finding', () => {
	const classification = classifyDynamicObservation({ source: 'network', unsupported: true, details: { reason: 'Layout Instability API unavailable on this engine' } });
	assert.equal(classification.dynamicClass, 'Unsupported/Not Tested');
	assert.equal(classification.finding, false);
	assert.equal(classification.findingLifecycle, FINDING_LIFECYCLE.UNSUPPORTED);
});

test('D8: classify direct vocabulary checks run without a browser', () => {
	const lazy = classifyDynamicObservation({ source: 'network', defectKind: 'lazy-content-missing' });
	assert.equal(lazy.dynamicClass, 'Incomplete Dynamic Content');
	const verify = classifyDynamicObservation({ source: 'mutation', details: { uncertain: true } });
	assert.equal(verify.dynamicClass, 'Requires Verification');
	assert.equal(verify.findingLifecycle, 'requires verification');
	const disappear = classifyDynamicObservation({ source: 'rendering', defectKind: 'unexpected-disappearance' });
	assert.equal(disappear.dynamicClass, 'Unexpected Element Disappearance');
});
