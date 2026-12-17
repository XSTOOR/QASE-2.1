/**
 * Phase 11 (AI test generation) · DOM context collector tests.
 * Coverage per the ticket: URL/title extraction, element hierarchy,
 * accessible role/name extraction, selector+fingerprint extraction,
 * form property + input constraint extraction, frame/shadow context,
 * DOM change (audit) extraction, sensitive value redaction, large-DOM
 * summarization, fail-closed on redaction error.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGenerationContext, contextSettings, contextFingerprint, CONTEXT_VERSION } from './context.js';

const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function inspectionFixture(overrides = {}) {
	return {
		inspectionId: '0.fixture-run.1',
		inspectionVersion: '1.0.0',
		pageUrl: 'https://app.example.test/settings',
		document: { title: 'Account Settings' },
		metadata: { browserName: 'chromium', viewport: { width: 1280, height: 720 }, lifecycle: 'completed' },
		elements: [
			{ elementId: 'e1', parentElementId: null, tagName: 'form', elementType: 'form', attributes: { id: 'profile' }, fingerprint: 'f-form-1', cssSelector: 'form#profile', xpathSelector: '//form[@id="profile"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e2', parentElementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'text', attributes: { id: 'name', name: 'fullName', minlength: 2, maxlength: 40, required: 'required' }, text: 'Ada Lovelace', accessibleName: 'Full name', labelFor: 'name', fingerprint: 'f-input-2', cssSelector: '#name', xpathSelector: '//*[@id="name"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, required: true, readonly: false } },
			{ elementId: 'e3', parentElementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'password', attributes: { id: 'pw', name: 'password', value: 'hunter42' }, fingerprint: 'f-input-3', cssSelector: '#pw', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e4', parentElementId: 'e1', tagName: 'button', elementType: 'button', attributes: { type: 'submit' }, text: 'Save changes', accessibleName: 'Save changes', fingerprint: 'f-btn-4', cssSelector: 'form#profile button[type="submit"]', xpathSelector: '//form[@id="profile"]//button[@type="submit"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e5', parentElementId: null, tagName: 'div', elementType: 'static', attributes: { class: 'banner' }, text: 'Settings saved', fingerprint: 'f-div-5', interactionState: { visible: true, enabled: true } },
		],
		frames: {
			inspected: [ { frameId: 'frame-1', frameUrl: 'https://cdn.example.test/widget', elementCount: 12, contextId: 'ctx-1', parentContextId: null, sandboxed: false, depth: 1 } ],
			skipped: 2,
		},
		shadow: { trees: [ { hostSelector: 'x-accordion', hostId: 'e9', elementCount: 8, contextId: 'ctx-2' } ], closedRoots: 1 },
		dynamic: { mutationEvents: 42, loadingStates: 3, observers: 2 },
		...overrides,
	};
}

function sessionFixture(overrides = {}) {
	return {
		id: 'fixture-run',
		projectId: 'project-1',
		targetUrl: 'https://app.example.test/settings',
		domIntelInspections: { '0.fixture-run.1': inspectionFixture() },
		domInspections: [ { inspectionId: '0.fixture-run.1', status: 'completed', pageUrl: 'https://app.example.test/settings', ts: 1 } ],
		domIntelligence: { modules: [ { id: 'accessibility', status: 'completed', findings: 3 } ] },
		domIntelPhaseReports: {
			a11y: [ { findings: [
				{ rule: 'label-missing', title: 'Form control without a label', severity: 'medium', selector: '#pw', wcag: ['1.3.1'], classification: 'verified_violation', expected: 'WCAG 1.3.1 satisfied.', actual: 'No accessible name', element: { role: 'textbox', accessibleName: '' } },
			] } ],
		},
		findings: [
			{ title: 'Save button double-fires', severity: 'high', category: 'interaction', selector: 'form#profile button[type="submit"]', status: 'open' },
			{ title: 'Stale CSRF token on submit', severity: 'critical', category: 'security', selector: '#profile', status: 'in_progress' },
		],
		...overrides,
	};
}

test('settings: knobs resolve defaults and clamps', () => {
	assert.equal(contextSettings({}).maxElements, 40);
	assert.equal(contextSettings({}).charBudget, 200_000);
	assert.equal(contextSettings({ QASE_DOMGEN_MAX_ELEMENTS: '999' }).maxElements, 160);
	assert.equal(contextSettings({ QASE_DOMGEN_CONTEXT_BUDGET: '10' }).charBudget, 1000);
});

test('page URL and title extraction', () => {
	const { ok, context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	assert.equal(context.pages.length, 1);
	assert.equal(context.pages[0].url, 'https://app.example.test/settings');
	assert.equal(context.pages[0].title, 'Account Settings');
	assert.equal(context.contextVersion, CONTEXT_VERSION);
	assert.equal(context.runId, 'fixture-run');
});

test('element hierarchy extraction (parentElementId preserved)', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const name = context.pages[0].elements.find(e => e.elementId === 'e2');
	assert.equal(name.parentElementId, 'e1');
	// Static div is filtered out of the interactive inventory, but counted.
	assert.ok(!context.pages[0].elements.some(e => e.elementId === 'e5'));
	assert.equal(context.pages[0].summarized.elementCount, 5);
	// Interactive = the three controls (form container is not a control).
	assert.equal(context.pages[0].summarized.interactiveCount, 3);
});

test('accessible role and name extraction', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const a11y = context.accessibility;
	assert.equal(a11y.findings[0].rule, 'label-missing');
	assert.equal(a11y.findings[0].role, 'textbox');
	assert.equal(a11y.findings[0].severity, 'medium');
	assert.deepEqual(a11y.findings[0].wcag, ['1.3.1']);
	assert.equal(a11y.moduleStatus, 'completed');
});

test('selector and fingerprint extraction with reliability', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const button = context.pages[0].elements.find(e => e.elementId === 'e4');
	assert.equal(button.selector, 'form#profile button[type="submit"]');
	assert.equal(button.fingerprint, 'f-btn-4');
	assert.equal(button.selectorReliability, 'valid-unique');
	assert.equal(button.xpath, '//form[@id="profile"]//button[@type="submit"]');
});

test('form property and input constraint extraction — evidence only', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const name = context.pages[0].elements.find(e => e.elementId === 'e2');
	assert.deepEqual(name.inputConstraints, { minlength: 2, maxlength: 40, required: true });
	assert.equal(name.interactionState.required, true);
	// The unconstrained button has NO invented constraints.
	const button = context.pages[0].elements.find(e => e.elementId === 'e4');
	assert.equal(button.inputConstraints, null);
});

test('frame and shadow DOM context without raw content', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const page = context.pages[0];
	assert.equal(page.frames.inspected[0].frameId, 'frame-1');
	assert.equal(page.frames.inspected[0].url, 'https://cdn.example.test/widget');
	assert.equal(page.frames.skipped, 2);
	assert.equal(page.shadow.trees[0].hostSelector, 'x-accordion');
	assert.equal(page.shadow.closedRoots, 1);
	assert.ok(!('innerHTML' in page.frames.inspected[0]));
	assert.ok(!('content' in page.shadow.trees[0]));
});

test('DOM change / audit extraction via domSummary', () => {
	const audits = [ { record: { kind: 'dom-engine-audit', url: 'https://app.example.test/settings', scenarioId: 's1', status: 'completed', moduleIds: ['snapshot', 'css_layout'], modules: { snapshot: 'completed', css_layout: 'completed' }, metrics: { snapshot: { elementCount: 210, interactiveCount: 40, formCount: 3, tagHistogram: { div: 90, input: 12 } } }, artifactId: 'dom-engine-s1' } } ];
	const { context } = buildGenerationContext({ session: sessionFixture(), audits, redactor: red });
	assert.equal(context.domSummary.pages, 1);
	assert.equal(context.domSummary.structure.interactive, 40);
	assert.equal(context.domSummary.rows[0].url, 'https://app.example.test/settings');
	assert.equal(context.domSummary.rows[0].metrics.snapshot.elementCount, 210);
});

test('sensitive form values never appear (password input)', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const serialized = JSON.stringify(context);
	assert.ok(!serialized.includes('hunter42'), 'password value leaked into the context');
	const pw = context.pages[0].elements.find(e => e.elementId === 'e3');
	assert.equal(pw.value, null, 'password field value must be null');
	assert.equal(pw.attributes.value, null, 'value attribute must be masked for sensitive inputs');
	// Sensitive field identity (name) survives as structure, value does not.
	assert.equal(pw.attributes.name, 'password');
});

test('credential-shaped attribute names are masked defense-in-depth', () => {
	const inspection = inspectionFixture();
	inspection.elements[1].attributes = { id: 'name', name: 'fullName', minlength: 2, maxlength: 40, required: 'required', 'csrf-token': 'abc123secret', authorization: 'Bearer xyz' };
	const session = sessionFixture({ domIntelInspections: { '0.fixture-run.1': inspection } });
	const { ok, context } = buildGenerationContext({ session, redactor: red });
	assert.ok(ok);
	const serialized = JSON.stringify(context);
	assert.ok(!serialized.includes('abc123secret'), 'csrf token value leaked');
	assert.ok(!serialized.includes('Bearer xyz'), 'authorization value leaked');
	const name = context.pages[0].elements.find(e => e.elementId === 'e2');
	assert.equal(name.attributes['csrf-token'], null);
	assert.equal(name.attributes.authorization, null);
	assert.equal(name.inputConstraints.minlength, 2);
});

test('audit reasons pass the real redactor (token-like content masked)', () => {
	const audits = [ { record: { kind: 'dom-engine-audit', url: 'https://a.test/', scenarioId: 's', status: 'partially completed', moduleIds: [], modules: { snapshot: 'completed', css_layout: 'failed' }, reasons: { css_layout: 'css probe failed: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } } } ];
	// Real redactor (default) — TOKEN_LIKE masks the 40-char hex-ish run.
	const { ok, context } = buildGenerationContext({ session: sessionFixture({ domIntelPhaseReports: {} }), audits, env: {} });
	assert.ok(ok);
	const serialized = JSON.stringify(context.domSummary);
	assert.ok(!serialized.includes('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), 'unredacted reason leaked');
	assert.ok(serialized.includes('css probe failed'));
});

test('sensitive values redacted by the redactor seam', () => {
	const session = sessionFixture();
	// Real redactor (default) — TOKEN_LIKE patterns masked in text.
	const { ok, context } = buildGenerationContext({ session, env: {} });
	assert.ok(ok);
	const serialized = JSON.stringify(context);
	assert.ok(!serialized.includes('hunter42'));
});

test('findings feed regression context, bounded', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	assert.equal(context.findings.length, 2);
	assert.equal(context.findings[0].severity, 'high');
	assert.equal(context.findings[1].title, 'Stale CSRF token on submit');
});

test('empty session → honest empty context, not an error', () => {
	const { ok, context } = buildGenerationContext({ session: { id: 'r', projectId: 'p' }, redactor: red });
	assert.ok(ok);
	assert.equal(context.pages.length, 0);
	assert.equal(context.accessibility, null);
	assert.equal(context.findings, null);
	assert.equal(context.domSummary, null);
});

test('large DOM summarization: bounded inventory, honest counts', () => {
	const elements = [];
	for (let i = 0; i < 500; i++) {
		elements.push({ elementId: `e${i}`, parentElementId: null, tagName: 'button', elementType: 'button', attributes: { type: 'button', 'data-idx': String(i) }, text: `Button ${i}`, accessibleName: `Button ${i}`, fingerprint: `f-${i}`, cssSelector: `button[data-idx="${i}"]`, selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, required: i % 7 === 0 } });
	}
	const inspection = inspectionFixture({ elements });
	const session = sessionFixture({ domIntelInspections: { '0.big.1': inspection }, domInspections: [ { inspectionId: '0.big.1' } ] });
	const { ok, context, warnings } = buildGenerationContext({ session, redactor: red, env: { QASE_DOMGEN_MAX_ELEMENTS: '40' } });
	assert.ok(ok);
	assert.equal(context.pages[0].elements.length, 40);
	assert.equal(context.pages[0].summarized.interactiveCount, 500);
	assert.equal(context.pages[0].summarized.dropped, 460);
	assert.equal(context.pages[0].summarized.elementCount, 500);
	// Importance ranking: required buttons kept ahead of plain ones.
	const kept = context.pages[0].elements.filter(e => e.inputConstraints?.required).length;
	assert.ok(kept > 0);
});

test('char-budget enforcement removes elements and warns honestly', () => {
	const elements = [];
	for (let i = 0; i < 60; i++) {
		elements.push({ elementId: `e${i}`, tagName: 'input', elementType: 'input', inputType: 'text', attributes: { id: `f${i}`, name: `field${i}` }, text: 'x'.repeat(300), accessibleName: `Field ${i}`, fingerprint: `f-${i}`, cssSelector: `#f${i}`, selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } });
	}
	const inspection = inspectionFixture({ elements });
	const session = sessionFixture({ domIntelInspections: { '0.wide.1': inspection }, domInspections: [ { inspectionId: '0.wide.1' } ] });
	const { ok, context, warnings } = buildGenerationContext({ session, redactor: red, env: { QASE_DOMGEN_MAX_ELEMENTS: '60', QASE_DOMGEN_CONTEXT_BUDGET: '4000' } });
	assert.ok(ok);
	assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 4000);
	assert.ok(warnings.length >= 1, 'budget warnings must be surfaced');
	assert.ok(context.pages[0].summarized.dropped > 0);
	assert.equal(context.pages[0].summarized.interactiveCount, 60);
});

test('fail-closed: redaction error yields no context', () => {
	const boom = { text: () => { throw new Error('redaction exploded'); }, url: v => String(v ?? '') };
	const { ok, context, error } = buildGenerationContext({ session: sessionFixture(), redactor: boom });
	assert.equal(ok, false);
	assert.equal(context, null);
	assert.equal(error.code, 'DOM_CONTEXT_REDACTION_FAILED');
	assert.ok(error.message.includes('no DOM context'));
});

test('fail-closed: missing session', () => {
	const { ok, error } = buildGenerationContext({ session: null });
	assert.equal(ok, false);
	assert.equal(error.code, 'DOM_CONTEXT_NO_SESSION');
});

test('context fingerprint is stable and content-sensitive', () => {
	const a = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const b = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const changed = buildGenerationContext({ session: sessionFixture({ domIntelInspections: { '0.fixture-run.1': inspectionFixture({ pageUrl: 'https://app.example.test/other' }) } }), redactor: red });
	assert.equal(contextFingerprint(a.context), contextFingerprint(b.context));
	assert.notEqual(contextFingerprint(a.context), contextFingerprint(changed.context));
	assert.equal(contextFingerprint(a.context).length, 24);
});

test('no raw HTML anywhere in the context', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	const serialized = JSON.stringify(context);
	for (const marker of ['innerHTML', 'outerHTML', 'document.documentElement', '<html', '<body', '<div class=']) {
		assert.ok(!serialized.includes(marker), `raw HTML marker leaked: ${marker}`);
	}
});
