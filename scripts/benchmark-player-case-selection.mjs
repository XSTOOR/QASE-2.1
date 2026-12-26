import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createLocalTestCaseBackend, createTestCaseService } from '../server/testCaseService.js';
import { PLAYER_PILOT_CASES, playerPilotCaseInput } from '../public/qaPlayerPilotCases.js';
import { selectReviewedCases } from '../server/qa/player/caseSelection.js';
import { playerLaunchScope } from '../server/qa/player/launchPlan.js';

const envId = 'catalog-desktop';
const viewKey = 'chromium:1440x900:p';
const all = ['clear-search', 'filter-back', 'date-range'];
function sample(size, dense) {
	const record = (n, fields) => ({
		caseNumber: 'TC-' + String(n).padStart(5, '0'), id: 'record-' + n,
		updatedAt: '2026-01-01T00:00:00.000Z', environmentIds: [envId], reviewStatus: 'approved',
		...fields
	});
	const records = Array.from({ length: size }, (_, index) => record(index + 1, {
		title: 'Other workflow ' + index, tags: ['unrelated'], steps: ['Open another page'], expected: 'Page loads'
	}));
	const [search, back, dates] = PLAYER_PILOT_CASES.map(playerPilotCaseInput);
	// Place the valid records at the end to expose a premature limit on retrieval.
	const examples = [
		{ ...search, steps: [...search.steps].reverse() }, { ...back, environmentIds: ['other'] },
		{ ...dates, generation: { stale: true } }, { ...back, expected: 'Unreviewed modification' },
		{ ...search, tags: [...search.tags, ...dates.tags] }, { ...back, tags: ['unsupported'] },
		search, dates, back, search, dates, back
	];
	for (const [index, fields] of examples.entries()) {
		const n = size - examples.length + index + 1;
		records[n - 1] = record(n, fields);
	}
	if (dense) {
		// Duplicate eligible definitions after their canonical records, without changing the pin.
		for (let i = 0; i < Math.floor(size / 10); i++) {
			const n = size - examples.length - i;
			records[n - 1] = record(n, [search, back, dates][i % 3]);
			records[n - 1].caseNumber = 'TC-' + String(size + i + 1).padStart(5, '0');
		}
	}
	return records;
}

const scenarios = [
	{ name: 'all', checks: ['search', 'navigation', 'responsive', 'forms', 'broken_links'], features: all, expected: ['USER-005', 'USER-006', 'USER-020'] },
	{ name: 'search only', checks: ['search'], features: all, expected: ['USER-005', 'USER-020'] },
	{ name: 'navigation only', checks: ['navigation'], features: all, expected: [] },
	{ name: 'no dates', checks: ['navigation', 'search'], features: ['filter-back', 'clear-search'], expected: ['USER-005', 'USER-006'] },
	{ name: 'blocked', checks: ['search', 'navigation'], features: all, blocked: true, expected: [] },
	{ name: 'pinned', checks: ['search', 'navigation', 'forms'], features: all, pinned: true, expected: ['USER-005', 'USER-020'] }
];

function input(cases, scenario, selected) {
	return {
		cases, session: { environmentId: envId, hybrid: {}, ...(scenario.pinned ? { testCaseId: selected.caseNumber, testCaseSnapshot: selected } : {}) },
		launchPlan: { ...playerLaunchScope('site-audit', { maxPages: 30, suites: true, selectedTests: scenario.checks }), views: [{ key: viewKey }] },
		observations: [{ pageId: 'page-0', public: true, status: 200, viewKey, features: scenario.features, blocked: !!scenario.blocked }]
	};
}

function verify(result, scenario, selected, records) {
	assert.deepEqual(result.requiredChecks, scenario.checks);
	assert.deepEqual(result.candidates.map(item => item.pilotId), scenario.expected);
	const expectedNumbers = { 'USER-005': records.at(-6).caseNumber, 'USER-020': records.at(-5).caseNumber, 'USER-006': records.at(-4).caseNumber };
	for (const entry of result.candidates) assert.equal(entry.caseNumber, expectedNumbers[entry.pilotId]);
	if (scenario.pinned) {
		assert.equal(result.requiredCase, selected.caseNumber);
		assert.equal(result.requiredBinding.caseNumber, selected.caseNumber);
		assert.equal(result.requiredBinding.pilotId, 'USER-006');
	}
}

const rounded = n => Number(n.toFixed(4));
async function benchmark(size, dense) {
	const directory = await mkdtemp(path.join(tmpdir(), 'player-selection-'));
	try {
		const records = sample(size, dense);
		const selected = records.at(-1);
		await writeFile(path.join(directory, 'test-cases.json'), JSON.stringify(records));
		const service = () => createTestCaseService(createLocalTestCaseBackend({ stateDir: directory }));
		const cold = [];
		for (let i = 0; i < 5; i++) {
			const args = input(service(), scenarios[0], selected);
			const start = performance.now();
			const result = await selectReviewedCases(args);
			cold.push(performance.now() - start);
			verify(result, scenarios[0], selected, records);
		}
		const cases = service();
		const args = input(cases, scenarios[0], selected);
		const sampleResult = await selectReviewedCases(args);
		const warm = [];
		const trials = dense ? 40 : 200;
		for (let i = 0; i < trials; i++) {
			const start = performance.now();
			const result = await selectReviewedCases(args);
			warm.push(performance.now() - start);
			verify(result, scenarios[0], selected, records);
		}
		for (const scenario of scenarios) verify(await selectReviewedCases(input(cases, scenario, selected)), scenario, selected, records);
		cold.sort((a, b) => a - b);
		warm.sort((a, b) => a - b);
		return {
			size, workload: dense ? '10% additional duplicates' : 'sparse', warmTrials: trials,
			approved: records.filter(record => !record.deleted && record.reviewStatus === 'approved').length,
			coldMedianMs: rounded(cold[2]), warmMedianMs: rounded(warm[trials / 2 - 1]), warmP95Ms: rounded(warm[trials * 0.95 - 1]),
			candidateCount: sampleResult.candidates.length, selectionBytes: Buffer.byteLength(JSON.stringify(sampleResult)),
			verifiedScenarios: scenarios.length, requiredMisses: 0, unexpectedCandidates: 0
		};
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

const results = [];
for (const dense of [false, true]) {
	for (const size of [100, 1000, 10000]) results.push(await benchmark(size, dense));
}
console.log(JSON.stringify({ node: process.version, platform: process.platform, coldTrials: 5,
	scope: 'Local JSON case service, initial load and tag indexing included in cold trials. No browser or model calls.',
	scenarios: scenarios.map(item => item.name), results }, null, 2));
