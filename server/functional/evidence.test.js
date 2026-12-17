import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectEvidence, redactEvidenceRecord, isSensitiveEvidence } from './evidence.js';

function closedPage() { return { isClosed: () => true }; }

test('passed steps collect nothing', async () => {
	assert.equal(await collectEvidence({ scenario: {}, execution: {}, verdict: { status: 'passed' } }), null);
	assert.equal(await collectEvidence({ scenario: {}, execution: {}, verdict: { status: 'skipped' } }), null);
	assert.equal(await collectEvidence({ scenario: {}, execution: {}, verdict: { status: 'blocked' } }), null);
});

test('failed steps collect an evidence record with the full id set', async () => {
	const evidence = await collectEvidence({
		scenario: { testCaseId: 'TC-1', scenarioId: 'fs-2', elementId: 'e1', elementType: 'button', cssSelector: '#go', interactionType: 'click', pageUrl: 'https://a.test/x' },
		execution: { verb: 'click', logEvents: [{ type: 'pageerror', message: 'TypeError: x is undefined' }, { type: 'requestfailed', url: 'https://a.test/api' }] },
		verdict: { status: 'failed', actual: 'dispatched; no observable change' },
		page: closedPage(),
	});
	assert.ok(evidence.record);
	assert.equal(evidence.record.testCaseId, 'TC-1');
	assert.equal(evidence.record.testStepId, 'fs-2');
	assert.deepEqual(evidence.record.consoleErrors, ['TypeError: x is undefined']);
	assert.deepEqual(evidence.record.networkFailures, ['https://a.test/api']);
	assert.ok(evidence.record.collectedAt);
});

test('password fields never get screenshots, even on failure', async () => {
	let screenshotCalled = false;
	const page = {
		isClosed: () => false,
		url: () => 'https://a.test/signup',
		evaluate: async () => ({ width: 1280, height: 800 }),
		locator: () => { screenshotCalled = true; return { screenshot: async () => Buffer.from('x') }; },
	};
	const artifactStore = { save: async () => ({ id: 'ART-1' }) };
	const evidence = await collectEvidence({
		scenario: { cssSelector: '#pw', inputType: 'password', elementType: 'password-input', elementId: 'e2', testCaseId: null, scenarioId: 'fs-3' },
		execution: {},
		verdict: { status: 'failed' },
		page, artifactStore,
	});
	assert.equal(evidence.record.screenshotArtifactId, null);
	assert.equal(screenshotCalled, false);
});

test('non-sensitive failures get an element-scoped screenshot artifact', async () => {
	const page = {
		isClosed: () => false,
		url: () => 'https://a.test/x',
		evaluate: async () => ({ width: 1280, height: 800 }),
		locator: () => ({ first: () => ({ screenshot: async () => Buffer.from('png') }) }),
	};
	// REAL contract: save(session, { type, fileName, bytes, label }) and the
	// returned meta carries `.artifactId` (not `.id`).
	const calls = [];
	const artifactStore = { save: async (session, options) => { calls.push({ session, options }); return { artifactId: 'ART-42' }; } };
	const evidence = await collectEvidence({
		scenario: { cssSelector: '#go', elementId: 'e1', scenarioId: 'fs-1' },
		execution: {},
		verdict: { status: 'failed' },
		page, artifactStore,
		session: { id: 'sess-shots-1', projectId: 'P1' },
	});
	assert.equal(evidence.record.screenshotArtifactId, 'ART-42');
	// The save call must follow the production artifactStore contract —
	// the very bug this test guards against (wrong contract = silently
	// swallowed exceptions in production and no stored image).
	assert.equal(calls.length, 1);
	assert.ok(calls[0].session, 'save receives the session as the first argument');
	assert.equal(calls[0].options.type, 'screenshot');
	assert.ok(calls[0].options.fileName.endsWith('.png'));
	assert.ok(Buffer.isBuffer(calls[0].options.bytes));
	assert.equal(typeof calls[0].options.label, 'string');
});

test('a save failure degrades honestly — no fake artifact id, never fatal', async () => {
	const page = {
		isClosed: () => false,
		url: () => 'https://a.test/x',
		evaluate: async () => ({ width: 1280, height: 800 }),
		locator: () => ({ first: () => ({ screenshot: async () => Buffer.from('png') }) }),
	};
	const artifactStore = { save: async () => { throw new Error('storage unavailable'); } };
	const evidence = await collectEvidence({
		scenario: { cssSelector: '#go', elementId: 'e1', scenarioId: 'fs-1' },
		execution: {},
		verdict: { status: 'failed' },
		page, artifactStore,
	});
	assert.equal(evidence.record.screenshotArtifactId, null, 'no id claimed when the save failed');
});

test('DOM evidence collection degrades honestly on selector misses', async () => {
	const page = {
		isClosed: () => false,
		url: () => 'https://a.test/x',
		evaluate: async () => ({ found: false, selector: '#gone' }),
	};
	const evidence = await collectEvidence({
		scenario: { cssSelector: '#gone', elementId: 'e9', scenarioId: 'fs-9' },
		execution: {},
		verdict: { status: 'failed' },
		page,
	});
	assert.deepEqual(evidence.record.dom, { found: false, selector: '#gone' });
});

test('evidence failures are recorded, never fatal', async () => {
	const page = {
		isClosed: () => false,
		url: () => { throw new Error('page gone'); },
		evaluate: async () => { throw new Error('destroyed'); },
	};
	const evidence = await collectEvidence({ scenario: { elementId: 'e1', scenarioId: 'fs-1' }, execution: {}, verdict: { status: 'failed' }, page });
	assert.ok(evidence.record.collectedAt, 'record still produced');
});

test('redactEvidenceRecord scrubs attribute maps', () => {
	const record = { dom: { attributes: { value: 'secret-token', id: 'pw', name: 'password' } } };
	const redacted = redactEvidenceRecord(record);
	assert.equal(redacted.dom.attributes.value, '••••••••');
	assert.equal(redacted.dom.attributes.id, 'pw');
});

test('isSensitiveEvidence flags password fields', () => {
	assert.equal(isSensitiveEvidence({ inputType: 'password' }), true);
	assert.equal(isSensitiveEvidence({ elementType: 'password-input' }), true);
	assert.equal(isSensitiveEvidence({ inputType: 'text' }), false);
});
