import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	captureSafariFindingScreenshot,
	buildSafariEvidenceManifest,
	buildSafariBugReport,
	SAFARI_EVIDENCE_VERSION,
} from './safariEvidence.js';

test('S6: live capture returns captured artifact when adapter succeeds', async () => {
	const adapter = {
		captureViewport: async () => ({ ok: true, status: 'initialized', data: { artifactId: 'ART-0001' } }),
	};
	const result = await captureSafariFindingScreenshot({
		finding: { id: 'f-1', selector: '#menu' },
		session: { id: 'run-1' },
		screenshotAdapter: adapter,
	});
	assert.equal(result.status, 'captured');
	assert.equal(result.artifactId, 'ART-0001');
});

test('S6: capture failure is recorded, never thrown or faked', async () => {
	const adapter = {
		captureViewport: async () => ({ ok: false, status: 'session_lost', reason: 'session disconnected' }),
	};
	const result = await captureSafariFindingScreenshot({
		finding: { id: 'f-1' }, session: { id: 'run-1' }, screenshotAdapter: adapter,
	});
	assert.equal(result.status, 'failed');
	assert.match(result.reason, /session disconnected/);
});

test('S6: no adapter → honest unavailable, no evidence written', async () => {
	const result = await captureSafariFindingScreenshot({ finding: { id: 'f-1' }, session: { id: 'run-1' }, screenshotAdapter: null });
	assert.equal(result.status, 'unavailable');
	assert.match(result.reason, /nothing fabricated/);
});

test('S6: sensitive findings skip element screenshots by policy', async () => {
	let called = false;
	const adapter = { captureViewport: async () => { called = true; return { ok: true, data: {} }; } };
	const result = await captureSafariFindingScreenshot({
		finding: { id: 'f-1', selector: '#login-password' }, session: { id: 'run-1' }, screenshotAdapter: adapter,
	});
	assert.equal(result.status, 'skipped');
	assert.equal(called, false, 'the adapter is never even invoked for sensitive regions');
	assert.match(result.reason, /Sensitive/);
});

test('S6: manifest carries the four extended kinds with honest states', () => {
	const manifest = buildSafariEvidenceManifest({
		finding: { id: 'f-1', url: 'http://x/login', selector: '#btn', expected: 'click works', actual: 'nothing' },
		liveCaptureResult: { status: 'failed', reason: 'capture timed out', failedAt: '2026-01-01T00:00:00Z' },
	});
	assert.equal(manifest.version, SAFARI_EVIDENCE_VERSION);
	const kinds = manifest.entries.map(e => e.kind);
	assert.ok(kinds.includes('safari-screenshot'), 'safari-screenshot kind present');
	assert.ok(kinds.includes('technical'), 'technical kind present');
	assert.ok(kinds.includes('metadata'), 'metadata kind present');
	assert.ok(kinds.includes('dom'), 'dom kind present');
	const shot = manifest.entries.find(e => e.kind === 'safari-screenshot');
	assert.equal(shot.status, 'failed');
	assert.match(shot.reason, /timed out/);
});

test('S6: manifest technical block carries honest nulls for unknown engine facts', () => {
	const manifest = buildSafariEvidenceManifest({ finding: { id: 'f-2' } });
	const technical = manifest.entries.find(e => e.kind === 'technical');
	assert.equal(technical.engine, null);
	assert.equal(technical.browserVersion, null);
	assert.equal(technical.osVersion, null);
});

test('S6: 24-field bug report — exactly 24 fields, priority null, AI advisory labeled', () => {
	const finding = {
		id: 'f-3', title: 'Login click does nothing', severity: 'high', category: 'functional',
		url: 'http://x/login', selector: '#login-btn',
		expected: 'navigate to dashboard', actual: 'page stays',
		steps: ['open /login', 'click #login-btn'],
		fingerprint: 'fp-1', ts: Date.now(),
		reviewRouting: { verification: { outcome: 'verified_defect', canConfirm: true, blockers: [] } },
		safariDefect: { category: 'interactive-element', status: 'detected', outcome: 'application_defect', engine: { engine: 'webkit', browser: 'Safari', browserVersion: null } },
		evidenceManifest: { entries: [{ kind: 'safari-screenshot', artifactId: 'ART-9' }] },
	};
	const report = buildSafariBugReport(finding, { runId: 'run-1', aiAdvisory: { rootCauseHint: 'possible JS handler error' } });
	assert.equal(report.fieldCount, 24);
	assert.equal(report.fieldCountAsserted, true);
	assert.equal(report.fields.priority, null, 'priority requires review — never invented');
	assert.equal(report.fields.severity, 'high');
	assert.equal(report.fields.category, 'interactive-element');
	assert.equal(report.fields.status, 'detected');
	assert.equal(report.fields.engine, 'webkit');
	assert.equal(report.fields.aiAdvisory.advisory, true);
	assert.match(report.fields.aiAdvisory.disclaimer, /advisory only/);
	assert.ok(Array.isArray(report.fields.evidenceRefs) && report.fields.evidenceRefs.length === 1);
	assert.ok(report.bugDraft, 'spine bugDraft rides along for the review-confirm path');
});

test('S6: sensitive values are redacted in report text fields', () => {
	const finding = {
		id: 'f-4', title: 'Form submits token in URL', severity: 'medium', category: 'forms',
		expected: 'token=abc123 should never appear', actual: 'url contains token=abc123',
		reviewRouting: { verification: { outcome: 'verified_defect' } },
		safariDefect: { category: 'form-validation', engine: {} },
	};
	const report = buildSafariBugReport(finding);
	assert.ok(!JSON.stringify(report.fields).includes('abc123'), 'sensitive token redacted');
});
