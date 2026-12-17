/**
 * Phase 12 · #22882 — AI-assisted bug analysis tests (suggestions only).
 *
 * Pins the advisory contract: AI output never confirms, never mutates the
 * finding's engine fields, is clearly labeled, and every failure mode is
 * honest (no model → empty suggestions + reason; redaction fault → nothing
 * sent; malformed entries dropped individually, batch preserved).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	bugAiSettings,
	buildAnalysisContext,
	analysisMessages,
	validateSuggestions,
	createBugAnalysisService,
	AI_BUG_ANALYSIS_PROMPT_VERSION,
	AI_BUG_ANALYSIS_PURPOSE,
	SUGGESTION_KINDS
} from './ai.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';

function baseFinding() {
	return {
		id: 'f-1',
		runId: 'run-1',
		title: 'HTTP 500 on submit at https://qa.example/form',
		severity: 'high',
		category: 'network',
		url: 'https://qa.example/form',
		selector: 'button#submit',
		expected: 'state-change',
		actual: 'no observable result',
		reviewRouting: {
			verification: { outcome: 'Potential Defect', answers: { Q1: 'unknown' } },
			duplicateLabel: 'Unique Finding',
			rootCauseClass: 'probable'
		},
		data: {
			evidenceRefs: {
				artifacts: ['ART-1'],
				snapshots: ['snap-1'],
				network: [{ url: 'https://qa.example/api/save', status: 500 }]
			}
		}
	};
}

test('settings: clamps and defaults', () => {
	const s = bugAiSettings({});
	assert.equal(s.enabled, true);
	assert.equal(s.timeoutMs, 120000);
	assert.equal(s.maxFindings, 20);
	const off = bugAiSettings({ QASE_BUG_AI_ENABLED: 'false' });
	assert.equal(off.enabled, false);
	const clamped = bugAiSettings({ QASE_BUG_AI_TIMEOUT_MS: '99999999', QASE_BUG_AI_MAX_FINDINGS: '-5' });
	assert.equal(clamped.timeoutMs, 300000);
	assert.equal(clamped.maxFindings, 1);
});

test('buildAnalysisContext: id-only, redacted, carries engine-observed facts separately', () => {
	const { ok, context } = buildAnalysisContext({ finding: baseFinding() });
	assert.equal(ok, true);
	assert.equal(context.findingId, 'f-1');
	assert.equal(context.verificationOutcome, 'Potential Defect'); // observed fact, AI may read not write
	assert.equal(context.duplicateLabel, 'Unique Finding');
	assert.equal(context.rootCauseClass, 'probable');
	assert.equal(context.evidenceReferences.network[0].status, 500);
	assert.equal(context.evidenceReferences.network[0].url, 'https://qa.example/api/save');
	// No raw evidence content anywhere: only ids and refs.
	assert.equal(JSON.stringify(context).includes('bytes'), false);
});

test('buildAnalysisContext: redaction fault fails closed (nothing sent)', () => {
	const throwing = {
		text: () => { throw new Error('redaction exploded'); },
		url: () => 'https://redacted'
	};
	const { ok, error, context } = buildAnalysisContext({ finding: baseFinding(), redactor: throwing });
	assert.equal(ok, false);
	assert.equal(context, null);
	assert.equal(error.code, 'BUG_AI_REDACTION_FAILED');
});

test('buildAnalysisContext: missing finding → honest error', () => {
	const { ok, error } = buildAnalysisContext({});
	assert.equal(ok, false);
	assert.equal(error.code, 'BUG_AI_NO_FINDING');
});

test('buildAnalysisContext: object artifact/snapshot refs are PROJECTED to ids — no content can reach the wire', () => {
	const finding = baseFinding();
	finding.data.evidenceRefs.artifacts = [{ id: 'ART-1', bytes: 'FAKE-SCREENSHOT-BYTES', b64: 'QUJDREVG' }];
	finding.data.evidenceRefs.snapshots = [{ snapshotId: 'snap-1', html: '<html>raw</html>' }];
	const { ok, context } = buildAnalysisContext({ finding });
	assert.equal(ok, true);
	assert.deepEqual(context.evidenceReferences.artifacts, ['ART-1']);
	assert.deepEqual(context.evidenceReferences.snapshots, ['snap-1']);
	assert.equal(JSON.stringify(context).includes('FAKE-SCREENSHOT'), false);
	assert.equal(JSON.stringify(context).includes('raw'), false);
});

test('analysisMessages: system prompt includes the untrusted-content rule + advisory-only framing', () => {
	const { context } = buildAnalysisContext({ finding: baseFinding() });
	const messages = analysisMessages({ context });
	assert.equal(messages[0].role, 'system');
	assert.ok(messages[0].content.includes(UNTRUSTED_CONTENT_RULE));
	assert.ok(messages[0].content.includes('never'));
	assert.ok(messages[0].content.includes('JSON'));
	assert.ok(messages[1].content.includes('JSON'));
});

test('validateSuggestions: accepts a well-formed batch', () => {
	const { context } = buildAnalysisContext({ finding: baseFinding() });
	const payload = JSON.stringify([
		{
			kind: 'root-cause-hint', findingId: 'f-1', title: 'API failure behind the button',
			rationale: 'The network reference shows a 500 on the save endpoint at click time.',
			confidence: 0.8, citedSignals: ['network-record', 'dom-snapshot']
		},
		{
			kind: 'priority-hint', findingId: 'f-1', title: 'Triage urgency',
			rationale: 'Suggest reviewer considers high urgency; data loss risk is unknown.',
			confidence: 0.4, citedSignals: ['finding']
		}
	]);
	const result = validateSuggestions(payload, { context });
	assert.equal(result.ok, true);
	assert.equal(result.accepted.length, 2);
	assert.equal(result.accepted[0].citedSignals.length, 2);
});

test('validateSuggestions: partial-batch-safe — malformed entries drop individually', () => {
	const { context } = buildAnalysisContext({ finding: baseFinding() });
	const payload = JSON.stringify([
		{ kind: 'category-hint', findingId: 'f-1', title: 'ok', rationale: 'ok', confidence: 0.7, citedSignals: ['finding'] },
		{ kind: 'nonsense-kind', findingId: 'f-1', title: 'bad kind', rationale: 'x', confidence: 0.5, citedSignals: [] },
		{ kind: 'root-cause-hint', findingId: 'f-1', title: 'bad confidence', rationale: 'x', confidence: 7, citedSignals: [] },
		{ kind: 'root-cause-hint', findingId: 'OTHER', title: 'wrong finding', rationale: 'x', confidence: 0.5, citedSignals: [] },
		{ kind: 'root-cause-hint', findingId: 'f-1', title: 'invented signal', rationale: 'x', confidence: 0.5, citedSignals: ['screenshot'] }
	]);
	const result = validateSuggestions(payload, { context });
	assert.equal(result.accepted.length, 1); // the good one survives
	assert.equal(result.rejected.length, 4);
	assert.ok(result.rejected.some(r => r.errors.some(e => e.includes('unknown kind'))));
	assert.ok(result.rejected.some(r => r.errors.some(e => e.includes('confidence'))));
	assert.ok(result.rejected.some(r => r.errors.some(e => e.includes('findingId'))));
	assert.ok(result.rejected.some(r => r.errors.some(e => e.includes('signal'))));
});

test('validateSuggestions: unparseable / non-array / empty responses rejected', () => {
	const { context } = buildAnalysisContext({ finding: baseFinding() });
	assert.equal(validateSuggestions('not json', { context }).ok, false);
	assert.equal(validateSuggestions('{"kind":"root-cause-hint"}', { context }).ok, false);
	assert.equal(validateSuggestions('', { context }).ok, false);
});

test('validateSuggestions: strips code fences', () => {
	const { context } = buildAnalysisContext({ finding: baseFinding() });
	const fenced = '```json\n' + JSON.stringify([{ kind: 'category-hint', findingId: 'f-1', title: 't', rationale: 'r', confidence: 0.6, citedSignals: ['finding'] }]) + '\n```';
	assert.equal(validateSuggestions(fenced, { context }).ok, true);
});

test('createBugAnalysisService: no finding / disabled / aborted → honest empty results', async () => {
	const service = createBugAnalysisService({ environment: {} });
	const r1 = await service.analyzeFinding({});
	assert.equal(r1.status, 'skipped');
	assert.equal(r1.suggestions.length, 0);
	assert.equal(r1.record, null);

	const off = createBugAnalysisService({ environment: { QASE_BUG_AI_ENABLED: 'false' } });
	const r2 = await off.analyzeFinding({ finding: baseFinding() });
	assert.equal(r2.reason, 'disabled');

	const cancelled = createBugAnalysisService({ environment: {} });
	const signal = AbortSignal.abort();
	const r3 = await cancelled.analyzeFinding({ finding: baseFinding(), signal });
	assert.equal(r3.reason, 'cancelled');
});

test('createBugAnalysisService: no model configured → no-model reason, nothing sent', async () => {
	const service = createBugAnalysisService({
		environment: { QASE_REASONER_API_KEY: '' },
		config: {}
	});
	const result = await service.analyzeFinding({ finding: baseFinding() });
	assert.equal(result.status, 'skipped');
	assert.equal(result.reason, 'no-model');
	assert.equal(result.suggestions.length, 0);
	assert.ok(result.issues[0].includes('No chat-capable model'));
});

test('createBugAnalysisService: model responds — suggestions stamped advisory + versioned', async () => {
	const valid = JSON.stringify([
		{ kind: 'root-cause-hint', findingId: 'f-1', title: 'Likely API failure', rationale: '500 on save endpoint.', confidence: 0.75, citedSignals: ['network-record'] }
	]);
	let capturedBody = null;
	const fetchImpl = async (url, init) => {
		capturedBody = init.body;
		const body = JSON.stringify({ message: { content: valid } });
		return { ok: true, json: async () => ({ choices: [{ message: { content: valid } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
	};
	const service = createBugAnalysisService({ environment: { QASE_REASONER_API_KEY: 'test-key' }, fetchImpl });
	const result = await service.analyzeFinding({ finding: baseFinding() });
	assert.equal(result.status, 'completed');
	assert.equal(result.path, 'llm');
	assert.equal(result.suggestions.length, 1);
	assert.equal(result.suggestions[0].kind, 'ai-suggestion:root-cause-hint');
	assert.equal(result.suggestions[0].advisory, true);
	assert.equal(result.suggestions[0].promptVersion, AI_BUG_ANALYSIS_PROMPT_VERSION);
	assert.ok(result.suggestions[0].note.includes('never'));
	// What went over the wire: the redacted context only, no evidence content,
	// and the advisory-only system prompt present.
	assert.ok(typeof capturedBody === 'string');
	const body = JSON.parse(capturedBody);
	assert.ok(body.messages[0].content.includes('You ADVISE only'));
	assert.ok(body.messages[1].content.includes('"findingId":"f-1"'));
	assert.equal(body.messages[1].content.includes('password'), false);
});

test('createBugAnalysisService: model returns garbage — honest failure, no suggestions, record still written', async () => {
	const fetchImpl = async () => ({
		ok: true,
		json: async () => ({ choices: [{ message: { content: 'I think this is a critical bug, fix it now!' } }], usage: {} })
	});
	const service = createBugAnalysisService({ environment: { QASE_REASONER_API_KEY: 'test-key' }, fetchImpl });
	const result = await service.analyzeFinding({ finding: baseFinding() });
	assert.equal(result.status, 'failed');
	assert.equal(result.suggestions.length, 0);
	assert.equal(result.record.advisory, true);
	assert.ok(result.issues.some(i => i.includes('validation')));
});

test('createBugAnalysisService: transport failure (HTTP 500) — classified, no suggestions', async () => {
	const fetchImpl = async () => ({ ok: false, status: 500, body: { cancel: async () => {} } });
	const service = createBugAnalysisService({ environment: { QASE_REASONER_API_KEY: 'test-key' }, fetchImpl });
	const result = await service.analyzeFinding({ finding: baseFinding() });
	assert.equal(result.suggestions.length, 0);
	assert.ok(result.issues.some(i => i.includes('unavailable') || i.includes('failed')));
});

test('advisory contract: analyzing never mutates the finding', async () => {
	const finding = baseFinding();
	const fetchImpl = async () => ({
		ok: true,
		json: async () => ({ choices: [{ message: { content: JSON.stringify([{ kind: 'category-hint', findingId: 'f-1', title: 't', rationale: 'r', confidence: 0.9, citedSignals: ['finding'] }]) } }], usage: {} })
	});
	const service = createBugAnalysisService({ environment: { QASE_REASONER_API_KEY: 'test-key' }, fetchImpl });
	const before = JSON.stringify(finding);
	await service.analyzeFinding({ finding });
	assert.equal(JSON.stringify(finding), before); // untouched, byte-for-byte
});

test('advisory contract: even a finding WITH a session is not mutated (session passed explicitly instead)', async () => {
	const finding = baseFinding();
	// A smuggled session on the finding must be ignored — only the explicit
	// `session` parameter participates in usage accounting.
	const smuggled = { tokenUsage: { calls: 0 } };
	finding.session = smuggled;
	const fetchImpl = async () => ({
		ok: true,
		json: async () => ({ choices: [{ message: { content: JSON.stringify([{ kind: 'category-hint', findingId: 'f-1', title: 't', rationale: 'r', confidence: 0.9, citedSignals: ['finding'] }]) } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })
	});
	const service = createBugAnalysisService({ environment: { QASE_REASONER_API_KEY: 'test-key' }, fetchImpl });
	await service.analyzeFinding({ finding }); // no session param
	assert.deepEqual(smuggled.tokenUsage, { calls: 0 }); // untouched
	// With the explicit session, usage lands there instead.
	const explicitSession = { tokenUsage: null, id: 'run-1' };
	const result = await service.analyzeFinding({ finding, session: explicitSession });
	assert.equal(result.usage.calls, 1);
	assert.ok(explicitSession.tokenUsage);
});

test('exports: prompt version + purpose constants', () => {
	assert.equal(AI_BUG_ANALYSIS_PROMPT_VERSION, '1.0.0');
	assert.equal(AI_BUG_ANALYSIS_PURPOSE, 'bug-analysis');
	assert.deepEqual([...SUGGESTION_KINDS], ['root-cause-hint', 'category-hint', 'priority-hint']);
});
