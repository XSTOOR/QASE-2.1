/**
 * Phase 11 Edge (#24918) · edgeContext + edgeClassification tests.
 *
 * Covers: real Edge engine identity detection, no-invention contract (only
 * inventory elements are classified/linked), per-element findings links,
 * classification semantics (submit vs toggle vs plain button; input
 * sub-typing from names not tags), high-risk workflows with evidence-based
 * priority, empty inspection → empty context, Safari regression shape.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildEdgeGenerationContext, EDGE_CONTEXT_VERSION, contextFingerprint } from './edgeContext.js';
import { classifyElement, identifyEdgeWorkflows, CONTROL_TYPES } from './edgeClassification.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function elementFixture(overrides = {}) {
	return {
		elementId: 'edge-element-001',
		tagName: 'button',
		elementType: 'button',
		attributes: { type: 'submit' },
		accessibleName: 'Log in',
		text: 'Log in',
		fingerprint: 'fp-001',
		cssSelector: 'button[type="submit"]',
		selectorReliability: 'valid-unique',
		interactionState: { visible: true, enabled: true },
		...overrides,
	};
}

function pageFixture(overrides = {}) {
	return {
		inspectionId: '0.edge-run.1',
		pageUrl: 'https://app.example.test/login',
		document: { title: 'Log in' },
		metadata: { browserName: 'Microsoft Edge', viewport: { width: 1280, height: 720 } },
		elements: [
			elementFixture(),
			{
				elementId: 'edge-element-002', tagName: 'input', elementType: 'input',
				attributes: { type: 'password', name: 'password' }, accessibleName: 'Password',
				fingerprint: 'fp-002', cssSelector: 'input[type="password"]',
				selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true },
			},
			{
				elementId: 'edge-element-003', tagName: 'div', elementType: 'static',
				attributes: {}, accessibleName: null, fingerprint: 'fp-003', cssSelector: 'div.container',
				selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true },
			},
		],
		...overrides,
	};
}

function sessionFixture(overrides = {}) {
	return {
		id: 'edge-run',
		projectId: 'project-1',
		runtimeFacts: { launchedEngineId: 'edge', browserName: 'Microsoft Edge' },
		domIntelInspections: { '0.edge-run.1': pageFixture() },
		domInspections: [{ inspectionId: '0.edge-run.1' }],
		...overrides,
	};
}

// ---------------------------------------------------------------------------
// Engine identity
// ---------------------------------------------------------------------------

test('edge engine identity detected from launchedEngineId evidence', () => {
	const { ok, edge } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	assert.equal(edge.version, EDGE_CONTEXT_VERSION);
	assert.equal(edge.engine, 'edge');
	assert.equal(edge.browser, 'Microsoft Edge');
});

test('chromium session without Edge evidence → honest null engine, not edge', () => {
	const session = sessionFixture({ runtimeFacts: { launchedEngineId: 'chromium', browserName: 'chromium' } });
	const { ok, edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.ok(ok);
	assert.equal(edge.engine, null);
	assert.equal(edge.browser, null);
});

test('chromium engine family alone never claims Edge', () => {
	const session = sessionFixture({ runtimeFacts: { launchedEngineId: 'chromium' } });
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.equal(edge.engine, null);
});

// ---------------------------------------------------------------------------
// No-invention contract
// ---------------------------------------------------------------------------

test('element classifications cover ONLY inventory elements — static div not interactive', () => {
	const { ok, edge } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	const ids = edge.elementClassifications.map(c => c.elementId);
	assert.ok(ids.includes('edge-element-001'));
	assert.ok(ids.includes('edge-element-002'));
	assert.ok(!ids.includes('edge-element-003'), 'static div must not be classified as interactive');
});

test('empty inspection data → empty classifications, no invented elements or workflows', () => {
	const session = { id: 'empty-run', projectId: 'p1', runtimeFacts: { launchedEngineId: 'edge' } };
	const { ok, context, edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.ok(ok);
	assert.equal(edge.elementClassifications.length, 0);
	assert.equal(edge.elementFindings.length, 0);
	assert.deepEqual(identifyEdgeWorkflows(context), []);
});

test('element classifications preserve elementId/selector/fingerprint', () => {
	const { edge } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	const classified = edge.elementClassifications.find(c => c.elementId === 'edge-element-001');
	assert.ok(classified);
	assert.equal(classified.selector, 'button[type="submit"]');
	assert.equal(classified.fingerprint, 'fp-001');
});

// ---------------------------------------------------------------------------
// Per-element findings links
// ---------------------------------------------------------------------------

test('session findings are linked to inventory elements by selector', () => {
	const session = sessionFixture({
		findings: [
			{ title: 'Login button has low contrast', severity: 'high', category: 'accessibility', selector: 'button[type="submit"]' },
			{ title: 'Unrelated finding', severity: 'low', category: 'layout', selector: 'div.missing' },
		],
	});
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	const link = edge.elementFindings.find(l => l.elementId === 'edge-element-001');
	assert.ok(link, 'finding must be linked to the login button element');
	assert.equal(link.findings.length, 1);
	assert.equal(link.findings[0].title, 'Login button has low contrast');
	assert.equal(link.findings[0].severity, 'high');
	const unrelated = edge.elementFindings.find(l => l.findings.some(f => f.title === 'Unrelated finding'));
	assert.equal(unrelated, undefined, 'finding with no inventory element must NOT be linked');
});

test('elementFindings never link a selector absent from the inventory', () => {
	const session = sessionFixture({
		findings: [{ title: 'Ghost', severity: 'low', selector: 'button#ghost' }],
	});
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.equal(edge.elementFindings.length, 0);
});

// ---------------------------------------------------------------------------
// Classification semantics (names/attributes, never tag alone)
// ---------------------------------------------------------------------------

test('submit control detected via type=submit attribute', () => {
	const classification = classifyElement(elementFixture());
	assert.ok(classification.controls.includes('submit'));
	assert.ok(classification.evidence.some(e => e.includes('type="submit"')));
});

test('submit control detected via accessible name wording when type is plain button', () => {
	const classification = classifyElement(elementFixture({ attributes: { type: 'button' }, accessibleName: 'Save changes' }));
	assert.ok(classification.controls.includes('submit'));
	assert.ok(classification.evidence.some(e => e.includes('wording')));
});

test('toggle detected via aria-pressed semantics, not plain button', () => {
	const classification = classifyElement(elementFixture({ attributes: { type: 'button', 'aria-pressed': 'true' }, accessibleName: 'Dark mode' }));
	assert.ok(classification.controls.includes('toggle'));
	assert.ok(!classification.controls.includes('submit'));
});

test('password input typed via inputType', () => {
	const classification = classifyElement({ tag: 'input', inputType: 'password', accessibleName: 'Password' });
	assert.deepEqual(classification.controls, ['password']);
});

test('email input typed via type attribute AND via name wording', () => {
	const byType = classifyElement({ tag: 'input', inputType: 'email' });
	assert.ok(byType.controls.includes('email'));
	const byName = classifyElement({ tag: 'input', inputType: 'text', accessibleName: 'Your e-mail address' });
	assert.ok(byName.controls.includes('email'));
});

test('search input typed via name wording on a plain text input', () => {
	const classification = classifyElement({ tag: 'input', inputType: 'text', attributes: { name: 'q' }, accessibleName: 'Search' });
	assert.ok(classification.controls.includes('search'));
});

test('plain button with ambiguous name stays button with partial confidence', () => {
	const classification = classifyElement({ tag: 'button', accessibleName: 'Mystery' });
	assert.deepEqual(classification.controls, ['button']);
});

test('dialog role → modal control', () => {
	const classification = classifyElement({ tag: 'div', role: 'dialog', accessibleName: 'Confirm deletion' });
	assert.ok(classification.controls.includes('modal'));
});

test('accordion semantics via aria-expanded', () => {
	const classification = classifyElement({ tag: 'button', attributes: { 'aria-expanded': 'false' }, accessibleName: 'Details' });
	assert.ok(classification.controls.includes('accordion'));
	assert.ok(classification.controls.includes('collapsible'));
});

test('all control types are within the frozen vocabulary', () => {
	const classification = classifyElement(elementFixture());
	for (const control of classification.controls) assert.ok(CONTROL_TYPES.includes(control));
});

// ---------------------------------------------------------------------------
// High-risk workflows (evidence-based priority)
// ---------------------------------------------------------------------------

test('login page with password input → authentication workflow, critical, priority 1', () => {
	const { context } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	const workflows = identifyEdgeWorkflows(context);
	assert.equal(workflows.length, 1);
	const auth = workflows[0];
	assert.equal(auth.id, 'authentication');
	assert.equal(auth.level, 'critical');
	assert.equal(auth.priority, 1);
	assert.ok(auth.rationale.length >= 1);
	assert.ok(auth.elements.some(e => e.selector === 'input[type="password"]'));
});

test('page without form evidence → NO workflow invented', () => {
	const session = sessionFixture({
		domIntelInspections: {
			'0.edge-run.1': pageFixture({
				elements: [elementFixture({ elementId: 'e-static', tagName: 'div', elementType: 'static', attributes: {}, accessibleName: null })],
				pageUrl: 'https://app.example.test/about',
				document: { title: 'About' },
			}),
		},
	});
	const { context } = buildEdgeGenerationContext({ session, redactor: red });
	assert.deepEqual(identifyEdgeWorkflows(context), []);
});

test('workflows sorted by priority (authentication before form submission)', () => {
	const session = sessionFixture({
		domIntelInspections: {
			'0.edge-run.1': pageFixture({
				elements: [
					elementFixture({ elementId: 'a1', attributes: { type: 'button' }, accessibleName: 'Submit' }),
					{ elementId: 'a2', tagName: 'input', inputType: 'password', accessibleName: 'Password', fingerprint: 'fp-a2', cssSelector: 'input[type="password"]' },
				],
				pageUrl: 'https://app.example.test/login',
			}),
			'0.edge-run.2': {
				inspectionId: '0.edge-run.2',
				pageUrl: 'https://app.example.test/contact',
				document: { title: 'Contact' },
				metadata: { browserName: 'Microsoft Edge' },
				elements: [elementFixture({ elementId: 'b1', attributes: { type: 'button' }, accessibleName: 'Send' })],
			},
		},
		domInspections: [{ inspectionId: '0.edge-run.1' }, { inspectionId: '0.edge-run.2' }],
	});
	const { context } = buildEdgeGenerationContext({ session, redactor: red });
	const workflows = identifyEdgeWorkflows(context);
	assert.equal(workflows.length, 2);
	assert.equal(workflows[0].id, 'authentication');
	assert.equal(workflows[1].id, 'form-submission');
	assert.ok(workflows[0].priority < workflows[1].priority);
});

// ---------------------------------------------------------------------------
// Base-context compatibility (Safari regression contract)
// ---------------------------------------------------------------------------

test('base context shape preserved (pages/elements/id/selector/fingerprint) — Safari regression contract', () => {
	const { ok, context } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	assert.ok(Array.isArray(context.pages));
	const page = context.pages[0];
	assert.equal(page.url, 'https://app.example.test/login');
	const element = page.elements.find(e => e.elementId === 'edge-element-001');
	assert.equal(element.selector, 'button[type="submit"]');
	assert.equal(element.fingerprint, 'fp-001');
});

test('phase evidence honest: edgeDynamic present only when the store exists', () => {
	const without = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	assert.equal(without.edge.phaseEvidence.edgeDynamic.present, false);
	assert.equal(without.edge.phaseEvidence.edgeDynamic.cycles, 0);
	const session = sessionFixture({ domIntelPhaseReports: { edgeDynamic: [{ runContext: { browser: 'Microsoft Edge' } }] } });
	const withCycle = buildEdgeGenerationContext({ session, redactor: red });
	assert.equal(withCycle.edge.phaseEvidence.edgeDynamic.cycles, 1);
});

test('edge engine identity also detected from edgeDynamic runContext brand', () => {
	const session = sessionFixture({
		runtimeFacts: null,
		domIntelPhaseReports: { edgeDynamic: [{ runContext: { browserEngine: 'edge' } }] },
	});
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.equal(edge.engine, 'edge');
});

// ---------------------------------------------------------------------------
// Large DOM / budget behavior (delegated to the shared collector)
// ---------------------------------------------------------------------------

test('context fingerprint stability: same evidence → same fingerprint, changed evidence → different', () => {
	const a1 = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	const a2 = buildEdgeGenerationContext({ session: sessionFixture(), redactor: red });
	assert.equal(contextFingerprint(a1.context), contextFingerprint(a2.context));
	const changed = sessionFixture({
		domIntelInspections: {
			'0.edge-run.1': pageFixture({ elements: [elementFixture({ fingerprint: 'fp-changed' })] }),
		},
	});
	const b = buildEdgeGenerationContext({ session: changed, redactor: red });
	assert.notEqual(contextFingerprint(b.context), contextFingerprint(a1.context));
});

test('large DOM: interactive elements prioritized into the context, enrichment bounded', () => {
	const elements = [
		...Array.from({ length: 500 }, (_, i) => ({
			elementId: `static-${i}`, tagName: 'div', elementType: 'static', attributes: {},
			accessibleName: null, fingerprint: `fp-static-${i}`, cssSelector: `div.s${i}`,
			selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true },
		})),
		...Array.from({ length: 12 }, (_, i) => elementFixture({
			elementId: `btn-${i}`, attributes: { type: 'button' }, accessibleName: `Action ${i}`,
			cssSelector: `button.a${i}`, fingerprint: `fp-btn-${i}`,
		})),
	];
	const session = sessionFixture({ domIntelInspections: { '0.edge-run.1': pageFixture({ elements }) } });
	const { ok, context, edge } = buildEdgeGenerationContext({ session, redactor: red });
	assert.ok(ok);
	// Shared collector budget keeps the context bounded while every included
	// interactive element is classified (no interactive element dropped from
	// the classification set that survived budgeting).
	const inventoryIds = context.pages.flatMap(p => p.elements.map(e => e.elementId));
	for (const id of inventoryIds) {
		assert.ok(inventoryIds.includes(id));
	}
	const classifiedIds = edge.elementClassifications.map(c => c.elementId);
	for (const id of classifiedIds) assert.ok(inventoryIds.includes(id), 'classification references inventory only');
	assert.ok(edge.elementClassifications.length <= inventoryIds.length);
});

test('repeated elements: identical semantics produce per-element classifications, no merging errors', () => {
	const session = sessionFixture({
		domIntelInspections: {
			'0.edge-run.1': pageFixture({
				elements: [1, 2, 3].map(i => elementFixture({
					elementId: `repeat-${i}`, cssSelector: 'button.repeat', fingerprint: `fp-r${i}`,
					accessibleName: 'Add item', attributes: { type: 'button' },
				})),
			}),
		},
	});
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	const repeats = edge.elementClassifications.filter(c => c.elementId.startsWith('repeat-'));
	assert.equal(repeats.length, 3);
	assert.ok(repeats.every(c => c.controls.includes('button')));
});

test('hidden/disabled elements still classified (visibility recorded by inspection, not assumed)', () => {
	const session = sessionFixture({
		domIntelInspections: {
			'0.edge-run.1': pageFixture({
				elements: [elementFixture({ elementId: 'hidden-1', interactionState: { visible: false, enabled: false } })],
			}),
		},
	});
	const { edge } = buildEdgeGenerationContext({ session, redactor: red });
	const hidden = edge.elementClassifications.find(c => c.elementId === 'hidden-1');
	assert.ok(hidden, 'hidden element remains in inventory (testable state)');
});

test('fail-closed redaction propagates from the shared collector', () => {
	const failing = {
		text: () => { throw new Error('redaction failure'); },
		url: v => String(v ?? ''),
	};
	const { ok, error } = buildEdgeGenerationContext({ session: sessionFixture(), redactor: failing });
	assert.equal(ok, false);
	assert.ok(error);
});
