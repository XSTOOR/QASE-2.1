'use strict';
/**
 * PROMPT C · C6 (#25051) — resolutionReport tests.
 *
 * Honesty pins:
 *  - reports build only from real store records (probe artifacts counted,
 *    never hidden);
 *  - phases without records are stated as absent, NOT Passed;
 *  - cross-browser suites not run are 'not run', never green;
 *  - outstanding issues carry explicit whyNotVerified reasons;
 *  - unknown report name throws.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createResolutionReporter } from './resolutionReport.js';
import { createInvestigationStore } from './investigationStore.js';

function setup() {
	const dir = mkdtempSync(join(tmpdir(), 'qase-res-rep-'));
	const store = createInvestigationStore({ localPath: join(dir, 'inv.json') });
	const reporter = createResolutionReporter({ store });
	return { dir, store, reporter, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('reporter: constructor requires a store facade', () => {
	assert.throws(() => createResolutionReporter({}), /investigationStore facade is required/);
});

test('report A: counts real records by status/priority and surfaces revalidation coverage honestly', async () => {
	const { store, reporter, cleanup } = setup();
	try {
		const a = await store.create({ sourceKey: 'r-a', failureDescription: 'first', failureCategory: 'data-contract-mismatch', affectedPhase: 'orchestration', priority: 'high' });
		const b = await store.create({ sourceKey: 'r-b', failureDescription: 'second', failureCategory: 'browser-connection-failure', affectedPhase: '13 orchestration', priority: 'low' });
		await store.appendRevalidation(a.id, { status: 'Passed', attemptedOn: 'real-edge' });

		const summary = await reporter.reportSummary(await store.list());
		assert.equal(summary.totals.investigations, 2);
		assert.equal(summary.byStatus.New, 2);
		assert.equal(summary.byPriority.high, 1);
		assert.equal(summary.byPriority.low, 1);
		assert.equal(summary.byFailureCategory['data-contract-mismatch'], 1);
		assert.equal(summary.revalidationCoverage.recordsWithPassingRevalidation, 1);
		assert.equal(summary.revalidationCoverage.recordsNeverRevalidated, 1);
		assert.ok(summary.provenance.generatedAt);
	} finally { cleanup(); }
});

test('report B: root causes reflect the record verbatim (null stays null, never invented)', async () => {
	const { store, reporter, cleanup } = setup();
	try {
		const a = await store.create({ sourceKey: 'r-b1', failureDescription: 'unanalyzed', failureCategory: 'data-contract-mismatch', affectedPhase: 'orchestration' });
		const b = await store.create({ sourceKey: 'r-b2', failureDescription: 'analyzed', failureCategory: 'data-contract-mismatch', affectedPhase: 'orchestration' });
		await store.updateAnalysis(b.id, {
			rootCause: 'Controller destructure mismatch (modules vs moduleIds).',
			rootCauseCategory: 'Orchestration',
			rootCauseConfidence: 'confirmed',
		});

		const rc = await reporter.reportRootCauses(await store.list());
		const unanalyzed = rc.issues.find(i => i.id === a.id);
		assert.equal(unanalyzed.rootCauseCategory, null);
		assert.equal(unanalyzed.rootCauseConfidence, 'unknown');
		const analyzed = rc.issues.find(i => i.id === b.id);
		assert.equal(analyzed.rootCauseCategory, 'Orchestration');
		assert.equal(analyzed.categoryInVocabulary, true);
		assert.equal(analyzed.firstDeviationPoint, null, 'no deviation point stored → null, never invented');
	} finally { cleanup(); }
});

test('report C: phases without records are ABSENT, not Passed (binding honesty rule)', async () => {
	const { store, reporter, cleanup } = setup();
	try {
		await store.create({ sourceKey: 'r-c1', failureDescription: 'orch defect', failureCategory: 'data-contract-mismatch', affectedPhase: '13 orchestration' });
		const phases = await reporter.reportPhases(await store.list(), ['01 architecture/config', '13 orchestration', '14 E2E validation']);
		const empty = phases.phases.find(p => p.phase === '01 architecture/config');
		assert.equal(empty.total, 0);
		assert.match(empty.statement, /absence of records, not a verification pass/);
		const orch = phases.phases.find(p => p.phase === '13 orchestration');
		assert.equal(orch.total, 1);
		const e2e = phases.phases.find(p => p.phase === '14 E2E validation');
		assert.match(e2e.statement, /No investigation records recorded/);
	} finally { cleanup(); }
});

test('report D: cross-browser suites not supplied are NOT RUN — never green; supplied ones are exact', async () => {
	const { reporter, cleanup } = setup();
	try {
		const compat = await reporter.reportCompatibility([], null);
		assert.equal(compat.crossBrowserSuites.chrome.run, false);
		assert.equal(compat.crossBrowserSuites.safari.run, false);
		assert.match(compat.crossBrowserSuites.safari.note, /never green/);

		const real = await reporter.reportCompatibility([], {
			chrome: { suite: 'server/edge 739', tests: 739, pass: 739, fail: 0, skipped: 0 },
			safari: { suite: 'safari 769', tests: 769, pass: 739, fail: 0, skipped: 30 },
			edge: { suite: 'edgeInvestigation 81', tests: 81, pass: 80, fail: 0, skipped: 1 },
		});
		assert.equal(real.crossBrowserSuites.chrome.run, true);
		assert.equal(real.crossBrowserSuites.chrome.pass, 739);
		assert.equal(real.crossBrowserSuites.edge.pass, 80);
		// Not supplied → still honest.
		assert.equal(compat.crossBrowserSuites.edge.run, false);
	} finally { cleanup(); }
});

test('report E: every non-resolved record carries explicit whyNotVerified reasons', async () => {
	const { store, reporter, cleanup } = setup();
	try {
		const a = await store.create({ sourceKey: 'r-e1', failureDescription: 'fresh', failureCategory: 'data-contract-mismatch', affectedPhase: 'orchestration' });
		const b = await store.create({ sourceKey: 'r-e2', failureDescription: 'blocked', failureCategory: 'browser-connection-failure', affectedPhase: '02 browser/session' });
		await store.appendRevalidation(b.id, { status: 'Blocked', attemptedOn: 'real-edge-blocked' });

		const out = await reporter.reportOutstanding(await store.list());
		assert.equal(out.issues.length, 2);
		const fresh = out.issues.find(i => i.id === a.id);
		assert.ok(fresh.whyNotVerified.some(r => /has not reached revalidation/.test(r)));
		const blocked = out.issues.find(i => i.id === b.id);
		assert.ok(blocked.whyNotVerified.some(r => /last revalidation was 'Blocked'/.test(r)));
		assert.ok(blocked.whyNotVerified.some(r => /attemptedOn: real-edge-blocked/.test(r)));
	} finally { cleanup(); }
});

test('generate: all + single forms; unknown report throws', async () => {
	const { store, reporter, cleanup } = setup();
	try {
		const all = await reporter.generate({ records: await store.list() });
		assert.equal(all.reports.summary.report, 'A');
		assert.equal(all.reports.outstanding.report, 'E');
		assert.equal(Object.keys(all.reports).length, 5);
		const single = await reporter.generate({ which: 'summary', records: await store.list() });
		assert.equal(single.report, 'A');
		await assert.rejects(() => reporter.generate({ which: 'zzz' }), /unknown report/);
	} finally { cleanup(); }
});
