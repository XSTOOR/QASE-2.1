import test from 'node:test';
import assert from 'node:assert/strict';
import { pixelModes, ratio } from './contrast.js';

const channel = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (r, g, b) => 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);

function histogram(values) {
	const counts = new Map();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return counts;
}

test('pixelModes picks the dominant luminance in each half, not antialiased edges', () => {
	// #1c8a4e text on white: the glyph core and background exact values.
	const core = lum(28, 138, 78), background = lum(255, 255, 255);
	// The added edge pixels move the 3rd percentile past the glyph core.
	const solid = [...Array(10).fill(core), ...Array(300).fill(background)];
	const edgeBlends = Array.from({ length: 8 }, (_, i) => core + (background - core) * (i + 1) / 20);
	const a = [...solid, ...edgeBlends.flatMap(value => Array(8).fill(value))];
	const b = [...solid, ...edgeBlends];
	const modesA = pixelModes(histogram(a));
	const modesB = pixelModes(histogram(b));
	assert.equal(modesA.dark.value, core);
	assert.equal(modesB.dark.value, core);
	const ratioA = ratio(modesA.dark.value, modesA.light.value);
	const ratioB = ratio(modesB.dark.value, modesB.light.value);
	assert.ok(Math.abs(ratioA - ratioB) < 0.001, `platforms must agree: ${ratioA} vs ${ratioB}`);
	// And the value matches the WCAG computed-style ratio for #1c8a4e on #fff.
	assert.ok(Math.abs(ratioA - 4.38) < 0.01, `computed 4.38:1, measured ${ratioA}`);
	// The legacy percentile statistic would drift on the same histograms.
	const pct = values => [...values].sort((x, y) => x - y)[Math.floor(values.length * 0.03)];
	assert.ok(pct(a) > pct(b), 'the fixture must reproduce percentile drift');
});

test('a real contrast failure still measures far below threshold from the modes', () => {
	// #767676 on white ≈ 4.54 is a pass at normal size; #999999 on white ≈ 2.85 fails hard.
	const failingCore = lum(153, 153, 153), background = lum(255, 255, 255);
	const values = [];
	for (let i = 0; i < 300; i++) values.push(background);
	for (let i = 0; i < 100; i++) values.push(failingCore);
	const modes = pixelModes(histogram(values));
	const measured = ratio(modes.dark.value, modes.light.value);
	assert.ok(measured < 3, `must stay a clear failure, measured ${measured}`);
	assert.ok(Math.abs(measured - 2.85) < 0.01, measured);
});

test('a mix of edge blends cannot displace the mode while cores dominate', () => {
	const core = lum(28, 138, 78), background = lum(255, 255, 255);
	const values = [];
	for (let i = 0; i < 300; i++) values.push(background);
	for (let i = 0; i < 100; i++) values.push(core);
	// A range of edge blends leaves the solid glyph core dominant.
	for (let i = 1; i <= 30; i++) values.push(core + (background - core) * (i / 31));
	assert.equal(pixelModes(histogram(values)).dark.value, core);
});

test('ratio orders its inputs so dark and light cannot produce a sub-1 ratio', () => {
	assert.ok(ratio(0.9, 0.1) > 1);
	assert.ok(ratio(0.1, 0.9) > 1);
	assert.equal(ratio(0.5, 0.5), 1);
});
