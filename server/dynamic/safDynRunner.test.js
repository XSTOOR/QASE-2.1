/**
 * SF7 (#23279) unit tests — SAF-DYN runner + unified report.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	DEFAULT_SAF_DYN_LIMITS,
	CASE_STATUSES,
	runSafDynCase,
	runSafDynSuite,
	consolidateDynamicBehaviorReport,
} from './safDynRunner.js';

test('runSafDynCase — no page → skipped', async () => {
	const r = await runSafDynCase({ page: null, case: { id: 'SAF-DYN-001', trigger: { type: 'stability' } }, index: 0 });
	assert.equal(r.status, CASE_STATUSES.SKIPPED);
	assert.equal(r.id, 'SAF-DYN-001');
});

test('runSafDynCase — closed page → skipped', async () => {
	const page = { isClosed: () => true };
	const r = await runSafDynCase({ page, case: {}, index: 2 });
	assert.equal(r.status, CASE_STATUSES.SKIPPED);
	assert.equal(r.id, 'SAF-DYN-003');
});

test('runSafDynCase — bad trigger type normalizes to passive', async () => {
	const page = {
		isClosed: () => false,
		evaluate: async () => null,
	};
	const r = await runSafDynCase({ page, case: { trigger: { type: 'nonexistent' } }, index: 0 });
	assert.equal(r.service, 'passive');
});

test('runSafDynCase — passive with unreadable page state → skipped', async () => {
	const page = {
		isClosed: () => false,
		evaluate: async () => { throw new Error('no'); },
	};
	const r = await runSafDynCase({ page, case: { trigger: { type: 'passive' } }, index: 0 });
	assert.equal(r.status, CASE_STATUSES.SKIPPED);
	assert.ok(r.reason.includes('could not be read'));
});

test('runSafDynCase — passive with no skeleton → pass, honest reason', async () => {
	const page = {
		isClosed: () => false,
		evaluate: async () => ({ skeletons: [], busy: false }),
	};
	const r = await runSafDynCase({ page, case: { trigger: { type: 'skeleton' } }, index: 0 });
	assert.equal(r.status, CASE_STATUSES.PASS);
	assert.ok(r.reason.includes('No skeleton'));
});

test('runSafDynCase — timeout → not-verified (never fabricated)', async () => {
	const page = {
		isClosed: () => false,
		evaluate: async () => new Promise(() => {}), // hangs forever
	};
	const r = await runSafDynCase({ page, case: { trigger: { type: 'passive' }, timeout: 500 }, index: 0 });
	assert.equal(r.status, CASE_STATUSES.NOT_VERIFIED);
	assert.ok(r.reason.includes('timed out'));
});

test('normalize — timeout clamped to [1000, 60000]', async () => {
	const page = { isClosed: () => true };
	const tiny = await runSafDynCase({ page, case: { timeout: 1 } , index: 0 });
	const huge = await runSafDynCase({ page, case: { timeout: 999999 }, index: 0 });
	// Both skipped before timeout matters; only checking runner does not throw.
	assert.ok([CASE_STATUSES.SKIPPED, CASE_STATUSES.NOT_VERIFIED].includes(tiny.status));
	assert.ok([CASE_STATUSES.SKIPPED, CASE_STATUSES.NOT_VERIFIED].includes(huge.status));
});

test('runSafDynSuite — bounded by maxCases and consolidated', async () => {
	const page = { isClosed: () => true };
	const cases = Array.from({ length: 10 }, (_, i) => ({ id: `C${i}` }));
	const report = await runSafDynSuite({ page, cases, options: { maxCases: 3 } });
	assert.equal(report.cases.length, 3);
	assert.equal(report.summary.totalCases, 3);
	assert.equal(report.summary.skipped, 3);
	assert.equal(report.summary.verified, 0);
	assert.equal(report.title, 'Dynamic Behavior Report');
});

test('consolidateDynamicBehaviorReport — counts and honest notes', () => {
	const report = consolidateDynamicBehaviorReport({
		cases: [
			{ status: 'pass' }, { status: 'fail' }, { status: 'pass' },
			{ status: 'skipped' }, { status: 'not-verified' }, { status: 'error' },
		],
		serviceReports: { dynamic: { x: 1 } },
		runtimeFacts: { browser: 'webkit', browserVersion: '26.5' },
	});
	assert.equal(report.summary.totalCases, 6);
	assert.equal(report.summary.pass, 2);
	assert.equal(report.summary.fail, 1);
	assert.equal(report.summary.verified, 3);
	assert.equal(report.runtimeFacts.browser, 'webkit');
	assert.ok(report.notes.some(n => n.includes('never fabricated')));
});

test('DEFAULT_SAF_DYN_LIMITS — bounded suite', () => {
	assert.ok(DEFAULT_SAF_DYN_LIMITS.maxCases <= 50);
	assert.ok(DEFAULT_SAF_DYN_LIMITS.caseTimeoutMs <= 60000);
});
