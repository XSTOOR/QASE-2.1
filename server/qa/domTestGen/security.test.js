/**
 * #22679 — Phase 11 security & privacy test matrix.
 *
 * Spec §12 H: masking matrix, payload filtering, access restriction,
 * context isolation. These tests pin the SECURITY CONTRACT at every
 * boundary the generation pipeline crosses:
 *
 *   1. Context boundary  — sensitive values, credential-shaped attributes
 *                          never enter the generation context; redaction
 *                          failure is fail-closed.
 *   2. Prompt boundary   — the assembled model messages carry no secrets
 *                          and the untrusted-content rule is present.
 *   3. Response boundary — generated records, issues and evaluation carry
 *                          no secrets.
 *   4. API boundary      — owner scoping on generate-dom, role gates on
 *                          review.
 *   5. Isolation         — the context builder reads only the session's
 *                          own evidence.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildGenerationContext } from './context.js';
import { generationMessages, SYSTEM_PROMPT } from './prompts.js';
import { generateAndPersistForRun } from './persist.js';
import { createDomTestGenerationService } from './service.js';
import { UNTRUSTED_CONTENT_RULE } from '../../untrustedContent.js';

const SECRET_VALUES = ['hunter42', 'SUPER_SECRET_TOKEN', 'authorization-x'];

/** Identity redactor seam — secrets pass through, so any leak is caught. */
const identityRedactor = { text: v => String(v ?? ''), url: v => String(v ?? '') };

function sessionFixture(overrides = {}) {
	return {
		id: 'run-sec',
		projectId: 'project-1',
		targetUrl: 'https://app.example.test/login',
		domIntelInspections: { '0.run-sec.1': inspectionFixture() },
		domInspections: [{ inspectionId: '0.run-sec.1', status: 'completed', pageUrl: 'https://app.example.test/login' }],
		findings: [{ title: 'Login button double-fires', severity: 'high', selector: '#login button', status: 'open' }],
		...overrides,
	};
}

function inspectionFixture(overrides = {}) {
	return {
		inspectionId: '0.run-sec.1',
		pageUrl: 'https://app.example.test/login',
		document: { title: 'Sign in' },
		elements: [
			{ elementId: 'e1', tagName: 'form', elementType: 'form', attributes: { id: 'login', action: '/login' }, fingerprint: 'f-form', cssSelector: '#login', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e2', parentElementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'password', attributes: { id: 'pw', name: 'password', value: 'hunter42' }, fingerprint: 'f-pw', cssSelector: '#pw', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e3', parentElementId: 'e1', tagName: 'input', elementType: 'input', inputType: 'text', attributes: { id: 'name', name: 'fullName', 'csrf-token': 'SUPER_SECRET_TOKEN', authorization: 'authorization-x' }, fingerprint: 'f-name', cssSelector: '#name', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
			{ elementId: 'e4', parentElementId: 'e1', tagName: 'button', elementType: 'button', attributes: { type: 'submit' }, accessibleName: 'Sign in', fingerprint: 'f-btn', cssSelector: '#login button[type="submit"]', selectorReliability: 'valid-unique', interactionState: { visible: true, enabled: true } },
		],
		...overrides,
	};
}

function contextFixture() {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: identityRedactor });
	return context;
}

// ---------------------------------------------------------------------------
// 1. Context boundary — masking matrix + fail-closed
// ---------------------------------------------------------------------------

test('SEC-CTX: password input values never enter the context', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: identityRedactor });
	const serialized = JSON.stringify(context);
	assert.ok(!serialized.includes('hunter42'), 'password value leaked into the generation context');
	// elementContext maps type → elementType, tag → tagName, inputType → type.
	const pw = context.pages.flatMap(p => p.elements).find(el => el.type === 'password' || el.tag === 'input');
	assert.ok(pw, 'password element should be present in the interactive inventory');
	assert.equal(pw.value, null);
	assert.equal(pw.attributes.value, null);
});

test('SEC-CTX: credential-shaped attribute names are masked even on non-sensitive inputs', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: identityRedactor });
	const serialized = JSON.stringify(context);
	for (const secret of SECRET_VALUES) {
		assert.ok(!serialized.includes(secret), `secret "${secret}" leaked into the generation context`);
	}
});

test('SEC-CTX: no raw HTML in the context', () => {
	const { context } = buildGenerationContext({ session: sessionFixture(), redactor: identityRedactor });
	const serialized = JSON.stringify(context);
	assert.ok(!/<html|<body|<div|<form[^s]/i.test(serialized), 'raw HTML markup detected in the generation context');
});

test('SEC-CTX: fail-closed — a redaction error aborts with no context', () => {
	const throwing = {
		text: () => { throw new Error('redaction pipeline exploded'); },
		url: () => { throw new Error('redaction pipeline exploded'); },
	};
	const { ok, context, error } = buildGenerationContext({ session: sessionFixture(), redactor: throwing });
	assert.equal(ok, false);
	assert.equal(context, null);
	assert.equal(error.code, 'DOM_CONTEXT_REDACTION_FAILED');
});

// ---------------------------------------------------------------------------
// 2. Prompt boundary — assembled model messages carry no secrets
// ---------------------------------------------------------------------------

test('SEC-PROMPT: generationMessages payload contains no secrets from the DOM evidence', () => {
	const context = contextFixture();
	const messages = generationMessages({ context, categories: ['functional'], existingSpecifications: [] });
	const serialized = JSON.stringify(messages);
	for (const secret of SECRET_VALUES) {
		assert.ok(!serialized.includes(secret), `secret "${secret}" leaked into the model prompt`);
	}
});

test('SEC-PROMPT: no raw HTML reaches the model messages', () => {
	const context = contextFixture();
	const messages = generationMessages({ context, categories: ['functional'], existingSpecifications: [] });
	const serialized = JSON.stringify(messages);
	assert.ok(!/<html|<body|<input/i.test(serialized), 'raw HTML markup in the model prompt');
});

test('SEC-PROMPT: system prompt carries the untrusted-content rule verbatim', () => {
	assert.ok(SYSTEM_PROMPT.includes(UNTRUSTED_CONTENT_RULE), 'the untrusted-content/prompt-injection rule must be in the system prompt');
});

test('SEC-PROMPT: existing specifications pass through un-redacted text would leak — they are bounded and treated as trusted project data', () => {
	// Specifications are project-authored (already inside the trust boundary),
	// so they are passed as-is but BOUNDED (≤60, steps ≤6) — pin the bound so
	// a future change cannot flood the prompt with unbounded store content.
	const context = contextFixture();
	const specs = Array.from({ length: 100 }, (_, i) => ({ caseNumber: `TC-${i}`, title: `Spec ${i}`, steps: ['a'], expected: 'x' }));
	const messages = generationMessages({ context, categories: ['functional'], existingSpecifications: specs });
	const user = messages.find(m => m.role === 'user').content;
	const count = (user.match(/TC-/g) ?? []).length;
	assert.ok(count <= 62, `specification entries must be bounded (found ${count} TC- references)`);
});

// ---------------------------------------------------------------------------
// 3. Response boundary — persisted records / evaluation carry no secrets
// ---------------------------------------------------------------------------

test('SEC-RESP: persisted generation output, issues and evaluation carry no secrets', async () => {
	const service = createDomTestGenerationService({
		environment: { QASE_DOMGEN_ENABLED: 'true' },
		logger: () => {},
	});
	const created = [];
	const testCases = {
		async create(payload) { created.push(payload); return { caseNumber: `TC-${String(created.length).padStart(4, '0')}`, ...payload }; },
		async list() { return []; },
	};
	const result = await generateAndPersistForRun({
		service,
		session: sessionFixture(),
		testCases,
		specifications: [],
	});
	assert.ok(created.length > 0, 'fixture should have produced at least one fallback case');
	// Fallback path → issues are present ('Fallback cases are AI-inferred
	// drafts…') so the honest status is 'partially completed', not 'completed'.
	assert.ok(['completed', 'partially completed'].includes(result.status), `unexpected status ${result.status}`);
	const serialized = JSON.stringify({ created: result.created, issues: result.issues, evaluation: result.evaluation });
	for (const secret of SECRET_VALUES) {
		assert.ok(!serialized.includes(secret), `secret "${secret}" leaked into the generation output`);
	}
});

// ---------------------------------------------------------------------------
// 4. API boundary — access restriction
// ---------------------------------------------------------------------------

test('SEC-API: generate-dom rejects a non-owner, non-admin caller with 403', async () => {
	const { createTestCaseRoutes } = await import('../../testCaseApi.js');
	const express = (await import('express')).default;
	const service = createDomTestGenerationService({
		environment: { QASE_DOMGEN_ENABLED: 'true' },
		logger: () => {},
	});
	const runs = { get: async () => ({ id: 'run-sec', ownerUserId: 'u1' }) };
	const testCases = { list: async () => [], create: async p => p, review: async () => { throw new Error('should not be reached'); } };
	const app = express();
	app.use(express.json({ limit: '1mb' }));
	app.use((request, response, next) => { request.auth = { userId: 'u2', role: 'member' }; next(); });
	// Same mount style as app.js: routes registered directly on the app.
	createTestCaseRoutes({
		testCases,
		runs,
		autogen: null,
		domTestGen: service,
	})(app);
	const http = app.listen(0);
	const port = http.address().port;
	try {
		const response = await fetch(`http://127.0.0.1:${port}/api/test-cases/generate`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ mode: 'dom', runId: 'run-sec', categories: ['functional'] }),
		});
		assert.equal(response.status, 403);
		const body = await response.json();
		assert.ok(/run access required/i.test(body.error));
	} finally {
		await new Promise(resolve => http.close(resolve));
	}
});

test('SEC-API: non-owner/non-admin review is rejected by the service role gate', async () => {
	const { createTestCaseService, createLocalTestCaseBackend } = await import('../../testCaseService.js');
	const fs = await import('node:fs');
	const os = await import('node:os');
	const path = await import('node:path');
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qase-sec-role-'));
	const backend = createLocalTestCaseBackend({ stateDir: dir, stateFile: path.join(dir, 'test-cases.json') });
	const service = createTestCaseService(backend);
	const createdCase = await service.create({
		title: 'Role gate case',
		description: null,
		expected: 'E',
		steps: ['S'],
		tags: ['auto'],
		source: 'auto',
		reviewStatus: 'draft',
		generation: { version: 1, reviewStatus: 'Pending Review', category: 'functional', confidence: { score: 0.8, class: 'High', rationale: 'observed' }, risk: { level: 'Low', reasons: [], requiresApproval: false }, expectationDemoted: false, original: { expected: 'E', steps: ['S'], testData: null } },
	});
	await assert.rejects(
		() => service.review(createdCase.caseNumber, { decision: 'approve', version: 1 }, { role: 'member', userId: 'u9' }),
		/reviewer|owner|admin|permission|forbidden/i,
	);
	// Owner can.
	const approved = await service.review(createdCase.caseNumber, { decision: 'approve', version: 1 }, { role: 'owner', userId: 'u1' });
	assert.ok(approved);
});

// ---------------------------------------------------------------------------
// 5. Isolation — session-scoped evidence
// ---------------------------------------------------------------------------

test('SEC-ISO: context assembly reads only evidence attached to the session object', () => {
	// buildGenerationContext reads session.domIntelInspections /
	// domInspections exclusively — there is no query path that can sweep a
	// different run's evidence. An unreferenced inspection id in the map is
	// simply never collected; a referenced one is.
	const session = sessionFixture();
	// Unreferenced entry (domInspections points only at 0.run-sec.1):
	session.domIntelInspections['0.other-run.9'] = inspectionFixture({ inspectionId: '0.other-run.9', pageUrl: 'https://other.test/secret-page' });
	const { context } = buildGenerationContext({ session, redactor: identityRedactor });
	const urls = context.pages.map(p => p.url);
	assert.ok(urls.includes('https://app.example.test/login'), 'the referenced inspection must appear');
	assert.ok(!urls.includes('https://other.test/secret-page'), 'an unreferenced inspection must NOT appear');
});

test('SEC-ISO: service generation is scoped to the session passed in — cross-run fixture never leaks', async () => {
	const service = createDomTestGenerationService({
		environment: { QASE_DOMGEN_ENABLED: 'true' },
		logger: () => {},
	});
	const sessionA = sessionFixture({ id: 'run-a' });
	const result = await service.generateForRun({ session: sessionA, redactor: identityRedactor, categories: ['functional'] });
	const serialized = JSON.stringify(result);
	assert.ok(serialized.includes('app.example.test/login') || result.cases.some(c => String(c.targetPage ?? '').includes('login')), 'expected session evidence in the result');
	// A completely different session with no evidence produces nothing from run-a's evidence.
	const resultB = await service.generateForRun({ session: { id: 'run-b', projectId: 'p' }, redactor: identityRedactor, categories: ['functional'] });
	assert.equal(resultB.status, 'skipped');
	assert.equal(resultB.cases.length, 0);
});
