/**
 * #24509 — Navigation engine wiring: QASE bug filing, duplicate prevention
 * and execution-record Check ID stamping (unit level).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { filingDecision, fileFindingsToBugs } from './bugFiling.js';
import { buildCaseExecutionRecord } from './testCaseExecution.js';
import { candidate } from './findings.js';

function navFinding(overrides = {}) {
	return candidate({
		detector: 'navigation.destination_mismatch',
		category: 'navigation',
		severity: 'high',
		title: '"Contact" link navigates to the wrong destination (/about instead of /contact)',
		url: 'https://lab.test/navlab',
		selector: 'header > a:nth-of-type(3)',
		engine: 'chromium',
		expected: '/contact',
		actual: 'The application navigated to /about instead of the expected /contact destination.',
		evidence: 'screenshot: NAV-001-failure.png',
		data: {
			checkId: 'NAV-001',
			failureType: 'Incorrect Navigation / Destination Mismatch',
			expectedDestination: '/contact',
			actualDestination: 'https://lab.test/about',
			observedHeading: 'About us'
		},
		evidenceRefs: [{ type: 'screenshot', id: 'ART-00000001', ref: 'NAV-001-failure.png' }],
		...overrides
	});
}

test('navigation destination mismatches are fileable — execution evidence, not model opinion', () => {
	const decision = filingDecision(navFinding());
	assert.equal(decision.file, true);
});

test('plain detector findings without verification are still NOT fileable (no gate regression)', () => {
	const decision = filingDecision(candidate({
		detector: 'page.text_overlap',
		category: 'layout',
		severity: 'medium',
		title: 'overlap',
		actual: 'text overlapped'
	}));
	assert.equal(decision.file, false);
});

test('filed navigation bug carries Check ID, destinations, heading and evidence in the description', async () => {
	const created = [];
	const service = { list: async () => [], create: async input => { created.push(input); return { id: 'b1', bugNumber: 'BUG-1', fingerprint: input.fingerprint, status: 'open' }; } };
	const finding = navFinding();
	await fileFindingsToBugs({ findings: [finding], bugsService: service, runId: 'run-1' });
	assert.equal(created.length, 1);
	assert.match(created[0].description, /Check ID: NAV-001/);
	assert.match(created[0].description, /Incorrect Navigation/);
	assert.match(created[0].description, /Expected: \/contact/);
	assert.match(created[0].description, /About us/);
	assert.match(created[0].description, /NAV-001-failure\.png/);
	assert.equal(created[0].linkedRunId, 'run-1');
	assert.equal(finding.bugRef.bugNumber, 'BUG-1');
});

test('same navigation finding filed twice LINKS the occurrence — no duplicate bug', async () => {
	const bugs = [];
	const service = {
		list: async () => bugs,
		create: async input => { const bug = { id: 'b1', bugNumber: 'BUG-1', fingerprint: input.fingerprint, status: 'open' }; bugs.push(bug); return bug; }
	};
	const first = navFinding();
	const second = navFinding();
	const r1 = await fileFindingsToBugs({ findings: [first], bugsService: service, runId: 'run-1' });
	const r2 = await fileFindingsToBugs({ findings: [second], bugsService: service, runId: 'run-2' });
	assert.deepEqual(r1.filed, ['BUG-1']);
	assert.deepEqual(r2.filed, []);
	assert.deepEqual(r2.linked, ['BUG-1']);
	assert.equal(bugs.length, 1, 'exactly one bug exists');
	assert.equal(second.bugRef.bugNumber, 'BUG-1');
	assert.equal(second.bugRef.linkedAt > 0, true);
});

test('execution record carries the navigation Check ID (additive)', () => {
	const session = { id: 'run-1', targetUrl: 'https://lab.test', engine: 'chromium', runtimeFacts: { launchedEngineId: 'chromium' } };
	const withCheck = buildCaseExecutionRecord({ caseNumber: 'TC-14', session, status: 'Failed', findingsCount: 1, checkId: 'NAV-001' });
	assert.equal(withCheck.checkId, 'NAV-001');
	assert.equal(withCheck.caseNumber, 'TC-14');
	assert.equal(withCheck.executionStatus, 'Failed');
	const withoutCheck = buildCaseExecutionRecord({ caseNumber: 'TC-15', session, status: 'Passed', findingsCount: 0 });
	assert.equal(withoutCheck.checkId, undefined, 'non-navigation cases keep the exact legacy shape');
});
