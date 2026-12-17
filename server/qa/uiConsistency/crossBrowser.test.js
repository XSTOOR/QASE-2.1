/**
 * UIC-08 (#24550) — cross-browser consistency unit tests (pure functions).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	COMPARABLE_ENGINES,
	ENGINE_RENDERING_PROPERTIES,
	engineLabel,
	planEnginePairs,
	compareCrossEngineGroup,
	engineAvailabilitySummary
} from './crossBrowser.js';

test('engine vocabulary: webkit is labeled engine-equivalent, never Safari (#24550)', () => {
	assert.deepEqual(COMPARABLE_ENGINES, ['chromium', 'firefox', 'webkit', 'edge']);
	assert.match(engineLabel('webkit'), /engine-equivalent, NOT Safari/);
	assert.equal(engineLabel('edge'), 'Microsoft Edge (branded binary)');
	assert.equal(engineLabel('firefox'), 'Firefox');
	assert.equal(engineLabel('chromium'), 'Chromium (Chrome)');
	assert.ok(ENGINE_RENDERING_PROPERTIES.includes('font-family'));
	assert.ok(!ENGINE_RENDERING_PROPERTIES.includes('color'));
});

test('planEnginePairs: available engines pair against baseline; blocked carried with reason (#24550)', () => {
	const engines = [
		{ id: 'chromium', available: true },
		{ id: 'firefox', available: true },
		{ id: 'edge', available: false, reason: 'The branded Microsoft Edge binary is not installed on this server.' },
		{ id: 'unknown', available: true }
	];
	const plan = planEnginePairs(engines, 'chromium');
	assert.deepEqual(plan.pairs, [{ baseline: 'chromium', candidate: 'firefox' }]);
	assert.equal(plan.blocked.length, 1);
	assert.equal(plan.blocked[0].engine, 'edge');
	assert.match(plan.blocked[0].reason, /Edge binary is not installed/);
	assert.equal(plan.baseline, 'chromium');
});

test('planEnginePairs: baseline unavailable → no pairs, all blocked honestly (#24550)', () => {
	const engines = [
		{ id: 'chromium', available: false, reason: 'chromium bundle missing' },
		{ id: 'firefox', available: true }
	];
	const plan = planEnginePairs(engines, 'chromium');
	assert.equal(plan.pairs.length, 0);
	assert.equal(plan.blocked.length, 2);
	assert.match(plan.blocked[0].reason, /chromium bundle missing/);
	assert.match(plan.blocked[1].reason, /baseline engine chromium unavailable/);
});

test('planEnginePairs: degenerate input → empty plan, no crash (#24550)', () => {
	const plan = planEnginePairs(null, 'chromium');
	assert.equal(plan.pairs.length, 0);
	assert.equal(plan.blocked.length, 0);
});

test('compareCrossEngineGroup: color diff → engine-style medium; font metric diff → engine-rendering low (#24550)', () => {
	const group = { key: 'btn', category: 'button' };
	const styles = {
		chromium: { ok: true, style: { color: 'rgb(51, 51, 51)', 'font-size': '14px', 'background-color': 'rgb(0, 120, 212)' } },
		firefox: { ok: true, style: { color: 'rgb(51, 51, 51)', 'font-size': '16px', 'background-color': 'rgb(0, 120, 212)' } },
		edge: { ok: true, style: { color: 'rgb(64, 64, 64)', 'font-size': '14px', 'background-color': 'rgb(0, 120, 212)' } }
	};
	const result = compareCrossEngineGroup(group, styles, { baseline: 'chromium' });
	assert.equal(result.consistent, false);
	assert.ok(result.engineRenderingDiffCount >= 1, 'inherent rendering diff counted');
	const firefoxDiff = result.differences.find(d => d.engines.candidate === 'firefox');
	// Firefox's font metric drift beyond the 1px tolerance → engine-rendering,
	// severity low (inherent engine difference, not a site defect).
	assert.ok(firefoxDiff, 'firefox pair has a diff');
	assert.equal(firefoxDiff.kind, 'engine-rendering');
	assert.equal(firefoxDiff.severity, 'low');
	const edgeDiff = result.differences.find(d => d.engines.candidate === 'edge');
	assert.ok(edgeDiff, 'edge pair has a diff');
	assert.equal(edgeDiff.kind, 'engine-style');
	assert.equal(edgeDiff.severity, 'medium');
	assert.match(edgeDiff.candidateLabel, /Microsoft Edge/);
});

test('compareCrossEngineGroup: browser exception suppresses ONLY the listed engine, reason recorded (#24550)', () => {
	const group = { key: 'btn', category: 'button' };
	const styles = {
		chromium: { ok: true, style: { 'border-radius': '6px', color: 'rgb(0, 0, 0)' } },
		firefox: { ok: true, style: { 'border-radius': '6px', color: 'rgb(0, 0, 0)' } },
		edge: { ok: true, style: { 'border-radius': '6px', color: 'rgb(0, 0, 0)' } }
	};
	// Seed a diff on both engines.
	styles.firefox.style['border-radius'] = '3px';
	styles.edge.style['border-radius'] = '3px';
	const edgeException = { id: 'ex-edge', kind: 'browser', engines: ['edge'], properties: ['border-radius'], reason: 'Edge pill style approved for this campaign' };
	const result = compareCrossEngineGroup(group, styles, { baseline: 'chromium', browserExceptions: [edgeException] });
	const firefoxDiff = result.differences.find(d => d.engines.candidate === 'firefox' && d.kind === 'engine-style');
	assert.ok(firefoxDiff, 'firefox diff NOT suppressed');
	const edgeSuppressions = result.differences.find(d => d.kind === 'engine-suppression' && d.engines.candidate === 'edge');
	assert.ok(edgeSuppressions, 'edge suppression record present');
	assert.equal(edgeSuppressions.suppressions[0].exceptionId, 'ex-edge');
	assert.equal(edgeSuppressions.suppressions[0].reason, 'Edge pill style approved for this campaign');
	// Edge's actual diff is suppressed (engine-style diff for edge absent).
	assert.ok(!result.differences.some(d => d.kind === 'engine-style' && d.engines.candidate === 'edge'), 'edge diff suppressed');
});

test('compareCrossEngineGroup: inherent engine-rendering diffs alone never flip consistent (#24550)', () => {
	const group = { key: 'p', category: 'other-interactive' };
	const styles = {
		chromium: { ok: true, style: { 'font-size': '14px', color: 'rgb(0, 0, 0)' } },
		firefox: { ok: true, style: { 'font-size': '16px', color: 'rgb(0, 0, 0)' } }
	};
	const result = compareCrossEngineGroup(group, styles, { baseline: 'chromium' });
	assert.equal(result.differences.length, 1, 'only the font metric diff');
	assert.equal(result.differences[0].kind, 'engine-rendering');
	assert.equal(result.engineRenderingDiffCount, 1);
	assert.equal(result.consistent, true, 'inherent engine quirk is NOT a site-level inconsistency');
});

test('compareCrossEngineGroup: single engine or missing baseline → honest skip (#24550)', () => {
	const group = { key: 'btn', category: 'button' };
	const one = compareCrossEngineGroup(group, { chromium: { ok: true, style: {} } }, { baseline: 'chromium' });
	assert.ok(one.skipped);
	assert.deepEqual(one.differences, []);
	const noBaseline = compareCrossEngineGroup(group, { firefox: { ok: true, style: {} } }, { baseline: 'chromium' });
	assert.ok(noBaseline.skipped);
	assert.match(noBaseline.skipped, /baseline engine 'chromium' not collected/);
	// failed collections excluded honestly
	const failed = compareCrossEngineGroup(group, {
		chromium: { ok: true, style: {} },
		firefox: { ok: false, error: 'launch failed' }
	}, { baseline: 'chromium' });
	assert.ok(failed.skipped);
});

test('engineAvailabilitySummary: honest Safari position, blocked with real reasons (#24550)', () => {
	const summary = engineAvailabilitySummary([
		{ id: 'chromium', available: true },
		{ id: 'webkit', available: true },
		{ id: 'edge', available: false, reason: 'Edge binary not installed' }
	], { realSafariConfigured: false });
	assert.deepEqual(summary.enginesCompared, ['chromium', 'webkit']);
	assert.equal(summary.blocked.length, 1);
	assert.match(summary.safari, /NOT in this comparison/);
	assert.match(summary.safari, /never as Safari/);
	assert.deepEqual(summary.engineEquivalents, ['webkit (labeled engine-equivalent, NOT Safari)']);
	const withSafari = engineAvailabilitySummary([{ id: 'chromium', available: true }], { realSafariConfigured: true });
	assert.match(withSafari.safari, /SafariDriver is configured/);
});
