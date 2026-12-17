/**
 * Phase XB1 (#23153): the engine dimension on findings, dedupe and
 * bug-detection correlation.
 *
 * Real-execution unit/integration coverage for:
 *   (S1) a defect found on only one engine never collapses with the same
 *        defect on another engine — the fingerprint carries the engine.
 *   (S2) a defect found on multiple engines correlates into ONE finding with
 *        an engines[] dimension and per-engine evidence refs (bugDetection).
 *   (S3) findings record the ACTUAL launched browser name/version/OS from
 *        runtimeFacts, not session.engine alone.
 *   (S4) old findings (no engine data) keep the exact legacy shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidate, mergeCandidates, fingerprint, ENGINE_IDS } from './findings.js';
import { runBugDetection, collectPhaseCandidates, correlateCandidates } from '../domIntelligence/bugDetection.js';

const runAt = Date.now();

/** Mirrors the QA engine's addCandidates funnel enrichment (engine.js
 *  #23153): engine stamped AFTER candidate() built the row. The funnel
 *  recomputes the fingerprint so the engine participates in dedupe. */
function funnelEnrich(item, engine) {
	const enriched = { ...item };
	let addedEngine = false;
	if (!enriched.engine && engine) { enriched.engine = engine; addedEngine = true; }
	if (addedEngine) enriched.fingerprint = fingerprint(enriched);
	return enriched;
}

test('S5: funnel enrichment recomputes the fingerprint (engine participates for QA-detector candidates)', () => {
	const base = () => candidate({
		detector: 'page.http_error_page', category: 'functional', severity: 'high', confidence: 0.95,
		title: 'Page returns HTTP 500', url: 'https://app.test/dashboard', actual: '500', expected: '200', ts: runAt
	});
	const onChromium = funnelEnrich(base(), 'chromium');
	const onFirefox = funnelEnrich(base(), 'firefox');
	assert.ok(onChromium.fingerprint !== onFirefox.fingerprint, 'funnel-stamped engine must enter the fingerprint');
	// And it must equal what a candidate built WITH the engine at construction
	// time would hash to — one scheme, not two.
	const constructed = candidate({
		detector: 'page.http_error_page', category: 'functional', severity: 'high', confidence: 0.95,
		title: 'Page returns HTTP 500', url: 'https://app.test/dashboard', actual: '500', expected: '200',
		engine: 'chromium', ts: runAt
	});
	assert.equal(onChromium.fingerprint, constructed.fingerprint, 'funnel and construction fingerprints agree');
	// Same engine → still merges.
	const merged = mergeCandidates([onChromium, funnelEnrich(base(), 'chromium')]);
	assert.equal(merged.length, 1);
	// Two engines → two findings (S1 guarantee at the fingerprint level).
	assert.equal(mergeCandidates([onChromium, onFirefox]).length, 2);
});


/** The same layout defect as seen by two different engines. */
const overlapOnChromium = () => candidate({
	detector: 'layout.text_overlap', category: 'layout', severity: 'medium', confidence: 0.8,
	title: 'Save button overlaps the form description', url: 'https://app.test/settings',
	selector: '[data-testid="save-button"]', viewport: 'desktop',
	actual: 'Button overlaps the description text.', expected: 'No overlap.',
	engine: 'chromium', artifactId: 'ART-CHROME01', ts: runAt
});
const overlapOnFirefox = () => candidate({
	detector: 'layout.text_overlap', category: 'layout', severity: 'medium', confidence: 0.8,
	title: 'Save button overlaps the form description', url: 'https://app.test/settings',
	selector: '[data-testid="save-button"]', viewport: 'desktop',
	actual: 'Button overlaps the description text.', expected: 'No overlap.',
	engine: 'firefox', artifactId: 'ART-FFOX02', ts: runAt
});

test('S1: engine is part of the fingerprint — same defect on two engines stays two findings', () => {
	const chromium = overlapOnChromium();
	const firefox = overlapOnFirefox();
	assert.notEqual(chromium.fingerprint, firefox.fingerprint, 'fingerprints must differ per engine');
	const merged = mergeCandidates([chromium, firefox]);
	assert.equal(merged.length, 2, `expected 2 distinct findings, got ${merged.length}`);
	assert.ok(merged.every(item => ENGINE_IDS.includes(item.engine)), 'each finding keeps its own engine');
});

test('S1b: same engine + same defect still collapses (occurrences counted)', () => {
	const merged = mergeCandidates([overlapOnChromium(), overlapOnChromium()]);
	assert.equal(merged.length, 1, 'same-engine duplicates must still merge');
	assert.ok(merged[0].occurrences >= 2);
});

test('S1c: legacy candidates (no engine) keep the legacy fingerprint and merge together', () => {
	const legacy = () => candidate({
		detector: 'page.console_error', category: 'console', severity: 'low', confidence: 0.9,
		title: 'console error', url: 'https://a.test/', actual: 'a', ts: runAt
	});
	const a = legacy();
	const b = legacy();
	assert.equal(a.fingerprint, b.fingerprint);
	assert.equal(a.engine, undefined, 'legacy candidate has no engine dimension');
	assert.equal(fingerprint(a), fingerprint({ ...a, engine: undefined }));
	// A legacy candidate and an engine-tagged candidate of the SAME defect do NOT
	// collapse — the engine-tagged one is distinguishable, never silently absorbed.
	const tagged = { ...a, id: 'x', engine: 'chromium', fingerprint: fingerprint({ ...a, engine: 'chromium' }) };
	const merged = mergeCandidates([a, tagged]);
	assert.equal(merged.length, 2, 'engine-tagged and untagged never silently collapse');
});

test('S3: browser facts from runtimeFacts, not session.engine alone', () => {
	// runtimeFacts carries the ACTUAL launched identity (branded Chrome binary,
	// firefox version, platform) — the engine enrichment must read them.
	const session = {
		id: 'sess-xb1', engine: 'chromium',
		runtimeFacts: {
			launchedEngineId: 'chromium', browserVersion: '131.0.0.1-chrome',
			platform: 'Linux x86_64', brandedBinary: { path: '/usr/bin/google-chrome' }
		}
	};
	const enriched = candidate({
		detector: 'layout.text_overlap', category: 'layout', severity: 'medium', confidence: 0.8,
		title: 'x', url: 'https://app.test/settings', actual: 'y',
		runtimeFacts: session.runtimeFacts
	});
	assert.equal(enriched.engine, 'chromium');
	assert.equal(enriched.data?.browser, 'chromium');
	assert.equal(enriched.data?.browserVersion, '131.0.0.1-chrome');
	assert.equal(enriched.data?.platform, 'Linux x86_64');
});

test('S4: bugDetection correlation keeps the engine dimension on merged groups', () => {
	// One defect, three sources, TWO engines — the correlated merge must carry
	// engines[] and per-engine evidence artifacts.
	const phaseOutputs = [
		{ source: 'functional-engine', findings: [
			{ detector: 'functional.button_failure', category: 'functional', severity: 'high', confidence: 0.9,
				title: 'Save button does not respond', url: 'https://app.test/settings', selector: '[data-testid="save-button"]',
				actual: 'Click produced no state change.', expected: 'The form saves.', engine: 'chromium', artifactId: 'ART-FUNC01', steps: ['Open /settings', 'Click save'] }
		] },
		{ source: 'runtime-engine', findings: [
			{ detector: 'runtime.console', category: 'console', severity: 'medium', confidence: 0.8,
				title: 'TypeError on save handler', url: 'https://app.test/settings', selector: '[data-testid="save-button"]',
				actual: 'TypeError: handler undefined', expected: 'No errors.', engine: 'chromium', artifactId: 'ART-CONS02' }
		] },
		{ source: 'dynamic-engine', findings: [
			{ detector: 'dynamic.stuck_loading', category: 'animation', severity: 'medium', confidence: 0.7,
				title: 'Save spinner never stops', url: 'https://app.test/settings', selector: '[data-testid="save-button"]',
				actual: 'Spinner runs indefinitely.', expected: 'Spinner stops.', engine: 'firefox', artifactId: 'ART-DYN03' }
		] }
	];
	const collected = collectPhaseCandidates(phaseOutputs);
	assert.equal(collected.length, 3);

	const correlated = correlateCandidates(collected);
	const mergedCorrelated = correlated.find(item => item.data?.correlated);
	assert.ok(mergedCorrelated, 'group met the 3-source threshold and merged');
	assert.ok(Array.isArray(mergedCorrelated.data.engines), 'merged finding carries engines[]');
	assert.deepEqual([...mergedCorrelated.data.engines].sort(), ['chromium', 'firefox'], 'both engines recorded');
	// Per-engine evidence survives on the merged finding.
	const artifacts = mergedCorrelated.data.evidenceRefs?.artifacts ?? [];
	for (const id of ['ART-FUNC01', 'ART-DYN03']) assert.ok(artifacts.includes(id), `artifact ${id} must survive the merge`);
	// Cross-engine reproduction is recorded as a dimension, not a collapse:
	assert.equal(mergedCorrelated.engine, 'chromium', 'base engine preserved; engines[] is the dimension');
});

test('S4b: engine-specific findings below threshold stay separate per engine', () => {
	const findings = [
		{ detector: 'layout.sticky_overlap', category: 'layout', severity: 'low', confidence: 0.6, title: 'Sticky header overlap', url: 'https://app.test/', selector: '.sticky', actual: 'x', expected: 'y', engine: 'firefox' },
		{ detector: 'layout.sticky_overlap', category: 'layout', severity: 'low', confidence: 0.6, title: 'Sticky header overlap', url: 'https://app.test/', selector: '.sticky', actual: 'x', expected: 'y', engine: 'chromium' }
	];
	const out = mergeCandidates(collectPhaseCandidates([{ source: 'layout-engine', findings }]));
	assert.equal(out.length, 2, 'below threshold: one finding per engine, no cross-engine collapse');
	assert.deepEqual(out.map(f => f.engine).sort(), ['chromium', 'firefox']);
});

test('S4c: runBugDetection publishes engine facts on the finding row', async () => {
	const session = { id: 'sess-xb1-pub', engine: 'chromium', findings: [] };
	const commits = [];
	const runStore = { commit: async (s, type, payload) => { commits.push({ type, payload }); } };
	const result = await runBugDetection({
		phaseOutputs: [{ source: 'functional-engine', findings: [
			{ detector: 'functional.button_failure', category: 'functional', severity: 'high', confidence: 0.9,
				title: 'Save button does not respond', url: 'https://app.test/settings', selector: '#save', actual: 'no state change', expected: 'saves', engine: 'chromium', steps: ['Open /settings'] }
		] }],
		session, runStore, runId: 'run-xb1'
	});
	assert.equal(result.status, 'completed');
	const published = session.findings[0];
	assert.ok(published, 'finding published');
	assert.equal(published.engine, 'chromium');
	assert.ok(published.pagePath || published.pagePath === undefined); // additive only
	// review routing preserved (Option A)
	assert.equal(published.reviewRouting?.required, true);
	assert.ok(published.reviewRouting.bugDraft);
	// engine dimension on the bug draft for the reviewer
	assert.equal(published.reviewRouting.bugDraft.engine, 'chromium');
});
