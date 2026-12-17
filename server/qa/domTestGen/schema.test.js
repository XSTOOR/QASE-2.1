/**
 * Phase 11 (AI test gen) · generation schema validation tests.
 * Coverage per ticket #22671: valid response; missing required fields;
 * invalid field types; malformed JSON; invalid test steps; invalid priority;
 * invalid category; invalid confidence; unsupported DOM references;
 * incomplete expected results; partial batch validation failure; no silent
 * coercion.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
	validateGenerationResponse, validateCandidate,
	CATEGORIES, EXPECTATION_SOURCES, GENERATION_SOURCES, PRIORITIES, SCHEMA_VERSION,
} from './schema.js';

function contextFixture(elements = defaultInventory) {
	return {
		pages: [ { url: 'https://app.test/settings', elements } ],
	};
}

const defaultInventory = [
	{ elementId: 'e1', tag: 'input', type: 'input', selector: '#name', xpath: '//*[@id="name"]', fingerprint: 'f-1', attributes: { name: 'fullName', maxlength: 40 }, inputConstraints: { maxlength: 40, required: true } },
	{ elementId: 'e2', tag: 'button', type: 'button', selector: 'button[type="submit"]', xpath: '//button[@type="submit"]', fingerprint: 'f-2', attributes: {} },
	{ elementId: 'e3', tag: 'a', type: 'link', selector: 'a#about', xpath: '//a[@id="about"]', fingerprint: 'f-3', href: '/about' },
];

function candidateFixture(overrides = {}) {
	return {
		title: 'Full name accepts 40 characters',
		module: 'settings',
		targetPage: '/settings',
		selector: '#name',
		elementId: 'e1',
		preconditions: ['The user is signed in'],
		steps: ['Open /settings', 'Type 40 characters into the Full name field', 'Save the form'],
		testData: 'A'.repeat(40),
		expected: { text: 'The field accepts the input without a validation error', source: 'observed', evidenceRefs: ['snap-1'] },
		priority: 'medium',
		category: 'boundary',
		generationSource: 'dom',
		assumptionNotes: ['Assumes the maxlength attribute is the enforced limit'],
		riskHint: 'low',
		...overrides,
	};
}

test('valid response: full candidate passes with recommended fields', () => {
	const { ok, accepted, rejected, error } = validateGenerationResponse(JSON.stringify([candidateFixture()]), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(error, null);
	assert.equal(accepted.length, 1);
	assert.equal(rejected.length, 0);
	const record = accepted[0].record;
	assert.equal(record.schemaVersion, SCHEMA_VERSION);
	assert.equal(record.title, 'Full name accepts 40 characters');
	assert.equal(record.selector, '#name');
	assert.equal(record.expected.source, 'observed');
	assert.equal(record.category, 'boundary');
	assert.equal(record.priority, 'medium');
	assert.deepEqual(record.steps.length, 3);
	assert.equal(record.elementId, 'e1');
	assert.deepEqual(record.assumptionNotes, ['Assumes the maxlength attribute is the enforced limit']);
});

test('valid response: {"cases":[...]} wrapper also accepted', () => {
	const { ok, accepted } = validateGenerationResponse(JSON.stringify({ cases: [candidateFixture(), candidateFixture({ title: 'Second', category: 'negative' })] }), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(accepted.length, 2);
});

test('missing required fields: every absence is named', () => {
	const { ok, accepted, rejected } = validateGenerationResponse(JSON.stringify([{}]), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(accepted.length, 0);
	const errors = rejected[0].errors;
	for (const field of ['title', 'selector', 'steps', 'priority', 'category', 'generationSource', 'expected']) {
		assert.ok(errors.some(e => e.startsWith(`${field} is required`)), `missing ${field} must be reported (errors: ${errors.join(' | ')})`);
	}
});

test('invalid field types: type errors reported, no coercion', () => {
	const raw = candidateFixture({ title: 123, steps: 'not-an-array', priority: null, expected: 'a string' });
	const result = validateCandidate(raw, { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('title must be a string')));
	assert.ok(result.errors.some(e => e.includes('steps must be an array')));
	assert.ok(result.errors.some(e => e.includes('priority is required')));
	assert.ok(result.errors.some(e => e.includes('expected is required and must be an object')));
	// No record produced from the malformed input.
	assert.equal(result.record, undefined);
});

test('malformed JSON: whole response rejected with a clear error', () => {
	const { ok, accepted, rejected, error } = validateGenerationResponse('{"cases": [ {"title": "brok', {});
	assert.equal(ok, false);
	assert.equal(accepted.length, 0);
	assert.equal(rejected.length, 0);
	assert.equal(error.code, 'GENERATION_RESPONSE_MALFORMED');
	assert.ok(error.message.includes('could not be parsed as JSON'));
});

test('malformed JSON: prose instead of JSON rejected', () => {
	const { ok, error } = validateGenerationResponse('Sure! Here are some test ideas: first, check the login...');
	assert.equal(ok, false);
	assert.equal(error.code, 'GENERATION_RESPONSE_MALFORMED');
});

test('invalid test steps: empty, too many, too long, non-string', () => {
	const empty = validateCandidate(candidateFixture({ steps: [] }), { context: contextFixture() });
	assert.equal(empty.ok, false);
	assert.ok(empty.errors.some(e => e.includes('steps must contain at least 1 entry')));

	const tooMany = validateCandidate(candidateFixture({ steps: Array.from({ length: 51 }, (_, i) => `step ${i}`) }), { context: contextFixture() });
	assert.equal(tooMany.ok, false);
	assert.ok(tooMany.errors.some(e => e.includes('steps is limited to 50 entries')));

	const tooLong = validateCandidate(candidateFixture({ steps: ['x'.repeat(1001)] }), { context: contextFixture() });
	assert.equal(tooLong.ok, false);
	assert.ok(tooLong.errors.some(e => e.includes('each steps entry must be at most 1000 characters')));

	const nonString = validateCandidate(candidateFixture({ steps: [42] }), { context: contextFixture() });
	assert.equal(nonString.ok, false);
	assert.ok(nonString.errors.some(e => e.includes('steps entries must be strings')));
});

test('invalid priority rejected with the allowed list', () => {
	const result = validateCandidate(candidateFixture({ priority: 'severe' }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.startsWith('priority must be one of')));
	assert.deepEqual(PRIORITIES, ['critical', 'high', 'medium', 'low']);
});

test('invalid category rejected with the allowed list', () => {
	const result = validateCandidate(candidateFixture({ category: 'smoke' }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.startsWith('category must be one of')));
	// The shared + Edge categories are in the enum (11 shared + 3 Edge).
	assert.equal(CATEGORIES.length, 14);
	assert.ok(CATEGORIES.includes('form-validation'));
	assert.ok(CATEGORIES.includes('dynamic-dom'));
	assert.ok(CATEGORIES.includes('safari-compat'));
	assert.ok(CATEGORIES.includes('network-runtime'));
	assert.ok(CATEGORIES.includes('edge-compat'));
	assert.ok(CATEGORIES.includes('high-risk-workflow'));
	const edgeCategory = validateCandidate(candidateFixture({ category: 'edge-compat' }), { context: contextFixture() });
	assert.equal(edgeCategory.ok, true);
	assert.equal(edgeCategory.record.category, 'edge-compat');
});

test('browserScope: valid engine ids pass through, anything else rejected (#23422)', () => {
	const webkit = validateCandidate(candidateFixture({ browserScope: 'webkit' }), { context: contextFixture() });
	assert.equal(webkit.ok, true);
	assert.equal(webkit.record.browserScope, 'webkit');
	const alias = validateCandidate(candidateFixture({ engineId: 'Firefox' }), { context: contextFixture() });
	assert.equal(alias.ok, true);
	assert.equal(alias.record.browserScope, 'firefox');
	const engineAgnostic = validateCandidate(candidateFixture({}), { context: contextFixture() });
	assert.equal(engineAgnostic.ok, true);
	assert.equal(engineAgnostic.record.browserScope, undefined);
	const invented = validateCandidate(candidateFixture({ browserScope: 'safari-pro-max' }), { context: contextFixture() });
	assert.equal(invented.ok, false);
	assert.ok(invented.errors.some(e => e.startsWith('browserScope must be one of')));
	// Phase 11 Edge (#24919): 'edge' is a real recorded engine scope.
	const edgeScope = validateCandidate(candidateFixture({ browserScope: 'edge' }), { context: contextFixture() });
	assert.equal(edgeScope.ok, true);
	assert.equal(edgeScope.record.browserScope, 'edge');
});

test('invalid confidence: out-of-range self-rating reported', () => {
	const result = validateCandidate(candidateFixture({ confidenceInputs: { modelSelfRating: 1.5 } }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('modelSelfRating must be a number between 0 and 1')));
	const string = validateCandidate(candidateFixture({ confidence: 'high' }), { context: contextFixture() });
	assert.equal(string.ok, false);
	assert.ok(string.errors.some(e => e.includes('modelSelfRating must be a number between 0 and 1')));
});

test('valid confidence passes through as ONE input', () => {
	const { ok, record } = validateCandidate(candidateFixture({ confidenceInputs: { modelSelfRating: 0.8 } }), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(record.confidenceInputs.modelSelfRating, 0.8);
});

test('unsupported DOM reference: invented selector rejected', () => {
	const result = validateCandidate(candidateFixture({ selector: '#nonexistent-submit', elementId: undefined }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('selector does not reference any element in the DOM context inventory')));
	assert.ok(result.errors.some(e => e.includes('selector not found among the inspected elements')));
});

test('unsupported DOM reference: no inventory → rejection', () => {
	const result = validateCandidate(candidateFixture(), { context: { pages: [ { url: 'x', elements: [] } ] } });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('the context carries no element inventory')));
});

test('selector resolution: xpath and containment matches accepted', () => {
	const xpath = validateCandidate(candidateFixture({ selector: '//*[@id="name"]' }), { context: contextFixture() });
	assert.equal(xpath.ok, true);
	assert.equal(xpath.record.elementId, 'e1');
	const containment = validateCandidate(candidateFixture({ selector: '#name', elementId: undefined }), { context: contextFixture() });
	assert.equal(containment.ok, true);
});

test('incomplete expected results: missing text, empty text, bad source', () => {
	const noText = validateCandidate(candidateFixture({ expected: { source: 'observed' } }), { context: contextFixture() });
	assert.equal(noText.ok, false);
	assert.ok(noText.errors.some(e => e.includes('expected.text is required')));
	const emptyText = validateCandidate(candidateFixture({ expected: { text: '   ', source: 'observed' } }), { context: contextFixture() });
	assert.equal(emptyText.ok, false);
	assert.ok(emptyText.errors.some(e => e.includes('expected.text must not be empty')));
	const badSource = validateCandidate(candidateFixture({ expected: { text: 'ok', source: 'confirmed' } }), { context: contextFixture() });
	assert.equal(badSource.ok, false);
	assert.ok(badSource.errors.some(e => e.startsWith('expected.source must be one of')));
	// All 5 approved sources are in the enum.
	assert.equal(EXPECTATION_SOURCES.length, 5);
});

test('expected sources enum covers the 5 approved classes', () => {
	assert.deepEqual(EXPECTATION_SOURCES, ['requirement', 'specification', 'observed', 'ai_inferred', 'unknown']);
	assert.equal(GENERATION_SOURCES.length, 6);
});

test('partial batch validation: one bad record does not fail its siblings', () => {
	const batch = [
		candidateFixture(),
		candidateFixture({ title: 'Bad record', category: 'nonsense-category' }),
		candidateFixture({ title: 'Third valid', category: 'negative', expected: { text: 'error shown', source: 'observed' } }),
	];
	const { ok, accepted, rejected } = validateGenerationResponse(JSON.stringify(batch), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(accepted.length, 2);
	assert.equal(rejected.length, 1);
	assert.equal(rejected[0].index, 1);
	assert.ok(rejected[0].errors.some(e => e.startsWith('category must be one of')));
	assert.equal(accepted[1].record.title, 'Third valid');
});

test('no silent coercion: a rejected record yields no record object', () => {
	const result = validateCandidate(candidateFixture({ priority: 'HIGH-SEVERITY', title: '   ' }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.equal(result.record, undefined);
	// Enum casing is normalized (presentation-only), not invented values.
	const ok = validateCandidate(candidateFixture({ priority: 'Medium', category: 'Boundary' }), { context: contextFixture() });
	assert.equal(ok.ok, true);
	assert.equal(ok.record.priority, 'medium');
});

test('hallucinated elementId rejected even when the selector is valid', () => {
	const result = validateCandidate(candidateFixture({ elementId: 'e-hallucinated-999' }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('elementId') && e.includes('does not exist')));
});

test('whitespace-only steps array rejected (effective minimum honored)', () => {
	const result = validateCandidate(candidateFixture({ steps: ['   ', '  '] }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('steps must contain at least 1 non-empty entry')));
});

test('generic selector fragments are NOT accepted as DOM references', () => {
	const result = validateCandidate(candidateFixture({ selector: 'button', elementId: undefined }), { context: contextFixture() });
	assert.equal(result.ok, false);
	assert.ok(result.errors.some(e => e.includes('selector does not reference any element')));
	// A compound selector extending a real one still resolves.
	const extension = validateCandidate(candidateFixture({ selector: 'a#about[href="/about"]', elementId: undefined }), { context: contextFixture() });
	assert.equal(extension.ok, true);
	assert.equal(extension.record.elementId, 'e3');
});

test('oversized batch rejected honestly', () => {
	const batch = Array.from({ length: 201 }, (_, i) => candidateFixture({ title: `case ${i}` }));
	const { ok, error } = validateGenerationResponse(JSON.stringify(batch), { context: contextFixture() });
	assert.equal(ok, false);
	assert.equal(error.code, 'GENERATION_RESPONSE_TOO_LARGE');
});

test('fenced JSON (markdown) parsed via the existing model JSON parser', () => {
	const fenced = '```json\n' + JSON.stringify([candidateFixture()]) + '\n```';
	const { ok, accepted } = validateGenerationResponse(fenced, { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(accepted.length, 1);
});

test('recommended extras pass through only when well-formed', () => {
	const { ok, record } = validateCandidate(candidateFixture({
		snapshotId: 'snap-42', inspectionId: '0.run.1', fingerprint: 'f-1',
		frameContext: 'ctx-1', relatedCaseId: 'TC-0007', relatedRequirementId: 'REQ-2',
		related: ['TC-0007', 'TC-0008'],
	}), { context: contextFixture() });
	assert.equal(ok, true);
	assert.equal(record.extra.snapshotId, 'snap-42');
	assert.equal(record.extra.inspectionId, '0.run.1');
	assert.equal(record.extra.fingerprint, 'f-1');
	assert.equal(record.extra.frameContext, 'ctx-1');
	assert.equal(record.extra.relatedCaseId, 'TC-0007');
	assert.deepEqual(record.extra.related, ['TC-0007', 'TC-0008']);
	// Malformed extras are dropped, not fatal.
	const malformed = validateCandidate(candidateFixture({ snapshotId: 42 }), { context: contextFixture() });
	assert.equal(malformed.ok, true);
	assert.equal(malformed.record.extra, undefined);
});
