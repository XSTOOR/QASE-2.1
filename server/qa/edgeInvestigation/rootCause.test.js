import { test } from 'node:test';
import assert from 'node:assert/strict';

import { analyzeRootCause, analyzeInvestigations } from './rootCause.js';
import { ROOT_CAUSE_CATEGORIES } from './vocabularies.js';
import { createInvestigationStore } from './investigationStore.js';
import { runFailureAudit } from './auditRunner.js';

const F01 = {
	id: 'INV-F01',
	sourceKey: 'orchestration-contract-probe',
	failureDescription: 'F-01 orchestration module-selection contract mismatch (live-probed)',
	failureCategory: 'data-contract-mismatch',
	affectedPhase: 'orchestration',
	affectedModule: 'EDGE-01',
	expectedResult: 'requested modules constrain the plan',
	actualResult: 'all enabled modules planned',
	errorMessage: 'edgeExecutionController.create destructures moduleIds; callers pass modules',
	relatedLogRefs: ['probe-evidence-1', 'probe-evidence-2'],
};

test('rca: F-01 classifies to Orchestration with confirmed confidence', () => {
	const r = analyzeRootCause(F01);
	assert.equal(r.rootCauseCategory, 'Orchestration');
	assert.equal(r.rootCauseConfidence, 'confirmed');
	assert.ok(r.rootCause.includes('CONFIRMED root cause: Orchestration'));
	// First deviation point cites expected/actual/error
	assert.match(r.evidence.firstDeviation.description, /requested modules constrain/);
	assert.match(r.evidence.firstDeviation.description, /all enabled modules planned/);
	assert.ok(r.evidence.facts.length >= 1);
	assert.equal(r.advisory, true);
});

test('rca: symptom text alone (no cause evidence) never confirms', () => {
	const symptomOnly = {
		id: 'INV-S',
		sourceKey: 'edge-orchestration-modules',
		failureDescription: 'EDGE-07 reported Not Supported during smoke run', // SYMPTOM
		failureCategory: 'module-not-supported',
		affectedPhase: 'edge-dom-07',
		// no errorMessage, no expected/actual, no logs
	};
	const r = analyzeRootCause(symptomOnly);
	// The description mentions no technical signature → may match loosely on
	// 'Not Supported' but confidence MUST stay weak.
	assert.ok(['suspected', 'unknown'].includes(r.rootCauseConfidence), `got ${r.rootCauseConfidence}`);
	if (r.rootCauseConfidence === 'unknown') assert.equal(r.rootCauseCategory, null);
});

test('rca: empty evidence → Unknown (null category), never a fabricated cause', () => {
	const r = analyzeRootCause({
		id: 'INV-E', sourceKey: 'x', failureDescription: 'widget failed', failureCategory: 'module-failure', affectedPhase: 'p',
	});
	// 'widget failed' matches no rule → unknown
	assert.ok(r.rootCauseCategory === null || r.rootCauseConfidence === 'suspected');
	if (r.rootCauseCategory === null) {
		assert.match(r.rootCause, /No root cause could be determined/);
	}
});

test('rca: category rules map real signatures (connection, CDP, session, shadow, iframe, css, a11y, db, env)', () => {
	const cases = [
		[{ errorMessage: 'browser launch failed: ECONNREFUSED 127.0.0.1:9222', failureDescription: 'cannot connect', failureCategory: 'browser-connection-failure' }, 'Browser Connection'],
		[{ errorMessage: 'CDP command Network.getResponseBody not supported in this Edge version', failureDescription: 'cdp failure', failureCategory: 'cdp-failure' }, 'CDP Compatibility'],
		[{ errorMessage: 'session already active for run; context closed', failureDescription: 'conflict', failureCategory: 'execution-failure' }, 'Session Management'],
		[{ errorMessage: 'shadow root closed; traversal returned no nodes', failureDescription: 'shadow dom', failureCategory: 'module-failure' }, 'Shadow DOM'],
		[{ errorMessage: 'iframe cross-origin contentDocument blocked', failureDescription: 'iframe', failureCategory: 'module-failure' }, 'Iframe Handling'],
		[{ errorMessage: 'css parse failed: overflow clipped flex', failureDescription: 'css issue', failureCategory: 'module-failure' }, 'CSS and Layout'],
		[{ errorMessage: 'missing accessible name and aria-label', failureDescription: 'a11y', failureCategory: 'module-failure' }, 'Accessibility'],
		[{ errorMessage: 'relation edge_investigations does not exist; migration failed', failureDescription: 'db', failureCategory: 'schema-drift', sourceKey: 'db-errors' }, 'Database'],
		[{ errorMessage: 'QASE_EDGE_ENABLED gate not set; binary not installed', failureDescription: 'env', failureCategory: 'environment' }, 'Environment'],
	];
	for (const [record, expected] of cases) {
		const r = analyzeRootCause({ id: 'INV-C', sourceKey: 'test', failureDescription: record.failureDescription, failureCategory: record.failureCategory, affectedPhase: 'p', errorMessage: record.errorMessage });
		assert.equal(r.rootCauseCategory, expected, `${record.errorMessage} → ${expected}`);
	}
});

test('rca: reproducing revalidation strengthens confidence one level, never two', () => {
	const base = {
		id: 'INV-R', sourceKey: 's', failureDescription: 'css overflow clipped flex box', failureCategory: 'module-failure', affectedPhase: 'p',
		errorMessage: 'css layout failure: overflow clipped',
		// only ONE corroborating fact (errorMessage) → probable
	};
	const weak = { ...base, revalidations: [] };
	const r0 = analyzeRootCause(weak);
	assert.equal(r0.rootCauseConfidence, 'probable');
	const r1 = analyzeRootCause({ ...base, revalidations: [{ status: 'Failed' }, { status: 'Passed' }] });
	assert.equal(r1.rootCauseConfidence, 'confirmed');
	// suspected + reproduction → probable
	const sigOnly = { id: 'INV-S2', sourceKey: 's', failureDescription: 'iframe cross-origin blocked', failureCategory: 'module-failure', affectedPhase: 'p' };
	const r2 = analyzeRootCause({ ...sigOnly, revalidations: [{ status: 'Failed' }] });
	assert.equal(r2.rootCauseConfidence, 'probable');
});

test('rca: suspected when signature matches but no direct facts', () => {
	const r = analyzeRootCause({
		id: 'INV-W', sourceKey: 's', failureDescription: 'network request failed 404 CORS blocked', failureCategory: 'module-failure', affectedPhase: 'p',
	});
	assert.equal(r.rootCauseCategory, 'Network Monitoring');
	assert.equal(r.rootCauseConfidence, 'suspected');
	assert.match(r.rootCause, /SUSPECTED/);
});

test('rca: every non-null category is from the frozen vocabulary', () => {
	const samples = [F01, { id: '1', sourceKey: 's', failureDescription: 'css overflow', failureCategory: 'x', affectedPhase: 'p' }, { id: '2', sourceKey: 's', failureDescription: 'nothing here', failureCategory: 'x', affectedPhase: 'p' }];
	for (const s of samples) {
		const r = analyzeRootCause(s);
		if (r.rootCauseCategory !== null) assert.ok(ROOT_CAUSE_CATEGORIES.includes(r.rootCauseCategory));
		assert.ok(ROOT_CAUSE_CATEGORIES.includes(r.rootCauseCategory) || r.rootCauseCategory === null);
	}
});

test('rca: batch analysis produces by-category counts and advisory patches', () => {
	const batch = analyzeInvestigations([
		F01,
		{ id: 'INV-2', sourceKey: 's', failureDescription: 'css overflow clipped', failureCategory: 'm', affectedPhase: 'p', errorMessage: 'css layout failure' },
		{ id: 'INV-3', sourceKey: 's', failureDescription: 'nothing matchable at all here', failureCategory: 'm', affectedPhase: 'p' },
	]);
	assert.equal(batch.analyzed, 3);
	assert.ok(batch.byCategory.Orchestration === 1);
	assert.equal(batch.patches.length, 3);
	assert.ok(batch.patches.every(p => p.investigationId));
	// Patch with unknown category carries null — never a fake category
	const unknownPatch = batch.patches.find(p => p.rootCauseConfidence === 'unknown');
	if (unknownPatch) assert.equal(unknownPatch.rootCauseCategory, null);
});

test('rca: end-to-end — audit record → investigation → analysis patch → store persists it', async () => {
	// The C1 audit now reports F-01 as FIXED on this tree (C4 #25049), so the
	// pipeline test seeds the HISTORICAL F-01 record shape directly — the
	// same fields the C1 probe produced when the defect was live.
	const auditRecords = [{
		sourceKey: 'orchestration-contract-probe', sourceKind: 'execution', occurredAt: new Date().toISOString(),
		phaseOrModule: 'orchestration', category: 'data-contract-mismatch',
		description: 'F-01 orchestration module-selection contract mismatch (live-probed)',
		expected: 'requested modules constrain the plan', actual: 'all enabled modules planned',
		errorMessage: 'edgeExecutionController.create destructures moduleIds; callers pass modules',
		impact: 'selective mode plans all modules', evidenceRefs: ['probe-evidence-1'], raw: { probe: 'orchestration-contract' },
		fingerprint: 'f01-orchestration-contract',
	}];
	// The live audit must agree F-01 is fixed on this tree.
	const audit = runFailureAudit({ workspacePath: '/workspace', write: false });
	assert.ok(/FIXED/.test(audit.markdown), 'audit markdown records the F-01 fixed state');
	// 2. Store creates the investigation from it
	const { mkdtempSync, rmSync } = await import('node:fs');
	const { tmpdir } = await import('node:os');
	const { join } = await import('node:path');
	const dir = mkdtempSync(join(tmpdir(), 'rca-e2e-'));
	const store = createInvestigationStore({ localPath: join(dir, 'inv.json') });
	try {
		const { created } = await store.createFromAudit(auditRecords);
		const inv = created[0];
		assert.ok(inv);
		// 3. Root-cause analysis on the STORE record (not the raw audit row)
		const r = analyzeRootCause(inv);
		assert.equal(r.rootCauseCategory, 'Orchestration');
		assert.equal(r.rootCauseConfidence, 'confirmed');
		// 4. Persist via updateAnalysis — the advisory patch becomes the record's analysis
		const updated = await store.updateAnalysis(inv.id, {
			rootCause: r.rootCause,
			rootCauseCategory: r.rootCauseCategory,
			rootCauseConfidence: r.rootCauseConfidence,
		}, { actor: 'root-cause-engine' });
		assert.equal(updated.rootCauseCategory, 'Orchestration');
		assert.equal(updated.status, 'New', 'status never touched by the analysis engine');
		// 5. The store rejects fabricating via updateAnalysis of status
		await assert.rejects(() => store.updateAnalysis(inv.id, { status: 'Resolved' }), /InvestigationValidationError/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('rca: AI-style hints are NOT an input path — analysis is deterministic only', () => {
	// The engine has no aiHint parameter; ensure calling with extra props
	// cannot smuggle a fabricated cause.
	const r = analyzeRootCause({ ...F01, aiHint: { text: 'Definitely External Service', source: 'ai' } });
	assert.equal(r.rootCauseCategory, 'Orchestration', 'deterministic rules win over any AI-supplied field');
});

test('rca: statement includes reproduction note when a Failed revalidation exists', () => {
	const r = analyzeRootCause({ ...F01, revalidations: [{ status: 'Failed' }] });
	assert.match(r.rootCause, /reproduced in a recorded revalidation/);
});

test('rca regression: symptom keyword + unrelated evidence fields never confirm (domain corroboration)', () => {
	// Reviewer WARN 1: description mentions "iframe", but the technical
	// evidence (error, expected/actual) has NOTHING to do with iframes.
	const r = analyzeRootCause({
		id: 'INV-K', sourceKey: 'edge-orchestration-modules',
		failureDescription: 'iframe area of dashboard renders wrong', // symptom keyword
		failureCategory: 'module-failure', affectedPhase: 'edge-dom-04',
		errorMessage: 'widget failed to render', // generic — no iframe signature
		expectedResult: 'widget renders', actualResult: 'widget missing',
		relatedLogRefs: ['log-a', 'log-b'],
	});
	assert.ok(['suspected', 'probable'].includes(r.rootCauseConfidence), `must NOT be confirmed, got ${r.rootCauseConfidence}`);
	if (r.rootCauseConfidence === 'probable') {
		// probable is allowed only from non-domain circumstantial support
		assert.ok(r.evidence.corroboratingFactCount >= 2);
	}
});

test('rca regression: Inconclusive revalidation is NOT a reproduction (vocabulary rule)', () => {
	// Reviewer WARN 2: only 'Failed' strengthens confidence.
	const base = {
		id: 'INV-I', sourceKey: 's', failureDescription: 'iframe cross-origin blocked',
		failureCategory: 'module-failure', affectedPhase: 'p',
	};
	const without = analyzeRootCause(base);
	const withInconclusive = analyzeRootCause({ ...base, revalidations: [{ status: 'Inconclusive' }, { status: 'Inconclusive' }] });
	assert.equal(withInconclusive.rootCauseConfidence, without.rootCauseConfidence, 'Inconclusive must not lift confidence');
	const withFailed = analyzeRootCause({ ...base, revalidations: [{ status: 'Failed' }] });
	assert.notEqual(withFailed.rootCauseConfidence, without.rootCauseConfidence, 'Failed DOES lift confidence');
});

test('rca regression: domain-matched evidence confirms (errorMessage carries the rule signature)', () => {
	const r = analyzeRootCause({
		id: 'INV-D', sourceKey: 's',
		failureDescription: 'iframe rendering issue',
		failureCategory: 'module-failure', affectedPhase: 'p',
		errorMessage: 'iframe cross-origin contentDocument blocked by policy',
		stackTrace: 'at traverseFrames (domInspection.js:88) contentDocument blocked',
	});
	assert.equal(r.rootCauseCategory, 'Iframe Handling');
	assert.equal(r.rootCauseConfidence, 'confirmed');
});
