import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	generateScenarios,
	stampDrafts,
	classifyRiskHint,
	GENERATORS_VERSION,
} from './scenarios.js';
import { validateCandidate, CATEGORIES, RISK_HINTS } from './schema.js';

// ---------------------------------------------------------------------------
// Fixtures — a rich context exercising every category's evidence path.
// ---------------------------------------------------------------------------
function richContext() {
	return {
		contextVersion: '1.0.0',
		runId: 'run-11',
		projectId: 'p-11',
		pages: [
			{
				url: 'https://app.test/settings',
				title: 'Settings',
				inspectionId: '0.fixture.1',
				metadata: { browser: 'chromium', viewport: { width: 1280, height: 800 }, lifecycle: 'networkidle' },
				frames: { inspected: [{ frameId: 'f1', url: 'https://cdn.app.test/ad', elementCount: 3, contextId: 'c1', parentContextId: null, sandboxed: false, depth: 1 }], skipped: [] },
				shadow: { trees: [{ hostSelector: 'settings-app', hostId: 'e9', elementCount: 4, contextId: 'c2' }], closedRoots: 1 },
				dynamic: { mutationCount: 7 },
				elements: [
					{ elementId: 'e1', parentElementId: null, tag: 'form', type: 'form', selector: 'form#profile', xpath: '//form[@id="profile"]', fingerprint: 'fp-form', selectorReliability: 'valid', interactionState: {}, visibilityState: { visible: true } },
					{ elementId: 'e2', parentElementId: 'e1', tag: 'input', type: 'text', role: 'textbox', accessibleName: 'Full name', labelFor: null, selector: 'form#profile input#name', xpath: '//form[@id="profile"]//input[@id="name"]', fingerprint: 'fp-name', selectorReliability: 'valid', interactionState: { checked: true }, visibilityState: { visible: true }, inputConstraints: { maxlength: 40, required: true }, attributes: {}, value: null },
					{ elementId: 'e3', parentElementId: 'e1', tag: 'input', type: 'number', role: 'spinbutton', accessibleName: 'Age', selector: 'form#profile input#age', xpath: '//form[@id="profile"]//input[@id="age"]', fingerprint: 'fp-age', selectorReliability: 'valid', interactionState: { checked: true }, visibilityState: { visible: true }, inputConstraints: { min: 18, max: 99, required: true } },
					{ elementId: 'e4', parentElementId: 'e1', tag: 'button', type: 'submit', accessibleName: 'Save changes', selector: 'form#profile button[type="submit"]', xpath: '//form[@id="profile"]//button[@type="submit"]', fingerprint: 'fp-save', selectorReliability: 'valid', interactionState: { disabled: false, checked: true }, visibilityState: { visible: true }, attributes: { type: 'submit' } },
					{ elementId: 'e5', parentElementId: null, tag: 'a', type: 'link', accessibleName: 'Docs', selector: 'a[href="/docs"]', xpath: '//a[@href="/docs"]', fingerprint: 'fp-docs', selectorReliability: 'valid', interactionState: { checked: true }, visibilityState: { visible: true }, href: 'https://app.test/docs' },
				],
				summarized: { elementCount: 5, interactiveCount: 4, included: 5, dropped: 0 },
			},
			{
				url: 'https://app.test/dashboard',
				title: 'Dashboard',
				inspectionId: '0.fixture.2',
				metadata: { browser: 'chromium', viewport: { width: 390, height: 844 }, lifecycle: 'networkidle' },
				frames: { inspected: [], skipped: [] },
				shadow: { trees: [], closedRoots: 0 },
				dynamic: { mutationCount: 0 },
				elements: [
					{ elementId: 'e6', parentElementId: null, tag: 'button', type: 'button', accessibleName: 'Delete account', selector: 'button#delete-account', xpath: '//button[@id="delete-account"]', fingerprint: 'fp-del', selectorReliability: 'valid', interactionState: { checked: true }, visibilityState: { visible: true } },
				],
				summarized: { elementCount: 1, interactiveCount: 1, included: 1, dropped: 0 },
			},
		],
		domSummary: {
			pages: 2,
			statusCounts: { completed: 1, failed: 0 },
			moduleIds: ['functional'],
			structure: {},
			rows: [
				{ url: 'https://app.test/settings', status: 'completed', moduleIds: ['functional'], modules: { functional: 'completed' }, reasons: [], metrics: {}, artifactId: 'art-1' },
			],
		},
		accessibility: {
			findings: [
				{ rule: 'label', title: 'Form element has no label', severity: 'critical', selector: 'form#profile input#age', wcag: ['1.3.1', '4.1.2'], classification: 'violation', expected: 'label', actual: 'none' },
				{ rule: 'color-contrast', title: 'Low contrast text', severity: 'serious', selector: 'a[href="/docs"]', wcag: ['1.4.3'], classification: 'violation', expected: '4.5:1', actual: '2.1:1' },
			],
		},
		findings: [
			{ title: 'Save button does not submit', severity: 'high', category: 'functional', selector: 'form#profile button[type="submit"]', status: 'open' },
			{ title: 'Minor cosmetic alignment', severity: 'low', category: 'layout', selector: 'a[href="/docs"]', status: 'open' },
		],
	};
}

test('all 11 SHARED categories generate from a rich context, each capped (Edge categories have their own generators in edgeScenarios.js)', () => {
	const drafts = generateScenarios({ context: richContext(), categories: [] });
	const byCategory = {};
	for (const draft of drafts) byCategory[draft.category] = (byCategory[draft.category] ?? 0) + 1;
	const sharedCategories = CATEGORIES.filter(category => !['network-runtime', 'edge-compat', 'high-risk-workflow'].includes(category));
	for (const category of sharedCategories) {
		assert.ok((byCategory[category] ?? 0) >= 1, `category "${category}" produced no scenarios (got: ${JSON.stringify(byCategory)})`);
		assert.ok((byCategory[category] ?? 0) <= 5, `category "${category}" exceeded the per-category cap`);
	}
});

test('every draft validates against the strict schema', () => {
	const context = richContext();
	const drafts = generateScenarios({ context });
	assert.ok(drafts.length >= 12, `expected a substantial batch, got ${drafts.length}`);
	for (const draft of drafts) {
		const result = validateCandidate(draft, { context });
		assert.ok(result.ok, `draft "${draft.title}" failed schema validation: ${JSON.stringify(result.errors ?? result.error)}`);
		// mandatory honesty fields
		assert.ok(draft.expected.source === 'observed' || draft.expected.source === 'unknown' || draft.expected.source === 'ai_inferred', `bad expectation source: ${draft.expected.source}`);
		assert.ok(Array.isArray(draft.assumptionNotes) && draft.assumptionNotes.length >= 1, `draft "${draft.title}" has no assumption notes`);
	}
});

test('selectors are verbatim from the context inventory, never invented', () => {
	const context = richContext();
	const inventory = new Set(context.pages.flatMap(p => p.elements.map(e => e.selector)));
	const drafts = generateScenarios({ context });
	for (const draft of drafts) {
		if (draft.selector && draft.selector !== '(page)') {
			assert.ok(inventory.has(draft.selector), `draft "${draft.title}" uses a selector not in the inventory: ${draft.selector}`);
		}
	}
});

test('boundary scenarios ONLY for constrained fields (maxlength/min/max)', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['boundary'] });
	assert.ok(drafts.length >= 4);
	for (const draft of drafts) {
		const isConstrained = draft.selector === 'form#profile input#name' || draft.selector === 'form#profile input#age';
		assert.ok(isConstrained, `boundary draft for unconstrained target: ${draft.selector}`);
	}
	// unconstrained context → zero boundary drafts
	const bare = { pages: [{ url: 'https://a.test/', elements: [{ elementId: 'e1', tag: 'input', selector: '#free' }], summarized: {} }], domSummary: {}, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: bare, categories: ['boundary'] }).length, 0);
});

test('negative scenarios ONLY where required is evidenced', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['negative'] });
	assert.ok(drafts.length >= 1);
	for (const draft of drafts) {
		assert.ok(draft.title.includes('required'), `negative draft not anchored to a required field: ${draft.title}`);
	}
	const bare = { pages: [{ url: 'https://a.test/', elements: [{ elementId: 'e1', tag: 'input', selector: '#free', inputConstraints: {} }], summarized: {} }], domSummary: {}, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: bare, categories: ['negative'] }).length, 0);
});

test('navigation scenarios cite recorded hrefs; unknown destinations admitted', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['navigation'] });
	assert.equal(drafts.length, 1); // only one <a> in the fixture
	assert.ok(drafts[0].expected.text.includes('https://app.test/docs'));
	assert.ok(drafts[0].expected.text.includes('must be confirmed') || drafts[0].expected.text.includes('must be observed'));
});

test('accessibility scenarios mirror a11y findings, never claim WCAG compliance proof', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['accessibility'] });
	assert.equal(drafts.length, 2);
	for (const draft of drafts) {
		assert.equal(draft.expected.source, 'observed');
		assert.ok(!/the page (is|will be) WCAG[- ]compliant/i.test(draft.expected.text), 'must not claim compliance proof');
		assert.ok(draft.expected.text.includes('rule'), 'expected must reference the rule');
	}
});

test('responsive scenarios ONLY for recorded viewports', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['responsive'] });
	assert.ok(drafts.length >= 1);
	const viewports = new Set(drafts.map(d => d.expected.text.match(/(\d{3,4})×(\d{3,4})/)?.[0]).filter(Boolean));
	assert.ok(viewports.has('1280×800') || drafts.some(d => d.expected.text.includes('1280×800')));
	// page without viewport metadata → nothing
	const noViewport = { pages: [{ url: 'https://a.test/', elements: [], summarized: {} }], domSummary: {}, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: noViewport, categories: ['responsive'] }).length, 0);
});

test('dynamic-dom scenarios reflect recorded mutation facts and shadow trees', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['dynamic-dom'] });
	assert.ok(drafts.length >= 2, `expected mutation + shadow drafts, got ${drafts.length}`);
	assert.ok(drafts.some(d => d.expected.text.includes('7 mutation')), 'mutation count must be quoted');
	assert.ok(drafts.some(d => d.expected.text.includes('shadow')), 'shadow tree draft expected');
	assert.ok(drafts.some(d => d.title.includes('stable') || d.expected.text.includes('stable')), 'no-mutation page gets a stability draft');
});

test('regression: structure guard + critical/high findings only', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['regression'] });
	assert.ok(drafts.length >= 2);
	const findingDraft = drafts.find(d => d.title.includes('Save button does not submit'));
	assert.ok(findingDraft, 'high-severity finding must produce a regression draft');
	assert.equal(findingDraft.priority, 'high');
	assert.ok(!drafts.some(d => d.title.includes('cosmetic')), 'low-severity finding must NOT produce a draft');
});

test('safari-compat: ONLY from real engine facts, browserScope stamped, never fabricated (#23422)', () => {
	// The rich fixture records chromium metadata → safari-compat drafts ARE
	// produced (engine fact is real), scoped to chromium.
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['safari-compat'] });
	assert.ok(drafts.length >= 1, 'engine-fact context must yield safari-compat drafts');
	for (const draft of drafts) {
		assert.equal(draft.category, 'safari-compat');
		assert.equal(draft.browserScope, 'chromium');
		assert.equal(draft.expected.source, 'observed');
		assert.ok(validateCandidate(draft, { context }).ok, 'safari-compat draft must pass schema validation');
	}
	// WebKit browser name → webkit scope.
	const webkit = { pages: [{ url: 'https://app.test/w', metadata: { browser: 'Safari 17.0' }, elements: [{ elementId: 'e1', tag: 'button', selector: '#b' }], summarized: { interactiveCount: 1 } }] };
	const wk = generateScenarios({ context: webkit, categories: ['safari-compat'] });
	assert.equal(wk.length, 1);
	assert.equal(wk[0].browserScope, 'webkit');
	assert.ok(wk[0].title.includes('Safari/WebKit'));
	// NO engine facts at all → NO safari-compat drafts (honest absence).
	const bare = { pages: [{ url: 'https://a.test/', elements: [{ elementId: 'e1', tag: 'input', selector: '#free' }], summarized: {} }], domSummary: {}, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: bare, categories: ['safari-compat'] }).length, 0, 'no engine facts must yield no safari-compat drafts');
	// Unrecognized browser name → also nothing.
	const odd = { pages: [{ url: 'https://a.test/', metadata: { browser: 'mosaic' }, elements: [], summarized: {} }], domSummary: {}, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: odd, categories: ['safari-compat'] }).length, 0, 'unknown browser name must not be mapped to an engine');
});

test('positive scenarios only from completed (verified) rows', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['positive'] });
	assert.equal(drafts.length, 1);
	assert.equal(drafts[0].expected.source, 'observed');
	const failedOnly = { pages: richContext().pages, domSummary: { rows: [{ url: 'https://app.test/settings', status: 'failed', modules: { functional: 'failed' }, moduleIds: ['functional'] }] }, accessibility: {}, findings: [] };
	assert.equal(generateScenarios({ context: failedOnly, categories: ['positive'] }).length, 0, 'a failed row is not a verified flow');
});

test('functional scenarios exercise interactive elements; risk hints classified', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, categories: ['functional'] });
	assert.ok(drafts.length >= 4);
	const deleteDraft = drafts.find(d => d.selector === 'button#delete-account');
	assert.ok(deleteDraft, 'delete button must be covered');
	assert.ok(['high', 'destructive', 'review'].includes(deleteDraft.riskHint), `delete control risk must be elevated, got ${deleteDraft.riskHint}`);
	assert.equal(deleteDraft.priority, 'high');
});

test('classifyRiskHint taxonomy', () => {
	assert.equal(classifyRiskHint('Delete my account'), 'high');
	assert.equal(classifyRiskHint('Pay now'), 'high');
	assert.equal(classifyRiskHint('Publish the article'), 'high');
	assert.equal(classifyRiskHint('Log out'), 'review');
	assert.equal(classifyRiskHint('Reset the form'), 'review');
	assert.equal(classifyRiskHint('Continue'), 'low');
	assert.equal(classifyRiskHint(''), 'review');
	assert.equal(classifyRiskHint('irreversible wipe'), 'destructive');
});

test('risk hints always within the schema enum', () => {
	const context = richContext();
	const drafts = generateScenarios({ context });
	for (const draft of drafts) {
		assert.ok(RISK_HINTS.includes(draft.riskHint), `risk hint "${draft.riskHint}" outside the enum (draft: ${draft.title})`);
	}
});

test('stampDrafts: deterministic generation keys converge on identical retry input', () => {
	const context = richContext();
	const drafts = generateScenarios({ context });
	const stampedA = stampDrafts(drafts, { projectId: 'p-11', method: 'evidence generation' });
	const stampedB = stampDrafts(drafts, { projectId: 'p-11', method: 'evidence generation' });
	assert.equal(stampedA.length, stampedB.length);
	for (let i = 0; i < stampedA.length; i++) {
		assert.equal(stampedA[i].generation.key, stampedB[i].generation.key);
		assert.match(stampedA[i].generation.key, /^[0-9a-f]{32}$/);
	}
	assert.equal(stampedA[0].generation.method, 'evidence generation');
	assert.equal(stampedA[0].generation.generatorsVersion, GENERATORS_VERSION);
});

test('empty context generates nothing — no invented scenarios', () => {
	const drafts = generateScenarios({ context: { pages: [], domSummary: { rows: [] }, accessibility: {}, findings: [] } });
	assert.equal(drafts.length, 0);
	const nulls = generateScenarios({ context: null });
	assert.equal(nulls.length, 0);
});

test('cap respected across all categories', () => {
	const context = richContext();
	const drafts = generateScenarios({ context, maxPerCategory: 2 });
	const byCategory = {};
	for (const draft of drafts) byCategory[draft.category] = (byCategory[draft.category] ?? 0) + 1;
	for (const [category, count] of Object.entries(byCategory)) {
		assert.ok(count <= 2, `category ${category} produced ${count} > cap 2`);
	}
});

test('drafts carry no raw HTML', () => {
	const context = richContext();
	const drafts = generateScenarios({ context });
	for (const draft of drafts) {
		const text = JSON.stringify(draft);
		assert.ok(!/<html|<!doctype|<div[ >]|<span[ >]/i.test(text), `draft contains raw HTML fragments: ${draft.title}`);
	}
});
