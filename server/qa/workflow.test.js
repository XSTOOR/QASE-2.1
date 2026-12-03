import test from 'node:test';
import assert from 'node:assert/strict';
import { requestedWorkflow, savesData, workflowScenario, workflowInstructions, workflowOutcome, verifyWorkflow } from './workflow.js';
import { nextScenario } from './planner.js';

test('the workflow comes from "What should work?" (or a saved test case), never from the URL alone', () => {
	assert.equal(requestedWorkflow({ messages: [{ role: 'user', text: 'https://app.test\nUser focus for this run: Open Settings, change the name and save' }] }), 'Open Settings, change the name and save');
	assert.equal(requestedWorkflow({ messages: [{ role: 'user', text: 'https://app.test' }] }), undefined);
	assert.equal(requestedWorkflow({ testCaseSnapshot: { title: 'Create an invoice' }, messages: [] }), 'Create an invoice');
});

test('a workflow that saves is recognised, and the scenario runs first', () => {
	assert.equal(savesData('Fill in the contact form and submit it'), true);
	assert.equal(savesData('Open Pricing and read the plans'), false);
	const scenario = workflowScenario('Edit the profile and save');
	assert.equal(scenario.phase, 'workflow');
	assert.equal(scenario.sideEffects, true);
	const plan = { scenarios: [{ id: 'a', phase: 'site_first', unit: 'security_origin', state: 'pending' }, scenario] };
	assert.equal(nextScenario(plan).id, 'workflow:requested');
	assert.match(workflowInstructions('Save the form', { allowWrites: false }), /blocked/);
	assert.match(workflowInstructions('Save the form', { allowWrites: true }), /Submit or save/);
});

test('outcomes: passed, failed with a finding, blocked when writes are off, inconclusive without a verdict', () => {
	const passed = workflowOutcome({ goal: 'Save the form', steps: 9, verdict: { completed: true, persisted: true, evidence: 'The name shows "QASE test".' }, allowWrites: true, savesData: true });
	assert.equal(passed.tested, 9);
	assert.ok(!passed.candidates && !passed.blocked && !passed.inconclusive);
	assert.ok(passed.evidence.some(line => /still shown/.test(line)));

	const lost = workflowOutcome({ goal: 'Save the form', steps: 9, verdict: { completed: true, persisted: false, evidence: 'The field is empty after reload.', artifactId: 'shot', url: 'https://app.test/settings' }, allowWrites: true, savesData: true });
	assert.equal(lost.candidates.length, 1);
	assert.match(lost.candidates[0].title, /saved data was gone/);
	assert.equal(lost.candidates[0].artifactId, 'shot');

	const blocked = workflowOutcome({ goal: 'Save the form', steps: 6, verdict: undefined, blockedWrites: 1, allowWrites: false, savesData: true });
	assert.match(blocked.blocked, /Allow test data writes/);

	assert.match(workflowOutcome({ goal: 'x', steps: 4, verdict: undefined, allowWrites: true, savesData: false }).inconclusive, /could not confirm/);
	assert.match(workflowOutcome({ goal: 'x', steps: 0 }).inconclusive, /could not start/);
});

test('verification reloads the final page and asks the model on the screenshot', async () => {
	let opened, closed = false, asked;
	const page = { waitForTimeout: async () => {}, screenshot: async () => Buffer.from('jpeg'), close: async () => { closed = true; } };
	const models = { reasonerAvailable: () => true, visionAvailable: () => true, json: async messages => { asked = messages; return { completed: true, persisted: true, evidence: 'Shown.' }; } };
	const verdict = await verifyWorkflow({ goal: 'Save the form', trail: ['1. click Save'], url: 'https://app.test/s', openPage: async url => { opened = url; return { page }; }, models, save: async () => 'art-1' });
	assert.equal(opened, 'https://app.test/s');
	assert.ok(closed);
	assert.deepEqual(verdict, { completed: true, persisted: true, evidence: 'Shown.', artifactId: 'art-1', url: 'https://app.test/s' });
	assert.ok(JSON.stringify(asked).includes('image_url'));
	assert.equal(await verifyWorkflow({ goal: 'x', url: 'https://a', models: { reasonerAvailable: () => false } }), undefined);
});
