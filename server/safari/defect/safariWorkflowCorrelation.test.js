import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	correlateWorkflowSymptoms,
	detectRecurringDefects,
	workflowKeyFor,
} from './safariWorkflowCorrelation.js';

test('S5: workflow key derived only from observed evidence', () => {
	assert.equal(workflowKeyFor({ url: 'https://app.example.com/login', title: 'Sign in failed' })?.workflowId, 'login');
	assert.equal(workflowKeyFor({ url: 'https://app.example.com/login', selector: '#password' })?.workflowId, 'login');
	assert.equal(workflowKeyFor({ url: 'https://shop.example.com/checkout', title: 'Total mismatch' })?.workflowId, 'checkout');
	assert.equal(workflowKeyFor({ selector: '#submit-btn', title: 'Save button dead' })?.workflowId, 'form-submit');
	assert.equal(workflowKeyFor({ url: 'https://app.example.com/about', title: 'Typo' }), null);
});

test('S5: login example groups into ONE workflow defect with correlated evidence', () => {
	const findings = [
		{ id: 'f-click', title: 'Login button click succeeds but page does not navigate', severity: 'high', category: 'functional', source: 'functional-engine', url: 'https://app/login', selector: '#login-btn', reviewRouting: { verification: { outcome: 'verified_defect' } } },
		{ id: 'f-api', title: 'POST /api/session 500', severity: 'high', category: 'network', source: 'runtime-engine', url: 'https://app/login', data: { networkFailures: [{ url: 'https://app/api/session', status: 500 }] } },
		{ id: 'f-js', title: 'TypeError: undefined is not an object', severity: 'high', category: 'console', source: 'runtime-engine', url: 'https://app/login' },
		{ id: 'f-dom', title: 'Expected element missing: #user-menu', severity: 'medium', category: 'dom', source: 'safari-structural', url: 'https://app/login' },
	];
	const { workflows, grouped } = correlateWorkflowSymptoms(findings, { runId: 'run-1' });
	assert.equal(workflows.length, 1);
	assert.equal(workflows[0].name, 'Login Workflow');
	assert.equal(workflows[0].anchorFindingId, 'f-click');
	assert.equal(workflows[0].symptomIds.length, 3);
	assert.equal(grouped, 4);
	// Anchor keeps its defect role; symptoms are linked evidence.
	assert.equal(findings[0].correlation.workflow.role, 'anchor');
	assert.equal(findings[1].correlation.workflow.role, 'symptom');
	assert.equal(findings[3].correlation.workflow.role, 'symptom');
	// Member identities/severities untouched.
	assert.equal(findings[1].severity, 'high');
	assert.equal(findings[1].title.includes('POST /api/session'), true);
});

test('S5: a workflow without an anchor is not a workflow', () => {
	const findings = [
		{ id: 'f-api-only', title: 'POST /api/session 500', severity: 'high', category: 'network', source: 'runtime-engine', url: 'https://app/login' },
		{ id: 'f-js-only', title: 'TypeError', severity: 'high', category: 'console', source: 'runtime-engine', url: 'https://app/login' },
	];
	const { workflows, grouped } = correlateWorkflowSymptoms(findings);
	assert.equal(workflows.length, 0);
	assert.equal(grouped, 0);
	assert.equal(findings[0].correlation?.workflow, undefined, 'no anchor → no workflow link');
});

test('S5: unverified functional finding is a symptom, never an anchor', () => {
	const findings = [
		{ id: 'f-unv', title: 'Maybe broken login', severity: 'medium', category: 'functional', source: 'functional-engine', url: 'https://app/login', reviewRouting: { verification: { outcome: 'inconclusive' } } },
		{ id: 'f-net', title: 'POST /api/session 500', severity: 'high', category: 'network', source: 'runtime-engine', url: 'https://app/login' },
	];
	const { workflows } = correlateWorkflowSymptoms(findings);
	assert.equal(workflows.length, 0);
});

test('S5: workflow grouping never escalates severity', () => {
	const findings = [
		{ id: 'f-a', title: 'Login click fails', severity: 'medium', category: 'functional', source: 'functional-engine', url: 'https://app/login', reviewRouting: { verification: { outcome: 'verified_defect' } } },
		{ id: 'f-b', title: '401 on session', severity: 'high', category: 'network', source: 'runtime-engine', url: 'https://app/login' },
		{ id: 'f-c', title: 'console error', severity: 'low', category: 'console', source: 'runtime-engine', url: 'https://app/login' },
	];
	correlateWorkflowSymptoms(findings);
	assert.equal(findings[0].severity, 'medium', 'workflow correlation never mutates severity');
});

test('S5: recurring defects flagged from occurrence history, never merged', () => {
	const { recurring } = detectRecurringDefects({
		findings: [
			{ id: 'f-1', fingerprint: 'fp-abc', title: 'Broken menu' },
			{ id: 'f-2', fingerprint: 'fp-xyz', title: 'One-off' },
		],
		priorOccurrences: { 'fp-abc': { count: 3, runIds: ['r1', 'r2', 'r3'] } },
	});
	assert.equal(recurring.length, 1);
	assert.equal(recurring[0].priorCount, 3);
	assert.match(recurring[0].reason, /never auto-merged/);
});
