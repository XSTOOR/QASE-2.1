/**
 * Phase 11 Safari (#23424) · High-risk workflow identification tests.
 * Evidence-only: password/submit evidence → critical auth flow; payment
 * wording → high; destructive wording → high; plain form → medium; no
 * evidence → NO workflow, never a fabricated risk claim.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { identifyHighRiskWorkflows, workflowRiskSummary, WORKFLOW_LEVELS } from './workflowRisk.js';

const page = (elements, extra = {}) => ({
	url: 'https://app.example.test/login',
	title: 'Sign in',
	inspectionId: '0.run.1',
	elements,
	...extra,
});
const el = (over = {}) => ({
	elementId: 'e1', tag: 'input', type: 'input', selector: '#name',
	accessibleName: 'Name', fingerprint: 'fp-1', attributes: {}, ...over,
});

test('password + submit evidence → CRITICAL authentication workflow with rationale', () => {
	const flows = identifyHighRiskWorkflows({ pages: [page([
		el({ tag: 'input', type: 'password', selector: '#pw', attributes: { name: 'password' }, fingerprint: 'fp-pw' }),
		el({ tag: 'button', selector: 'button[type="submit"]', fingerprint: 'fp-btn' }),
	])] });
	assert.equal(flows.length, 1);
	const flow = flows[0];
	assert.equal(flow.level, 'critical');
	assert.ok(flow.title.toLowerCase().includes('credential'));
	assert.ok(flow.rationale.some(r => r.includes('#pw')));
	assert.ok(flow.rationale.some(r => /critical workflow/i.test(r)));
	assert.ok(flow.evidenceRefs.includes('0.run.1'));
	assert.ok(flow.evidenceRefs.includes('fp-pw'));
	assert.ok(flow.steps.some(s => s.includes('Enter credentials')));
});

test('payment wording in labels → HIGH payment workflow', () => {
	const flows = identifyHighRiskWorkflows({ pages: [page([
		el({ accessibleName: 'Card number', attributes: { name: 'cardNumber' } }),
		el({ tag: 'button', selector: '#pay' }),
	], { url: 'https://app.example.test/checkout', title: 'Checkout' })] });
	assert.equal(flows.length, 1);
	assert.equal(flows[0].level, 'high');
	assert.ok(flows[0].rationale.some(r => /payment/i.test(r)));
});

test('destructive wording → HIGH destructive workflow', () => {
	const flows = identifyHighRiskWorkflows({ pages: [page([
		el({ tag: 'button', selector: '#delete-account', accessibleName: 'Delete account' }),
	])] });
	assert.equal(flows.length, 1);
	assert.equal(flows[0].level, 'high');
	assert.ok(flows[0].title.toLowerCase().includes('destructive'));
});

test('plain form with submit → MEDIUM submission workflow', () => {
	const flows = identifyHighRiskWorkflows({ pages: [page([
		el({ tag: 'form', selector: '#contact' }),
		el({ tag: 'button', selector: 'button[type="submit"]' }),
	], { url: 'https://app.example.test/contact', title: 'Contact' })] });
	assert.equal(flows.length, 1);
	assert.equal(flows[0].level, 'medium');
});

test('no interactive evidence → NO workflows (honest absence)', () => {
	assert.deepEqual(identifyHighRiskWorkflows({ pages: [{ url: 'https://a.test/', elements: [] }] }), []);
	assert.deepEqual(identifyHighRiskWorkflows({ pages: [] }), []);
	assert.deepEqual(identifyHighRiskWorkflows(null), []);
	// Static page with only links: not a workflow.
	assert.deepEqual(identifyHighRiskWorkflows({ pages: [page([el({ tag: 'a', selector: 'a#docs' })], { url: 'https://a.test/docs', title: 'Docs' })] }), []);
});

test('runtime write evidence → MEDIUM runtime workflow', () => {
	const flows = identifyHighRiskWorkflows({
		pages: [page([], { url: 'https://app.example.test/api', title: 'API' })],
		runtime: { cycles: [{ status: 'completed', summary: { writeRequests: 3, requests: 9 } }] },
	});
	assert.equal(flows.length, 1);
	assert.equal(flows[0].level, 'medium');
	assert.ok(flows[0].rationale[0].includes('3 write-method request'));
});

test('levels within the frozen vocabulary; rationale always non-empty', () => {
	const flows = identifyHighRiskWorkflows({ pages: [page([
		el({ tag: 'input', type: 'password', selector: '#pw' }),
	])] });
	for (const flow of flows) {
		assert.ok(WORKFLOW_LEVELS.includes(flow.level));
		assert.ok(flow.rationale.length >= 1);
		assert.ok(flow.rationale.every(r => r.length <= 400));
	}
});

test('workflowRiskSummary: counts + honest note when empty', () => {
	const summary = workflowRiskSummary({ pages: [page([el({ tag: 'input', type: 'password', selector: '#pw' })])] });
	assert.equal(summary.counts.critical, 1);
	assert.ok(summary.flows.length === 1);
	const empty = workflowRiskSummary({ pages: [] });
	assert.equal(empty.flows.length, 0);
	assert.ok(empty.note.includes('no risk claims'));
});
