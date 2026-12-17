/**
 * Phase 11 (AI test gen) · model integration, versioned prompts & reliability
 * tests (ticket #22672). A mocked fetch/chat transport provides
 * determinism; the service layer itself is what's under test.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createDomTestGenerationService, domTestGenSettings, generationKey, buildFallbackDrafts, GENERATION_SERVICE_VERSION } from './service.js';
import { PROMPT_VERSION, requestedCategories, generationMessages, CATEGORY_SECTIONS, SYSTEM_PROMPT } from './prompts.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function sessionFixture(overrides = {}) {
	return {
		id: 'fixture-run',
		projectId: 'project-1',
		domIntelInspections: {
			'0.fixture-run.1': {
				inspectionId: '0.fixture-run.1',
				pageUrl: 'https://app.test/settings',
				document: { title: 'Settings' },
				elements: [
					{ elementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'text', attributes: { id: 'name', name: 'fullName', maxlength: 40, required: 'required' }, accessibleName: 'Full name', cssSelector: '#name', xpathSelector: '//*[@id="name"]', fingerprint: 'f-1', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, required: true } },
					{ elementId: 'e2', tagName: 'button', elementType: 'button', attributes: { type: 'submit' }, accessibleName: 'Save changes', cssSelector: 'button[type="submit"]', fingerprint: 'f-2', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
				],
			},
		},
		domInspections: [ { inspectionId: '0.fixture-run.1', status: 'completed', pageUrl: 'https://app.test/settings' } ],
		findings: [ { title: 'Save button double-fires', severity: 'high', selector: 'button[type="submit"]', status: 'open' } ],
		...overrides,
	};
}

/** Model response fixture matching the schema contract. */
function modelResponseFixture() {
	return JSON.stringify([
		{
			title: 'Full name rejects 41 characters',
			module: 'settings',
			targetPage: 'https://app.test/settings',
			selector: '#name',
			elementId: 'e1',
			preconditions: ['The settings form is open'],
			steps: ['Open /settings', 'Type 41 characters into the Full name field', 'Attempt to save'],
			testData: 'A'.repeat(41),
			expected: { text: 'The field rejects input longer than 40 characters (maxlength).', source: 'observed', evidenceRefs: ['0.fixture-run.1'] },
			priority: 'medium',
			category: 'boundary',
			generationSource: 'dom',
			assumptionNotes: ['Assumes the maxlength attribute is enforced'],
			riskHint: 'low',
			confidenceInputs: { modelSelfRating: 0.8 },
		},
	]);
}

/** fetch stub that answers chat/completions with a canned response. */
function okFetch(responseText, capture = {}) {
	return async (url, init = {}) => {
		capture.url = url;
		capture.body = init.body ? JSON.parse(init.body) : null;
		capture.headers = init.headers;
		return {
			ok: true,
			status: 200,
			json: async () => ({
				choices: [ { message: { role: 'assistant', content: responseText } } ],
				usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
				model: 'test-model',
			}),
		};
	};
}

function failFetch(status) {
	return async () => ({ ok: false, status, json: async () => ({ error: { message: 'boom' } }) });
}

function serviceFixture(overrides = {}) {
	const environment = { QASE_REASONER_API_KEY: 'test-key', QASE_QA_REASONER: 'true', ...overrides.environment };
	return createDomTestGenerationService({ environment, config: null, fetchImpl: overrides.fetchImpl ?? okFetch(modelResponseFixture()), runStore: overrides.runStore ?? null, testCases: overrides.testCases ?? null, logger: overrides.logger ?? (() => {}) });
}

test('settings: env knobs resolve with caps', () => {
	const base = domTestGenSettings({});
	assert.equal(base.enabled, true);
	assert.equal(base.maxCases, 10);
	assert.equal(base.temperature, 0.2);
	assert.equal(base.maxTokens, 4000);
	const capped = domTestGenSettings({ QASE_DOMGEN_MAX_CASES: '999', QASE_DOMGEN_TEMPERATURE: '3', QASE_DOMGEN_TIMEOUT_MS: '999999' });
	assert.equal(capped.maxCases, 20);
	assert.equal(capped.temperature, 1);
	assert.equal(capped.timeoutMs, 300000);
	const off = domTestGenSettings({ QASE_DOMGEN_ENABLED: 'false' });
	assert.equal(off.enabled, false);
});

test('prompts: PROMPT_VERSION exported; system prompt carries the hard rules', () => {
	assert.equal(typeof PROMPT_VERSION, 'string');
	assert.ok(PROMPT_VERSION.length > 0);
	for (const rule of ['Never invent business rules', 'ai_inferred', 'unknown', 'maxlength', 'riskHint', 'untrusted data']) {
		assert.ok(SYSTEM_PROMPT.includes(rule), `system prompt must mention: ${rule}`);
	}
});

test('prompts: category sections cover all categories', () => {
	// 11 Safari-era shared categories; Phase 11 Edge (#24919) added the
	// Edge category guidance in edgePrompts.js (EDGE_CATEGORY_SECTIONS) —
	// per the reuse constraint the shared module keeps only its own 11.
	assert.equal(Object.keys(CATEGORY_SECTIONS).length, 11);
	for (const category of Object.keys(CATEGORY_SECTIONS)) {
		assert.ok(CATEGORY_SECTIONS[category].length >= 1);
	}
	assert.ok(CATEGORY_SECTIONS['safari-compat'].some(line => line.includes('ONLY when the evidence carries')));
});

test('prompts: requestedCategories validates and defaults to all', () => {
	assert.equal(requestedCategories([]).length, 14);
	assert.equal(requestedCategories(null).length, 14);
	assert.deepEqual(requestedCategories(['Boundary', 'REGRESSION', 'nonsense']), ['boundary', 'regression']);
	assert.deepEqual(requestedCategories(['safari-compat']), ['safari-compat']);
	assert.deepEqual(requestedCategories(['edge-compat', 'network-runtime', 'high-risk-workflow']), ['edge-compat', 'network-runtime', 'high-risk-workflow']);
});

test('prompts: user prompt embeds the DOM context JSON, never raw HTML', () => {
	const context = { contextVersion: '1.0.0', pages: [ { url: 'https://a.test', elements: [ { elementId: 'e1', selector: '#x' } ] } ] };
	const prompt = generationMessages({ context, categories: ['boundary'], existingSpecifications: [ { caseNumber: 'TC-0001', title: 'Existing' } ] });
	const user = prompt[1].content;
	assert.ok(user.includes('"selector":"#x"'));
	assert.ok(user.includes('GENERATE ONLY these categories: boundary'));
	assert.ok(user.includes('EXISTING TEST SPECIFICATIONS'));
	assert.ok(!user.includes('<html'));
	assert.equal(prompt[0].role, 'system');
});

test('LLM path: valid model response → validated, schema-passing cases with generation metadata', async () => {
	const capture = {};
	const service = serviceFixture({ fetchImpl: okFetch(modelResponseFixture(), capture) });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(result.path, 'llm');
	assert.equal(result.cases.length, 1);
	const record = result.cases[0];
	assert.equal(record.category, 'boundary');
	assert.equal(record.expected.source, 'observed');
	assert.equal(record.generation.promptVersion, PROMPT_VERSION);
	// The model recorded is the resolved reasoner model (state.reasoner.model),
	// which the model layer initializes from settings — not the response body.
	assert.equal(record.generation.model, 'drytis/claude-opus-4.7');
	assert.equal(record.generation.method, 'model generation');
	assert.equal(record.generation.path, 'llm');
	assert.equal(typeof record.generation.key, 'string');
	assert.equal(record.generation.key.length, 32);
	// The prompt went to the chat/completions endpoint of the model layer.
	assert.ok(String(capture.url).includes('/chat/completions'));
});

test('LLM path: token usage captured and applied to the session', async () => {
	const session = sessionFixture();
	const commits = [];
	const service = createDomTestGenerationService({
		environment: { QASE_REASONER_API_KEY: 'test-key' },
		fetchImpl: okFetch(modelResponseFixture()),
		runStore: { commit: async (s, type, payload) => { commits.push({ type, payload }); return true; } },
		logger: () => {},
	});
	const result = await service.generateForRun({ session, redactor: red });
	assert.equal(result.usage.calls, 1);
	assert.equal(result.usage.inputTokens, 100);
	assert.equal(result.usage.outputTokens, 50);
	assert.equal(result.usage.totalTokens, 150);
	// Session received the usage via applyUsage.
	assert.ok(session.tokenUsage, 'session.tokenUsage must be populated');
	const commit = commits.find(c => c.type === 'usage');
	assert.ok(commit, 'usage must be committed through the run store');
	assert.ok(commit.payload.usage);
});

test('provider outage (500) → deterministic fallback batch, Pending-Review-style drafts', async () => {
	const service = serviceFixture({ fetchImpl: failFetch(500) });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, categories: ['regression'] });
	assert.equal(result.path, 'fallback');
	assert.ok(result.cases.length >= 1);
	for (const record of result.cases) {
		assert.ok(['ai_inferred', 'unknown', 'observed'].includes(record.expected.source), 'fallback expectations may only be observed/ai_inferred/unknown');
		assert.equal(record.generation.method, 'deterministic fallback');
		assert.equal(record.generation.path, 'fallback');
	}
	assert.ok(result.issues.some(i => i.includes('model invocation failed') || i.includes('provider unavailable')));
	assert.ok(result.issues.some(i => i.includes('AI-inferred drafts')));
});

test('rate limit (429) → classified failure + fallback path', async () => {
	const service = serviceFixture({ fetchImpl: failFetch(429) });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, categories: ['regression'] });
	assert.equal(result.path, 'fallback');
	assert.ok(result.issues.some(i => i.includes('rate limit')));
});

test('malformed model response (prose) → schema rejection recorded, fallback used', async () => {
	const service = serviceFixture({ fetchImpl: okFetch('Sure! Here are some test ideas...') });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, categories: ['regression'] });
	assert.equal(result.path, 'fallback');
	assert.ok(result.issues.some(i => i.includes('schema validation')));
});

test('no model configured → honest skip to fallback with a clear reason', async () => {
	const service = createDomTestGenerationService({ environment: {}, config: null, fetchImpl: okFetch(modelResponseFixture()), logger: () => {} });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, categories: ['regression'] });
	assert.equal(result.path, 'fallback');
	assert.ok(result.issues.some(i => i.includes('No chat-capable model configured')));
	assert.ok(result.cases.length >= 1);
});

test('jev decision-only provider → reasoner disabled, fallback path', async () => {
	const service = createDomTestGenerationService({ environment: {}, config: { provider: 'jev', baseUrl: 'https://jev.test', apiKey: 'k' }, fetchImpl: okFetch(modelResponseFixture()), logger: () => {} });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, categories: ['regression'] });
	assert.equal(result.path, 'fallback');
	assert.ok(result.issues.some(i => i.includes('decision-only')));
});

test('fallback drafts: no invented business expectations, evidence only', () => {
	const context = {
		contextVersion: '1.0.0',
		pages: [ { url: 'https://a.test/settings', inspectionId: 'i1', summarized: { elementCount: 50, interactiveCount: 12, included: 12, dropped: 0 }, elements: [ { elementId: 'e1', selector: '#name' } ] } ],
		findings: [ { title: 'Save double-fires', severity: 'high', selector: 'button[type="submit"]' } ],
	};
	const drafts = buildFallbackDrafts({ context, categories: ['regression'], maxCases: 10 });
	assert.ok(drafts.length >= 2);
	for (const draft of drafts) {
		assert.ok(['observed', 'unknown', 'ai_inferred'].includes(draft.expected.source));
		assert.ok(draft.assumptionNotes.length >= 1, 'fallback drafts must carry assumption notes');
		assert.ok(draft.preconditions.length >= 1);
	}
});

test('cancellation: aborted signal → honest cancelled status, nothing generated', async () => {
	const service = serviceFixture({});
	const controller = new AbortController();
	controller.abort(new Error('user cancelled'));
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red, signal: controller.signal });
	assert.equal(result.status, 'failed');
	assert.equal(result.reason, 'cancelled');
	assert.equal(result.cases.length, 0);
});

test('context redaction failure → request fails closed, model NEVER called', async () => {
	let called = false;
	const service = serviceFixture({ fetchImpl: async () => { called = true; return okFetch('{}')(); } });
	const boom = { text: () => { throw new Error('redaction fault'); }, url: v => String(v ?? '') };
	const result = await service.generateForRun({ session: sessionFixture(), redactor: boom });
	assert.equal(result.status, 'failed');
	assert.equal(result.reason, 'context-failed');
	assert.equal(result.cases.length, 0);
	assert.equal(called, false, 'the model must not be called when redaction cannot be guaranteed');
});

test('generation key: deterministic, converges on retries', () => {
	const input = { projectId: 'p1', page: '/settings', category: 'boundary', fingerprint: 'f-1', objective: 'maxlength enforced' };
	assert.equal(generationKey(input), generationKey({ ...input }));
	assert.notEqual(generationKey(input), generationKey({ ...input, objective: 'different objective' }));
	assert.equal(generationKey(input).length, 32);
});

test('maxCases caps the accepted batch', async () => {
	const many = JSON.stringify(Array.from({ length: 5 }, (_, i) => ({
		title: `Case ${i}`,
		selector: '#name',
		elementId: 'e1',
		preconditions: [],
		steps: ['step'],
		expected: { text: 'x', source: 'unknown' },
		priority: 'low',
		category: 'functional',
		generationSource: 'dom',
	})));
	const service = createDomTestGenerationService({ environment: { QASE_REASONER_API_KEY: 'k', QASE_DOMGEN_MAX_CASES: '2' }, fetchImpl: okFetch(many), logger: () => {} });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(result.cases.length, 2);
	// #22676 review fix: truncation must be REPORTED, never silent — the
	// discarded count travels on the result so persist.js surfaces it.
	assert.equal(result.truncated, 3);
});

test('no truncation field lie: untruncated batches report 0, skipped results report 0', async () => {
	const two = JSON.stringify([
		{ title: 'Case A', selector: '#name', elementId: 'e1', preconditions: [], steps: ['s'], expected: { text: 'x', source: 'unknown' }, priority: 'low', category: 'functional', generationSource: 'dom' },
		{ title: 'Case B', selector: '#name', elementId: 'e1', preconditions: [], steps: ['s'], expected: { text: 'y', source: 'unknown' }, priority: 'low', category: 'functional', generationSource: 'dom' },
	]);
	const service = createDomTestGenerationService({ environment: { QASE_REASONER_API_KEY: 'k', QASE_DOMGEN_MAX_CASES: '2' }, fetchImpl: okFetch(two), logger: () => {} });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(result.truncated, 0);
	const disabled = createDomTestGenerationService({ environment: { QASE_DOMGEN_ENABLED: 'false' }, logger: () => {} });
	const skippedResult = await disabled.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(skippedResult.truncated, 0);
});

test('invalid records in a batch are reported as issues; valid ones survive', async () => {
	const mixed = JSON.stringify([
		{ title: 'Good', selector: '#name', elementId: 'e1', preconditions: [], steps: ['s'], expected: { text: 'ok', source: 'observed' }, priority: 'medium', category: 'functional', generationSource: 'dom' },
		{ title: 'Bad', selector: '#nope', preconditions: [], steps: ['s'], expected: { text: 'ok', source: 'observed' }, priority: 'medium', category: 'functional', generationSource: 'dom' },
	]);
	const service = serviceFixture({ fetchImpl: okFetch(mixed) });
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(result.cases.length, 1);
	assert.ok(result.issues.some(i => i.includes('Record #2 rejected')));
	assert.equal(result.status, 'partially completed');
});

test('version stamping: service + prompt versions are exported for traceability', async () => {
	const service = serviceFixture({});
	assert.equal(service.version, GENERATION_SERVICE_VERSION);
	assert.equal(service.promptVersion, PROMPT_VERSION);
	const result = await service.generateForRun({ session: sessionFixture(), redactor: red });
	assert.equal(result.promptVersion, PROMPT_VERSION);
});
