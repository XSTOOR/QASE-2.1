'use strict';
/**
 * Phase 09 completion (#24914): unit fixtures for the Edge Dynamic DOM
 * evidence path — the reattachment of a stored artifact id to a published
 * finding, via `details.evidenceRef` on cycle-report classifications.
 *
 * Path under test (all in-process, no browser):
 *
 *   route.cycleReport.findings (classifications)
 *     → bugDetection.js Phase 09 collector (edgeDynamic cycles)
 *     → toCandidateInput (classify.js) resolves artifactId from
 *       details.artifactId ?? details.evidenceRef
 *     → published session.findings row carries top-level artifactId
 *
 * This is the regression guard for the P4-round-1 class of failure
 * ("finding exists, screenshot unrecoverable").
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { toCandidateInput } from '../dynamic/classify.js';

/** A cycle-report classification in the shape the dynamic engine emits
 *  (server/dynamic/classify.js record + engine-attached evidenceRef). */
function classification(overrides = {}) {
	return {
		finding: true,
		dynamicClass: 'CSS Animation Failure',
		severity: 'High',
		priority: 'high',
		reason: 'animation never reaches final state',
		summary: 'Animation failure on /stuck-loading',
		classificationTs: Date.now(),
		details: {
			title: 'Stuck loading indicator',
			defectKind: 'stuck-loading',
			pageUrl: 'http://127.0.0.1:8899/stuck-loading',
			selector: 'div#spinner',
			selectorPrevious: 'div#spinner',
			selectorCurrent: 'div#spinner',
			expected: 'indicator resolves within the configured timeout',
			actual: 'indicator persisted past the timeout',
			runId: 'run-24914',
			...overrides.details,
		},
		...overrides,
	};
}

test('#24914 evidence path: evidenceRef reattaches as the finding artifactId', () => {
	const c = classification({ details: { evidenceRef: 'ART-24914-A' } });
	const candidate = toCandidateInput(c);
	assert.ok(candidate, 'finding classification must produce a candidate');
	assert.equal(candidate.artifactId, 'ART-24914-A', 'evidenceRef must reattach as top-level artifactId');
});

test('#24914 evidence path: explicit details.artifactId wins over evidenceRef', () => {
	const c = classification({ details: { artifactId: 'ART-DIRECT', evidenceRef: 'ART-REF' } });
	const candidate = toCandidateInput(c);
	assert.equal(candidate.artifactId, 'ART-DIRECT', 'direct artifactId spelling takes precedence');
});

test('#24914 evidence path: artifactId is null (never invented) when no evidence was stored', () => {
	const c = classification();
	const candidate = toCandidateInput(c);
	assert.ok(candidate);
	assert.equal(candidate.artifactId, null, 'no fabricated artifact id when no screenshot exists');
});

test('#24914 evidence path: empty-string evidenceRef does NOT fabricate an id', () => {
	// engine.js writes `?? null` so the empty string should not occur, but a
	// downstream consumer could still hand one over — the resolution must
	// stay honest rather than publishing an unusable id.
	const c = classification({ details: { evidenceRef: '' } });
	const candidate = toCandidateInput(c);
	assert.ok(candidate);
	assert.notEqual(candidate.artifactId, '', 'empty evidenceRef must not become an empty artifactId');
});

test('#24914 evidence path: non-finding classifications produce no candidate (no orphan evidence)', () => {
	const c = classification({ finding: false, details: { evidenceRef: 'ART-NOFIND' } });
	assert.equal(toCandidateInput(c), null, 'expected/observational classifications publish nothing');
});

test('#24914 evidence path: bugDetection Phase 09 collector flattens cycle findings with evidence intact', async () => {
	// Import lazily so the module graph stays local to this test.
	const { phaseOutputsFromSession } = await import('../domIntelligence/bugDetection.js');
	const session = {
		domIntelPhaseReports: {
			edgeDynamic: [{
				subcategories: [{
					routes: [{
						cycleReport: {
							findings: [
								classification({ details: { evidenceRef: 'ART-CYC-1' } }),
								classification({ finding: false, details: { evidenceRef: 'ART-CYC-NO' } }),
							],
						},
					}],
				}],
			}],
		},
	};
	const outputs = phaseOutputsFromSession({ session, reports: session.domIntelPhaseReports });
	const edgeOutput = outputs.find(output => output.source === 'edge-dynamic-engine');
	assert.ok(edgeOutput, 'edge-dynamic cycles must produce a Phase 09 output channel');
	// The collector flattens every classification in the cycle reports;
	// the finding:false ones never become candidates downstream.
	assert.equal(edgeOutput.findings.length, 2, 'all cycle classifications are collected (filtering happens at candidate conversion)');
	// The published row keeps the artifact link the panel uses to render
	// the screenshot: candidate -> finding.artifactId (bugDetection.js
	// copies finding.artifactId verbatim into the published row).
	const candidate = toCandidateInput(edgeOutput.findings[0]);
	assert.equal(candidate.artifactId, 'ART-CYC-1', 'cycle-level evidenceRef survives collection');
	assert.equal(toCandidateInput(edgeOutput.findings[1]), null, 'expected/observational classification stays a non-candidate');
	// And a session with no edgeDynamic channel is untouched.
	const untouched = phaseOutputsFromSession({ session: {}, reports: {} });
	assert.equal(untouched.some(output => output.source === 'edge-dynamic-engine'), false);
});
