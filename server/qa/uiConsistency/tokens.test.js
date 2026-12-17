/**
 * UIC-04 (#24546) — design-token analysis unit tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
	TOKEN_FAMILIES,
	TOKEN_FAMILY_IDS,
	TOKEN_CHECKED_PROPERTIES,
	clusterTokens,
	analyzeTokenUsage,
	compareTokenBaselines
} from './tokens.js';

function harvestFixture({ tokens = {}, computedRoot = null } = {}) {
	const tokenList = Object.entries(tokens).map(([name, value]) => ({ name, value, owner: ':root' }));
	return { ok: true, tokens: tokenList, computedRoot: computedRoot ?? tokens, tokenCount: tokenList.length, url: 'https://site.test/a' };
}

test('token families cover the prompt vocabulary (#24546)', () => {
	assert.deepEqual(TOKEN_FAMILY_IDS, ['colors', 'fonts', 'spacing', 'radius', 'shadows', 'zIndex', 'durations']);
	assert.ok(TOKEN_FAMILIES.colors.length >= 10);
	assert.ok(TOKEN_CHECKED_PROPERTIES.colors.includes('background-color'));
	assert.ok(TOKEN_CHECKED_PROPERTIES.radius.includes('border-radius'));
	assert.ok(TOKEN_CHECKED_PROPERTIES.shadows.includes('box-shadow'));
});

test('clusterTokens groups custom properties into families (#24546)', () => {
	const harvest = harvestFixture({
		tokens: {
			'--color-primary': '#2563eb',
			'--bg-surface': '#ffffff',
			'--font-size-md': '14px',
			'--space-4': '16px',
			'--radius-md': '6px',
			'--shadow-sm': '0 1px 2px rgba(0,0,0,.1)',
			'--z-modal': '1000',
			'--duration-fast': '150ms',
			'--unusual-thing': '1px'
		}
	});
	const { families, uncategorized, total } = clusterTokens(harvest);
	assert.equal(total, 9);
	assert.equal(families.colors.length, 2);
	assert.equal(families.fonts.length, 1);
	assert.equal(families.spacing.length, 1);
	assert.equal(families.radius.length, 1);
	assert.equal(families.shadows.length, 1);
	assert.equal(families.zIndex.length, 1);
	assert.equal(families.durations.length, 1);
	assert.equal(uncategorized.length, 1, '--unusual-thing stays uncategorized');
});

test('analyzeTokenUsage: var() reference is token usage by definition (#24546)', () => {
	const harvest = harvestFixture({ tokens: { '--color-primary': '#2563eb', '--radius-md': '6px' } });
	const analysis = analyzeTokenUsage({
		'background-color': 'var(--color-primary)',
		'border-radius': 'var(--radius-md)'
	}, harvest);
	assert.equal(analysis.summary.token, 2);
	assert.ok(analysis.usage.every(entry => entry.verdict === 'token'));
	assert.equal(analysis.usage[0].nearestToken, '--color-primary');
});

test('analyzeTokenUsage: exact computed value matches token (#24546)', () => {
	const harvest = harvestFixture({ tokens: { '--color-primary': '#2563eb' } });
	const analysis = analyzeTokenUsage({ 'background-color': 'rgb(37, 99, 235)' }, harvest);
	// Computed root resolves to rgb(); exact match after case normalization.
	assert.equal(analysis.usage[0].verdict, 'token');
});

test('analyzeTokenUsage: near-token drift is detected with the nearest token (#24546)', () => {
	const harvest = harvestFixture({ tokens: { '--radius-md': '6px', '--color-primary': '#2563eb' } });
	const analysis = analyzeTokenUsage({ 'border-radius': '7px' }, harvest);
	const radius = analysis.usage.find(entry => entry.property === 'border-radius');
	assert.equal(radius.verdict, 'near-token');
	assert.equal(radius.nearestToken, '--radius-md');
	assert.equal(radius.nearestDelta, 1);
});

test('analyzeTokenUsage: hardcoded values off the token vocabulary (#24546)', () => {
	const harvest = harvestFixture({ tokens: { '--color-primary': '#2563eb' } });
	const analysis = analyzeTokenUsage({ 'background-color': 'rgb(230, 57, 70)' }, harvest);
	const color = analysis.usage.find(entry => entry.property === 'background-color');
	assert.equal(color.verdict, 'hardcoded');
	assert.equal(color.nearestToken, '--color-primary');
	assert.ok(color.nearestDelta > 100, 'far from the token');
});

test('analyzeTokenUsage: no tokens in family → honest no-tokens verdict (#24546)', () => {
	const analysis = analyzeTokenUsage({ 'border-radius': '6px' }, harvestFixture({ tokens: { '--color-primary': '#2563eb' } }));
	const radius = analysis.usage.find(entry => entry.property === 'border-radius');
	assert.equal(radius.verdict, 'no-tokens');
	assert.equal(analysis.summary.noTokens, 1);
});

test('analyzeTokenUsage: var() with fallback resolves computed first (#24546)', () => {
	const harvest = harvestFixture({ tokens: { '--color-primary': '#2563eb' }, computedRoot: {} });
	// computedRoot empty → fallback resolves.
	const analysis = analyzeTokenUsage({ 'background-color': 'var(--color-primary, #000000)' }, harvest);
	assert.equal(analysis.usage[0].verdict, 'token');
});

test('compareTokenBaselines: identical token maps compare consistent (#24546)', () => {
	const a = harvestFixture({ tokens: { '--color-primary': '#2563eb', '--radius-md': '6px' } });
	const b = harvestFixture({ tokens: { '--color-primary': '#2563eb', '--radius-md': '6px' } });
	const result = compareTokenBaselines(a, b);
	assert.equal(result.consistent, true);
	assert.equal(result.tokensCompared, 2);
	assert.equal(result.differences.length, 0);
});

test('compareTokenBaselines: drifted token reported with expected/actual and pages (#24546)', () => {
	const a = harvestFixture({ tokens: { '--color-primary': '#2563eb', '--radius-md': '6px' } });
	const b = harvestFixture({ tokens: { '--color-primary': '#1d4ed8', '--radius-md': '6px', '--color-extra': '#fff' } });
	const result = compareTokenBaselines(a, b);
	assert.equal(result.consistent, false);
	assert.equal(result.differences.length, 1);
	const diff = result.differences[0];
	assert.equal(diff.name, '--color-primary');
	assert.equal(diff.expected, '#2563eb');
	assert.equal(diff.actual, '#1d4ed8');
	assert.equal(diff.baselinePage, 'https://site.test/a');
	assert.equal(diff.candidatePage, 'https://site.test/a');
	assert.ok(result.notes.some(note => /only on the candidate page/.test(note)));
});

test('compareTokenBaselines: missing token on candidate is an honest gap (#24546)', () => {
	const a = harvestFixture({ tokens: { '--color-primary': '#2563eb', '--radius-md': '6px' } });
	const b = harvestFixture({ tokens: { '--radius-md': '6px' } });
	const result = compareTokenBaselines(a, b);
	assert.ok(result.notes.some(note => /missing on candidate page/.test(note)));
	assert.equal(result.tokensCompared, 1);
});

test('degenerate inputs degrade honestly (#24546)', () => {
	const empty = clusterTokens(null);
	assert.equal(empty.total, 0);
	const analysis = analyzeTokenUsage({ 'border-radius': '6px' }, null);
	assert.equal(analysis.usage[0].verdict, 'no-tokens');
	// Degenerate/failed harvests can NEVER claim consistency (vacuous-truth
	// guard, same defect class as UIC-03 round 1).
	const bothNull = compareTokenBaselines(null, null);
	assert.equal(bothNull.consistent, false);
	assert.ok(bothNull.notes.some(note => /nothing inspected/.test(note)));
	const failedCandidate = compareTokenBaselines(
		harvestFixture({ tokens: { '--color-primary': '#2563eb' } }),
		{ ok: false, error: 'token harvest timed out' }
	);
	assert.equal(failedCandidate.consistent, false, 'failed candidate harvest → never consistent');
	assert.ok(failedCandidate.notes.some(note => /never inspected/.test(note)));
	// Genuinely-empty INSPECTED harvests (tokenless sites) stay honest.
	const inspectedEmpty = compareTokenBaselines({ ok: true, computedRoot: {} }, { ok: true, computedRoot: {} });
	assert.equal(inspectedEmpty.consistent, true);
	assert.equal(inspectedEmpty.tokensCompared, 0);
});
