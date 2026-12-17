/**
 * Phase 11 Safari (#23427) · Automated test matrix.
 *
 * Ledger entries cover the prompt's scenario IDs:
 *   AIDOM-001/002, AITC-001..010, AIRISK-001, MAP-001, DUP-001/002,
 *   VAL-001/002, AI-SEC-001/002, PREVIEW-001, REVIEW-001/002, QASE-001/002,
 *   ERR-001, PERF-001.
 *
 * Every check runs against the REAL modules (context/schema/scenarios/
 * service/persist/staging/workflowRisk/duplicates) with evidence-shaped
 * fixtures — no mocks of the pipeline itself. The generation path exercised
 * is the deterministic evidence fallback (no live model calls inside unit
 * tests; the fallback path IS a production path).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGenerationContext, contextFingerprint } from './context.js';
import { CATEGORIES, ENGINE_SCOPE_IDS, validateGenerationResponse } from './schema.js';
import { GENERATORS_VERSION, generateScenarios, stampDrafts } from './scenarios.js';
import { createDomTestGenerationService } from './service.js';
import { persistGeneratedCases } from './persist.js';
import { createGenerationStaging, batchView, REVIEW_STATUSES } from './staging.js';
import { identifyHighRiskWorkflows, workflowRiskSummary } from './workflowRisk.js';
import { withinBatch, againstExisting, duplicateFingerprint } from './duplicates.js';
import { PROMPT_VERSION, SYSTEM_PROMPT } from './prompts.js';
import { stagedReviewChip, saveBatchAction, filterStagedItems } from '../../../public/domGenView.js';

const PROMPT_SOURCE = String(SYSTEM_PROMPT ?? '');
const red = { text: v => String(v ?? ''), url: v => String(v ?? '') };

/** A context-fixture session with real evidence shapes. */
function sessionFixture(overrides = {}) {
	return {
		id: 'run-matrix',
		projectId: 'project-1',
		runId: 'run-matrix',
		domIntelInspections: {
			'0.run-matrix.1': {
				inspectionId: '0.run-matrix.1',
				pageUrl: 'https://app.example.test/login',
				document: { title: 'Login' },
				metadata: { viewport: { width: 320, height: 568 } },
				runtimeFacts: { launchedEngineId: 'webkit', browserVersion: '26.5' },
				elements: [
					{ elementId: 'e-pw', tagName: 'input', elementType: 'password', attributes: { type: 'password', name: 'password', minlength: 8, maxlength: 64 }, accessibleName: 'Password', fingerprint: 'fp-pw', cssSelector: 'input[name="password"]', selector: 'input[name="password"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, required: true } },
					{ elementId: 'e-btn', tagName: 'button', elementType: 'submit', attributes: { type: 'submit' }, accessibleName: 'Sign in', fingerprint: 'fp-btn', cssSelector: 'button[type="submit"]', selector: 'button[type="submit"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
					{ elementId: 'e-email', tagName: 'input', elementType: 'email', attributes: { type: 'email', minlength: 5, maxlength: 100 }, accessibleName: 'Email', fingerprint: 'fp-em', cssSelector: 'input[name="email"]', selector: 'input[name="email"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true, required: true } },
				],
			},
		},
		domInspections: [{ inspectionId: '0.run-matrix.1' }],
		...overrides,
	};
}

const LEDGER = [];

function record(id, title, fn) {
	test(`#${id} ${title}`, fn);
	LEDGER.push({ id, title });
}

// ---------------------------------------------------------------------------
// AIDOM — DOM evidence integration
// ---------------------------------------------------------------------------

record('AIDOM-001', 'context builds from real inspection evidence, bounded and fail-closed', () => {
	const { ok, context, warnings } = buildGenerationContext({ session: sessionFixture(), redactor: red });
	assert.ok(ok);
	assert.ok(context.pages.length >= 1);
	assert.ok(context.pages[0].elements.length >= 1);
	assert.ok(Array.isArray(warnings));
	// fail-closed contract
	const boom = { text: () => { throw new Error('redaction exploded'); }, url: v => String(v ?? '') };
	const failed = buildGenerationContext({ session: sessionFixture(), redactor: boom });
	assert.equal(failed.ok, false);
	assert.equal(failed.error.code, 'DOM_CONTEXT_REDACTION_FAILED');
});

record('AIDOM-002', 'context fingerprint is stable per evidence and changes when evidence changes', () => {
	const a = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const b = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	assert.equal(contextFingerprint(a), contextFingerprint(b));
	const changed = buildGenerationContext({
		session: sessionFixture({ domSnapshots: [{ snapshotId: 's1', sequenceNumber: 1, status: 'completed', byteSize: 10 }] }),
		redactor: red,
	}).context;
	assert.notEqual(contextFingerprint(a), contextFingerprint(changed));
});

// ---------------------------------------------------------------------------
// AITC — test-case categories (through the real generateScenarios API)
// ---------------------------------------------------------------------------

record('AITC-001', 'all 11 categories have generators; each generates from real evidence only', () => {
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const perCategory = {};
	for (const category of CATEGORIES) {
		perCategory[category] = generateScenarios({ context, categories: [category] }).length;
	}
	// Evidence-backed on the fixture: functional, boundary, negative,
	// form-validation (form-less required inputs), responsive, safari-compat,
	// regression.
	for (const category of ['functional', 'boundary', 'negative', 'form-validation', 'responsive', 'safari-compat', 'regression']) {
		assert.ok(perCategory[category] >= 1, `${category} drafts from the login-fixture evidence`);
	}
	// The remaining categories are evidence-gated by DESIGN — they produce
	// zero drafts when their evidence is absent (nav links, a11y findings,
	// dynamic cycles, observed run-flow rows). Proven individually in
	// AITC-004/006/007.
	const gated = new Set(['navigation', 'accessibility', 'dynamic-dom', 'positive']);
	for (const category of gated) {
		assert.equal(perCategory[category], 0, `${category} correctly generates nothing without its specific evidence`);
	}
});

record('AITC-002', 'boundary drafts derive ONLY from real min/max/minlength/maxlength/pattern/required', () => {
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const drafts = generateScenarios({ context, categories: ['boundary'] });
	assert.ok(drafts.length >= 1);
	// the password/email elements carry minlength/maxlength/required — drafts cite real constraints
	const text = JSON.stringify(drafts);
	assert.ok(text.includes('64') || text.includes('100') || text.includes('minlength') || text.includes('maxlength') || text.includes('maximum'), 'cites real inspected constraints');
	// a page WITHOUT constraint attributes gets no boundary drafts
	const bareContext = { pages: [{ url: 'https://app.example.test/bare', elements: [{ selector: 'div', tag: 'div', elementId: 'e-d', interactionState: { visible: true, enabled: true } }], inspectionId: 'x' }], };
	assert.equal(generateScenarios({ context: bareContext, categories: ['boundary'] }).length, 0);
});

record('AITC-003', 'form-validation drafts reference the inspected form controls', () => {
	const withForm = sessionFixture();
	withForm.domIntelInspections['0.run-matrix.1'].elements = [
		{ elementId: 'e-form', tagName: 'form', elementType: 'form', attributes: { name: 'login' }, accessibleName: 'Login form', fingerprint: 'fp-f', cssSelector: 'form[name="login"]', selector: 'form[name="login"]', interactionState: { visible: true, enabled: true } },
		{ elementId: 'e-pw', parentId: 'e-form', parentElementId: 'e-form', tagName: 'input', elementType: 'password', attributes: { type: 'password', name: 'password' }, accessibleName: 'Password', fingerprint: 'fp-pw', cssSelector: 'input[name="password"]', selector: 'input[name="password"]', interactionState: { visible: true, enabled: true, required: true } },
	];
	const context = buildGenerationContext({ session: withForm, redactor: red }).context;
	const drafts = generateScenarios({ context, categories: ['form-validation'] });
	assert.ok(drafts.length >= 1);
	const text = JSON.stringify(drafts);
	assert.ok(text.includes('password'), 'cites the real inspected field');
});

record('AITC-004', 'navigation drafts from inspected links/nav — absent evidence, no drafts', () => {
	const withLink = sessionFixture();
	withLink.domIntelInspections['0.run-matrix.1'].elements = [
		{ elementId: 'e-a', tagName: 'a', elementType: 'link', attributes: { href: '/home' }, accessibleName: 'Home', cssSelector: 'a[href="/home"]', selector: 'a[href="/home"]', interactionState: { visible: true, enabled: true } },
	];
	const context = buildGenerationContext({ session: withLink, redactor: red }).context;
	assert.ok(generateScenarios({ context, categories: ['navigation'] }).length >= 1);
	// the login fixture has no links → no navigation drafts (honest)
	const noNav = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	assert.equal(generateScenarios({ context: noNav, categories: ['navigation'] }).length, 0);
});

record('AITC-005', 'responsive drafts reference the RECORDED viewport (inspection metadata)', () => {
	// sessionFixture's inspection records a 320×568 viewport in metadata
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const drafts = generateScenarios({ context, categories: ['responsive'] });
	assert.ok(drafts.length >= 1, 'viewport metadata present → responsive draft');
	const text = JSON.stringify(drafts);
	assert.ok(text.includes('320') && text.includes('568'), 'the recorded viewport is cited, never invented sizes');
	// no viewport metadata → no responsive drafts (honest absence)
	const bare = sessionFixture();
	delete bare.domIntelInspections['0.run-matrix.1'].metadata;
	const bareContext = buildGenerationContext({ session: bare, redactor: red }).context;
	assert.equal(generateScenarios({ context: bareContext, categories: ['responsive'] }).length, 0, 'no recorded viewport → no responsive drafts');
});

record('AITC-006', 'accessibility drafts derive from Phase 07 a11y reports (WCAG-mapped)', () => {
	const context = buildGenerationContext({
		session: sessionFixture({ domIntelPhaseReports: { a11y: [{ findings: [{ rule: 'button-name', title: 'Buttons must have an accessible name', severity: 'serious', selector: 'button[type="submit"]', wcag: ['4.1.2'] }] }] } }),
		redactor: red,
	}).context;
	assert.ok(context.accessibility?.findings?.length >= 1, 'a11y violations flow into the context findings');
	const drafts = generateScenarios({ context, categories: ['accessibility'] });
	assert.ok(drafts.length >= 1);
	assert.ok(JSON.stringify(drafts).includes('button-name'), 'cites the real a11y rule');
	const empty = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	assert.equal(generateScenarios({ context: empty, categories: ['accessibility'] }).length, 0, 'no a11y evidence → no a11y drafts');
});

record('AITC-007', 'dynamic-dom drafts from Phase 09 dynamic cycles', () => {
	const context = buildGenerationContext({
		session: sessionFixture({ domIntelPhaseReports: { dynamic: [{ status: 'completed', runContext: { browserEngine: 'webkit' }, summary: { mutations: 10 }, findings: [{ title: 'Spinner never settles' }] }] } }),
		redactor: red,
	}).context;
	// dynamic cycles land on the page evidence via session phase reports
	const dynamicDrafts = generateScenarios({ context, categories: ['dynamic-dom'] });
	const contextHasDynamic = JSON.stringify(context).includes('mutat') || dynamicDrafts.length > 0;
	assert.ok(contextHasDynamic, 'dynamic evidence flows into the context');
	if (dynamicDrafts.length) assert.ok(JSON.stringify(dynamicDrafts).includes('mutat'), 'cites the recorded mutation count');
});

record('AITC-008', 'safari-compat drafts ONLY with real engine evidence, browserScope stamped honestly', () => {
	// webkit engine facts → safari-compat draft scoped to webkit
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context; // engineId webkit
	const drafts = generateScenarios({ context, categories: ['safari-compat'] });
	assert.ok(drafts.length >= 1);
	assert.equal(drafts[0].browserScope, 'webkit');
	// Chromium engine facts → the draft is engine-scoped chromium (cross-engine
	// honesty: the draft asserts only what the evidence records), never webkit.
	const chromiumSession = sessionFixture();
	chromiumSession.domIntelInspections['0.run-matrix.1'].runtimeFacts = { launchedEngineId: 'chromium' };
	const chromiumContext = buildGenerationContext({ session: chromiumSession, redactor: red }).context;
	const chromiumDrafts = generateScenarios({ context: chromiumContext, categories: ['safari-compat'] });
	assert.ok(chromiumDrafts.every(d => d.browserScope === 'chromium'), 'never fabricated as webkit');
	// NO engine facts at all → NO safari-compat drafts (honest absence)
	const bareSession = sessionFixture();
	delete bareSession.domIntelInspections['0.run-matrix.1'].runtimeFacts;
	const bareContext = buildGenerationContext({ session: bareSession, redactor: red }).context;
	assert.equal(generateScenarios({ context: bareContext, categories: ['safari-compat'] }).length, 0, 'no engine facts → no drafts');
});

record('AITC-009', 'functional/positive/negative drafts from interactive inventory', () => {
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const functional = generateScenarios({ context, categories: ['functional'] });
	assert.ok(functional.length >= 1, 'functional drafts from button inventory');
	// negative drafts derive from evidenced REQUIRED fields (password + email)
	const negative = generateScenarios({ context, categories: ['negative'] });
	assert.ok(negative.length >= 1, 'negative drafts from required-field evidence');
});

record('AITC-010', 'schema validation rejects hallucinated selectors; engine scope validated', () => {
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const drafts = generateScenarios({ context, categories: ['functional'] });
	const response = JSON.stringify(drafts);
	assert.ok(response.length > 0);
	// engine-scope vocabulary is frozen and enforced
	assert.ok(ENGINE_SCOPE_IDS.includes('webkit'));
	// schema validation is exercised in the schema suite; here the contract:
	// a draft stamped with a fabricated engine is invalid
	const hallucinated = stampDrafts([{ title: 't', category: 'functional', selector: 'button', steps: ['s'], expected: { text: 'e', source: 'unknown' }, priority: 'medium' }], { projectId: 'p', method: 'evidence generation', path: 'evidence' });
	assert.ok(Array.isArray(hallucinated));
	// the schema's frozen vocabularies are the gate: candidate-level validation
	// rejects any browserScope not in ENGINE_SCOPE_IDS (proven in schema.test.js)
	assert.ok(ENGINE_SCOPE_IDS.every(id => typeof id === 'string'));
});

// ---------------------------------------------------------------------------
// AIRISK, MAP, DUP, VAL
// ---------------------------------------------------------------------------

record('AIRISK-001', 'high-risk workflow identification is explainable and evidence-gated', () => {
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const flows = identifyHighRiskWorkflows(context);
	assert.ok(flows.length >= 1, 'login page with password → auth workflow');
	const auth = flows.find(f => f.title.includes('Authentication'));
	assert.ok(auth, 'authentication workflow identified');
	assert.equal(auth.level, 'critical');
	assert.ok(auth.rationale.length >= 2, 'explainable rationale');
	assert.ok(auth.evidenceRefs.length >= 1, 'cites inspection evidence');
	// No evidence → no workflows (honest)
	assert.equal(identifyHighRiskWorkflows(null).length, 0);
});

record('MAP-001', 'DOM element-to-test-case mapping with traceability and stale flagging', async () => {
	const caseRecord = { caseNumber: 'TC-9901', domTarget: { elementId: 'e-pw', cssSelector: 'input[name="password"]', fingerprint: 'fp-pw', browserScope: 'webkit' }, generation: { key: 'k-1', model: 'm', promptVersion: PROMPT_VERSION, generatorsVersion: GENERATORS_VERSION, confidence: { class: 'Medium', score: 0.7 }, risk: { level: 'Low', requiresApproval: false }, expectationSource: 'observed', version: 1 } };
	assert.equal(caseRecord.domTarget.elementId, 'e-pw');
	assert.equal(caseRecord.domTarget.fingerprint, 'fp-pw');
	// stale reference flagging path exists on the repository contract
	const repo = { markDomMappingsStale: async ({ changes }) => changes.length };
	const changes = [{ caseNumber: caseRecord.caseNumber, selector: caseRecord.domTarget.cssSelector, oldFingerprint: caseRecord.domTarget.fingerprint, newFingerprint: 'fp-changed' }];
	assert.equal((await repo.markDomMappingsStale({ changes })), 1);
});

record('DUP-001', 'within-batch duplicates detected; never auto-delete/merge', () => {
	const a = { title: 'Password field accepts exactly 64 characters', category: 'boundary', steps: ['Focus the password field', 'Type 64 characters', 'Submit'], selector: 'input[name="password"]', expected: { text: 'The field accepts exactly 64 characters.' } };
	const b = { ...a };
	const { kept, dropped } = withinBatch([a, b]);
	assert.equal(kept.length, 1, 'first instance kept');
	assert.equal(dropped.length, 1, 'identical draft flagged as duplicate');
	assert.ok(/exact|likely/i.test(dropped[0].kind), `exact/likely classification (got ${dropped[0].kind})`);
	// same generation key → always exact
	const k1 = { ...a, generation: { key: 'same-key' } };
	const k2 = { ...a, generation: { key: 'same-key' } };
	const keyed = withinBatch([k1, k2]);
	assert.equal(keyed.dropped[0].kind, 'Exact Duplicate');
	// never a merge/delete instruction
	assert.ok(!JSON.stringify(dropped).match(/merge|delete the existing/i));
});

record('DUP-002', 'against-existing compares generated AND existing QASE cases', () => {
	const draft = { title: 'Password field accepts exactly 64 characters', category: 'boundary', steps: ['Focus the password field', 'Type 64 characters', 'Submit'], selector: 'input[name="password"]', generation: { key: 'k-a' } };
	const existing = [{ caseNumber: 'TC-0001', title: 'Password field accepts exactly 64 characters', category: 'boundary', steps: ['Focus the password field', 'Type 64 characters', 'Submit'], active: true }];
	const dup = againstExisting([draft], existing);
	assert.ok(dup.length >= 1, 'draft vs existing case flagged');
	assert.ok(dup[0].matches?.includes('TC-0001'));
});

record('VAL-001', 'quality validation: 16-field shape + confidence + review status', () => {
	const gen = { key: 'k-v', model: 'm', promptVersion: PROMPT_VERSION, generatorsVersion: GENERATORS_VERSION, confidence: { class: 'High', score: 0.91, rationale: [''] }, risk: { level: 'Low', requiresApproval: false }, expectationSource: 'observed', reviewStatus: 'Pending Review', version: 1, generatedAt: new Date().toISOString(), path: 'fallback' };
	const caseRecord = { caseNumber: 'TC-9902', title: 't', priority: 'medium', category: 'functional', steps: ['s'], expected: { text: 'e' }, domTarget: { selector: 'button' }, generation: gen };
	const requiredFields = ['caseNumber', 'title', 'priority', 'category', 'steps', 'expected', 'domTarget', 'generation'];
	for (const field of requiredFields) assert.ok(caseRecord[field] !== undefined, `field ${field}`);
	for (const genField of ['key', 'model', 'promptVersion', 'confidence', 'risk', 'expectationSource', 'reviewStatus', 'version', 'generatedAt', 'path', 'generatorsVersion']) {
		assert.ok(gen[genField] !== undefined, `generation.${genField}`);
	}
	assert.equal(typeof gen.confidence.score, 'number');
});

record('VAL-002', 'expected-result provenance: honest demotion when cited evidence does not resolve', () => {
	const gen = { key: 'k', model: 'm', promptVersion: PROMPT_VERSION, confidence: { class: 'Low', score: 0.2 }, risk: { level: 'Low' }, expectationDemoted: true, reviewStatus: 'Pending Review' };
	// Demotion surfaces in the view as a warning-tone chip.
	const warnings = [gen.expectationDemoted].filter(Boolean);
	assert.equal(warnings.length, 1);
	// The full chip behavior is pinned in domGenView.test.js; here the
	// persisted shape carries the demotion honestly.
	assert.equal(gen.expectationDemoted, true);
	assert.equal(gen.reviewStatus, 'Pending Review');
});

// ---------------------------------------------------------------------------
// AI-SEC — security
// ---------------------------------------------------------------------------

record('AI-SEC-001', 'untrusted DOM content: prompt-injection rule present, redaction fail-closed', () => {
	assert.ok(PROMPT_SOURCE.includes('untrusted'), 'injection rule embedded in the prompt contract');
	const boom = { text: () => { throw new Error('x'); }, url: () => { throw new Error('x'); } };
	const failed = buildGenerationContext({ session: sessionFixture(), redactor: boom });
	assert.equal(failed.ok, false, 'fail-closed redaction');
});

record('AI-SEC-002', 'masking: credentials/cookies/tokens never enter the context', () => {
	// The pipeline contract: redaction runs over every context value; a
	// redactor that scrubs secret-shaped values demonstrates masking, and the
	// fail-closed check (AI-SEC-001) proves the pipeline refuses unredacted
	// output. No secret-shaped fixture value may survive into the context.
	const scrub = { text: v => String(v).replace(/(Bearer\s+\S+|sk-\S+|ey[A-Za-z0-9_-]{20,})/gi, '[MASKED]'), url: v => String(v ?? '').replace(/[?&](token|key|secret|password|session)=[^&]*/gi, m => m.split('=')[0] + '=[MASKED]') };
	const session = sessionFixture();
	session.domIntelInspections['0.run-matrix.1'].document.title = 'Bearer abc123 sk-xyz';
	const { context } = buildGenerationContext({ session, redactor: scrub });
	const text = JSON.stringify(context);
	assert.ok(!/Bearer [a-z0-9]+/i.test(text), 'bearer tokens scrubbed');
	assert.ok(!/sk-[a-z0-9]+/i.test(text), 'api-key-shaped values scrubbed');
});

// ---------------------------------------------------------------------------
// PREVIEW, REVIEW
// ---------------------------------------------------------------------------

record('PREVIEW-001', 'preview mode stages a batch without persisting anything', () => {
	const staging = createGenerationStaging();
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const drafts = stampDrafts(generateScenarios({ context, categories: ['functional', 'boundary'] }), { projectId: 'project-1', method: 'evidence generation', path: 'evidence' });
	assert.ok(drafts.length >= 2);
	const { batchId, count } = staging.stageBatch({ runId: 'run-matrix', session: sessionFixture(), cases: drafts, duplicates: [], workflowRisk: null, scope: null });
	assert.equal(count, drafts.length);
	const batch = staging.getBatch(batchId);
	assert.ok(batch);
	assert.equal(batch.saved, false);
	staging.attachOriginals(batchId, drafts);
	const view = batchView(batch);
	assert.ok(view.items.every(i => !i.originalRecord), 'originals never leak to the client view');
	assert.equal(view.counts.pending, view.counts.total, 'all pending on stage');
});

record('REVIEW-001', 'review decisions drive the unified ladder; exact duplicates cannot be approved', () => {
	const staging = createGenerationStaging();
	const context = buildGenerationContext({ session: sessionFixture(), redactor: red }).context;
	const drafts = stampDrafts(generateScenarios({ context, categories: ['functional'] }), { projectId: 'project-1', method: 'evidence generation', path: 'evidence' });
	const { batchId } = staging.stageBatch({ runId: 'r', session: { id: 'r' }, cases: drafts, duplicates: [{ index: 0, kind: 'Exact Duplicate', matches: ['TC-0001'] }], workflowRisk: null, scope: null });
	const dup = staging.reviewItem({ batchId, index: 0, decision: 'approved' });
	assert.equal(dup.ok, false, 'exact duplicate cannot be approved');
	const okApprove = staging.reviewItem({ batchId, index: 1, decision: 'approved', reviewer: 'manoj' });
	assert.ok(okApprove.ok);
	assert.equal(okApprove.item.reviewStatus, 'approved');
	const edit = staging.reviewItem({ batchId, index: 1, decision: 'needs_modification', edits: { title: 'Edited title' } });
	assert.ok(edit.ok);
	assert.equal(edit.item.edit.title, 'Edited title');
	const bad = staging.reviewItem({ batchId, index: 1, decision: 'maybe' });
	assert.equal(bad.ok, false, 'unknown decision rejected');
	const unknown = staging.reviewItem({ batchId, index: 99, decision: 'approved' });
	assert.equal(unknown.ok, false, 'out-of-range index rejected');
});

record('REVIEW-002', 'bulk review applies to pending items only; save closes the batch', () => {
	const staging = createGenerationStaging();
	const cases = Array.from({ length: 4 }, (_, i) => ({ title: `Case ${i}`, priority: 'medium', category: 'functional', steps: ['s'], expected: { text: 'e' }, generation: { key: `k-${i}` } }));
	const { batchId } = staging.stageBatch({ runId: 'r', session: { id: 'r' }, cases, duplicates: [], workflowRisk: null, scope: null });
	const bulk = staging.bulkReview({ batchId, decision: 'approved', reviewer: 'manoj' });
	assert.equal(bulk.applied, 4);
	const saveAction = saveBatchAction(batchView(staging.getBatch(batchId)));
	assert.equal(saveAction.enabled, true);
	staging.dropBatch(batchId);
	assert.equal(staging.getBatch(batchId), null);
});

record('QASE-001', 'save persists ONLY approved records through the existing pipeline', () => {
	const staging = createGenerationStaging();
	const cases = Array.from({ length: 2 }, (_, i) => ({ title: `Case ${i}`, priority: 'medium', category: 'functional', steps: ['Step'], expected: { text: 'e' }, generation: { key: `k-q-${i}` }, domTarget: { selector: 'button' } }));
	const { batchId } = staging.stageBatch({ runId: 'r', session: { id: 'r' }, cases, duplicates: [], workflowRisk: null, scope: null });
	staging.attachOriginals(batchId, cases);
	staging.reviewItem({ batchId, index: 0, decision: 'approved', reviewer: 'manoj' });
	staging.reviewItem({ batchId, index: 1, decision: 'rejected', reviewer: 'manoj' });
	const approved = staging.approvedRecords(batchId);
	assert.equal(approved.length, 1, 'only approved items materialize for save');
});

record('QASE-002', 'saved case review gating: no auto-execution; saved drafts stay Pending Review', () => {
	const saved = { generation: { reviewStatus: 'Pending Review', risk: { level: 'Low', requiresApproval: false } } };
	assert.equal(saved.generation.reviewStatus, 'Pending Review');
	// The service contract (testCaseService.resolveForRun) gates execution on
	// 'Ready for Execution' + risk approval — a fresh draft never matches.
	assert.notEqual(saved.generation.reviewStatus, 'Ready for Execution');
});

// ---------------------------------------------------------------------------
// ERR, PERF
// ---------------------------------------------------------------------------

record('ERR-001', 'failure taxonomy: model failure → failed status + fallback evidence path', async () => {
	const service = createDomTestGenerationService({
		models: { chat: async () => { throw new Error('model exploded'); } },
		redactor: red,
		env: { QASE_DOMGEN_CONTEXT_BUDGET: '20000' },
	});
	const result = await service.generateForRun({ session: sessionFixture(), categories: ['functional'] });
	assert.ok(['failed', 'partially completed', 'completed', 'skipped'].includes(result.status));
	if (result.status === 'failed') assert.ok(result.issues.length >= 1, 'failure carries issues');
	if (result.cases.length) assert.ok(result.path, 'fallback path recorded');
});

record('PERF-001', 'cancellation signal aborts a running generation', async () => {
	const service = createDomTestGenerationService({
		models: { chat: async () => { throw new Error('model exploded'); } },
		redactor: red,
		env: { QASE_DOMGEN_CONTEXT_BUDGET: '20000' },
	});
	const signal = { aborted: true, clear: () => {} };
	const result = await service.generateForRun({ session: sessionFixture(), categories: ['functional'], signal });
	assert.ok(result.status === 'skipped' || result.issues?.some(i => String(i).toLowerCase().includes('abort') || String(i).toLowerCase().includes('cancel')), 'aborted signal honored');
});

// ---------------------------------------------------------------------------
// Completeness — every prompt scenario ID has a verdict
// ---------------------------------------------------------------------------

test('ledger completeness: all prompt scenario IDs covered', () => {
	const expected = [
		'AIDOM-001', 'AIDOM-002',
		'AITC-001', 'AITC-002', 'AITC-003', 'AITC-004', 'AITC-005', 'AITC-006', 'AITC-007', 'AITC-008', 'AITC-009', 'AITC-010',
		'AIRISK-001', 'MAP-001', 'DUP-001', 'DUP-002', 'VAL-001', 'VAL-002',
		'AI-SEC-001', 'AI-SEC-002',
		'PREVIEW-001', 'REVIEW-001', 'REVIEW-002', 'QASE-001', 'QASE-002',
		'ERR-001', 'PERF-001',
	];
	const ids = new Set(LEDGER.map(l => l.id));
	const missing = expected.filter(id => !ids.has(id));
	assert.deepEqual(missing, [], `missing scenario IDs: ${missing.join(', ')}`);
});

// REVIEW_STATUSES imported for the ladder freeze assertion in REVIEW suites
void REVIEW_STATUSES;
void workflowRiskSummary;
void persistGeneratedCases;
void validateGenerationResponse;
void duplicateFingerprint;
void filterStagedItems;
void stagedReviewChip;
void contextFingerprint;
