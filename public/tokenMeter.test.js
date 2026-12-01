import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tokenBreakdown, compactTokens, roleOf } from './tokenMeter.js';
import { applyUsage } from '../server/usageCapture.js';

test('usage splits into Opus and JEV with totals, shares and calls', () => {
	let usage;
	usage = applyUsage(usage, { model: 'drytis/claude-opus-4.7', inputTokens: 3000, outputTokens: 900 });
	usage = applyUsage(usage, { model: 'jev-1.13', inputTokens: 1000, outputTokens: 100 });
	usage = applyUsage(usage, { model: 'jev-1.13', inputTokens: 1000, outputTokens: 0 });
	const breakdown = tokenBreakdown(usage);
	assert.equal(breakdown.total, 6000);
	assert.deepEqual([breakdown.rows.reasoner.total, breakdown.rows.reasoner.calls], [3900, 1]);
	assert.deepEqual([breakdown.rows.jev.total, breakdown.rows.jev.calls], [2100, 2]);
	assert.equal(Math.round(breakdown.rows.reasoner.share * 100), 65);
	assert.equal(breakdown.estimated, false);
});

test('older runs without a per-model breakdown are shown as unattributed, never guessed', () => {
	const breakdown = tokenBreakdown({ inputTokens: 500, outputTokens: 50 });
	assert.equal(breakdown.rows.other.total, 550);
	assert.equal(breakdown.rows.reasoner.total + breakdown.rows.jev.total, 0);
	assert.equal(tokenBreakdown(undefined), undefined);
});

test('model names map to roles; numbers compact', () => {
	assert.equal(roleOf('jev-1.13'), 'jev');
	assert.equal(roleOf('drytis/claude-opus-4.7'), 'reasoner');
	assert.equal(roleOf('unknown'), 'other');
	assert.deepEqual([compactTokens(999), compactTokens(1234), compactTokens(577992), compactTokens(1_234_567)], ['999', '1.2K', '578K', '1.23M']);
});

test('the meter is in the run header and its styles are loaded', () => {
	const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
	assert.match(html, /id="token-meter"[\s\S]*id="token-meter-chip"[\s\S]*aria-controls="token-meter-panel"/);
	assert.match(html, /tokenMeter\.css/);
	assert.match(fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8'), /renderTokenMeter\(tokenMeter, session\)/);
});
