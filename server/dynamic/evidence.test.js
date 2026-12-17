import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectDynamicEvidence, createEvidenceCollector, DEFAULT_EVIDENCE_POLICY } from './evidence.js';

/** Minimal page double implementing the paths collectDynamicEvidence uses. */
function pageDouble({ selector = '#box' } = {}) {
	return {
		isClosed: () => false,
		url: () => 'https://a.test/page',
		evaluate: async () => ({ found: true, selector, rect: { x: 1, y: 2, width: 10, height: 10 } }),
		locator: () => ({ first: () => ({ screenshot: async () => Buffer.from('png-bytes') }) }),
		screenshot: async () => Buffer.from('full-page-png'),
	};
}

const defect = { finding: true, dynamicClass: 'rendering-defect', severity: 'medium', details: { defectKind: 'flicker', selector: '#box', pageUrl: 'https://a.test/page' } };

test('dynamic evidence saves through the real save(session, options) contract', async () => {
	const calls = [];
	const artifactStore = { save: async (session, options) => { calls.push({ session, options }); return { artifactId: 'ART-DYN1' }; } };
	const session = { id: 'dyn-1', projectId: 'P1' };
	const evidence = await collectDynamicEvidence({ classification: defect, page: pageDouble(), session, artifactStore });
	assert.equal(evidence.record.screenshotArtifactId, 'ART-DYN1');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].session, session, 'save receives the session as first argument');
	assert.equal(calls[0].options.type, 'screenshot');
	assert.ok(calls[0].options.fileName.startsWith('dynamic-flicker-element'));
	assert.ok(Buffer.isBuffer(calls[0].options.bytes));
});

test('dynamic evidence without a session id degrades honestly — no save, no id', async () => {
	const artifactStore = { save: async () => { throw new Error('should not be called without a session'); } };
	const evidence = await collectDynamicEvidence({ classification: defect, page: pageDouble(), session: null, artifactStore });
	assert.equal(evidence.record.screenshotArtifactId, null);
});

test('full-page fallback labels the capture type honestly', async () => {
	const calls = [];
	const artifactStore = { save: async (session, options) => { calls.push(options); return { artifactId: 'ART-FULL' }; } };
	// No selector → the scoped screenshot falls back to the full page.
	const noSelector = { finding: true, dynamicClass: 'spa-defect', severity: 'high', details: { defectKind: 'broken-navigation', pageUrl: 'https://a.test/x' } };
	const evidence = await collectDynamicEvidence({ classification: noSelector, page: pageDouble({ selector: null }), session: { id: 'dyn-2' }, artifactStore });
	assert.equal(evidence.record.screenshotArtifactId, 'ART-FULL');
	assert.equal(evidence.record.screenshotType, 'full-page');
	assert.ok(calls[0].fileName.includes('fullpage'));
});

test('a save failure never claims an artifact id', async () => {
	const artifactStore = { save: async () => { throw new Error('disk full'); } };
	const evidence = await collectDynamicEvidence({ classification: defect, page: pageDouble(), session: { id: 'dyn-3' }, artifactStore });
	assert.equal(evidence.record.screenshotArtifactId, null);
});

test('collectDynamicEvidence returns null for non-findings', async () => {
	const evidence = await collectDynamicEvidence({ classification: { finding: false }, page: pageDouble(), session: { id: 'dyn-4' } });
	assert.equal(evidence, null);
});

test('evidence collector dedupes by defect key and honors the bound', async () => {
	const saved = [];
	const artifactStore = { save: async (session, options) => { saved.push(options.fileName); return { artifactId: `ART-${saved.length}` }; } };
	const collector = createEvidenceCollector({ artifactStore, session: { id: 'dyn-5' }, policy: { maxEvidenceRecords: 2 } });
	const first = await collector.collect({ classification: defect, page: pageDouble() });
	const duplicate = await collector.collect({ classification: defect, page: pageDouble() });
	assert.ok(first, 'first defect collected');
	assert.equal(duplicate, null, 'duplicate defect key skipped');
	const other = await collector.collect({ classification: { ...defect, details: { ...defect.details, selector: '#other' } }, page: pageDouble({ selector: '#other' }) });
	assert.ok(other, 'distinct defect key collected');
	const overflow = await collector.collect({ classification: { ...defect, details: { ...defect.details, selector: '#third' } }, page: pageDouble({ selector: '#third' }) });
	assert.equal(overflow, null, 'bound honored');
	assert.equal(collector.count, 2);
	assert.equal(collector.stagesFor(defect).length, 1, 'stage tracked for the collected defect');
});
