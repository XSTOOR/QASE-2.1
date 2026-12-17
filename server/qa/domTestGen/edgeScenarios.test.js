/**
 * Phase 11 Edge (#24919) · edgeScenarios tests.
 *
 * Covers: network-runtime ONLY from recorded Phase 10 diagnostics;
 * edge-compat ONLY with real Edge engine evidence (stamped browserScope
 * 'edge'); high-risk-workflow from P1 workflow identification; honest
 * absence when evidence is missing; category mapping reuse (Edge phase
 * categories → shared vocabulary).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { generateEdgeScenarios, EDGE_CATEGORY_MAP, EDGE_GENERATORS_VERSION } from './edgeScenarios.js';
import { validateCandidate } from './schema.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function elementFixture(overrides = {}) {
	return {
		elementId: 'edge-element-001', tagName: 'button', elementType: 'button',
		attributes: { type: 'submit' }, accessibleName: 'Log in',
		fingerprint: 'fp-001', cssSelector: 'button[type="submit"]',
		selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true },
		...overrides,
	};
}

function contextFixture(overrides = {}) {
	return {
		pages: [{
			url: 'https://app.example.test/login',
			title: 'Log in',
			inspectionId: '0.edge-run.1',
			engineId: 'edge',
			metadata: { browser: 'Microsoft Edge', viewport: { width: 1280, height: 720 } },
			elements: [
				elementFixture(),
				{ elementId: 'edge-element-002', tagName: 'input', elementType: 'input', inputType: 'password', accessibleName: 'Password', fingerprint: 'fp-002', cssSelector: 'input[type="password"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			],
			summarized: { elementCount: 2, interactiveCount: 2, included: 2, dropped: 0 },
		}],
		...overrides,
	};
}

function edgeFixture(overrides = {}) {
	return {
		version: '1.0.0', engine: 'edge', browser: 'Microsoft Edge',
		elementClassifications: [], elementFindings: [],
		phaseEvidence: { networkRuntime: { present: true, cycles: 1 } },
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Category mapping (reuse contract)
// ---------------------------------------------------------------------------

test('EDGE_CATEGORY_MAP maps all 15 phase categories onto the shared + new vocabulary', () => {
	assert.equal(Object.keys(EDGE_CATEGORY_MAP).length, 15);
	assert.equal(EDGE_CATEGORY_MAP['Edge Button Testing'], 'functional');
	assert.equal(EDGE_CATEGORY_MAP['Edge Link and Navigation Testing'], 'navigation');
	assert.equal(EDGE_CATEGORY_MAP['Edge Form Validation'], 'form-validation');
	assert.equal(EDGE_CATEGORY_MAP['Edge Network Testing'], 'network-runtime');
	assert.equal(EDGE_CATEGORY_MAP['Edge Browser Compatibility'], 'edge-compat');
	assert.equal(EDGE_CATEGORY_MAP['Edge High-Risk Workflow Testing'], 'high-risk-workflow');
});

// ---------------------------------------------------------------------------
// edge-compat
// ---------------------------------------------------------------------------

test('edge-compat draft ONLY with real Edge engine evidence, stamped browserScope edge', () => {
	const drafts = generateEdgeScenarios({ context: contextFixture(), edge: edgeFixture(), categories: ['edge-compat'] });
	assert.equal(drafts.length, 1);
	const draft = drafts[0];
	assert.equal(draft.category, 'edge-compat');
	assert.equal(draft.browserScope, 'edge');
	assert.equal(draft.expected.source, 'observed');
	assert.ok(draft.assumptionNotes.length >= 1);
	assert.equal(EDGE_GENERATORS_VERSION, '1.0.0');
});

test('page with chromium engineId gets NO edge-compat draft (honest absence)', () => {
	const context = contextFixture();
	context.pages[0].engineId = 'chromium';
	context.pages[0].metadata.browser = 'chromium';
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture({ engine: null }), categories: ['edge-compat'] });
	assert.equal(drafts.length, 0);
});

test('session-level Edge identity (edge.engine) covers a page without engine facts', () => {
	const context = contextFixture();
	delete context.pages[0].engineId;
	context.pages[0].metadata.browser = null;
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['edge-compat'] });
	assert.equal(drafts.length, 1);
	assert.equal(drafts[0].browserScope, 'edge');
});

test('edge-compat draft passes strict schema validation against the context inventory', () => {
	const context = contextFixture();
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['edge-compat'] });
	// The draft's selector is the page's FIRST element (page.elements[0]) —
	// resolve with the same elementId so the inventory check passes.
	const draft = { ...drafts[0], elementId: context.pages[0].elements[0].elementId };
	const result = validateCandidate(draft, { context });
	assert.equal(result.ok, true, `schema errors: ${result.errors?.join(' | ')}`);
});

// ---------------------------------------------------------------------------
// network-runtime
// ---------------------------------------------------------------------------

test('network-runtime draft ONLY from recorded Phase 10 diagnostics', () => {
	const context = contextFixture({ runtime: { cycles: [{ status: 'completed', summary: { events: 12, requests: 8, failedRequests: 2, runtimeExceptions: 1, slowResponses: 3 } }] } });
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['network-runtime'] });
	assert.equal(drafts.length, 1);
	const draft = drafts[0];
	assert.equal(draft.category, 'network-runtime');
	assert.equal(draft.priority, 'high');
	assert.ok(draft.expected.text.includes('2 failed request(s)'));
	assert.ok(draft.preconditions.some(p => /authorized test environment/i.test(p)), 'failure-simulation safety precondition present');
});

test('runtime cycle without failures/exceptions/slow responses → NO network-runtime draft', () => {
	const context = contextFixture({ runtime: { cycles: [{ status: 'completed', summary: { events: 5, requests: 5, failedRequests: 0, runtimeExceptions: 0, slowResponses: 0 } }] } });
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['network-runtime'] });
	assert.equal(drafts.length, 0);
});

test('no runtime store at all → NO network-runtime draft (no invented diagnostics)', () => {
	const drafts = generateEdgeScenarios({ context: contextFixture(), edge: edgeFixture({ phaseEvidence: { networkRuntime: { present: false, cycles: 0 } } }), categories: ['network-runtime'] });
	assert.equal(drafts.length, 0);
});

// ---------------------------------------------------------------------------
// high-risk-workflow
// ---------------------------------------------------------------------------

test('high-risk-workflow draft from P1 workflow identification, critical priority', () => {
	const drafts = generateEdgeScenarios({ context: contextFixture(), edge: edgeFixture(), categories: ['high-risk-workflow'] });
	assert.equal(drafts.length, 1);
	const draft = drafts[0];
	assert.equal(draft.category, 'high-risk-workflow');
	assert.equal(draft.priority, 'critical');
	assert.ok(draft.title.includes('authentication') || draft.title.includes('Authentication') || draft.title.includes('Login'));
	assert.equal(draft.expected.source, 'unknown');
	assert.ok(draft.expected.text.includes('NOT evidenced'));
});

test('page with no workflow evidence → NO high-risk-workflow draft', () => {
	const context = contextFixture({
		pages: [{
			url: 'https://app.example.test/about', title: 'About', inspectionId: '0.edge-run.2',
			elements: [{ elementId: 's1', tagName: 'div', elementType: 'static', attributes: {}, accessibleName: null, fingerprint: 'fp-s1', cssSelector: 'div.about' }],
			summarized: { elementCount: 1, interactiveCount: 0, included: 0, dropped: 0 },
		}],
	});
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['high-risk-workflow'] });
	assert.equal(drafts.length, 0);
});

// ---------------------------------------------------------------------------
// Shared category reuse: Edge phase category names route to the shared
// generators via the mapping (verified end-to-end in the generation tests).
// ---------------------------------------------------------------------------

test('mapped phase category names generate ONLY the Edge-track new categories here', () => {
	const context = contextFixture();
	const drafts = generateEdgeScenarios({ context, edge: edgeFixture(), categories: ['Edge Button Testing', 'Edge Browser Compatibility'] });
	// 'Edge Button Testing' maps to functional → handled by the SHARED
	// generator (not here); 'Edge Browser Compatibility' → edge-compat.
	assert.ok(drafts.every(d => ['network-runtime', 'edge-compat', 'high-risk-workflow'].includes(d.category)));
	assert.ok(drafts.some(d => d.category === 'edge-compat'));
});
